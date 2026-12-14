-- 116 — Delivery collection in one step + owner-only stocktake / treasury edits (owner brief, 2026-12-14)
--
-- 1. record_delivery_collection(): the ONLY place that turns «تم التسليم» into
--    status + treasury. One transaction: order -> shipped (= delivered), one
--    income row (kind 'collection', category sales, amount = orders.total_price)
--    on the chosen account. Called by wa-bot (agent) and the admin panel (user).
--    One live collection per order: unique partial index.
-- 2. The order leaves "delivered" (return) or is deleted -> its collection is
--    reversed by the orders trigger (append-only: a reversal row, never a delete).
-- 3. A collected order is no longer cash held by the agent: in
--    treasury_unsettled_orders it only carries the delivery fee we owe him.
-- 4. Stocktake, manual stock edits, reversing / voiding treasury entries, cash
--    count and accounts: owner only, checked inside the functions (require_owner).
--    Authenticated users keep no write grant on treasury / inventory objects.
--
-- Safe before the code deploy for orders and the bot. Staff lose the owner-only
-- actions at once. Re-runnable.

-- Run in one transaction. Every lock first: a live order update half-way through
-- deadlocked the first run (it rolled back whole).
lock table public.orders, public.treasury_accounts, public.treasury_transactions, public.treasury_settlements,
  public.treasury_settlement_orders, public.inventory_movements, public.inventory_settings in access exclusive mode;

-- ---------------------------------------------------------------------------
-- 1. Treasury rows of kind 'collection'
-- ---------------------------------------------------------------------------
alter table public.treasury_transactions drop constraint if exists treasury_transactions_kind_check;
alter table public.treasury_transactions add constraint treasury_transactions_kind_check
  check (kind in ('normal', 'opening', 'transfer', 'reversal', 'adjustment', 'settlement', 'collection'));

-- Set (by trigger only) while a live reversal of the collection exists, so the
-- unique index below counts only the collection in force.
alter table public.treasury_transactions add column if not exists collection_voided_at timestamptz;

create unique index if not exists treasury_transactions_one_collection
  on public.treasury_transactions (order_id)
  where kind = 'collection' and reverses_id is null and deleted_at is null and collection_voided_at is null;

-- Append-only stays: the owner's edit functions, and the collection marker alone.
create or replace function public.forbid_update_delete()
 returns trigger
 language plpgsql
 set search_path to 'public'
as $function$
begin
  if tg_op = 'UPDATE' and tg_table_name = 'treasury_transactions' then
    if public.is_owner_edit()
       or (to_jsonb(new) - 'collection_voided_at') = (to_jsonb(old) - 'collection_voided_at') then
      return new;
    end if;
  end if;
  raise exception '% is append-only — record a reversing entry instead', tg_table_name
    using errcode = 'check_violation';
end;
$function$;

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
       set payment_state = 'awaiting_payment', payment_account_id = null, payment_confirmed_at = null, payment_confirmed_by = null
     where id = v_order and payment_state = 'paid';
  end if;
  return null;
end;
$function$;

drop trigger if exists trg_treasury_transactions_collection on public.treasury_transactions;
create trigger trg_treasury_transactions_collection
  after insert or update of deleted_at on public.treasury_transactions
  for each row when (new.kind in ('reversal', 'collection'))
  execute function public.treasury_collection_sync();

-- ---------------------------------------------------------------------------
-- 2. «تم التسليم» with a payment method
-- ---------------------------------------------------------------------------
-- The payment methods offered for an order = the active treasury accounts of its country.
create or replace function public.delivery_payment_accounts(p_order uuid)
 returns table (id uuid, name text)
 language sql
 stable
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
  select a.id, a.name
    from public.orders o
    join public.treasury_accounts a on a.country_id = o.country_id and a.is_active
   where o.id = p_order and o.deleted_at is null
   order by a.created_at, a.name;
$function$;

create or replace function public.record_delivery_collection(
  p_order uuid, p_account uuid, p_agent uuid default null, p_user uuid default null)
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
            'تحصيل طلب #' || v_code
              || coalesce(' — المندوب ' || v_agent, '')
              || coalesce(' — سجّله ' || v_user, ''),
            'collection', p_order, 'sale', p_user)
    returning id into v_tx;
    if v_o.payment_state = 'awaiting_payment' then
      update public.orders
         set payment_state = 'paid', payment_account_id = p_account, payment_confirmed_at = now(), payment_confirmed_by = p_user
       where id = p_order;
    end if;
  end if;

  return jsonb_build_object('ok', true, 'unchanged', false, 'transaction_id', v_tx, 'amount', v_o.total_price,
                            'account', coalesce(v_paid_into, v_account), 'currency', v_o.currency, 'short_code', v_code,
                            'previous_status', v_prev, 'status', 'shipped');
end;
$function$;

revoke all on function public.delivery_payment_accounts(uuid) from public, anon, authenticated;
revoke all on function public.record_delivery_collection(uuid, uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.treasury_collection_sync() from public, anon, authenticated;
grant execute on function public.delivery_payment_accounts(uuid) to service_role;
grant execute on function public.record_delivery_collection(uuid, uuid, uuid, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- 3. Leaving "delivered" takes the money out again
-- ---------------------------------------------------------------------------
-- As before for a return (every live sale row). New: any other way out of
-- 'shipped', or deleting the order, reverses its collection.
create or replace function public.orders_reverse_settled_sale()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  sale record;
  v_return boolean := new.status = 'internal_return' and old.status = 'shipped';
begin
  if v_return
     or (old.status = 'shipped' and new.status is distinct from 'shipped')
     or (old.deleted_at is null and new.deleted_at is not null) then
    for sale in
      select t.*
        from public.treasury_transactions t
       where t.order_id = new.id
         and t.order_role = 'sale'
         and (v_return or t.kind = 'collection')
         and t.reverses_id is null
         and t.deleted_at is null
         and not exists (select 1 from public.treasury_transactions r where r.reverses_id = t.id and r.deleted_at is null)
    loop
      insert into public.treasury_transactions
        (country_id, account_id, amount, category_id, party_id, occurred_on, note, kind,
         order_id, order_role, settlement_id, reverses_id)
      values (sale.country_id, sale.account_id, -sale.amount, sale.category_id, sale.party_id,
              (now() at time zone 'Africa/Nouakchott')::date,
              case when sale.kind <> 'collection' then 'مرتجع بعد التسوية'
                   when v_return then 'إلغاء تحصيل — الطلب مرتجع'
                   else 'إلغاء تحصيل — الطلب لم يعد مُسلَّماً' end,
              'reversal', sale.order_id, sale.order_role, sale.settlement_id, sale.id);
    end loop;
  end if;
  return null;
end;
$function$;

drop trigger if exists trg_orders_reverse_settled_sale on public.orders;
create trigger trg_orders_reverse_settled_sale
  after update of status, deleted_at on public.orders
  for each row execute function public.orders_reverse_settled_sale();

-- A collected order: the agent holds no cash for it, only his fee is open.
create or replace view public.treasury_unsettled_orders
with (security_invoker = true) as
select u.order_id, u.country_id, u.delivery_agent_id,
       case when u.status = 'shipped' and u.payment_state is null and not u.collected then 'sale' else 'return_fee' end as kind,
       u.total_price, u.delivery_cost, u.quantity, u.customer_name, u.phone, u.ordered_at, u.shipped_at, u.returned_at,
       u.product_name, u.carried_over, u.collected
  from (
    select o.id as order_id, o.country_id, o.delivery_agent_id, o.status, o.payment_state, o.total_price, o.delivery_cost,
           o.quantity, o.customer_name, o.phone, o.ordered_at, o.shipped_at, o.returned_at,
           p.name_ar as product_name,
           co.order_id is not null as carried_over,
           exists (select 1 from public.treasury_transactions t
                    where t.order_id = o.id and t.kind = 'collection' and t.reverses_id is null
                      and t.deleted_at is null and t.collection_voided_at is null) as collected
      from public.orders o
      join public.products p on p.id = o.product_id
      join public.treasury_settings s on s.country_id = o.country_id
      left join public.treasury_carried_over_orders co on co.order_id = o.id
     where o.deleted_at is null and p.fulfillment_type = 'owned'
       and (o.status = 'shipped' or (o.status = 'internal_return' and o.returned_at is not null))
       and (co.order_id is not null or (o.shipped_at is not null and o.shipped_at >= s.go_live_at))
       and not exists (select 1 from public.treasury_settlement_orders so where so.order_id = o.id and not so.voided)
  ) u
 where not u.collected or u.delivery_cost is distinct from 0;

-- A price changed after the collection: the admin sees «تعدّل فرق الخزينة يدوياً», like a settled order.
create or replace function public.order_set_price(p_order uuid, p_new_total numeric, p_user uuid DEFAULT NULL::uuid, p_agent uuid DEFAULT NULL::uuid, p_source text DEFAULT 'admin'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_o public.orders%rowtype;
  v_new numeric := round(p_new_total, 2);
  v_addons numeric;
  v_unit numeric;
  v_settled boolean;
begin
  if p_new_total is null or p_new_total <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_amount');
  end if;
  if p_source not in ('admin', 'agent', 'bot') then
    return jsonb_build_object('ok', false, 'error', 'invalid_source');
  end if;
  select * into v_o from public.orders where id = p_order and deleted_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'order_not_found');
  end if;
  if v_o.total_price = v_new then
    return jsonb_build_object('ok', true, 'unchanged', true, 'old_total', v_o.total_price, 'new_total', v_new);
  end if;

  select coalesce(sum((i ->> 'unit_price')::numeric * coalesce((i ->> 'quantity')::numeric, 1)), 0)
    into v_addons from jsonb_array_elements(coalesce(v_o.upsell_items, '[]'::jsonb)) i;
  v_unit := round(greatest(v_new - coalesce(v_o.station_fee, 0) - v_addons, 0) / greatest(v_o.quantity, 1), 2);
  v_settled := exists (select 1 from public.treasury_settlement_orders so where so.order_id = p_order and not so.voided)
            or coalesce(v_o.payment_state = 'paid', false)
            or exists (select 1 from public.treasury_transactions t where t.order_id = p_order and t.kind = 'collection'
                         and t.reverses_id is null and t.deleted_at is null and t.collection_voided_at is null);

  update public.orders set total_price = v_new, unit_price = v_unit where id = p_order;

  insert into public.order_price_changes
    (order_id, old_total, new_total, old_unit_price, new_unit_price, changed_by, changed_by_agent_id, source,
     purchase_already_sent, settled_before)
  values (p_order, v_o.total_price, v_new, v_o.unit_price, v_unit, p_user, p_agent, p_source,
          coalesce(v_o.meta_purchase_sent, false), v_settled);

  if coalesce(v_o.meta_purchase_sent, false) then
    insert into public.meta_event_log (event_type, order_id, product_id, event_id, state, reason, detail)
    values ('purchase', p_order, v_o.product_id, coalesce(v_o.meta_event_id, 'price-change-' || p_order::text), 'skipped',
            'price_changed_after_purchase',
            jsonb_build_object('old_total', v_o.total_price, 'new_total', v_new, 'difference', v_new - v_o.total_price)::text);
  end if;

  return jsonb_build_object('ok', true, 'unchanged', false, 'old_total', v_o.total_price, 'new_total', v_new,
    'unit_price', v_unit, 'purchase_already_sent', coalesce(v_o.meta_purchase_sent, false), 'settled', v_settled,
    'delivery_agent_id', v_o.delivery_agent_id, 'status', v_o.status, 'currency', v_o.currency);
end;
$function$;

-- ---------------------------------------------------------------------------
-- 4. Owner only: stocktake, manual stock, editing / reversing treasury entries, accounts
-- ---------------------------------------------------------------------------
-- owner_* functions (edit / delete / set stock) already refuse everyone else.
create or replace function public.require_owner(p_user uuid)
 returns void
 language plpgsql
 stable
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  if p_user is null or not exists (
       select 1 from public.profiles where id = p_user and role = 'owner' and is_active) then
    raise exception 'owner_only: only the owner can do this' using errcode = '42501';
  end if;
end;
$function$;
revoke all on function public.require_owner(uuid) from public, anon, authenticated;
grant execute on function public.require_owner(uuid) to service_role;

create or replace function public.inventory_go_live(p_country_id uuid, p_counts jsonb, p_user uuid DEFAULT NULL::uuid)
 RETURNS timestamp with time zone
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_at timestamptz := now();
  line record;
begin
  perform public.require_owner(p_user);
  if not public.is_local_operations_country(p_country_id) then
    raise exception 'inventory exists only for the local-operations market' using errcode = 'check_violation';
  end if;
  if exists (select 1 from public.inventory_settings where country_id = p_country_id) then
    raise exception 'inventory_already_live' using errcode = 'unique_violation';
  end if;

  insert into public.inventory_settings (country_id, go_live_at, set_by)
  values (p_country_id, v_at, p_user);

  for line in
    select (e ->> 'product_id')::uuid as product_id,
           (e ->> 'quantity')::integer as quantity
      from jsonb_array_elements(coalesce(p_counts, '[]'::jsonb)) as e
  loop
    if line.quantity is null or line.quantity < 0 then
      raise exception 'invalid opening quantity for product %', line.product_id using errcode = '22023';
    end if;
    if line.quantity > 0 then
      insert into public.inventory_movements
        (country_id, product_id, quantity, type, unit_cost, reason, created_by, created_at)
      select p_country_id, line.product_id, line.quantity, 'opening', p.cost_price, 'opening count', p_user, v_at
        from public.products p
       where p.id = line.product_id;
      if not found then
        raise exception 'unknown product %', line.product_id using errcode = 'foreign_key_violation';
      end if;
    end if;
  end loop;

  return v_at;
end;
$function$;

create or replace function public.record_inventory_adjustment(p_country_id uuid, p_product_id uuid, p_quantity integer, p_type text, p_reason text, p_user uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_id uuid;
begin
  perform public.require_owner(p_user);
  if not exists (select 1 from public.inventory_settings where country_id = p_country_id) then
    raise exception 'inventory_not_live: enter the opening count first' using errcode = 'check_violation';
  end if;
  if p_type not in ('adjustment', 'damage') then
    raise exception 'adjustment type must be adjustment or damage' using errcode = '22023';
  end if;
  if p_quantity is null or p_quantity = 0 then
    raise exception 'adjustment quantity cannot be 0' using errcode = '22023';
  end if;
  if p_type = 'damage' and p_quantity > 0 then
    raise exception 'damage removes stock: quantity must be negative' using errcode = '22023';
  end if;
  if length(trim(coalesce(p_reason, ''))) = 0 then
    raise exception 'a reason is required' using errcode = '22023';
  end if;

  insert into public.inventory_movements
    (country_id, product_id, quantity, type, unit_cost, reason, created_by)
  select p_country_id, p_product_id, p_quantity, p_type, p.cost_price, trim(p_reason), p_user
    from public.products p
   where p.id = p_product_id
  returning id into v_id;

  if v_id is null then
    raise exception 'unknown product %', p_product_id using errcode = 'foreign_key_violation';
  end if;
  return v_id;
end;
$function$;

create or replace function public.treasury_go_live(p_country_id uuid, p_go_live_on date, p_accounts jsonb, p_default_agent_name text, p_default_agent_phone text, p_carried_over jsonb, p_user uuid DEFAULT NULL::uuid)
 RETURNS timestamp with time zone
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_at timestamptz := now();
  acc record;
  v_account uuid;
  v_agent uuid;
  v_order uuid;
  v_opening_cat uuid;
begin
  perform public.require_owner(p_user);
  if not public.is_local_operations_country(p_country_id) then
    raise exception 'treasury exists only for the local-operations market' using errcode = 'check_violation';
  end if;
  if exists (select 1 from public.treasury_settings where country_id = p_country_id) then
    raise exception 'treasury_already_live' using errcode = 'unique_violation';
  end if;
  if p_go_live_on is null or p_go_live_on > public.treasury_today() then
    raise exception 'go-live date must be today or earlier' using errcode = '22023';
  end if;
  if p_accounts is null or jsonb_array_length(p_accounts) = 0 then
    raise exception 'create at least one account' using errcode = '22023';
  end if;
  if length(trim(coalesce(p_default_agent_name, ''))) = 0 then
    raise exception 'name the default delivery agent' using errcode = '22023';
  end if;

  insert into public.treasury_settings (country_id, go_live_on, go_live_at, set_by)
  values (p_country_id, p_go_live_on, v_at, p_user);

  v_opening_cat := public.treasury_category_id(p_country_id, 'opening_balance');
  for acc in
    select trim(e ->> 'name') as name, e ->> 'type' as type, coalesce((e ->> 'opening_balance')::numeric, 0) as opening
      from jsonb_array_elements(p_accounts) as e
  loop
    if acc.opening < 0 then
      raise exception 'opening balance of % cannot be negative', acc.name using errcode = '22023';
    end if;
    insert into public.treasury_accounts (country_id, name, type, created_by)
    values (p_country_id, acc.name, acc.type, p_user)
    returning id into v_account;
    if acc.opening > 0 then
      insert into public.treasury_transactions
        (country_id, account_id, amount, category_id, occurred_on, note, kind, created_by)
      values (p_country_id, v_account, acc.opening, v_opening_cat, p_go_live_on, 'رصيد افتتاحي', 'opening', p_user);
    end if;
  end loop;

  insert into public.treasury_parties (country_id, name, type, phone, is_default_delivery_agent, created_by)
  values (p_country_id, trim(p_default_agent_name), 'delivery_agent', nullif(trim(coalesce(p_default_agent_phone, '')), ''), true, p_user)
  returning id into v_agent;

  for v_order in
    select (e #>> '{}')::uuid from jsonb_array_elements(coalesce(p_carried_over, '[]'::jsonb)) as e
  loop
    if not exists (
      select 1 from public.orders o join public.products p on p.id = o.product_id
       where o.id = v_order and o.country_id = p_country_id and o.status = 'shipped'
         and o.deleted_at is null and p.fulfillment_type = 'owned') then
      raise exception 'order % is not a shipped owned order of this country', v_order using errcode = 'check_violation';
    end if;
    insert into public.treasury_carried_over_orders (order_id, country_id) values (v_order, p_country_id);
    update public.orders set delivery_agent_id = coalesce(delivery_agent_id, v_agent) where id = v_order;
  end loop;

  perform public.treasury_audit(p_country_id, 'treasury.go_live', 'treasury_settings', null,
    jsonb_build_object('go_live_on', p_go_live_on, 'accounts', jsonb_array_length(p_accounts),
                       'carried_over', jsonb_array_length(coalesce(p_carried_over, '[]'::jsonb))), p_user);
  return v_at;
end;
$function$;

create or replace function public.treasury_create_account(p_country_id uuid, p_name text, p_type text, p_opening_balance numeric, p_user uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_id uuid;
begin
  perform public.require_owner(p_user);
  perform public.treasury_require_live(p_country_id);
  if coalesce(p_opening_balance, 0) < 0 then
    raise exception 'opening balance cannot be negative' using errcode = '22023';
  end if;
  insert into public.treasury_accounts (country_id, name, type, created_by)
  values (p_country_id, trim(p_name), p_type, p_user)
  returning id into v_id;
  if coalesce(p_opening_balance, 0) > 0 then
    insert into public.treasury_transactions
      (country_id, account_id, amount, category_id, occurred_on, note, kind, created_by)
    values (p_country_id, v_id, p_opening_balance, public.treasury_category_id(p_country_id, 'opening_balance'),
            public.treasury_today(), 'رصيد افتتاحي', 'opening', p_user);
  end if;
  perform public.treasury_audit(p_country_id, 'account.created', 'treasury_accounts', v_id,
    jsonb_build_object('name', p_name, 'type', p_type, 'opening_balance', p_opening_balance), p_user);
  return v_id;
end;
$function$;

create or replace function public.treasury_update_account(p_account_id uuid, p_name text, p_is_active boolean, p_user uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_country uuid;
begin
  perform public.require_owner(p_user);
  update public.treasury_accounts
     set name = coalesce(nullif(trim(p_name), ''), name),
         is_active = coalesce(p_is_active, is_active)
   where id = p_account_id
  returning country_id into v_country;
  if v_country is null then
    raise exception 'unknown account' using errcode = 'no_data_found';
  end if;
  perform public.treasury_audit(v_country, 'account.updated', 'treasury_accounts', p_account_id,
    jsonb_build_object('name', p_name, 'is_active', p_is_active), p_user);
end;
$function$;

create or replace function public.treasury_cash_count(p_account_id uuid, p_counted numeric, p_reason text, p_user uuid DEFAULT NULL::uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  acc record;
  v_balance numeric;
  v_diff numeric;
begin
  perform public.require_owner(p_user);
  select * into acc from public.treasury_accounts where id = p_account_id for update;
  if acc.id is null then
    raise exception 'unknown account' using errcode = 'no_data_found';
  end if;
  if p_counted is null or p_counted < 0 then
    raise exception 'counted amount must be 0 or more' using errcode = '22023';
  end if;
  select coalesce(sum(amount), 0) into v_balance
    from public.treasury_transactions where account_id = p_account_id and deleted_at is null;
  v_diff := p_counted - v_balance;
  if v_diff <> 0 then
    if length(trim(coalesce(p_reason, ''))) = 0 then
      raise exception 'a reason is required for a difference' using errcode = '22023';
    end if;
    insert into public.treasury_transactions
      (country_id, account_id, amount, category_id, occurred_on, note, kind, created_by)
    values (acc.country_id, p_account_id, v_diff, public.treasury_category_id(acc.country_id, 'cash_difference'),
            public.treasury_today(), trim(p_reason), 'adjustment', p_user);
  end if;
  perform public.treasury_audit(acc.country_id, 'account.cash_count', 'treasury_accounts', p_account_id,
    jsonb_build_object('counted', p_counted, 'balance', v_balance, 'difference', v_diff), p_user);
  return v_diff;
end;
$function$;

create or replace function public.treasury_reverse(p_transaction_id uuid, p_reason text, p_user uuid DEFAULT NULL::uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  orig record;
  leg record;
  v_count integer := 0;
begin
  perform public.require_owner(p_user);
  if length(trim(coalesce(p_reason, ''))) = 0 then
    raise exception 'a reason is required' using errcode = '22023';
  end if;
  select * into orig from public.treasury_transactions where id = p_transaction_id;
  if orig.id is null or orig.deleted_at is not null then
    raise exception 'unknown transaction' using errcode = 'no_data_found';
  end if;
  if orig.kind = 'reversal' then
    raise exception 'a reversal cannot be reversed' using errcode = 'check_violation';
  end if;
  if orig.settlement_id is not null then
    raise exception 'settlement entries are corrected by voiding the settlement' using errcode = 'check_violation';
  end if;
  if orig.stock_purchase_id is not null then
    raise exception 'stock purchase payments cannot be reversed here' using errcode = 'check_violation';
  end if;

  for leg in
    select * from public.treasury_transactions
     where deleted_at is null
       and ((orig.transfer_group_id is not null and transfer_group_id = orig.transfer_group_id)
            or (orig.transfer_group_id is null and id = orig.id))
  loop
    if exists (select 1 from public.treasury_transactions where reverses_id = leg.id and deleted_at is null) then
      raise exception 'already reversed' using errcode = 'unique_violation';
    end if;
    insert into public.treasury_transactions
      (country_id, account_id, amount, category_id, party_id, occurred_on, note, kind,
       order_id, order_role, transfer_group_id, reverses_id, created_by)
    values (leg.country_id, leg.account_id, -leg.amount, leg.category_id, leg.party_id, public.treasury_today(),
            trim(p_reason), 'reversal', leg.order_id, leg.order_role, leg.transfer_group_id, leg.id, p_user);
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$function$;

create or replace function public.treasury_void_settlement(p_settlement_id uuid, p_reason text, p_user uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  s record;
  t record;
begin
  perform public.require_owner(p_user);
  if length(trim(coalesce(p_reason, ''))) = 0 then
    raise exception 'a reason is required' using errcode = '22023';
  end if;
  select * into s from public.treasury_settlements where id = p_settlement_id for update;
  if s.id is null then
    raise exception 'unknown settlement' using errcode = 'no_data_found';
  end if;
  if s.voided_at is not null then
    raise exception 'settlement already voided' using errcode = 'check_violation';
  end if;
  for t in
    select * from public.treasury_transactions tx
     where tx.settlement_id = p_settlement_id and tx.reverses_id is null and tx.deleted_at is null
       and not exists (select 1 from public.treasury_transactions r where r.reverses_id = tx.id and r.deleted_at is null)
  loop
    insert into public.treasury_transactions
      (country_id, account_id, amount, category_id, party_id, occurred_on, note, kind,
       order_id, order_role, settlement_id, reverses_id, created_by)
    values (t.country_id, t.account_id, -t.amount, t.category_id, t.party_id, public.treasury_today(),
            trim(p_reason), 'reversal', t.order_id, t.order_role, t.settlement_id, t.id, p_user);
  end loop;
  update public.treasury_settlement_orders set voided = true where settlement_id = p_settlement_id;
  update public.treasury_settlements
     set voided_at = now(), voided_reason = trim(p_reason), voided_by = p_user
   where id = p_settlement_id;
  perform public.treasury_audit(s.country_id, 'settlement.voided', 'treasury_settlements', p_settlement_id,
    jsonb_build_object('reason', p_reason), p_user);
end;
$function$;

-- Panel users read these objects through RLS (SELECT policies) and change them only
-- through the functions above: no write privilege of any kind, on tables or views.
do $$
declare
  t record;
begin
  for t in
    select c.relname from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v')
       and (c.relname like 'treasury\_%' or c.relname like 'inventory\_%' or c.relname like 'stock\_%')
  loop
    execute format('revoke insert, update, delete, truncate, references, trigger on public.%I from anon, authenticated', t.relname);
  end loop;
end $$;

-- Second lock: even if a write grant or a permissive policy is added later, only the owner passes.
do $$
declare
  t text;
begin
  foreach t in array array['treasury_transactions', 'treasury_accounts', 'treasury_settlements', 'treasury_settlement_orders',
                           'inventory_movements', 'inventory_settings'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I on public.%I', t || '_owner_insert', t);
    execute format('drop policy if exists %I on public.%I', t || '_owner_update', t);
    execute format('drop policy if exists %I on public.%I', t || '_owner_delete', t);
    execute format('create policy %I on public.%I as restrictive for insert to authenticated with check ((select public.is_owner_user()))', t || '_owner_insert', t);
    execute format('create policy %I on public.%I as restrictive for update to authenticated using ((select public.is_owner_user())) with check ((select public.is_owner_user()))', t || '_owner_update', t);
    execute format('create policy %I on public.%I as restrictive for delete to authenticated using ((select public.is_owner_user()))', t || '_owner_delete', t);
  end loop;
end $$;

notify pgrst, 'reload schema';
