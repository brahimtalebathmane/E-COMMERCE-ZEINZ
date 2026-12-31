-- 155: staff balance (commission per delivered order the staff member confirmed).
--
-- Who earns: the staff member (profiles.role = 'staff') named on the LAST
--   order_status_history row with new_status = 'confirmed' before the delivery.
--   Confirmations by the customer's button, the bot or the automation have no
--   changed_by and earn nothing; neither do the owner's confirmations. Who recorded
--   or collected the order does not matter.
-- When: when the order becomes status 'shipped' («تم التسليم»), not deleted. One row per
--   order (unique order_id), amount fixed at that moment: the staff member's own rate
--   if set, else the country default; 0 = no commission.
-- Returns: the order leaving 'shipped' (internal_return, cancel…) or being deleted marks
--   the row reversed (it no longer counts). Delivered again → the same row counts again,
--   so an order never pays twice.
-- Start: staff_commission_settings.starts_on; deliveries before it earn nothing. Saving
--   the settings runs staff_commission_backfill, which only ADDS missing rows for orders
--   delivered since starts_on (existing rows keep their amount).
-- Treasury: treasury_parties.profile_id links a staff account to its employee party.
--   A payout is a normal expense under «الرواتب» › «عمولة موظف» (staff_kind 'commission')
--   on that party. Balance = live commissions − payouts on that category and party
--   (a reversal or deletion of the payout puts it back). Earning writes nothing to the
--   treasury, so no existing account, balance or profit figure changes.
-- Tables: RLS on, no policies (service role only). Functions SECURITY DEFINER, fixed
--   search_path, execute for service_role only.

-- 1. Settings and rates -----------------------------------------------------------------

create table if not exists public.staff_commission_settings (
  country_id uuid primary key references public.countries(id),
  default_amount numeric not null default 0 check (default_amount >= 0),
  starts_on date not null default ((now() at time zone 'Africa/Nouakchott')::date),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);
alter table public.staff_commission_settings enable row level security;
revoke all on public.staff_commission_settings from public, anon, authenticated;
comment on table public.staff_commission_settings is
  '155: commission per delivered order confirmed by a staff member (owner sets it). starts_on: deliveries from this day.';

create table if not exists public.staff_commission_rates (
  country_id uuid not null references public.countries(id),
  profile_id uuid not null references public.profiles(id) on delete cascade,
  amount numeric check (amount is null or amount >= 0),
  enabled boolean not null default true,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (country_id, profile_id)
);
alter table public.staff_commission_rates enable row level security;
revoke all on public.staff_commission_rates from public, anon, authenticated;
comment on table public.staff_commission_rates is
  '155: per staff override. amount null = country default; enabled false = no commission.';

-- 2. Commission rows ----------------------------------------------------------------------

create table if not exists public.staff_commissions (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references public.orders(id),
  country_id uuid not null references public.countries(id),
  profile_id uuid not null references public.profiles(id),
  amount numeric not null check (amount > 0),
  confirmed_at timestamptz,
  delivered_at timestamptz not null,
  reversed_at timestamptz,
  reverse_status text,
  source text not null default 'delivery' check (source in ('delivery', 'backfill')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists staff_commissions_profile_idx
  on public.staff_commissions (country_id, profile_id, delivered_at desc);
alter table public.staff_commissions enable row level security;
revoke all on public.staff_commissions from public, anon, authenticated;
comment on table public.staff_commissions is
  '155: one row per delivered order with a staff confirmer. reversed_at set = does not count (order left delivered).';

-- 3. Treasury link and payout category ----------------------------------------------------

alter table public.treasury_parties add column if not exists profile_id uuid references public.profiles(id) on delete set null;
create unique index if not exists treasury_parties_profile_unique
  on public.treasury_parties (country_id, profile_id) where profile_id is not null;
comment on column public.treasury_parties.profile_id is '155: the staff account of this employee party (commission balance).';

alter table public.treasury_categories add column if not exists staff_kind text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'treasury_categories_staff_kind_check') then
    alter table public.treasury_categories add constraint treasury_categories_staff_kind_check
      check (staff_kind is null or staff_kind in ('commission'));
  end if;
end $$;
create unique index if not exists treasury_categories_staff_kind
  on public.treasury_categories (country_id, staff_kind) where staff_kind is not null;
comment on column public.treasury_categories.staff_kind is '155: commission = «عمولة موظف» under salaries (staff commission payouts).';

insert into public.treasury_categories (country_id, parent_id, name_ar, direction, counted_in_profit_by, staff_kind)
select c.country_id, c.id, 'عمولة موظف', c.direction, c.counted_in_profit_by, 'commission'
  from public.treasury_categories c
 where c.system_key = 'salaries'
   and not exists (select 1 from public.treasury_categories x where x.country_id = c.country_id and x.staff_kind = 'commission');

-- 4. Who confirmed --------------------------------------------------------------------------

create or replace function public.staff_commission_confirmer(p_order_id uuid)
returns table(profile_id uuid, confirmed_at timestamptz)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select case when pr.role = 'staff' then h.changed_by end, h.created_at
    from public.order_status_history h
    left join public.profiles pr on pr.id = h.changed_by
   where h.order_id = p_order_id and h.new_status = 'confirmed'
   order by h.created_at desc
   limit 1;
$function$;

create or replace function public.staff_commission_rate(p_country_id uuid, p_profile_id uuid)
returns numeric
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select case
           when r.enabled is false then 0
           else coalesce(r.amount, s.default_amount, 0)
         end
    from public.staff_commission_settings s
    left join public.staff_commission_rates r on r.country_id = s.country_id and r.profile_id = p_profile_id
   where s.country_id = p_country_id;
$function$;

-- 5. Sync one order (trigger and backfill) ----------------------------------------------------

create or replace function public.staff_commission_sync(p_order_id uuid, p_source text default 'delivery')
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  o record;
  c record;
  v_profile uuid;
  v_confirmed timestamptz;
  v_amount numeric;
  v_starts date;
  v_delivered timestamptz;
begin
  select id, status, deleted_at, country_id, shipped_at into o from public.orders where id = p_order_id;
  if o.id is null then return; end if;
  select * into c from public.staff_commissions where order_id = p_order_id for update;

  if o.status = 'shipped' and o.deleted_at is null then
    if c.id is not null then
      if c.reversed_at is not null then
        update public.staff_commissions
           set reversed_at = null, reverse_status = null, updated_at = now()
         where id = c.id;
      end if;
      return;
    end if;
    select starts_on into v_starts from public.staff_commission_settings where country_id = o.country_id;
    if v_starts is null then return; end if;
    v_delivered := coalesce(o.shipped_at, now());
    if (v_delivered at time zone 'Africa/Nouakchott')::date < v_starts then return; end if;
    select f.profile_id, f.confirmed_at into v_profile, v_confirmed from public.staff_commission_confirmer(p_order_id) f;
    if v_profile is null then return; end if;
    v_amount := public.staff_commission_rate(o.country_id, v_profile);
    if coalesce(v_amount, 0) <= 0 then return; end if;
    insert into public.staff_commissions (order_id, country_id, profile_id, amount, confirmed_at, delivered_at, source)
    values (p_order_id, o.country_id, v_profile, round(v_amount, 2), v_confirmed, v_delivered, p_source)
    on conflict (order_id) do nothing;
  elsif c.id is not null and c.reversed_at is null then
    update public.staff_commissions
       set reversed_at = now(),
           reverse_status = case when o.deleted_at is not null then 'deleted' else o.status end,
           updated_at = now()
     where id = c.id;
  end if;
end;
$function$;

create or replace function public.orders_staff_commission()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  begin
    perform public.staff_commission_sync(new.id, 'delivery');
  exception when others then
    raise warning 'staff commission: order %: %', new.id, sqlerrm;
  end;
  return null;
end;
$function$;

create or replace trigger trg_orders_zz_staff_commission
  after update of status, deleted_at on public.orders
  for each row
  when (old.status is distinct from new.status or old.deleted_at is distinct from new.deleted_at)
  execute function public.orders_staff_commission();

-- Adds missing rows for orders delivered since starts_on (never changes an existing row).
create or replace function public.staff_commission_backfill(p_country_id uuid)
returns integer
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_starts date;
  v_before integer;
  v_after integer;
  r record;
begin
  select starts_on into v_starts from public.staff_commission_settings where country_id = p_country_id;
  if v_starts is null then return 0; end if;
  select count(*) into v_before from public.staff_commissions where country_id = p_country_id;
  for r in
    select o.id from public.orders o
     where o.country_id = p_country_id and o.status = 'shipped' and o.deleted_at is null
       and (coalesce(o.shipped_at, o.updated_at) at time zone 'Africa/Nouakchott')::date >= v_starts
       and not exists (select 1 from public.staff_commissions s where s.order_id = o.id)
  loop
    perform public.staff_commission_sync(r.id, 'backfill');
  end loop;
  select count(*) into v_after from public.staff_commissions where country_id = p_country_id;
  return v_after - v_before;
end;
$function$;

-- 6. Owner settings -------------------------------------------------------------------------

create or replace function public.staff_commission_save_settings(
  p_country_id uuid, p_default_amount numeric, p_starts_on date, p_rates jsonb, p_user uuid default null)
returns integer
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  r jsonb;
  v_profile uuid;
begin
  if p_default_amount is null or p_default_amount < 0 then
    raise exception 'commission must be 0 or more' using errcode = '22023';
  end if;
  if p_starts_on is null then
    raise exception 'start date is required' using errcode = '22023';
  end if;
  insert into public.staff_commission_settings (country_id, default_amount, starts_on, updated_by, updated_at)
  values (p_country_id, round(p_default_amount, 2), p_starts_on, p_user, now())
  on conflict (country_id) do update
     set default_amount = excluded.default_amount, starts_on = excluded.starts_on,
         updated_by = excluded.updated_by, updated_at = now();

  for r in select * from jsonb_array_elements(coalesce(p_rates, '[]'::jsonb))
  loop
    v_profile := (r->>'profile_id')::uuid;
    if not exists (select 1 from public.profiles where id = v_profile and role = 'staff') then
      continue;
    end if;
    if (r->>'amount') is not null and (r->>'amount')::numeric < 0 then
      raise exception 'commission must be 0 or more' using errcode = '22023';
    end if;
    insert into public.staff_commission_rates (country_id, profile_id, amount, enabled, updated_by, updated_at)
    values (p_country_id, v_profile, round((r->>'amount')::numeric, 2), coalesce((r->>'enabled')::boolean, true), p_user, now())
    on conflict (country_id, profile_id) do update
       set amount = excluded.amount, enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = now();
  end loop;

  return public.staff_commission_backfill(p_country_id);
end;
$function$;

-- Link a staff account to an employee party (p_party_id null + p_create → new employee party).
create or replace function public.staff_commission_link_party(
  p_country_id uuid, p_profile_id uuid, p_party_id uuid, p_create boolean default false, p_user uuid default null)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_party uuid := p_party_id;
  v_name text;
begin
  if not exists (select 1 from public.profiles where id = p_profile_id and role = 'staff') then
    raise exception 'not a staff account' using errcode = 'check_violation';
  end if;
  if v_party is null and p_create then
    select coalesce(nullif(trim(display_name), ''), split_part(email, '@', 1), 'موظف') into v_name
      from public.profiles where id = p_profile_id;
    insert into public.treasury_parties (country_id, name, type, created_by)
    values (p_country_id, v_name, 'employee', p_user)
    returning id into v_party;
  end if;
  if v_party is not null and not exists (
       select 1 from public.treasury_parties where id = v_party and country_id = p_country_id and type = 'employee') then
    raise exception 'not an employee of this country' using errcode = 'check_violation';
  end if;
  update public.treasury_parties set profile_id = null
   where country_id = p_country_id and profile_id = p_profile_id and id is distinct from v_party;
  if v_party is not null then
    update public.treasury_parties set profile_id = p_profile_id where id = v_party;
  end if;
  return v_party;
end;
$function$;

-- 7. Balances, statement, payout ---------------------------------------------------------------

create or replace function public.staff_commission_balances(p_country_id uuid)
returns table(
  profile_id uuid,
  display_name text,
  email text,
  is_active boolean,
  rate numeric,
  rate_amount numeric,
  rate_enabled boolean,
  party_id uuid,
  party_name text,
  earned numeric,
  earned_orders integer,
  reversed_orders integer,
  paid numeric,
  balance numeric,
  awaiting_orders integer,
  last_earned_at timestamptz
)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  with staff as (
    select p.id, p.display_name, p.email, p.is_active from public.profiles p
     where p.role = 'staff'
        or exists (select 1 from public.staff_commissions c where c.profile_id = p.id and c.country_id = p_country_id)
  ),
  cat as (
    select id from public.treasury_categories where country_id = p_country_id and staff_kind = 'commission'
  ),
  earned as (
    select c.profile_id,
           sum(c.amount) filter (where c.reversed_at is null) as amt,
           count(*) filter (where c.reversed_at is null)::int as n,
           count(*) filter (where c.reversed_at is not null)::int as nrev,
           max(c.delivered_at) filter (where c.reversed_at is null) as last_at
      from public.staff_commissions c where c.country_id = p_country_id group by c.profile_id
  ),
  paid as (
    select tp.profile_id, sum(-t.amount) as amt
      from public.treasury_transactions t
      join public.treasury_parties tp on tp.id = t.party_id and tp.profile_id is not null
     where t.country_id = p_country_id and t.deleted_at is null and t.category_id in (select id from cat)
     group by tp.profile_id
  ),
  awaiting as (
    select f.profile_id, count(*)::int as n
      from public.orders o
      cross join lateral public.staff_commission_confirmer(o.id) f
     where o.country_id = p_country_id and o.deleted_at is null and o.status = 'confirmed' and f.profile_id is not null
     group by f.profile_id
  )
  select s.id, s.display_name, s.email, s.is_active,
         coalesce(public.staff_commission_rate(p_country_id, s.id), 0),
         r.amount, coalesce(r.enabled, true),
         tp.id, tp.name,
         coalesce(e.amt, 0), coalesce(e.n, 0), coalesce(e.nrev, 0),
         coalesce(pd.amt, 0), coalesce(e.amt, 0) - coalesce(pd.amt, 0),
         coalesce(aw.n, 0), e.last_at
    from staff s
    left join public.staff_commission_rates r on r.country_id = p_country_id and r.profile_id = s.id
    left join public.treasury_parties tp on tp.country_id = p_country_id and tp.profile_id = s.id
    left join earned e on e.profile_id = s.id
    left join paid pd on pd.profile_id = s.id
    left join awaiting aw on aw.profile_id = s.id
   order by s.is_active desc, coalesce(e.amt, 0) - coalesce(pd.amt, 0) desc, s.display_name;
$function$;

create or replace function public.staff_commission_statement(
  p_country_id uuid, p_profile_id uuid, p_from date default null, p_to date default null)
returns table(
  occurred_at timestamptz,
  entry_type text,
  order_id uuid,
  order_code text,
  product_name text,
  amount numeric,
  counted boolean,
  reverse_status text,
  transaction_id uuid,
  note text,
  account_name text
)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select * from (
    select c.delivered_at, 'commission'::text, c.order_id,
           coalesce(o.short_code, upper(left(o.id::text, 8))), p.name_ar,
           c.amount, c.reversed_at is null, c.reverse_status,
           null::uuid, null::text, null::text
      from public.staff_commissions c
      join public.orders o on o.id = c.order_id
      left join public.products p on p.id = o.product_id
     where c.country_id = p_country_id and c.profile_id = p_profile_id
    union all
    select ((t.occurred_on::timestamp + (t.created_at at time zone 'Africa/Nouakchott')::time) at time zone 'Africa/Nouakchott'),
           case when t.kind = 'reversal' then 'payout_reversal' else 'payout' end,
           null::uuid, null::text, null::text,
           -t.amount, true, null::text,
           t.id, t.note, acc.name
      from public.treasury_transactions t
      join public.treasury_parties tp on tp.id = t.party_id and tp.profile_id = p_profile_id
      join public.treasury_categories cat on cat.id = t.category_id and cat.staff_kind = 'commission'
      left join public.treasury_accounts acc on acc.id = t.account_id
     where t.country_id = p_country_id and t.deleted_at is null
  ) x(occurred_at, entry_type, order_id, order_code, product_name, amount, counted, reverse_status, transaction_id, note, account_name)
  where (p_from is null or (x.occurred_at at time zone 'Africa/Nouakchott')::date >= p_from)
    and (p_to is null or (x.occurred_at at time zone 'Africa/Nouakchott')::date <= p_to)
  order by x.occurred_at desc
  limit 500;
$function$;

create or replace function public.staff_commission_payout(
  p_country_id uuid, p_profile_id uuid, p_account_id uuid, p_amount numeric,
  p_occurred_on date, p_note text, p_request_id uuid, p_user uuid default null)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_id uuid;
  v_existing uuid;
  v_cat uuid;
  v_party uuid;
begin
  perform public.treasury_require_live(p_country_id);
  if p_request_id is null then
    raise exception 'request id is required' using errcode = '22023';
  end if;
  select id into v_party from public.treasury_parties
   where country_id = p_country_id and profile_id = p_profile_id and type = 'employee';
  if v_party is null then
    raise exception 'staff account has no employee party in the treasury' using errcode = 'check_violation';
  end if;
  if not exists (select 1 from public.treasury_accounts
                  where id = p_account_id and country_id = p_country_id and is_active) then
    raise exception 'unknown or archived account' using errcode = 'check_violation';
  end if;
  if p_amount is null or p_amount <= 0 then
    raise exception 'amount must be above 0' using errcode = '22023';
  end if;
  if p_occurred_on is null or p_occurred_on > public.treasury_today() then
    raise exception 'date cannot be in the future' using errcode = '22023';
  end if;
  select id into v_cat from public.treasury_categories where country_id = p_country_id and staff_kind = 'commission';
  if v_cat is null then
    raise exception 'missing staff commission category' using errcode = 'no_data_found';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('staff_commission:' || p_profile_id::text, 0));
  insert into public.treasury_request_keys (request_id, created_by) values (p_request_id, p_user)
  on conflict (request_id) do nothing;
  if not found then
    select transaction_id into v_existing from public.treasury_request_keys where request_id = p_request_id;
    return v_existing;
  end if;

  insert into public.treasury_transactions
    (country_id, account_id, amount, category_id, party_id, occurred_on, note, kind, created_by)
  values (p_country_id, p_account_id, -round(p_amount, 2), v_cat, v_party, p_occurred_on,
          nullif(trim(coalesce(p_note, '')), ''), 'normal', p_user)
  returning id into v_id;
  update public.treasury_request_keys set transaction_id = v_id where request_id = p_request_id;
  return v_id;
end;
$function$;

-- 8. Grants --------------------------------------------------------------------------------------

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.staff_commission_confirmer(uuid)',
    'public.staff_commission_rate(uuid, uuid)',
    'public.staff_commission_sync(uuid, text)',
    'public.orders_staff_commission()',
    'public.staff_commission_backfill(uuid)',
    'public.staff_commission_save_settings(uuid, numeric, date, jsonb, uuid)',
    'public.staff_commission_link_party(uuid, uuid, uuid, boolean, uuid)',
    'public.staff_commission_balances(uuid)',
    'public.staff_commission_statement(uuid, uuid, date, date)',
    'public.staff_commission_payout(uuid, uuid, uuid, numeric, date, text, uuid, uuid)'
  ]
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
