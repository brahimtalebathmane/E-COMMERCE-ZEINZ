-- 127: running account per delivery agent (computed, no ledger rows).
--
-- The statement is computed from existing data; nothing is written to
-- treasury_transactions for it, so account balances and profit do not change.
--   له (credit):  so.fee of every live line of a live settlement, dated at the order's delivery;
--                 delivery_cost of every order in treasury_unsettled_orders, every kind
--                 (interior_payment included). No order is counted twice.
--   عليه (debit): every live movement on the agent in delivery_fees (and its subcategories),
--                 salaries, or the category named «مسحوبات» (and its subcategories);
--                 a reversal lowers it. Plus total_price of unsettled 'sale' orders
--                 (cash he has not handed over), which leaves when the order is settled.
--   Other categories (ads, daily expenses, settlement differences…) never enter.
-- treasury_agent_ledger(country, party, from, to): lines with running balance; with a
--   period, the first line is «رصيد سابق». treasury_agent_account_balances(country):
--   totals per agent, same rules (both read treasury_agent_entries).
-- Fees on delivery: trigger fills the agent's default fee (+ station fee) on a local
-- (owned) order when it becomes shipped, by any path, and moves it with the agent.
-- Payments from the agent page: «دفع مستحقات مندوب», «سلفة مندوب», «مصروف على المندوب»
-- under «رسوم التوصيل» (counted by orders in profit), recorded once per request key.
-- Settlement takes sales cash only; fees of collected / returned orders are paid
-- from the agent's account (DB-enforced).
-- Backfill: delivered, unsettled orders with no fee get the agent's default.
-- All functions SECURITY DEFINER, fixed search_path, execute for service_role only.

-- 3. Categories ------------------------------------------------------------------

alter table public.treasury_categories add column if not exists agent_kind text;
alter table public.treasury_categories drop constraint if exists treasury_categories_agent_kind_check;
alter table public.treasury_categories add constraint treasury_categories_agent_kind_check
  check (agent_kind is null or agent_kind in ('payout', 'advance', 'charge'));
create unique index if not exists treasury_categories_agent_kind
  on public.treasury_categories (country_id, agent_kind) where agent_kind is not null;
comment on column public.treasury_categories.agent_kind is
  '127: delivery-agent account category under delivery_fees: payout (we pay his dues), advance, charge (expense on him).';

create or replace function public.treasury_categories_inherit()
returns trigger
language plpgsql
set search_path to 'public'
as $function$
declare
  parent record;
begin
  if new.parent_id is not null then
    select country_id, direction, counted_in_profit_by, parent_id into parent
      from public.treasury_categories where id = new.parent_id;
    if parent.country_id is distinct from new.country_id then
      raise exception 'subcategory must belong to its parent''s country' using errcode = 'check_violation';
    end if;
    if parent.parent_id is not null then
      raise exception 'only one level of subcategories' using errcode = 'check_violation';
    end if;
    new.direction := parent.direction;
    new.counted_in_profit_by := parent.counted_in_profit_by;
  end if;
  if tg_op = 'UPDATE' and old.system_key is not null and (
       new.system_key is distinct from old.system_key
       or new.direction is distinct from old.direction
       or new.counted_in_profit_by is distinct from old.counted_in_profit_by
       or new.parent_id is distinct from old.parent_id) then
    raise exception 'system categories keep their key, direction and profit treatment' using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and old.agent_kind is not null and (
       new.agent_kind is distinct from old.agent_kind
       or new.direction is distinct from old.direction
       or new.counted_in_profit_by is distinct from old.counted_in_profit_by
       or new.parent_id is distinct from old.parent_id) then
    raise exception 'system categories keep their key, direction and profit treatment' using errcode = 'check_violation';
  end if;
  return new;
end;
$function$;

insert into public.treasury_categories (country_id, parent_id, name_ar, direction, counted_in_profit_by, agent_kind)
select c.country_id, c.id, v.name_ar, c.direction, c.counted_in_profit_by, v.kind
  from public.treasury_categories c
  cross join (values ('payout', 'دفع مستحقات مندوب'),
                     ('advance', 'سلفة مندوب'),
                     ('charge', 'مصروف على المندوب')) as v(kind, name_ar)
 where c.system_key = 'delivery_fees'
   and not exists (select 1 from public.treasury_categories x where x.country_id = c.country_id and x.agent_kind = v.kind);

create or replace function public.treasury_agent_category(p_country_id uuid, p_kind text)
returns uuid
language plpgsql
stable
set search_path to 'public'
as $function$
declare
  v_id uuid;
begin
  select id into v_id from public.treasury_categories where country_id = p_country_id and agent_kind = p_kind;
  if v_id is null then
    raise exception 'missing agent category %', p_kind using errcode = 'no_data_found';
  end if;
  return v_id;
end;
$function$;

-- 1. Delivery fee on the order ------------------------------------------------------
-- Fires after trg_orders_assign_delivery_agent (names sort; "zz" runs last).
-- automation_after_agent_transition and orders_interior_station_cost only fill a
-- fee that is empty or station-only, so the fee is never added twice.

create or replace function public.orders_agent_delivery_fee()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_station numeric := coalesce(new.station_fee, 0);
  v_new_fee numeric;
  v_old_fee numeric;
begin
  if new.status is distinct from 'shipped' or new.delivery_agent_id is null
     or not exists (select 1 from public.products p where p.id = new.product_id and p.fulfillment_type = 'owned') then
    return new;
  end if;
  select default_delivery_fee into v_new_fee from public.treasury_parties where id = new.delivery_agent_id;

  if new.delivery_cost is null or (v_station > 0 and new.delivery_cost = v_station) then
    if v_new_fee is not null then
      new.delivery_cost := v_new_fee + v_station;
    end if;
  elsif old.status = 'shipped'
        and old.delivery_agent_id is not null
        and old.delivery_agent_id is distinct from new.delivery_agent_id
        and new.delivery_cost is not distinct from old.delivery_cost then
    -- Agent changed on a delivered order: move the fee only if it was the old agent's default.
    select default_delivery_fee into v_old_fee from public.treasury_parties where id = old.delivery_agent_id;
    if v_old_fee is not null and new.delivery_cost = v_old_fee + v_station then
      new.delivery_cost := case
        when v_new_fee is not null then v_new_fee + v_station
        when v_station > 0 then v_station
        else null end;
    end if;
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_orders_zz_agent_delivery_fee on public.orders;
create trigger trg_orders_zz_agent_delivery_fee
  before update of status, delivery_agent_id on public.orders
  for each row execute function public.orders_agent_delivery_fee();

-- 2. Entries, ledger, balances -------------------------------------------------------

-- Every line of every agent's account (internal; both public functions read it).
create or replace function public.treasury_agent_entries(p_country_id uuid)
returns table(
  party_id uuid,
  occurred_at timestamptz,
  occurred_on date,
  entry_type text,
  description text,
  order_id uuid,
  order_code text,
  product_name text,
  transaction_id uuid,
  credit numeric,
  debit numeric,
  station_fee numeric,
  fee_missing boolean,
  cash_sale boolean,
  interior_awaiting boolean,
  category_name text,
  note text,
  account_name text,
  tx_kind text
)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  -- Settled orders: the fee recorded in the settlement, at the order's delivery date.
  select s.party_id,
         coalesce(o.shipped_at, o.returned_at, o.ordered_at),
         (coalesce(o.shipped_at, o.returned_at, o.ordered_at) at time zone 'Africa/Nouakchott')::date,
         'order_settled'::text,
         'طلب ' || coalesce(o.short_code, upper(left(o.id::text, 8))) || ' · ' || coalesce(p.name_ar, '—')
           || case when coalesce(o.quantity, 1) > 1 then ' ×' || o.quantity else '' end
           || case when so.kind = 'return_fee' and o.status = 'internal_return' then ' · مرتجع' else '' end
           || ' · مُسوّى',
         o.id,
         coalesce(o.short_code, upper(left(o.id::text, 8))),
         p.name_ar,
         null::uuid,
         coalesce(so.fee, 0),
         0::numeric,
         coalesce(o.station_fee, 0),
         false,
         false,
         false,
         null::text, null::text, null::text, null::text
    from public.treasury_settlement_orders so
    join public.treasury_settlements s on s.id = so.settlement_id and s.voided_at is null
    join public.orders o on o.id = so.order_id
    left join public.products p on p.id = o.product_id
   where s.country_id = p_country_id and not so.voided
  union all
  -- Unsettled orders, every kind: his fee; for a sale also the price he has not handed over.
  select u.delivery_agent_id,
         coalesce(u.shipped_at, u.returned_at, u.ordered_at),
         (coalesce(u.shipped_at, u.returned_at, u.ordered_at) at time zone 'Africa/Nouakchott')::date,
         'order'::text,
         'طلب ' || coalesce(o.short_code, upper(left(o.id::text, 8))) || ' · ' || coalesce(u.product_name, '—')
           || case when coalesce(u.quantity, 1) > 1 then ' ×' || u.quantity else '' end
           || case when u.returned_at is not null then ' · مرتجع'
                   when u.kind = 'interior_payment' then ' · داخل البلاد بانتظار تأكيد الدفع'
                   when u.kind = 'return_fee' then ' · محصَّل'
                   else '' end,
         u.order_id,
         coalesce(o.short_code, upper(left(o.id::text, 8))),
         u.product_name,
         null::uuid,
         coalesce(u.delivery_cost, 0),
         case when u.kind = 'sale' then coalesce(u.total_price, 0) else 0 end,
         coalesce(u.station_fee, 0),
         (u.returned_at is null and (u.delivery_cost is null or (coalesce(u.station_fee, 0) > 0 and u.delivery_cost = u.station_fee))),
         u.kind = 'sale',
         u.kind = 'interior_payment',
         null::text, null::text, null::text, null::text
    from public.treasury_unsettled_orders u
    join public.orders o on o.id = u.order_id
   where u.country_id = p_country_id and u.delivery_agent_id is not null
  union all
  -- Movements on him: delivery fees (and subcategories), salaries, «مسحوبات» (and subcategories).
  select t.party_id,
         ((t.occurred_on::timestamp + (t.created_at at time zone 'Africa/Nouakchott')::time) at time zone 'Africa/Nouakchott'),
         t.occurred_on,
         case when t.kind = 'reversal' then 'reversal' else 'transaction' end,
         case when t.kind = 'reversal' then 'عكس · ' else '' end
           || case when t.settlement_id is not null and coalesce(root.system_key, '') = 'delivery_fees' and c.parent_id is null
                   then 'رسوم اقتطعها في تسوية' else c.name_ar end
           || case when o.id is not null then ' · طلب ' || coalesce(o.short_code, upper(left(o.id::text, 8))) else '' end
           || case when nullif(trim(coalesce(t.note, '')), '') is not null then ' · ' || trim(t.note) else '' end,
         t.order_id,
         case when o.id is not null then coalesce(o.short_code, upper(left(o.id::text, 8))) end,
         op.name_ar,
         t.id,
         0::numeric,
         -t.amount,
         0::numeric,
         false,
         false,
         false,
         c.name_ar,
         t.note,
         acc.name,
         t.kind
    from public.treasury_transactions t
    join public.treasury_parties ag on ag.id = t.party_id and ag.type = 'delivery_agent'
    join public.treasury_categories c on c.id = t.category_id
    join public.treasury_categories root on root.id = coalesce(c.parent_id, c.id)
    left join public.treasury_accounts acc on acc.id = t.account_id
    left join public.orders o on o.id = t.order_id
    left join public.products op on op.id = o.product_id
   where t.country_id = p_country_id
     and t.deleted_at is null
     and (root.system_key in ('delivery_fees', 'salaries') or trim(root.name_ar) = 'مسحوبات');
$function$;

-- One agent's statement, oldest first, with the running balance (له − عليه).
-- With p_from, the first line is «رصيد سابق» (everything before p_from).
create or replace function public.treasury_agent_ledger(
  p_country_id uuid, p_party_id uuid, p_from date default null, p_to date default null)
returns table(
  occurred_at timestamptz,
  occurred_on date,
  entry_type text,
  description text,
  order_id uuid,
  order_code text,
  product_name text,
  transaction_id uuid,
  credit numeric,
  debit numeric,
  balance numeric,
  station_fee numeric,
  fee_missing boolean,
  category_name text,
  note text,
  account_name text
)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  with e as (
    select x.*,
           sum(x.credit - x.debit) over (
             order by x.occurred_at, x.entry_type, coalesce(x.transaction_id, x.order_id)
             rows between unbounded preceding and current row) as running,
           row_number() over (order by x.occurred_at, x.entry_type, coalesce(x.transaction_id, x.order_id)) as seq
      from public.treasury_agent_entries(p_country_id) x
     where x.party_id = p_party_id
  ), opening as (
    select coalesce(sum(e.credit - e.debit), 0) as amount from e where p_from is not null and e.occurred_on < p_from
  )
  select r.occurred_at, r.occurred_on, r.entry_type, r.description, r.order_id, r.order_code, r.product_name,
         r.transaction_id, r.credit, r.debit, r.balance, r.station_fee, r.fee_missing, r.category_name, r.note, r.account_name
    from (
      select (p_from::timestamp at time zone 'Africa/Nouakchott') as occurred_at, p_from as occurred_on,
             'opening'::text as entry_type, 'رصيد سابق'::text as description,
             null::uuid as order_id, null::text as order_code, null::text as product_name, null::uuid as transaction_id,
             null::numeric as credit, null::numeric as debit, o.amount::numeric(14,2) as balance,
             0::numeric as station_fee, false as fee_missing, null::text as category_name, null::text as note,
             null::text as account_name, 0::bigint as seq
        from opening o
       where p_from is not null
      union all
      select e.occurred_at, e.occurred_on, e.entry_type, e.description, e.order_id, e.order_code, e.product_name,
             e.transaction_id, e.credit::numeric(14,2), e.debit::numeric(14,2), e.running::numeric(14,2),
             e.station_fee, e.fee_missing, e.category_name, e.note, e.account_name, e.seq
        from e
       where (p_from is null or e.occurred_on >= p_from) and (p_to is null or e.occurred_on <= p_to)
    ) r
   order by r.seq;
$function$;

-- Per agent: total له, total عليه, balance — same rules (treasury_agent_entries).
-- Extra columns for the screens: the part of عليه that is sales cash in his hands,
-- delivered unsettled orders with no fee, interior orders awaiting payment.
create or replace function public.treasury_agent_account_balances(p_country_id uuid)
returns table(
  party_id uuid,
  name text,
  is_active boolean,
  is_default boolean,
  default_fee numeric,
  total_credit numeric,
  total_debit numeric,
  balance numeric,
  cash_held numeric,
  cash_orders integer,
  missing_fee_orders integer,
  interior_awaiting_orders integer,
  interior_awaiting_amount numeric
)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  with agg as (
    select e.party_id,
           sum(e.credit) as credit,
           sum(e.debit) as debit,
           coalesce(sum(e.debit) filter (where e.cash_sale), 0) as cash,
           count(*) filter (where e.cash_sale) as cash_orders,
           count(*) filter (where e.fee_missing) as missing,
           count(*) filter (where e.interior_awaiting) as interior_orders
      from public.treasury_agent_entries(p_country_id) e
     group by e.party_id
  )
  select a.id, a.name, a.is_active, a.is_default_delivery_agent, a.default_delivery_fee,
         coalesce(g.credit, 0)::numeric(14,2), coalesce(g.debit, 0)::numeric(14,2),
         (coalesce(g.credit, 0) - coalesce(g.debit, 0))::numeric(14,2),
         g_cash.cash::numeric(14,2), coalesce(g.cash_orders, 0)::integer, coalesce(g.missing, 0)::integer,
         coalesce(h.interior_awaiting_orders, 0)::integer, coalesce(h.interior_awaiting_amount, 0)::numeric(14,2)
    from public.treasury_parties a
    left join agg g on g.party_id = a.id
    cross join lateral (select coalesce(g.cash, 0) as cash) g_cash
    left join public.treasury_agent_holdings h on h.party_id = a.id and h.country_id = a.country_id
   where a.country_id = p_country_id and a.type = 'delivery_agent'
   order by a.is_active desc, a.name;
$function$;

-- 4. Recording on the agent's account -----------------------------------------------

create table if not exists public.treasury_request_keys (
  request_id uuid primary key,
  transaction_id uuid references public.treasury_transactions(id),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
alter table public.treasury_request_keys enable row level security;
revoke all on public.treasury_request_keys from public, anon, authenticated;
comment on table public.treasury_request_keys is '127: one request key per agent-account entry, so a double tap records once.';

-- p_kind: payout (we pay his dues), advance, charge (expense on him). Each is a real cash movement.
create or replace function public.treasury_agent_record(
  p_country_id uuid, p_party_id uuid, p_kind text, p_account_id uuid, p_amount numeric,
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
begin
  perform public.treasury_require_live(p_country_id);
  if p_request_id is null then
    raise exception 'request id is required' using errcode = '22023';
  end if;
  if p_kind not in ('payout', 'advance', 'charge') then
    raise exception 'unknown agent entry' using errcode = '22023';
  end if;
  if not exists (select 1 from public.treasury_parties
                  where id = p_party_id and country_id = p_country_id and type = 'delivery_agent') then
    raise exception 'not a delivery agent of this country' using errcode = 'check_violation';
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

  perform pg_advisory_xact_lock(hashtextextended('treasury_agent:' || p_party_id::text, 0));
  insert into public.treasury_request_keys (request_id, created_by) values (p_request_id, p_user)
  on conflict (request_id) do nothing;
  if not found then
    select transaction_id into v_existing from public.treasury_request_keys where request_id = p_request_id;
    return v_existing;
  end if;

  v_cat := public.treasury_agent_category(p_country_id, p_kind);
  insert into public.treasury_transactions
    (country_id, account_id, amount, category_id, party_id, occurred_on, note, kind, created_by)
  values (p_country_id, p_account_id,
          -round(p_amount, 2),
          v_cat, p_party_id, p_occurred_on, nullif(trim(coalesce(p_note, '')), ''), 'normal', p_user)
  returning id into v_id;
  update public.treasury_request_keys set transaction_id = v_id where request_id = p_request_id;
  return v_id;
end;
$function$;

-- Fill the fee of a delivered, unsettled order that has none (or only the station fee).
-- p_fee is the agent's part; the station fee already on the order is kept on top.
create or replace function public.treasury_agent_set_fee(p_country_id uuid, p_order_id uuid, p_fee numeric, p_user uuid default null)
returns numeric
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  o record;
  v_cost numeric;
begin
  if p_fee is null or p_fee < 0 then
    raise exception 'fee cannot be negative' using errcode = '22023';
  end if;
  select * into o from public.orders where id = p_order_id and country_id = p_country_id for update;
  if o.id is null or o.deleted_at is not null or o.status <> 'shipped' or o.delivery_agent_id is null then
    raise exception 'order_not_unsettled: not a delivered order' using errcode = 'check_violation';
  end if;
  if exists (select 1 from public.treasury_settlement_orders where order_id = o.id and not voided) then
    raise exception 'order_already_settled' using errcode = 'check_violation';
  end if;
  if not (o.delivery_cost is null or (coalesce(o.station_fee, 0) > 0 and o.delivery_cost = o.station_fee)) then
    raise exception 'fee_already_set' using errcode = 'check_violation';
  end if;
  v_cost := round(p_fee, 2) + coalesce(o.station_fee, 0);
  update public.orders set delivery_cost = v_cost where id = o.id;
  perform public.treasury_audit(p_country_id, 'order.delivery_fee_set', 'orders', o.id,
    jsonb_build_object('delivery_cost', v_cost, 'party_id', o.delivery_agent_id), p_user);
  return v_cost;
end;
$function$;

-- 5. Settlement: sales cash only --------------------------------------------------------

create or replace function public.treasury_settle(p_country_id uuid, p_party_id uuid, p_account_id uuid, p_settled_on date, p_sales jsonb, p_returns jsonb, p_agent_keeps_fees boolean, p_received numeric, p_reason text, p_note text, p_user uuid default null::uuid)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_settlement uuid;
  line record;
  u record;
  v_collected numeric := 0;
  v_fees numeric := 0;
  v_expected numeric;
  v_sales_cat uuid;
  v_fee_cat uuid;
begin
  perform public.treasury_require_live(p_country_id);
  -- 126: fees of collected or returned orders are paid from the agent's account only.
  if coalesce(jsonb_array_length(p_returns), 0) > 0 then
    raise exception 'fees_from_agent_account: pay delivery fees from the agent account' using errcode = 'check_violation';
  end if;
  if not exists (select 1 from public.treasury_parties
                  where id = p_party_id and country_id = p_country_id and type = 'delivery_agent') then
    raise exception 'not a delivery agent of this country' using errcode = 'check_violation';
  end if;
  if not exists (select 1 from public.treasury_accounts
                  where id = p_account_id and country_id = p_country_id and is_active) then
    raise exception 'unknown or archived account' using errcode = 'check_violation';
  end if;
  if p_settled_on is null or p_settled_on > public.treasury_today() then
    raise exception 'date cannot be in the future' using errcode = '22023';
  end if;
  if p_received is null then
    raise exception 'enter the amount received (negative if you paid the agent)' using errcode = '22023';
  end if;
  if coalesce(jsonb_array_length(p_sales), 0) = 0 then
    raise exception 'tick at least one order' using errcode = '22023';
  end if;

  for line in
    select (e ->> 'order_id')::uuid as order_id, (e ->> 'fee')::numeric as fee
      from jsonb_array_elements(coalesce(p_sales, '[]'::jsonb)) as e
  loop
    perform 1 from public.orders where id = line.order_id for update;
    select * into u from public.treasury_unsettled_orders
     where order_id = line.order_id and country_id = p_country_id;
    if u.order_id is null then
      raise exception 'order_not_unsettled: % is already settled or not owed', line.order_id using errcode = 'check_violation';
    end if;
    if u.kind <> 'sale' then
      raise exception 'order % is a %, not a sale', line.order_id, u.kind using errcode = 'check_violation';
    end if;
    if u.delivery_agent_id is distinct from p_party_id then
      raise exception 'order % belongs to another agent', line.order_id using errcode = 'check_violation';
    end if;
    if line.fee is not null then
      if line.fee < 0 then
        raise exception 'fee cannot be negative' using errcode = '22023';
      end if;
      update public.orders set delivery_cost = round(line.fee, 2) where id = line.order_id;
    end if;
  end loop;

  select coalesce(sum(o.total_price), 0), coalesce(sum(coalesce(o.delivery_cost, 0)), 0)
    into v_collected, v_fees
    from (select distinct (e ->> 'order_id')::uuid as order_id from jsonb_array_elements(coalesce(p_sales, '[]'::jsonb)) e) s
    join public.orders o on o.id = s.order_id;

  v_expected := case when coalesce(p_agent_keeps_fees, true) then v_collected - v_fees else v_collected end;
  if p_received - v_expected <> 0 and length(trim(coalesce(p_reason, ''))) = 0 then
    raise exception 'explain the difference between received and expected' using errcode = '22023';
  end if;

  insert into public.treasury_settlements
    (country_id, party_id, account_id, settled_on, collected, fees, agent_kept_fees, expected_net,
     received, difference, reason, note, created_by)
  values (p_country_id, p_party_id, p_account_id, p_settled_on, v_collected, v_fees, coalesce(p_agent_keeps_fees, true),
          v_expected, p_received, p_received - v_expected, nullif(trim(coalesce(p_reason, '')), ''),
          nullif(trim(coalesce(p_note, '')), ''), p_user)
  returning id into v_settlement;

  v_sales_cat := public.treasury_category_id(p_country_id, 'sales');
  v_fee_cat := public.treasury_category_id(p_country_id, 'delivery_fees');

  for line in
    select o.id as order_id, o.total_price, coalesce(o.delivery_cost, 0) as fee
      from (select distinct (e ->> 'order_id')::uuid as order_id from jsonb_array_elements(coalesce(p_sales, '[]'::jsonb)) e) s
      join public.orders o on o.id = s.order_id
  loop
    insert into public.treasury_settlement_orders (settlement_id, order_id, kind, collected, fee)
    values (v_settlement, line.order_id, 'sale', line.total_price, line.fee);

    if line.total_price > 0 then
      insert into public.treasury_transactions
        (country_id, account_id, amount, category_id, party_id, occurred_on, kind,
         order_id, order_role, settlement_id, created_by)
      values (p_country_id, p_account_id, line.total_price, v_sales_cat, p_party_id, p_settled_on, 'settlement',
              line.order_id, 'sale', v_settlement, p_user);
    end if;
    -- Fees he keeps from the cash: one entry per order, counted once on his account («عليه»).
    if coalesce(p_agent_keeps_fees, true) and line.fee > 0 then
      insert into public.treasury_transactions
        (country_id, account_id, amount, category_id, party_id, occurred_on, kind,
         order_id, order_role, settlement_id, created_by)
      values (p_country_id, p_account_id, -line.fee, v_fee_cat, p_party_id, p_settled_on, 'settlement',
              line.order_id, 'delivery_fee', v_settlement, p_user);
    end if;
  end loop;

  if p_received - v_expected <> 0 then
    insert into public.treasury_transactions
      (country_id, account_id, amount, category_id, party_id, occurred_on, note, kind, settlement_id, created_by)
    values (p_country_id, p_account_id, p_received - v_expected,
            public.treasury_category_id(p_country_id, 'settlement_difference'), p_party_id, p_settled_on,
            trim(p_reason), 'adjustment', v_settlement, p_user);
  end if;

  perform public.treasury_audit(p_country_id, 'settlement.created', 'treasury_settlements', v_settlement,
    jsonb_build_object('party_id', p_party_id, 'collected', v_collected, 'fees', v_fees,
                       'expected', v_expected, 'received', p_received), p_user);
  return v_settlement;
end;
$function$;

-- Grants -------------------------------------------------------------------------------

revoke all on function public.orders_agent_delivery_fee() from public, anon, authenticated;
revoke all on function public.treasury_agent_category(uuid, text) from public, anon, authenticated;
revoke all on function public.treasury_agent_entries(uuid) from public, anon, authenticated;
revoke all on function public.treasury_agent_ledger(uuid, uuid, date, date) from public, anon, authenticated;
revoke all on function public.treasury_agent_account_balances(uuid) from public, anon, authenticated;
revoke all on function public.treasury_agent_record(uuid, uuid, text, uuid, numeric, date, text, uuid, uuid) from public, anon, authenticated;
revoke all on function public.treasury_agent_set_fee(uuid, uuid, numeric, uuid) from public, anon, authenticated;
revoke all on function public.treasury_settle(uuid, uuid, uuid, date, jsonb, jsonb, boolean, numeric, text, text, uuid) from public, anon, authenticated;
grant execute on function public.treasury_agent_category(uuid, text) to service_role;
grant execute on function public.treasury_agent_entries(uuid) to service_role;
grant execute on function public.treasury_agent_ledger(uuid, uuid, date, date) to service_role;
grant execute on function public.treasury_agent_account_balances(uuid) to service_role;
grant execute on function public.treasury_agent_record(uuid, uuid, text, uuid, numeric, date, text, uuid, uuid) to service_role;
grant execute on function public.treasury_agent_set_fee(uuid, uuid, numeric, uuid) to service_role;
grant execute on function public.treasury_settle(uuid, uuid, uuid, date, jsonb, jsonb, boolean, numeric, text, text, uuid) to service_role;

-- 7. Backfill: delivered, unsettled orders with an empty (or station-only) fee --------
update public.orders o
   set delivery_cost = ag.default_delivery_fee + coalesce(o.station_fee, 0)
  from public.treasury_parties ag, public.products p, public.treasury_settings s
 where ag.id = o.delivery_agent_id
   and ag.type = 'delivery_agent'
   and ag.default_delivery_fee is not null
   and p.id = o.product_id and p.fulfillment_type = 'owned'
   and s.country_id = o.country_id
   and o.deleted_at is null
   and o.status = 'shipped'
   and (o.shipped_at >= s.go_live_at or exists (select 1 from public.treasury_carried_over_orders co where co.order_id = o.id))
   and (o.delivery_cost is null or (coalesce(o.station_fee, 0) > 0 and o.delivery_cost = o.station_fee))
   and not exists (select 1 from public.treasury_settlement_orders so where so.order_id = o.id and not so.voided);
