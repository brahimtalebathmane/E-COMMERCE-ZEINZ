-- 126: one running account per delivery agent.
--
-- balance = delivery fees he earned (orders.delivery_cost, read live from the orders)
--         − every expense recorded on him (party_id) except ads
--         + what he paid back to the treasury ("سداد من مندوب").
-- Positive: we owe him. Negative: he owes us. The cash he holds from sales
-- he has not handed over (kind = 'sale') is a separate figure.
--
-- 1. orders: the agent's default fee is put on the order when it is delivered
--    (any path: WhatsApp agent, staff, owner), and moves with the agent.
-- 2. treasury_agent_ledger / treasury_agent_accounts / treasury_agent_statement:
--    the one source of the numbers on every screen.
-- 3. categories: «دفع مستحقات مندوب», «سلفة مندوب», «مصروف على المندوب» under
--    «رسوم التوصيل» (counted by orders), and «سداد من مندوب» (income, none).
-- 4. treasury_agent_record: pay / charge / repayment with a request key so a
--    double tap records once. treasury_agent_set_fee: fill a missing fee.
-- 5. treasury_settle: sales cash only; fees are paid from the agent's account.
-- 7. Backfill: empty fees of delivered, unsettled orders get the agent's default.
--    No treasury movement is changed, deleted or created.
--
-- Functions are SECURITY DEFINER, executable by service_role only; the server
-- actions check view_treasury / manage_treasury first (same as 074–120).


-- 3. Categories ------------------------------------------------------------------

alter table public.treasury_categories add column if not exists agent_kind text;
alter table public.treasury_categories drop constraint if exists treasury_categories_agent_kind_check;
alter table public.treasury_categories add constraint treasury_categories_agent_kind_check
  check (agent_kind is null or agent_kind in ('payout', 'advance', 'charge', 'repayment'));
create unique index if not exists treasury_categories_agent_kind
  on public.treasury_categories (country_id, agent_kind) where agent_kind is not null;
comment on column public.treasury_categories.agent_kind is
  '126: delivery-agent account category: payout (we pay his dues), advance, charge (expense on him), repayment (he pays us).';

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

insert into public.treasury_categories (country_id, parent_id, name_ar, direction, counted_in_profit_by, system_key, agent_kind)
select c.country_id, null, 'سداد من مندوب', 'income', 'none', 'agent_repayment', 'repayment'
  from public.treasury_categories c
 where c.system_key = 'delivery_fees'
   and not exists (select 1 from public.treasury_categories x where x.country_id = c.country_id and x.agent_kind = 'repayment');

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
  if new.status is distinct from 'shipped' or new.delivery_agent_id is null then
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

-- 2. Ledger, balances, statement ---------------------------------------------------

-- Every line of every agent's account. Orders: same eligibility as
-- treasury_unsettled_orders (owned product, not deleted, shipped or returned,
-- after go-live or carried over) but settled orders included.
-- Transactions: every live movement on the agent in an expense category except
-- ads, plus his repayments. effect > 0 = for him, < 0 = on him; reversals keep
-- their sign and cancel the original.
create or replace function public.treasury_agent_ledger(p_country_id uuid)
returns table(
  party_id uuid,
  entry_type text,
  entry_on date,
  entry_at timestamptz,
  order_id uuid,
  transaction_id uuid,
  effect numeric,
  part text,
  order_code text,
  order_status text,
  product_name text,
  quantity integer,
  customer_name text,
  station_fee numeric,
  fee_missing boolean,
  settled boolean,
  category_name text,
  agent_kind text,
  tx_kind text,
  note text,
  account_name text,
  settlement_id uuid
)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select o.delivery_agent_id,
         'order'::text,
         (coalesce(o.shipped_at, o.returned_at, o.ordered_at) at time zone 'Africa/Nouakchott')::date,
         coalesce(o.shipped_at, o.returned_at, o.ordered_at),
         o.id,
         null::uuid,
         coalesce(o.delivery_cost, 0),
         'earned'::text,
         coalesce(o.short_code, upper(left(o.id::text, 8))),
         o.status,
         p.name_ar,
         o.quantity,
         o.customer_name,
         coalesce(o.station_fee, 0),
         (o.delivery_cost is null or (coalesce(o.station_fee, 0) > 0 and o.delivery_cost = o.station_fee)),
         exists (select 1 from public.treasury_settlement_orders so where so.order_id = o.id and not so.voided),
         null::text, null::text, null::text, null::text, null::text, null::uuid
    from public.orders o
    join public.products p on p.id = o.product_id
    join public.treasury_settings s on s.country_id = o.country_id
    join public.treasury_parties ag on ag.id = o.delivery_agent_id and ag.type = 'delivery_agent'
    left join public.treasury_carried_over_orders co on co.order_id = o.id
   where o.country_id = p_country_id
     and o.deleted_at is null
     and p.fulfillment_type = 'owned'
     and (o.status = 'shipped' or (o.status = 'internal_return' and o.returned_at is not null))
     and (co.order_id is not null or (o.shipped_at is not null and o.shipped_at >= s.go_live_at))
  union all
  select t.party_id,
         'transaction'::text,
         t.occurred_on,
         t.created_at,
         t.order_id,
         t.id,
         t.amount,
         case when c.agent_kind = 'repayment' then 'repaid' else 'taken' end,
         case when o.id is not null then coalesce(o.short_code, upper(left(o.id::text, 8))) end,
         o.status,
         op.name_ar,
         o.quantity,
         o.customer_name,
         coalesce(o.station_fee, 0),
         false,
         t.settlement_id is not null,
         c.name_ar,
         coalesce(c.agent_kind, case when coalesce(cp.system_key, c.system_key) = 'delivery_fees' then 'fee' end),
         t.kind,
         t.note,
         acc.name,
         t.settlement_id
    from public.treasury_transactions t
    join public.treasury_parties ag on ag.id = t.party_id and ag.type = 'delivery_agent'
    join public.treasury_categories c on c.id = t.category_id
    left join public.treasury_categories cp on cp.id = c.parent_id
    left join public.treasury_accounts acc on acc.id = t.account_id
    left join public.orders o on o.id = t.order_id
    left join public.products op on op.id = o.product_id
   where t.country_id = p_country_id
     and t.deleted_at is null
     and ((c.direction = 'expense' and coalesce(cp.system_key, c.system_key, '') <> 'ads')
          or c.agent_kind = 'repayment');
$function$;

-- One row per delivery agent. balance is always all periods; period_* follow
-- p_from / p_to (Nouakchott dates; null = all periods).
create or replace function public.treasury_agent_accounts(p_country_id uuid, p_from date default null, p_to date default null)
returns table(
  party_id uuid,
  name text,
  is_active boolean,
  is_default boolean,
  default_fee numeric,
  balance numeric,
  earned numeric,
  taken numeric,
  repaid numeric,
  period_earned numeric,
  period_taken numeric,
  period_repaid numeric,
  period_orders integer,
  missing_fee_orders integer,
  cash_held numeric,
  cash_orders integer,
  interior_awaiting_orders integer,
  interior_awaiting_amount numeric
)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  with l as (
    select * from public.treasury_agent_ledger(p_country_id)
  ), agg as (
    select l.party_id,
           coalesce(sum(l.effect) filter (where l.part = 'earned'), 0) as earned,
           coalesce(-sum(l.effect) filter (where l.part = 'taken'), 0) as taken,
           coalesce(sum(l.effect) filter (where l.part = 'repaid'), 0) as repaid,
           coalesce(sum(l.effect) filter (where l.part = 'earned' and (p_from is null or l.entry_on >= p_from) and (p_to is null or l.entry_on <= p_to)), 0) as p_earned,
           coalesce(-sum(l.effect) filter (where l.part = 'taken' and (p_from is null or l.entry_on >= p_from) and (p_to is null or l.entry_on <= p_to)), 0) as p_taken,
           coalesce(sum(l.effect) filter (where l.part = 'repaid' and (p_from is null or l.entry_on >= p_from) and (p_to is null or l.entry_on <= p_to)), 0) as p_repaid,
           count(*) filter (where l.part = 'earned' and (p_from is null or l.entry_on >= p_from) and (p_to is null or l.entry_on <= p_to)) as p_orders,
           count(*) filter (where l.part = 'earned' and l.fee_missing and not l.settled and l.order_status = 'shipped') as missing
      from l
     group by l.party_id
  )
  select a.id, a.name, a.is_active, a.is_default_delivery_agent, a.default_delivery_fee,
         (coalesce(g.earned, 0) - coalesce(g.taken, 0) + coalesce(g.repaid, 0))::numeric(14,2),
         coalesce(g.earned, 0)::numeric(14,2), coalesce(g.taken, 0)::numeric(14,2), coalesce(g.repaid, 0)::numeric(14,2),
         coalesce(g.p_earned, 0)::numeric(14,2), coalesce(g.p_taken, 0)::numeric(14,2), coalesce(g.p_repaid, 0)::numeric(14,2),
         coalesce(g.p_orders, 0)::integer, coalesce(g.missing, 0)::integer,
         coalesce(h.cash_held, 0)::numeric(14,2), coalesce(h.unsettled_orders, 0)::integer,
         coalesce(h.interior_awaiting_orders, 0)::integer, coalesce(h.interior_awaiting_amount, 0)::numeric(14,2)
    from public.treasury_parties a
    left join agg g on g.party_id = a.id
    left join public.treasury_agent_holdings h on h.party_id = a.id and h.country_id = a.country_id
   where a.country_id = p_country_id and a.type = 'delivery_agent'
   order by a.is_active desc, a.name;
$function$;

-- The agent's lines, newest first, with the all-periods balance after each line.
create or replace function public.treasury_agent_statement(
  p_country_id uuid, p_party_id uuid, p_from date default null, p_to date default null, p_limit integer default 300)
returns table(
  entry_type text,
  entry_on date,
  entry_at timestamptz,
  order_id uuid,
  transaction_id uuid,
  effect numeric,
  balance_after numeric,
  part text,
  order_code text,
  order_status text,
  product_name text,
  quantity integer,
  customer_name text,
  station_fee numeric,
  fee_missing boolean,
  settled boolean,
  category_name text,
  agent_kind text,
  tx_kind text,
  note text,
  account_name text,
  settlement_id uuid
)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  with l as (
    select l.*,
           sum(l.effect) over (order by l.entry_on, l.entry_at, coalesce(l.transaction_id, l.order_id)
                               rows between unbounded preceding and current row) as running
      from public.treasury_agent_ledger(p_country_id) l
     where l.party_id = p_party_id
  )
  select l.entry_type, l.entry_on, l.entry_at, l.order_id, l.transaction_id, l.effect, l.running::numeric(14,2),
         l.part, l.order_code, l.order_status, l.product_name, l.quantity, l.customer_name, l.station_fee,
         l.fee_missing, l.settled, l.category_name, l.agent_kind, l.tx_kind, l.note, l.account_name, l.settlement_id
    from l
   where (p_from is null or l.entry_on >= p_from) and (p_to is null or l.entry_on <= p_to)
   order by l.entry_on desc, l.entry_at desc, coalesce(l.transaction_id, l.order_id) desc
   limit greatest(1, least(coalesce(p_limit, 300), 2000));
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
comment on table public.treasury_request_keys is '126: one request key per agent-account entry, so a double tap records once.';

-- p_kind: payout (we pay his dues), advance, charge (expense on him), repayment (he pays us back).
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
  if p_kind not in ('payout', 'advance', 'charge', 'repayment') then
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
          case when p_kind = 'repayment' then round(p_amount, 2) else -round(p_amount, 2) end,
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

-- General expense form: salaries / daily expenses on an agent go to «مصروف على المندوب»,
-- and the agent categories need an agent.
create or replace function public.treasury_add_transaction(p_country_id uuid, p_account_id uuid, p_category_id uuid, p_amount numeric, p_party_id uuid, p_occurred_on date, p_note text, p_receipt_path text, p_user uuid default null::uuid)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  cat record;
  v_amount numeric;
  v_id uuid;
  v_category uuid := p_category_id;
  v_is_agent boolean;
begin
  perform public.treasury_require_live(p_country_id);
  select direction, system_key, agent_kind into cat from public.treasury_categories where id = p_category_id and is_active;
  if cat.direction is null then
    raise exception 'unknown or archived category' using errcode = 'no_data_found';
  end if;
  if cat.system_key in ('transfer', 'opening_balance', 'cash_difference', 'settlement_difference') then
    raise exception 'use the dedicated screen for this category' using errcode = 'check_violation';
  end if;
  v_is_agent := p_party_id is not null and exists (
    select 1 from public.treasury_parties where id = p_party_id and country_id = p_country_id and type = 'delivery_agent');
  if cat.agent_kind is not null and not v_is_agent then
    raise exception 'agent_category_needs_agent' using errcode = 'check_violation';
  end if;
  if v_is_agent and cat.system_key in ('salaries', 'daily_expenses') then
    v_category := public.treasury_agent_category(p_country_id, 'charge');
  end if;
  if p_amount is null or p_amount = 0 then
    raise exception 'amount cannot be 0' using errcode = '22023';
  end if;
  if p_occurred_on is null or p_occurred_on > public.treasury_today() then
    raise exception 'date cannot be in the future' using errcode = '22023';
  end if;
  v_amount := case cat.direction
    when 'income' then abs(p_amount)
    when 'expense' then -abs(p_amount)
    else p_amount
  end;
  insert into public.treasury_transactions
    (country_id, account_id, amount, category_id, party_id, occurred_on, note, receipt_path, kind, created_by)
  values (p_country_id, p_account_id, v_amount, v_category, p_party_id, p_occurred_on,
          nullif(trim(coalesce(p_note, '')), ''), nullif(trim(coalesce(p_receipt_path, '')), ''), 'normal', p_user)
  returning id into v_id;
  return v_id;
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
revoke all on function public.treasury_agent_ledger(uuid) from public, anon, authenticated;
revoke all on function public.treasury_agent_accounts(uuid, date, date) from public, anon, authenticated;
revoke all on function public.treasury_agent_statement(uuid, uuid, date, date, integer) from public, anon, authenticated;
revoke all on function public.treasury_agent_record(uuid, uuid, text, uuid, numeric, date, text, uuid, uuid) from public, anon, authenticated;
revoke all on function public.treasury_agent_set_fee(uuid, uuid, numeric, uuid) from public, anon, authenticated;
revoke all on function public.treasury_add_transaction(uuid, uuid, uuid, numeric, uuid, date, text, text, uuid) from public, anon, authenticated;
revoke all on function public.treasury_settle(uuid, uuid, uuid, date, jsonb, jsonb, boolean, numeric, text, text, uuid) from public, anon, authenticated;
grant execute on function public.treasury_agent_ledger(uuid) to service_role;
grant execute on function public.treasury_agent_accounts(uuid, date, date) to service_role;
grant execute on function public.treasury_agent_statement(uuid, uuid, date, date, integer) to service_role;
grant execute on function public.treasury_agent_record(uuid, uuid, text, uuid, numeric, date, text, uuid, uuid) to service_role;
grant execute on function public.treasury_agent_set_fee(uuid, uuid, numeric, uuid) to service_role;
grant execute on function public.treasury_agent_category(uuid, text) to service_role;
grant execute on function public.treasury_add_transaction(uuid, uuid, uuid, numeric, uuid, date, text, text, uuid) to service_role;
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
