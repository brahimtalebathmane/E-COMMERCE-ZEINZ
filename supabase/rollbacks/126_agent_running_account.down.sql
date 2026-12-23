-- Rollback of 126_agent_running_account.sql.
-- Restores treasury_settle, treasury_add_transaction (074) and treasury_categories_inherit (073),
-- drops the delivery-fee trigger and the agent-account functions. The four agent categories and
-- treasury_request_keys stay if any transaction uses them (append-only ledger); otherwise they go.
-- Fees filled on orders by the backfill are not cleared.

drop trigger if exists trg_orders_zz_agent_delivery_fee on public.orders;
drop function if exists public.orders_agent_delivery_fee();
drop function if exists public.treasury_agent_statement(uuid, uuid, date, date, integer);
drop function if exists public.treasury_agent_accounts(uuid, date, date);
drop function if exists public.treasury_agent_ledger(uuid);
drop function if exists public.treasury_agent_record(uuid, uuid, text, uuid, numeric, date, text, uuid, uuid);
drop function if exists public.treasury_agent_set_fee(uuid, uuid, numeric, uuid);

create or replace function public.treasury_categories_inherit()
returns trigger
language plpgsql
set search_path = public
as $$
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
  return new;
end;
$$;


create or replace function public.treasury_add_transaction(
  p_country_id uuid,
  p_account_id uuid,
  p_category_id uuid,
  p_amount numeric,
  p_party_id uuid,
  p_occurred_on date,
  p_note text,
  p_receipt_path text,
  p_user uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  cat record;
  v_amount numeric;
  v_id uuid;
begin
  perform public.treasury_require_live(p_country_id);
  select direction, system_key into cat from public.treasury_categories where id = p_category_id and is_active;
  if cat.direction is null then
    raise exception 'unknown or archived category' using errcode = 'no_data_found';
  end if;
  if cat.system_key in ('transfer', 'opening_balance', 'cash_difference', 'settlement_difference') then
    raise exception 'use the dedicated screen for this category' using errcode = 'check_violation';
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
  values (p_country_id, p_account_id, v_amount, p_category_id, p_party_id, p_occurred_on,
          nullif(trim(coalesce(p_note, '')), ''), nullif(trim(coalesce(p_receipt_path, '')), ''), 'normal', p_user)
  returning id into v_id;
  return v_id;
end;
$$;


create or replace function public.treasury_settle(
  p_country_id uuid,
  p_party_id uuid,
  p_account_id uuid,
  p_settled_on date,
  p_sales jsonb,
  p_returns jsonb,
  p_agent_keeps_fees boolean,
  p_received numeric,
  p_reason text,
  p_note text,
  p_user uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_settlement uuid;
  line record;
  u record;
  v_collected numeric := 0;
  v_fees numeric := 0;
  v_expected numeric;
  v_sales_cat uuid;
  v_fee_cat uuid;
  v_fee numeric;
begin
  perform public.treasury_require_live(p_country_id);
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
  if coalesce(jsonb_array_length(p_sales), 0) + coalesce(jsonb_array_length(p_returns), 0) = 0 then
    raise exception 'tick at least one order' using errcode = '22023';
  end if;

  -- Lock every ticked order, validate it is unsettled and the agent's, and
  -- apply any fee typed on the screen.
  for line in
    select (e ->> 'order_id')::uuid as order_id, (e ->> 'fee')::numeric as fee, 'sale'::text as kind
      from jsonb_array_elements(coalesce(p_sales, '[]'::jsonb)) as e
    union all
    select (e ->> 'order_id')::uuid, (e ->> 'fee')::numeric, 'return_fee'
      from jsonb_array_elements(coalesce(p_returns, '[]'::jsonb)) as e
  loop
    perform 1 from public.orders where id = line.order_id for update;
    select * into u from public.treasury_unsettled_orders
     where order_id = line.order_id and country_id = p_country_id;
    if u.order_id is null then
      raise exception 'order_not_unsettled: % is already settled or not owed', line.order_id using errcode = 'check_violation';
    end if;
    if u.kind <> line.kind then
      raise exception 'order % is a %, not a %', line.order_id, u.kind, line.kind using errcode = 'check_violation';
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

  select coalesce(sum(o.total_price) filter (where s.kind = 'sale'), 0),
         coalesce(sum(coalesce(o.delivery_cost, 0)), 0)
    into v_collected, v_fees
    from (
      select (e ->> 'order_id')::uuid as order_id, 'sale'::text as kind from jsonb_array_elements(coalesce(p_sales, '[]'::jsonb)) e
      union all
      select (e ->> 'order_id')::uuid, 'return_fee' from jsonb_array_elements(coalesce(p_returns, '[]'::jsonb)) e
    ) s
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
    select o.id as order_id, s.kind, o.total_price, coalesce(o.delivery_cost, 0) as fee
      from (
        select (e ->> 'order_id')::uuid as order_id, 'sale'::text as kind from jsonb_array_elements(coalesce(p_sales, '[]'::jsonb)) e
        union all
        select (e ->> 'order_id')::uuid, 'return_fee' from jsonb_array_elements(coalesce(p_returns, '[]'::jsonb)) e
      ) s
      join public.orders o on o.id = s.order_id
  loop
    insert into public.treasury_settlement_orders (settlement_id, order_id, kind, collected, fee)
    values (v_settlement, line.order_id, line.kind,
            case when line.kind = 'sale' then line.total_price else 0 end, line.fee);

    if line.kind = 'sale' and line.total_price > 0 then
      insert into public.treasury_transactions
        (country_id, account_id, amount, category_id, party_id, occurred_on, kind,
         order_id, order_role, settlement_id, created_by)
      values (p_country_id, p_account_id, line.total_price, v_sales_cat, p_party_id, p_settled_on, 'settlement',
              line.order_id, 'sale', v_settlement, p_user);
    end if;
    -- The agent's fee leaves the same account only when he kept it from the
    -- cash; otherwise it is paid separately (quick add, Delivery fees).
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
$$;

revoke all on function public.treasury_add_transaction(uuid, uuid, uuid, numeric, uuid, date, text, text, uuid) from public, anon, authenticated;
revoke all on function public.treasury_settle(uuid, uuid, uuid, date, jsonb, jsonb, boolean, numeric, text, text, uuid) from public, anon, authenticated;
grant execute on function public.treasury_add_transaction(uuid, uuid, uuid, numeric, uuid, date, text, text, uuid) to service_role;
grant execute on function public.treasury_settle(uuid, uuid, uuid, date, jsonb, jsonb, boolean, numeric, text, text, uuid) to service_role;
