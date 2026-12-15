-- 119 — Interior orders: the agent says where the wallet payment arrived (owner brief, 2026-12-15)
--
-- Interior orders (is_interior) are left at the transport station and the
-- customer pays the store's wallet. Until now «تم التسليم» only shipped the
-- order (payment_state stays 'awaiting_payment') and nobody confirmed it, so
-- those orders sat in treasury_unsettled_orders as if the agent held the cash.
--
-- A. orders: payment_confirmed_by_agent (the agent who said the money arrived),
--    interior_pay_asks / interior_pay_next_ask_at (the bot's re-ask schedule:
--    60 minutes, at most 3 re-asks, then a team alert).
-- B. record_delivery_collection (116): on a shipped interior order still
--    awaiting payment it records the collection on the chosen account
--    (kind 'collection', so the order is no longer cash held by the agent) and
--    sets payment_state = 'paid', payment_account_id, payment_confirmed_at,
--    payment_confirmed_by_agent; the re-ask schedule stops.
-- C. order_confirm_wallet_payment (the team's «تأكيد الدفع»): same, recorded as
--    a 'collection' too (a reversal puts the order back to awaiting_payment
--    through treasury_collection_sync), and the re-ask schedule stops.
-- D. automation_interior_pay_schedule / automation_interior_pay_due_claim: the
--    minute tick claims due re-asks under row locks (skip locked), so
--    overlapping ticks never send twice.
-- E. treasury_unsettled_orders: a shipped order awaiting the wallet payment is
--    kind 'interior_payment' (never 'sale', never 'return_fee');
--    treasury_agent_holdings shows them apart (interior_awaiting_orders /
--    interior_awaiting_amount), never in cash_held. treasury_settle already
--    refuses a line whose kind differs, so they cannot be settled as cash.
--
-- Run through the MCP (execute_sql, one transaction). Re-runnable.

set local lock_timeout = '15s';

-- ---------------------------------------------------------------- A. columns
alter table public.orders
  add column if not exists payment_confirmed_by_agent uuid references public.treasury_parties(id) on delete set null,
  add column if not exists interior_pay_asks integer not null default 0,
  add column if not exists interior_pay_next_ask_at timestamptz;

create index if not exists orders_interior_pay_next_ask_idx
  on public.orders (interior_pay_next_ask_at)
  where interior_pay_next_ask_at is not null;

-- ------------------------------------------------- B. record_delivery_collection
create or replace function public.record_delivery_collection(p_order uuid, p_account uuid, p_agent uuid default null::uuid, p_user uuid default null::uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_o public.orders%rowtype;
  v_settings record;
  v_account text;
  v_agent text;
  v_user text;
  v_code text;
  v_prev text;
  v_tx uuid;
  v_paid_into text;
begin
  -- Who: the agent holding the order, or an active panel user allowed on orders.
  if (p_agent is null) = (p_user is null) then
    return jsonb_build_object('ok', false, 'error', 'actor_required');
  end if;
  if p_user is not null then
    select coalesce(nullif(trim(p.display_name), ''), p.email, 'الإدارة') into v_user
      from public.profiles p
     where p.id = p_user and p.is_active
       and (p.role = 'owner'
            or (p.role = 'staff' and p.permissions @> '["view_orders"]'::jsonb and p.permissions @> '["confirm_orders"]'::jsonb));
    if v_user is null then
      return jsonb_build_object('ok', false, 'error', 'forbidden');
    end if;
  end if;

  -- The row lock makes a double tap wait, then find the collection already there.
  select * into v_o from public.orders where id = p_order and deleted_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'order_not_found');
  end if;
  if p_agent is not null and (v_o.delivery_agent_id is distinct from p_agent or not exists (
       select 1 from public.treasury_parties where id = p_agent and type = 'delivery_agent' and is_active)) then
    return jsonb_build_object('ok', false, 'error', 'not_your_order');
  end if;
  if not exists (select 1 from public.products where id = v_o.product_id and fulfillment_type = 'owned') then
    return jsonb_build_object('ok', false, 'error', 'not_owned_product');
  end if;
  select * into v_settings from public.treasury_settings where country_id = v_o.country_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'treasury_not_live');
  end if;
  select a.name into v_account from public.treasury_accounts a
   where a.id = p_account and a.country_id = v_o.country_id and a.is_active;
  if v_account is null then
    return jsonb_build_object('ok', false, 'error', 'unknown_account');
  end if;

  v_code := coalesce(v_o.short_code, upper(left(v_o.id::text, 6)));
  v_prev := v_o.status;
  if v_o.status not in ('confirmed', 'shipped') then
    return jsonb_build_object('ok', false, 'error', 'bad_status', 'status', v_o.status);
  end if;

  -- The sale is already in the treasury (collection, wallet payment or agent settlement).
  select a.name into v_paid_into
    from public.treasury_transactions t join public.treasury_accounts a on a.id = t.account_id
   where t.order_id = p_order and t.order_role = 'sale' and t.reverses_id is null and t.deleted_at is null
     and not exists (select 1 from public.treasury_transactions r where r.reverses_id = t.id and r.deleted_at is null)
   limit 1;
  if v_paid_into is null and exists (
       select 1 from public.treasury_settlement_orders so where so.order_id = p_order and so.kind = 'sale' and not so.voided) then
    v_paid_into := 'تسوية';
  end if;
  if v_o.status = 'shipped' then
    if v_paid_into is not null then
      return jsonb_build_object('ok', true, 'unchanged', true, 'amount', v_o.total_price, 'account', v_paid_into,
                                'currency', v_o.currency, 'short_code', v_code, 'status', 'shipped');
    end if;
    -- Sold before the treasury opened: that money is inside the opening balances.
    if not exists (select 1 from public.treasury_carried_over_orders where order_id = p_order)
       and (v_o.shipped_at is null or v_o.shipped_at < v_settings.go_live_at) then
      return jsonb_build_object('ok', false, 'error', 'before_treasury');
    end if;
  else
    perform public.change_order_status(p_order, 'confirmed', 'shipped', p_user);
    if p_agent is not null then
      perform public.automation_after_agent_transition(p_order, p_agent, 'shipped', null);
    else
      update public.orders set delivery_state = 'delivered'
       where id = p_order and delivery_state is not null and delivery_state <> 'delivered';
    end if;
    -- The status trigger may have given the order the default agent.
    select * into v_o from public.orders where id = p_order;
  end if;

  if v_paid_into is null and v_o.total_price > 0 then
    select name into v_agent from public.treasury_parties where id = v_o.delivery_agent_id;
    insert into public.treasury_transactions
      (country_id, account_id, amount, category_id, party_id, occurred_on, note, kind, order_id, order_role, created_by)
    values (v_o.country_id, p_account, v_o.total_price, public.treasury_category_id(v_o.country_id, 'sales'),
            v_o.delivery_agent_id, public.treasury_today(),
            case when v_o.payment_state = 'awaiting_payment' then 'دفع محفظة — طلب داخل #' else 'تحصيل طلب #' end
              || v_code
              || coalesce(' — المندوب ' || v_agent, '')
              || coalesce(' — سجّله ' || v_user, ''),
            'collection', p_order, 'sale', p_user)
    returning id into v_tx;
    if v_o.payment_state = 'awaiting_payment' then
      update public.orders
         set payment_state = 'paid', payment_account_id = p_account, payment_confirmed_at = now(),
             payment_confirmed_by = p_user, payment_confirmed_by_agent = p_agent,
             interior_pay_next_ask_at = null
       where id = p_order;
    end if;
  end if;

  return jsonb_build_object('ok', true, 'unchanged', false, 'transaction_id', v_tx, 'amount', v_o.total_price,
                            'account', coalesce(v_paid_into, v_account), 'currency', v_o.currency, 'short_code', v_code,
                            'previous_status', v_prev, 'status', 'shipped');
end;
$function$;

-- ------------------------------------------- C. order_confirm_wallet_payment
create or replace function public.order_confirm_wallet_payment(p_order uuid, p_account uuid, p_user uuid default null::uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_o public.orders%rowtype;
  v_cat uuid;
  v_tx uuid;
begin
  select * into v_o from public.orders where id = p_order and deleted_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'order_not_found');
  end if;
  if v_o.payment_state is distinct from 'awaiting_payment' then
    return jsonb_build_object('ok', false, 'error', 'not_awaiting_payment');
  end if;
  if not exists (select 1 from public.treasury_accounts a where a.id = p_account and a.country_id = v_o.country_id and a.is_active) then
    return jsonb_build_object('ok', false, 'error', 'unknown_account');
  end if;
  perform public.treasury_require_live(v_o.country_id);
  v_cat := public.treasury_category_id(v_o.country_id, 'sales');
  -- 119: a 'collection' like the agent's answer: the order leaves the agent's
  -- cash, and a reversal puts it back to awaiting_payment (treasury_collection_sync).
  insert into public.treasury_transactions
    (country_id, account_id, amount, category_id, occurred_on, note, kind, order_id, order_role, created_by)
  values (v_o.country_id, p_account, v_o.total_price, v_cat, public.treasury_today(),
          'دفع محفظة — طلب داخل', case when v_o.total_price > 0 then 'collection' else 'normal' end, p_order, 'sale', p_user)
  returning id into v_tx;
  update public.orders
     set payment_state = 'paid', payment_account_id = p_account, payment_confirmed_at = now(), payment_confirmed_by = p_user,
         payment_confirmed_by_agent = null, interior_pay_next_ask_at = null
   where id = p_order;
  return jsonb_build_object('ok', true, 'transaction_id', v_tx, 'amount', v_o.total_price);
end;
$function$;

-- The wallet payment waits again (a collection reversed or deleted): clear the agent too.
create or replace function public.treasury_collection_sync()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_order uuid;
begin
  if new.kind = 'reversal' then
    -- A reversal of a collection appeared, was deleted or was restored by the owner.
    update public.treasury_transactions c
       set collection_voided_at = case when new.deleted_at is null then now() end
     where c.id = new.reverses_id and c.kind = 'collection'
       and (c.collection_voided_at is null) = (new.deleted_at is null);
    if found and new.deleted_at is null then
      v_order := new.order_id;
    end if;
  elsif new.kind = 'collection' and new.deleted_at is not null then
    v_order := new.order_id;
  end if;

  -- The wallet payment of an interior order was this collection: it waits again.
  if v_order is not null then
    update public.orders
       set payment_state = 'awaiting_payment', payment_account_id = null, payment_confirmed_at = null,
           payment_confirmed_by = null, payment_confirmed_by_agent = null
     where id = v_order and payment_state = 'paid';
  end if;
  return null;
end;
$function$;

-- ---------------------------------------------------- D. re-ask schedule
-- Called by the bot right after it asked the agent (at «تم التسليم» and after «لم يدفع بعد»).
create or replace function public.automation_interior_pay_schedule(p_order uuid, p_minutes integer default 60, p_reset boolean default false)
 returns boolean
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  update public.orders
     set interior_pay_next_ask_at = now() + make_interval(mins => greatest(coalesce(p_minutes, 60), 1)),
         interior_pay_asks = case when p_reset then 0 else interior_pay_asks end
   where id = p_order and deleted_at is null and status = 'shipped' and payment_state = 'awaiting_payment';
  return found;
end;
$function$;

-- The minute tick: due interior orders, claimed once. action 'ask' (asks counted)
-- while fewer than p_max re-asks were sent, then one 'alert' and the schedule stops.
create or replace function public.automation_interior_pay_due_claim(p_limit integer default 20, p_max integer default 3, p_minutes integer default 60)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_out jsonb := '[]'::jsonb;
  r record;
begin
  for r in
    select o.id, o.interior_pay_asks
      from public.orders o
     where o.interior_pay_next_ask_at is not null and o.interior_pay_next_ask_at <= now()
       and o.deleted_at is null
     order by o.interior_pay_next_ask_at
     limit greatest(coalesce(p_limit, 20), 1)
       for update skip locked
  loop
    if not exists (select 1 from public.orders o where o.id = r.id and o.status = 'shipped'
                     and o.payment_state = 'awaiting_payment' and o.delivery_agent_id is not null) then
      update public.orders set interior_pay_next_ask_at = null where id = r.id;
      continue;
    end if;
    if r.interior_pay_asks < coalesce(p_max, 3) then
      update public.orders
         set interior_pay_asks = interior_pay_asks + 1,
             interior_pay_next_ask_at = now() + make_interval(mins => greatest(coalesce(p_minutes, 60), 1))
       where id = r.id;
      v_out := v_out || jsonb_build_object('id', r.id, 'action', 'ask', 'asks', r.interior_pay_asks + 1);
    else
      update public.orders set interior_pay_next_ask_at = null where id = r.id;
      v_out := v_out || jsonb_build_object('id', r.id, 'action', 'alert', 'asks', r.interior_pay_asks);
    end if;
  end loop;
  return v_out;
end;
$function$;

revoke all on function public.automation_interior_pay_schedule(uuid, integer, boolean) from public, anon, authenticated;
revoke all on function public.automation_interior_pay_due_claim(integer, integer, integer) from public, anon, authenticated;
grant execute on function public.automation_interior_pay_schedule(uuid, integer, boolean) to service_role;
grant execute on function public.automation_interior_pay_due_claim(integer, integer, integer) to service_role;

-- ---------------------------------------------------------- E. treasury views
create or replace view public.treasury_unsettled_orders
with (security_invoker = true) as
 select order_id,
    country_id,
    delivery_agent_id,
        case
            -- 119: the customer pays the wallet, not the agent: never cash the agent owes.
            when status = 'shipped' and payment_state = 'awaiting_payment' and not collected then 'interior_payment'::text
            when status = 'shipped' and payment_state is null and not collected then 'sale'::text
            else 'return_fee'::text
        end as kind,
    total_price,
    delivery_cost,
    quantity,
    customer_name,
    phone,
    ordered_at,
    shipped_at,
    returned_at,
    product_name,
    carried_over,
    collected
   from ( select o.id as order_id,
            o.country_id,
            o.delivery_agent_id,
            o.status,
            o.payment_state,
            o.total_price,
            o.delivery_cost,
            o.quantity,
            o.customer_name,
            o.phone,
            o.ordered_at,
            o.shipped_at,
            o.returned_at,
            p.name_ar as product_name,
            (co.order_id is not null) as carried_over,
            (exists ( select 1
                   from treasury_transactions t
                  where t.order_id = o.id and t.kind = 'collection'::text and t.reverses_id is null
                    and t.deleted_at is null and t.collection_voided_at is null)) as collected
           from orders o
             join products p on p.id = o.product_id
             join treasury_settings s on s.country_id = o.country_id
             left join treasury_carried_over_orders co on co.order_id = o.id
          where o.deleted_at is null and p.fulfillment_type = 'owned'::text
            and (o.status = 'shipped'::text or (o.status = 'internal_return'::text and o.returned_at is not null))
            and (co.order_id is not null or (o.shipped_at is not null and o.shipped_at >= s.go_live_at))
            and not (exists ( select 1 from treasury_settlement_orders so where so.order_id = o.id and not so.voided))) u
  where (not collected) or (delivery_cost is distinct from (0)::numeric);

create or replace view public.treasury_agent_holdings
with (security_invoker = true) as
 select country_id,
    delivery_agent_id as party_id,
    (count(*) filter (where kind = 'sale'::text))::integer as unsettled_orders,
    (coalesce(sum(total_price) filter (where kind = 'sale'::text), (0)::numeric))::numeric(14,2) as cash_held,
    (count(*) filter (where kind = 'return_fee'::text))::integer as returns_awaiting_fee,
    (count(*) filter (where kind = 'interior_payment'::text))::integer as interior_awaiting_orders,
    (coalesce(sum(total_price) filter (where kind = 'interior_payment'::text), (0)::numeric))::numeric(14,2) as interior_awaiting_amount
   from treasury_unsettled_orders u
  group by country_id, delivery_agent_id;
