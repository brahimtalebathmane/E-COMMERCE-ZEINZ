-- Down for 116_delivery_collection_owner_only.sql: the functions, trigger and view
-- production had before it. Refuses while rows of kind 'collection' exist (they are
-- real money: move them to kind 'normal' as the owner first). Write grants to
-- authenticated are NOT given back (nothing used them).
begin;

do $$ begin
  if exists (select 1 from public.treasury_transactions where kind = 'collection') then
    raise exception 'collections exist: rolling back would hide real income';
  end if;
end $$;

drop trigger if exists trg_treasury_transactions_collection on public.treasury_transactions;
drop function if exists public.treasury_collection_sync();
drop function if exists public.record_delivery_collection(uuid, uuid, uuid, uuid);
drop function if exists public.delivery_payment_accounts(uuid);

-- The view loses its last column, so both views are dropped and made again.
drop view if exists public.treasury_agent_holdings;
drop view if exists public.treasury_unsettled_orders;
create view public.treasury_unsettled_orders with (security_invoker = true) as
SELECT o.id AS order_id,
    o.country_id,
    o.delivery_agent_id,
        CASE
            WHEN o.status = 'shipped'::text AND o.payment_state IS NULL THEN 'sale'::text
            ELSE 'return_fee'::text
        END AS kind,
    o.total_price,
    o.delivery_cost,
    o.quantity,
    o.customer_name,
    o.phone,
    o.ordered_at,
    o.shipped_at,
    o.returned_at,
    p.name_ar AS product_name,
    co.order_id IS NOT NULL AS carried_over
   FROM orders o
     JOIN products p ON p.id = o.product_id
     JOIN treasury_settings s ON s.country_id = o.country_id
     LEFT JOIN treasury_carried_over_orders co ON co.order_id = o.id
  WHERE o.deleted_at IS NULL AND p.fulfillment_type = 'owned'::text AND (o.status = 'shipped'::text OR o.status = 'internal_return'::text AND o.returned_at IS NOT NULL) AND (co.order_id IS NOT NULL OR o.shipped_at IS NOT NULL AND o.shipped_at >= s.go_live_at) AND NOT (EXISTS ( SELECT 1
           FROM treasury_settlement_orders so
          WHERE so.order_id = o.id AND NOT so.voided));
create view public.treasury_agent_holdings with (security_invoker = true) as
SELECT country_id,
    delivery_agent_id AS party_id,
    count(*) FILTER (WHERE kind = 'sale'::text)::integer AS unsettled_orders,
    COALESCE(sum(total_price) FILTER (WHERE kind = 'sale'::text), 0::numeric)::numeric(14,2) AS cash_held,
    count(*) FILTER (WHERE kind = 'return_fee'::text)::integer AS returns_awaiting_fee
   FROM treasury_unsettled_orders u
  GROUP BY country_id, delivery_agent_id;
revoke all on public.treasury_unsettled_orders, public.treasury_agent_holdings from anon, authenticated;
grant select on public.treasury_unsettled_orders, public.treasury_agent_holdings to authenticated, service_role;

drop index if exists public.treasury_transactions_one_collection;
drop trigger if exists trg_orders_reverse_settled_sale on public.orders;
create trigger trg_orders_reverse_settled_sale
  after update of status on public.orders
  for each row execute function public.orders_reverse_settled_sale();

CREATE OR REPLACE FUNCTION public.forbid_update_delete()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
begin
  if tg_op = 'UPDATE' and tg_table_name = 'treasury_transactions' and public.is_owner_edit() then
    return new;
  end if;
  raise exception '% is append-only — record a reversing entry instead', tg_table_name
    using errcode = 'check_violation';
end;
$function$;

CREATE OR REPLACE FUNCTION public.orders_reverse_settled_sale()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  sale record;
begin
  if new.status = 'internal_return' and old.status = 'shipped' then
    for sale in
      select t.*
        from public.treasury_transactions t
       where t.order_id = new.id
         and t.order_role = 'sale'
         and t.reverses_id is null
         and t.deleted_at is null
         and not exists (select 1 from public.treasury_transactions r where r.reverses_id = t.id and r.deleted_at is null)
    loop
      insert into public.treasury_transactions
        (country_id, account_id, amount, category_id, party_id, occurred_on, note, kind,
         order_id, order_role, settlement_id, reverses_id)
      values (sale.country_id, sale.account_id, -sale.amount, sale.category_id, sale.party_id,
              (now() at time zone 'Africa/Nouakchott')::date,
              'مرتجع بعد التسوية', 'reversal', sale.order_id, sale.order_role, sale.settlement_id, sale.id);
    end loop;
  end if;
  return null;
end;
$function$;

CREATE OR REPLACE FUNCTION public.order_set_price(p_order uuid, p_new_total numeric, p_user uuid DEFAULT NULL::uuid, p_agent uuid DEFAULT NULL::uuid, p_source text DEFAULT 'admin'::text)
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
            or coalesce(v_o.payment_state = 'paid', false);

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

CREATE OR REPLACE FUNCTION public.inventory_go_live(p_country_id uuid, p_counts jsonb, p_user uuid DEFAULT NULL::uuid)
 RETURNS timestamp with time zone
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_at timestamptz := now();
  line record;
begin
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

CREATE OR REPLACE FUNCTION public.record_inventory_adjustment(p_country_id uuid, p_product_id uuid, p_quantity integer, p_type text, p_reason text, p_user uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_id uuid;
begin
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

CREATE OR REPLACE FUNCTION public.treasury_go_live(p_country_id uuid, p_go_live_on date, p_accounts jsonb, p_default_agent_name text, p_default_agent_phone text, p_carried_over jsonb, p_user uuid DEFAULT NULL::uuid)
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

CREATE OR REPLACE FUNCTION public.treasury_create_account(p_country_id uuid, p_name text, p_type text, p_opening_balance numeric, p_user uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_id uuid;
begin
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

CREATE OR REPLACE FUNCTION public.treasury_update_account(p_account_id uuid, p_name text, p_is_active boolean, p_user uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_country uuid;
begin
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

CREATE OR REPLACE FUNCTION public.treasury_cash_count(p_account_id uuid, p_counted numeric, p_reason text, p_user uuid DEFAULT NULL::uuid)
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

CREATE OR REPLACE FUNCTION public.treasury_reverse(p_transaction_id uuid, p_reason text, p_user uuid DEFAULT NULL::uuid)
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

CREATE OR REPLACE FUNCTION public.treasury_void_settlement(p_settlement_id uuid, p_reason text, p_user uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  s record;
  t record;
begin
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

drop function if exists public.require_owner(uuid);

alter table public.treasury_transactions drop column if exists collection_voided_at;
alter table public.treasury_transactions drop constraint if exists treasury_transactions_kind_check;
alter table public.treasury_transactions add constraint treasury_transactions_kind_check
  check (kind in ('normal', 'opening', 'transfer', 'reversal', 'adjustment', 'settlement'));

do $$
declare t text;
begin
  foreach t in array array['treasury_transactions', 'treasury_accounts', 'treasury_settlements', 'treasury_settlement_orders',
                           'inventory_movements', 'inventory_settings'] loop
    execute format('drop policy if exists %I on public.%I', t || '_owner_insert', t);
    execute format('drop policy if exists %I on public.%I', t || '_owner_update', t);
    execute format('drop policy if exists %I on public.%I', t || '_owner_delete', t);
  end loop;
end $$;

commit;
