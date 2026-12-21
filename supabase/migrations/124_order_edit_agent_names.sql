-- 124_order_edit_agent_names.sql — owner brief 2026-12-21.
--
--   1. order_delivery_agent_names(): id + name of every delivery agent (inactive
--      ones too, for old orders) for any panel user with view_orders. The orders
--      list reads orders with the user's own session, and the embedded
--      treasury_parties row is hidden by its read policy (view_treasury /
--      manage_treasury), so staff without treasury rights saw no agent name.
--      treasury_parties keeps its policy; this function returns no balance or
--      other financial column.
--
--   2. order_admin_edit(p_order, p_user, p_expected_updated_at, p_patch): «تعديل
--      الطلب» — every editable field of an order in one transaction, the order
--      row locked (for update). Only the keys present in p_patch change.
--      Checks p_user like record_delivery_collection (owner, or active staff with
--      view_orders + confirm_orders). Refuses when the order changed since the
--      form was opened (updated_at). Service role only (called by the server).
--        - price: through order_set_price, after the other fields; when the total
--          stays but quantity / add-ons / station fee change, unit_price is
--          recomputed with order_set_price's formula.
--        - product: same country only; unit_cost_price from the new product;
--          stock is corrected by trg_orders_sync_stock (no manual movement).
--        - address: delivery_wilaya / delivery_moughataa / transport_company are
--          written explicitly and delivery_area / delivery_address rebuilt from
--          them (orders_parse_interior_fields never replaces values).
--        - to interior: station_fee is written (100 when empty) so
--          orders_interior_station_cost never adds it a second time.
--        - to Nouakchott: station_fee 0, removed from delivery_cost when it was
--          counted there and delivery_cost was not typed, interior fields emptied.
--        - agent: treasury_assign_agent (refuses a settled order); on a confirmed
--          order also delivery_state 'accepted' + accepted_at, order_delivery_events
--          withdrawn (old) / accepted (new), order_dispatch_offers and agent_sessions
--          as in automation_reoffer_prepare.
--        - treasury: a recorded collection (not settled) is corrected when the
--          price or the agent changes: a reversing entry and a new collection in
--          the same account (the original row is never edited). A settled order
--          keeps its settlement (warning returned).
--        - manual_sale_group_id: customer + address fields go to the whole group,
--          product / quantity / price / costs / agent to this order only.
--        - order_status_history 'order edited' with {field, old, new} per field.
--      Meta Purchase is never re-sent (order_set_price only logs a skipped event).
--
-- Down: supabase/rollbacks/124_order_edit_agent_names.down.sql

-- 1 ---------------------------------------------------------------------------
create or replace function public.order_delivery_agent_names()
returns table (id uuid, name text)
language plpgsql
stable
security definer
set search_path to 'public'
as $$
begin
  if not public.has_panel_permission('view_orders') then
    return;
  end if;
  return query
    select tp.id, tp.name
      from public.treasury_parties tp
     where tp.type = 'delivery_agent'
     order by tp.name;
end;
$$;

revoke all on function public.order_delivery_agent_names() from public, anon;
grant execute on function public.order_delivery_agent_names() to authenticated, service_role;

-- 2 ---------------------------------------------------------------------------
create or replace function public.order_admin_edit(
  p_order uuid,
  p_user uuid,
  p_expected_updated_at timestamptz,
  p_patch jsonb
)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_o public.orders%rowtype;
  v_n public.orders%rowtype;
  v_f public.orders%rowtype;
  v_user text;
  v_prod record;
  v_txt text;
  v_num numeric;
  v_item jsonb;
  v_new_total numeric;
  v_total_changed boolean := false;
  v_agent_changed boolean := false;
  v_was_interior boolean;
  v_settled boolean;
  v_price jsonb;
  v_changes jsonb := '[]'::jsonb;
  v_group_ids uuid[] := '{}';
  v_sib public.orders%rowtype;
  v_sib_changes jsonb;
  v_coll record;
  v_pay record;
  v_code text;
  v_old_agent_name text;
  v_new_agent_name text;
  v_old_product_name text;
  v_new_product_name text;
  v_addons numeric;
  v_collection_corrected boolean := false;
  v_warnings text[] := '{}';
  v_invoice_fields boolean := false;
  f text;
  v_fields text[] := array['customer_name', 'phone', 'product_id', 'quantity', 'upsell_items', 'total_price',
    'delivery_area', 'delivery_address', 'is_interior', 'delivery_wilaya', 'delivery_moughataa', 'transport_company',
    'station_fee', 'delivery_cost', 'delivery_agent_id', 'customer_language', 'note'];
  v_group_fields text[] := array['customer_name', 'phone', 'customer_language', 'delivery_area', 'delivery_address',
    'is_interior', 'delivery_wilaya', 'delivery_moughataa', 'transport_company'];
  v_old_j jsonb;
  v_new_j jsonb;
begin
  -- Who: owner, or active staff with view_orders + confirm_orders (as record_delivery_collection).
  if p_user is null then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;
  select coalesce(nullif(trim(p.display_name), ''), p.email, 'الإدارة') into v_user
    from public.profiles p
   where p.id = p_user and p.is_active
     and (p.role = 'owner'
          or (p.role = 'staff' and p.permissions @> '["view_orders"]'::jsonb and p.permissions @> '["confirm_orders"]'::jsonb));
  if v_user is null then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;
  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then
    return jsonb_build_object('ok', false, 'error', 'invalid_patch');
  end if;

  select * into v_o from public.orders where id = p_order and deleted_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'order_not_found');
  end if;
  if p_expected_updated_at is null or v_o.updated_at is distinct from p_expected_updated_at then
    return jsonb_build_object('ok', false, 'error', 'stale', 'updated_at', v_o.updated_at);
  end if;

  v_n := v_o;
  v_was_interior := coalesce(v_o.is_interior, false)
    or nullif(btrim(v_o.delivery_wilaya), '') is not null
    or nullif(btrim(v_o.transport_company), '') is not null;

  -- Read the patch ---------------------------------------------------------
  if p_patch ? 'customer_name' then
    v_n.customer_name := left(nullif(btrim(p_patch ->> 'customer_name'), ''), 200);
  end if;
  if p_patch ? 'phone' then
    v_n.phone := left(nullif(btrim(p_patch ->> 'phone'), ''), 40);
  end if;
  if p_patch ? 'note' then
    v_n.note := left(nullif(btrim(p_patch ->> 'note'), ''), 2000);
  end if;
  if p_patch ? 'customer_language' then
    v_txt := p_patch ->> 'customer_language';
    if v_txt not in ('ar', 'fr') then
      return jsonb_build_object('ok', false, 'error', 'invalid_language');
    end if;
    v_n.customer_language := v_txt;
  end if;
  if p_patch ? 'product_id' and (p_patch ->> 'product_id')::uuid is distinct from v_o.product_id then
    select id, country_id, cost_price into v_prod from public.products where id = (p_patch ->> 'product_id')::uuid;
    if v_prod.id is null then
      return jsonb_build_object('ok', false, 'error', 'product_not_found');
    end if;
    if v_prod.country_id is distinct from v_o.country_id then
      return jsonb_build_object('ok', false, 'error', 'product_other_country');
    end if;
    v_n.product_id := v_prod.id;
    v_n.unit_cost_price := v_prod.cost_price;
  end if;
  if p_patch ? 'quantity' then
    v_num := (p_patch ->> 'quantity')::numeric;
    if v_num is null or v_num < 1 or v_num > 1000 or v_num <> trunc(v_num) then
      return jsonb_build_object('ok', false, 'error', 'invalid_quantity');
    end if;
    v_n.quantity := v_num::int;
  end if;
  if p_patch ? 'upsell_items' then
    if jsonb_typeof(p_patch -> 'upsell_items') <> 'array' then
      return jsonb_build_object('ok', false, 'error', 'invalid_upsell');
    end if;
    for v_item in select * from jsonb_array_elements(p_patch -> 'upsell_items') loop
      if jsonb_typeof(v_item) <> 'object'
         or coalesce((v_item ->> 'unit_price')::numeric, -1) < 0
         or coalesce((v_item ->> 'quantity')::numeric, 1) < 1 then
        return jsonb_build_object('ok', false, 'error', 'invalid_upsell');
      end if;
    end loop;
    v_n.upsell_items := p_patch -> 'upsell_items';
  end if;
  if p_patch ? 'total_price' then
    v_new_total := round((p_patch ->> 'total_price')::numeric, 2);
    if v_new_total is null or v_new_total <= 0 then
      return jsonb_build_object('ok', false, 'error', 'invalid_amount');
    end if;
    v_total_changed := v_new_total is distinct from v_o.total_price;
  end if;
  if p_patch ? 'station_fee' then
    v_num := (p_patch ->> 'station_fee')::numeric;
    if v_num is not null and v_num < 0 then
      return jsonb_build_object('ok', false, 'error', 'invalid_station_fee');
    end if;
    v_n.station_fee := v_num;
  end if;
  if p_patch ? 'delivery_cost' then
    v_num := (p_patch ->> 'delivery_cost')::numeric;
    if v_num is not null and v_num < 0 then
      return jsonb_build_object('ok', false, 'error', 'invalid_delivery_cost');
    end if;
    v_n.delivery_cost := v_num;
  end if;
  if p_patch ? 'is_interior' then
    v_n.is_interior := (p_patch ->> 'is_interior')::boolean;
  end if;
  if p_patch ? 'delivery_area' then
    v_n.delivery_area := left(nullif(regexp_replace(btrim(p_patch ->> 'delivery_area'), '\s+', ' ', 'g'), ''), 200);
  end if;
  if p_patch ? 'delivery_address' then
    v_n.delivery_address := left(nullif(regexp_replace(btrim(p_patch ->> 'delivery_address'), '\s+', ' ', 'g'), ''), 300);
  end if;
  if p_patch ? 'delivery_wilaya' then
    v_n.delivery_wilaya := left(nullif(btrim(p_patch ->> 'delivery_wilaya'), ''), 80);
  end if;
  if p_patch ? 'delivery_moughataa' then
    v_n.delivery_moughataa := left(nullif(btrim(p_patch ->> 'delivery_moughataa'), ''), 80);
  end if;
  if p_patch ? 'transport_company' then
    v_n.transport_company := left(nullif(btrim(p_patch ->> 'transport_company'), ''), 80);
  end if;
  if p_patch ? 'delivery_agent_id' then
    v_n.delivery_agent_id := nullif(p_patch ->> 'delivery_agent_id', '')::uuid;
    v_agent_changed := v_n.delivery_agent_id is distinct from v_o.delivery_agent_id;
  end if;

  -- Address rules ----------------------------------------------------------
  if coalesce(v_n.is_interior, false) then
    if length(coalesce(v_n.delivery_wilaya, '')) < 2 or length(coalesce(v_n.delivery_moughataa, '')) < 2
       or length(coalesce(v_n.transport_company, '')) < 2 then
      return jsonb_build_object('ok', false, 'error', 'interior_fields_required');
    end if;
    v_n.delivery_area := v_n.delivery_wilaya || ' - ' || v_n.delivery_moughataa;
    v_n.delivery_address := v_n.delivery_wilaya || ' - ' || v_n.delivery_moughataa || ' - شركة النقل: ' || v_n.transport_company;
    if coalesce(v_n.station_fee, 0) = 0 then
      -- Written here so orders_interior_station_cost (fires only on 0) never adds it again.
      v_n.station_fee := 100;
    end if;
    if not v_was_interior then
      if not (p_patch ? 'delivery_cost') then
        -- Same effect as the trigger, once: an empty cost becomes the station fee, a delivered order gets it added.
        if v_n.delivery_cost is null then
          v_n.delivery_cost := v_n.station_fee;
        elsif v_o.status = 'shipped' then
          v_n.delivery_cost := v_n.delivery_cost + v_n.station_fee;
        end if;
      end if;
      if v_n.payment_state is null then
        v_n.payment_state := 'awaiting_payment';
      end if;
    end if;
  else
    if v_was_interior then
      if not (p_patch ? 'delivery_cost') and coalesce(v_o.station_fee, 0) > 0
         and v_n.delivery_cost is not null and v_n.delivery_cost >= v_o.station_fee then
        v_n.delivery_cost := v_n.delivery_cost - v_o.station_fee;
      end if;
      v_n.station_fee := 0;
      v_n.is_interior := false;
      v_n.delivery_wilaya := null;
      v_n.delivery_moughataa := null;
      v_n.transport_company := null;
      if v_n.payment_state = 'awaiting_payment' then
        v_n.payment_state := null;
      end if;
      if v_n.delivery_area is not null and position(' - ' in v_n.delivery_area) > 0 and not (p_patch ? 'delivery_area') then
        v_n.delivery_area := null;
      end if;
      if position('شركة النقل:' in coalesce(v_n.delivery_address, '')) > 0 then
        v_n.delivery_address := v_n.delivery_area;
      end if;
    end if;
    if v_n.delivery_address is null then
      v_n.delivery_address := v_n.delivery_area;
    end if;
  end if;

  -- Agent checks before any write -----------------------------------------
  if v_agent_changed then
    if exists (select 1 from public.treasury_settlement_orders where order_id = p_order and not voided) then
      return jsonb_build_object('ok', false, 'error', 'order_already_settled');
    end if;
    if v_n.delivery_agent_id is not null and not exists (
         select 1 from public.treasury_parties
          where id = v_n.delivery_agent_id and country_id = v_o.country_id and type = 'delivery_agent') then
      return jsonb_build_object('ok', false, 'error', 'bad_agent');
    end if;
  end if;

  -- Nothing to do? ---------------------------------------------------------
  v_old_j := to_jsonb(v_o);
  v_new_j := to_jsonb(v_n);
  if not v_total_changed and not exists (
       select 1 from unnest(v_fields) x(k) where x.k <> 'total_price' and (v_old_j -> x.k) is distinct from (v_new_j -> x.k)) then
    return jsonb_build_object('ok', true, 'unchanged', true, 'updated_at', v_o.updated_at);
  end if;

  -- Write this order (price and agent after) -------------------------------
  select coalesce(sum((i ->> 'unit_price')::numeric * coalesce((i ->> 'quantity')::numeric, 1)), 0)
    into v_addons from jsonb_array_elements(coalesce(v_n.upsell_items, '[]'::jsonb)) i;

  update public.orders
     set customer_name = v_n.customer_name,
         phone = v_n.phone,
         note = v_n.note,
         customer_language = v_n.customer_language,
         product_id = v_n.product_id,
         unit_cost_price = v_n.unit_cost_price,
         quantity = v_n.quantity,
         upsell_items = v_n.upsell_items,
         station_fee = v_n.station_fee,
         delivery_cost = v_n.delivery_cost,
         is_interior = v_n.is_interior,
         delivery_wilaya = v_n.delivery_wilaya,
         delivery_moughataa = v_n.delivery_moughataa,
         transport_company = v_n.transport_company,
         delivery_area = v_n.delivery_area,
         delivery_address = v_n.delivery_address,
         payment_state = v_n.payment_state,
         -- Same formula as order_set_price, for a total that does not change.
         unit_price = case
           when not v_total_changed
                and (v_n.quantity is distinct from v_o.quantity
                     or v_n.upsell_items is distinct from v_o.upsell_items
                     or coalesce(v_n.station_fee, 0) is distinct from coalesce(v_o.station_fee, 0)
                     or v_n.product_id is distinct from v_o.product_id)
             then round(greatest(v_o.total_price - coalesce(v_n.station_fee, 0) - v_addons, 0) / greatest(v_n.quantity, 1), 2)
           else unit_price end
   where id = p_order;

  if v_total_changed then
    v_price := public.order_set_price(p_order, v_new_total, p_user, null, 'admin');
    if coalesce((v_price ->> 'ok')::boolean, false) is not true then
      raise exception 'order_set_price failed: %', v_price ->> 'error';
    end if;
    if coalesce((v_price ->> 'settled')::boolean, false) then
      v_warnings := array_append(v_warnings, 'settled_price');
    end if;
  end if;

  if v_agent_changed then
    perform public.treasury_assign_agent(p_order, v_n.delivery_agent_id, p_user);
    if v_o.status = 'confirmed' then
      if v_o.delivery_agent_id is not null then
        insert into public.order_dispatch_offers (order_id, agent_id, withdrawn_at)
        values (p_order, v_o.delivery_agent_id, now())
        on conflict (order_id, agent_id) do update set withdrawn_at = now();
        update public.agent_sessions set order_id = null, kind = null, failures = 0, updated_at = now()
         where agent_id = v_o.delivery_agent_id and order_id = p_order;
        insert into public.order_delivery_events (order_id, agent_id, action, from_state, to_state, detail)
        values (p_order, v_o.delivery_agent_id, 'withdrawn', v_o.delivery_state,
                case when v_n.delivery_agent_id is null then 'offered' else 'accepted' end,
                jsonb_build_object('by', p_user, 'reason', 'order_edit', 'new_agent_id', v_n.delivery_agent_id));
      end if;
      if v_n.delivery_agent_id is not null then
        update public.orders
           set delivery_state = 'accepted', accepted_at = now(), dispatch_alerted_at = null
         where id = p_order;
        insert into public.order_dispatch_offers (order_id, agent_id, response, responded_at)
        values (p_order, v_n.delivery_agent_id, 'accepted', now())
        on conflict (order_id, agent_id) do update set response = 'accepted', responded_at = now(), withdrawn_at = null;
        insert into public.order_delivery_events (order_id, agent_id, action, from_state, to_state, detail)
        values (p_order, v_n.delivery_agent_id, 'accepted', v_o.delivery_state, 'accepted',
                jsonb_build_object('by', p_user, 'reason', 'order_edit', 'previous_agent_id', v_o.delivery_agent_id));
      else
        update public.orders
           set delivery_state = 'offered', offered_at = now(), accepted_at = null, dispatch_alerted_at = null
         where id = p_order;
        insert into public.order_delivery_events (order_id, agent_id, action, from_state, to_state, detail)
        values (p_order, null, 're_offered', v_o.delivery_state, 'offered',
                jsonb_build_object('by', p_user, 'reason', 'order_edit', 'previous_agent_id', v_o.delivery_agent_id));
      end if;
    end if;
  end if;

  select * into v_f from public.orders where id = p_order;
  v_code := coalesce(v_f.short_code, upper(left(v_f.id::text, 6)));

  -- Treasury: a recorded collection follows the new price / agent ------------
  if v_f.total_price is distinct from v_o.total_price or v_agent_changed then
    v_settled := exists (select 1 from public.treasury_settlement_orders where order_id = p_order and not voided);
    select t.* into v_coll
      from public.treasury_transactions t
     where t.order_id = p_order and t.kind = 'collection' and t.order_role = 'sale'
       and t.reverses_id is null and t.deleted_at is null and t.collection_voided_at is null
       and t.settlement_id is null
     limit 1;
    if v_settled then
      v_warnings := array_append(v_warnings, 'settled_unchanged');
    elsif v_coll.id is not null then
      select payment_state, payment_account_id, payment_confirmed_at, payment_confirmed_by, payment_confirmed_by_agent
        into v_pay from public.orders where id = p_order;
      insert into public.treasury_transactions
        (country_id, account_id, amount, category_id, party_id, occurred_on, note, kind, order_id, order_role, reverses_id, created_by)
      values (v_coll.country_id, v_coll.account_id, -v_coll.amount, v_coll.category_id, v_coll.party_id, public.treasury_today(),
              'تصحيح تحصيل — تعديل الطلب #' || v_code || ' — سجّله ' || v_user,
              'reversal', p_order, 'sale', v_coll.id, p_user);
      select name into v_new_agent_name from public.treasury_parties where id = v_f.delivery_agent_id;
      insert into public.treasury_transactions
        (country_id, account_id, amount, category_id, party_id, occurred_on, note, kind, order_id, order_role, created_by)
      values (v_coll.country_id, v_coll.account_id, v_f.total_price, v_coll.category_id, v_f.delivery_agent_id, public.treasury_today(),
              'تحصيل طلب #' || v_code || ' بعد التعديل'
                || coalesce(' — المندوب ' || v_new_agent_name, '') || ' — سجّله ' || v_user,
              'collection', p_order, 'sale', p_user);
      -- The reversal marks a paid wallet order as awaiting again (treasury_collection_sync): it is still paid.
      if v_pay.payment_state = 'paid' then
        update public.orders
           set payment_state = v_pay.payment_state, payment_account_id = v_pay.payment_account_id,
               payment_confirmed_at = v_pay.payment_confirmed_at, payment_confirmed_by = v_pay.payment_confirmed_by,
               payment_confirmed_by_agent = v_pay.payment_confirmed_by_agent
         where id = p_order;
      end if;
      v_collection_corrected := true;
    end if;
    select * into v_f from public.orders where id = p_order;
  end if;

  -- History (this order) -----------------------------------------------------
  v_old_j := to_jsonb(v_o);
  v_new_j := to_jsonb(v_f);
  select name into v_old_agent_name from public.treasury_parties where id = v_o.delivery_agent_id;
  select name into v_new_agent_name from public.treasury_parties where id = v_f.delivery_agent_id;
  select name_ar into v_old_product_name from public.products where id = v_o.product_id;
  select name_ar into v_new_product_name from public.products where id = v_f.product_id;
  foreach f in array v_fields loop
    if (v_old_j -> f) is distinct from (v_new_j -> f) then
      v_changes := v_changes || jsonb_build_array(jsonb_build_object(
        'field', f,
        'old', case f when 'delivery_agent_id' then to_jsonb(v_old_agent_name)
                      when 'product_id' then to_jsonb(v_old_product_name)
                      else v_old_j -> f end,
        'new', case f when 'delivery_agent_id' then to_jsonb(v_new_agent_name)
                      when 'product_id' then to_jsonb(v_new_product_name)
                      else v_new_j -> f end));
      if f in ('customer_name', 'phone', 'product_id', 'quantity', 'upsell_items', 'total_price',
               'delivery_area', 'delivery_address', 'delivery_wilaya', 'delivery_moughataa', 'transport_company') then
        v_invoice_fields := true;
      end if;
    end if;
  end loop;

  -- Same customer / address on the rest of a manual sale group ---------------
  if v_o.manual_sale_group_id is not null then
    for v_sib in
      select * from public.orders
       where manual_sale_group_id = v_o.manual_sale_group_id and id <> p_order and deleted_at is null
       for update
    loop
      update public.orders
         set customer_name = v_f.customer_name,
             phone = v_f.phone,
             customer_language = v_f.customer_language,
             delivery_area = v_f.delivery_area,
             delivery_address = v_f.delivery_address,
             delivery_wilaya = v_f.delivery_wilaya,
             delivery_moughataa = v_f.delivery_moughataa,
             transport_company = v_f.transport_company,
             is_interior = v_f.is_interior,
             -- Interior → Nouakchott: no station fee, and out of the cost it was counted in.
             station_fee = case when coalesce(v_f.is_interior, false) then station_fee else 0 end,
             delivery_cost = case
               when not coalesce(v_f.is_interior, false) and coalesce(station_fee, 0) > 0 and delivery_cost >= station_fee
                 then delivery_cost - station_fee
               else delivery_cost end,
             payment_state = case
               when coalesce(v_f.is_interior, false) and payment_state is null then 'awaiting_payment'
               when not coalesce(v_f.is_interior, false) and payment_state = 'awaiting_payment' then null
               else payment_state end
       where id = v_sib.id;
      -- (to interior, orders_interior_station_cost sets the sibling's station fee once.)
      update public.orders o
         set unit_price = round(greatest(o.total_price - coalesce(o.station_fee, 0)
               - coalesce((select sum((i ->> 'unit_price')::numeric * coalesce((i ->> 'quantity')::numeric, 1))
                             from jsonb_array_elements(coalesce(o.upsell_items, '[]'::jsonb)) i), 0), 0) / greatest(o.quantity, 1), 2)
       where o.id = v_sib.id and coalesce(o.station_fee, 0) is distinct from coalesce(v_sib.station_fee, 0);

      select coalesce(jsonb_agg(jsonb_build_object('field', x.k, 'old', to_jsonb(v_sib) -> x.k, 'new', to_jsonb(s) -> x.k)), '[]'::jsonb)
        into v_sib_changes
        from public.orders s, unnest(v_group_fields || array['station_fee', 'delivery_cost']) x(k)
       where s.id = v_sib.id and (to_jsonb(v_sib) -> x.k) is distinct from (to_jsonb(s) -> x.k);
      if jsonb_array_length(v_sib_changes) > 0 then
        insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
        values (v_sib.id, v_sib.status, 'order edited', p_user,
                jsonb_build_object('by', v_user, 'changes', v_sib_changes, 'via_group_order', p_order));
        v_group_ids := array_append(v_group_ids, v_sib.id);
      end if;
    end loop;
  end if;

  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  values (p_order, v_o.status, 'order edited', p_user,
          jsonb_build_object('by', v_user, 'changes', v_changes,
                             'group_orders', coalesce(array_length(v_group_ids, 1), 0),
                             'collection_corrected', v_collection_corrected,
                             'warnings', to_jsonb(v_warnings)));

  select * into v_f from public.orders where id = p_order;
  return jsonb_build_object(
    'ok', true, 'unchanged', false,
    'changes', v_changes,
    'status', v_f.status,
    'delivery_state', v_f.delivery_state,
    'agent_changed', v_agent_changed,
    'old_agent_id', v_o.delivery_agent_id,
    'new_agent_id', v_f.delivery_agent_id,
    'old_agent_name', v_old_agent_name,
    'new_agent_name', v_new_agent_name,
    'total_price', v_f.total_price,
    'unit_price', v_f.unit_price,
    'collection_corrected', v_collection_corrected,
    'warnings', to_jsonb(v_warnings),
    'invoice_sent', v_o.invoice_sent_at is not null,
    'invoice_fields_changed', v_invoice_fields,
    'group_order_ids', to_jsonb(v_group_ids),
    'updated_at', v_f.updated_at);
end;
$$;

revoke all on function public.order_admin_edit(uuid, uuid, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.order_admin_edit(uuid, uuid, timestamptz, jsonb) to service_role;
