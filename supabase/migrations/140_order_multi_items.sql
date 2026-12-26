-- 140: one WhatsApp order carries one or more products (Brahim, 2026-12-25).
--
-- Design (no new order_items table):
--   * the main product stays in orders.product_id / quantity / unit_price /
--     unit_cost_price (the first product of the order);
--   * every other product is an element of orders.upsell_items:
--     {product_id, name_ar, quantity, unit_price, unit_cost, kind, offer_id?}
--     kind 'item' = asked for by the customer, 'upsell' = the add-on offer;
--     unit_cost = products.cost_price when the line was added (snapshot);
--   * order_items_v is the one place to read the lines of an order (now with the
--     real unit_cost of the extra lines and their name); order_lines(order)
--     returns them as JSON for the functions and the app;
--   * a product never appears on two lines (the quantity grows instead);
--   * total_price stays the total of the whole order; station_fee as before.
--
-- Changes:
--   1. order_lines_settings.extra_lines_stock_from = the time this migration ran.
--      Extra lines of an order delivered BEFORE it are never taken out of stock
--      (not now, not on a later edit or return): the stock counts may have
--      corrected them already.
--   2. unit_cost filled on the old extra lines (current products.cost_price),
--      kind filled ('upsell' when an offer is attached, else 'item').
--   3. sync_order_stock: movements for every owned line, grouped by product, at
--      each line's cost; stock_manual / go_live_at / owned as before; the
--      trigger also fires on upsell_items.
--   4. order_add_item(order, product, quantity, unit_price, source, key, user):
--      adds a line or grows its quantity on a pending / confirmed order,
--      service role only, idempotent per request key (order_item_requests).
--   5. wa_upsell_respond stores unit_cost and kind 'upsell';
--      wa_upsell_record_sent never offers a product already in the order.
--   6. order_set_price (now a wrapper of order_set_price_core): with more than
--      one line the new total is shared over the lines by their value, the
--      rounding goes to the main product; one-line orders exactly as before.
--   7. order_admin_edit: add / remove a line, change its quantity and price,
--      the main product can be replaced by the first extra line (its price and
--      cost move with it); the server sets unit_cost (order_clean_items).
--   8. Readers: automation_order_brief / automation_agent_order /
--      automation_agent_open_orders / automation_customer_order /
--      agent_portal_view return 'items'; treasury_order_items gives prices;
--      admin_orders_filtered(_lite) and the marketing audiences find an order
--      by a product on any line; admin_home_summary and
--      automation_daily_report_v2 count the cost of the extra lines;
--      automation_usage_videos_order lists the usage video of every product.
--
-- Applied in production on 2026-12-26 13:57 UTC with apply_migration in three parts:
--   140_order_multi_items (sections 0, 1, 3-7, treasury, videos), 140b_order_multi_items_readers
--   (section 8: the in-place edits), 140c_order_multi_items_backfill (section 2).
--
-- Every function changed here is saved first in migration_function_backups
-- (migration '140'); rollbacks/140_order_multi_items.down.sql restores them.
-- The big functions are edited in place (replace on the production body, each
-- replacement asserted) so the rest of their logic stays byte for byte.

-- 0. Backups of the previous bodies ---------------------------------------
create table if not exists public.migration_function_backups (
  migration text not null,
  signature text not null,
  definition text not null,
  saved_at timestamptz not null default now(),
  primary key (migration, signature)
);
alter table public.migration_function_backups enable row level security;
revoke all on public.migration_function_backups from public, anon, authenticated;

insert into public.migration_function_backups (migration, signature, definition)
select '140', p.oid::regprocedure::text, pg_get_functiondef(p.oid)
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname in ('sync_order_stock', 'wa_upsell_respond', 'wa_upsell_record_sent', 'order_set_price',
                     'order_admin_edit', 'automation_order_brief', 'automation_agent_order',
                     'automation_agent_open_orders', 'automation_customer_order', 'agent_portal_view',
                     'treasury_order_items', 'admin_orders_filtered', 'admin_orders_filtered_lite',
                     'marketing_audience_confirmed', 'marketing_shipped_phones', 'admin_home_summary',
                     'automation_daily_report_v2', 'wa_invoice_context')
on conflict (migration, signature) do nothing;

insert into public.migration_function_backups (migration, signature, definition)
values ('140', 'view public.order_items_v',
        'create or replace view public.order_items_v with (security_invoker = true) as '
          || pg_get_viewdef('public.order_items_v'::regclass, true)),
       ('140', 'trigger trg_orders_sync_stock',
        (select pg_get_triggerdef(t.oid) from pg_trigger t
          where t.tgrelid = 'public.orders'::regclass and t.tgname = 'trg_orders_sync_stock'))
on conflict (migration, signature) do nothing;

-- 1. Start time --------------------------------------------------------------
create table if not exists public.order_lines_settings (
  id boolean primary key default true check (id),
  extra_lines_stock_from timestamptz not null,
  created_at timestamptz not null default now()
);
alter table public.order_lines_settings enable row level security;
revoke all on public.order_lines_settings from public, anon, authenticated;
insert into public.order_lines_settings (id, extra_lines_stock_from) values (true, now())
on conflict (id) do nothing;

-- 3. The lines ----------------------------------------------------------------
create or replace view public.order_items_v with (security_invoker = true) as
select o.id as order_id, 0 as line_no, 'main'::text as kind, o.product_id, o.quantity,
       coalesce(o.unit_price, o.total_price / nullif(o.quantity, 0)::numeric) as unit_price,
       o.unit_cost_price as unit_cost, null::uuid as offer_id, p.name_ar
  from public.orders o
  left join public.products p on p.id = o.product_id
union all
select o.id, u.ord::int, coalesce(nullif(u.item ->> 'kind', ''), 'upsell'),
       nullif(u.item ->> 'product_id', '')::uuid,
       coalesce((u.item ->> 'quantity')::int, 1),
       coalesce((u.item ->> 'unit_price')::numeric, 0),
       coalesce((u.item ->> 'unit_cost')::numeric, p.cost_price),
       nullif(u.item ->> 'offer_id', '')::uuid,
       coalesce(nullif(u.item ->> 'name_ar', ''), p.name_ar)
  from public.orders o
 cross join lateral jsonb_array_elements(
         case when jsonb_typeof(o.upsell_items) = 'array' then o.upsell_items else '[]'::jsonb end)
       with ordinality u(item, ord)
  left join public.products p on p.id = nullif(u.item ->> 'product_id', '')::uuid;
grant select on public.order_items_v to authenticated;
revoke all on public.order_items_v from anon;

create or replace function public.order_lines(p_order uuid)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'line_no', l.line_no, 'kind', l.kind, 'product_id', l.product_id, 'name_ar', l.name_ar,
           'name_fr', case when l.product_id is not null then public.product_name_fr(l.product_id) end,
           'quantity', l.quantity, 'unit_price', l.unit_price, 'unit_cost', l.unit_cost,
           'line_total', round(l.quantity * coalesce(l.unit_price, 0), 2), 'offer_id', l.offer_id)
         order by l.line_no), '[]'::jsonb)
    from public.order_items_v l
   where l.order_id = p_order;
$$;
revoke all on function public.order_lines(uuid) from public, anon, authenticated;
grant execute on function public.order_lines(uuid) to service_role;

-- Cost of the extra lines (their snapshot, else the product's current cost).
create or replace function public.order_extra_cost(p_items jsonb)
returns numeric
language sql
stable
set search_path to 'public', 'pg_temp'
as $$
  select coalesce(sum(coalesce((i ->> 'unit_cost')::numeric, p.cost_price, 0)
                      * coalesce((i ->> 'quantity')::numeric, 1)), 0)
    from jsonb_array_elements(case when jsonb_typeof(p_items) = 'array' then p_items else '[]'::jsonb end) i
    left join public.products p on p.id = nullif(i ->> 'product_id', '')::uuid
   where jsonb_typeof(i) = 'object';
$$;
revoke all on function public.order_extra_cost(jsonb) from public, anon;
grant execute on function public.order_extra_cost(jsonb) to authenticated, service_role;

-- 4. Stock ----------------------------------------------------------------------
create or replace function public.sync_order_stock(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  o record;
  golive timestamptz;
  extra_from timestamptz;
  v_sale boolean := false;
  v_return boolean := false;
  v_damage boolean := false;
  v_extras boolean := false;
begin
  select o2.id, o2.product_id, o2.country_id, o2.status, o2.quantity, o2.deleted_at,
         o2.shipped_at, o2.returned_at, o2.return_disposition, o2.unit_cost_price, o2.stock_manual,
         o2.upsell_items
    into o
    from public.orders o2
   where o2.id = p_order_id
     for update of o2;
  if not found then
    return;
  end if;

  if not public.is_local_operations_country(o.country_id) then
    return;
  end if;
  if o.stock_manual then
    return;
  end if;

  select s.go_live_at into golive from public.inventory_settings s where s.country_id = o.country_id;
  select s.extra_lines_stock_from into extra_from from public.order_lines_settings s where s.id;

  if golive is not null and o.deleted_at is null then
    v_sale := o.status in ('shipped', 'internal_return') and o.shipped_at is not null and o.shipped_at >= golive;
    v_return := o.status = 'internal_return' and o.returned_at is not null and o.returned_at >= golive;
    v_damage := v_return and o.return_disposition = 'damaged';
  end if;
  -- 140: the extra lines count only for an order delivered after this migration.
  v_extras := extra_from is not null and o.shipped_at is not null and o.shipped_at >= extra_from;

  with lines as (
    select o.product_id as product_id, o.quantity as qty, o.unit_cost_price as cost, 0::bigint as ord
    union all
    select nullif(x.i ->> 'product_id', '')::uuid, coalesce((x.i ->> 'quantity')::int, 1),
           (x.i ->> 'unit_cost')::numeric, x.ord
      from jsonb_array_elements(case when jsonb_typeof(o.upsell_items) = 'array' then o.upsell_items else '[]'::jsonb end)
           with ordinality x(i, ord)
     where v_extras and jsonb_typeof(x.i) = 'object' and nullif(x.i ->> 'product_id', '') is not null
  ),
  owned as (
    select l.product_id, sum(l.qty)::int as qty, (array_agg(l.cost order by l.ord))[1] as cost
      from lines l
      join public.products p on p.id = l.product_id and p.fulfillment_type = 'owned'
     where l.qty > 0
     group by l.product_id
  ),
  t as (
    select w.product_id, x.type, x.qty, w.qty as line_qty, w.cost
      from owned w
     cross join lateral (values
             ('sale_out'::text, case when v_sale then -w.qty else 0 end),
             ('return_in'::text, case when v_return then w.qty else 0 end),
             ('damage'::text, case when v_damage then -w.qty else 0 end)) as x(type, qty)
  ),
  e as (
    select m.product_id, m.type, sum(m.quantity)::integer as qty, max(m.unit_cost) as cost
      from public.inventory_movements m
     where m.order_id = o.id and m.deleted_at is null
     group by m.product_id, m.type
  )
  insert into public.inventory_movements
    (country_id, product_id, quantity, type, order_id, unit_cost, reason, is_correction)
  select o.country_id,
         coalesce(t.product_id, e.product_id),
         coalesce(t.qty, 0) - coalesce(e.qty, 0),
         coalesce(t.type, e.type),
         o.id,
         coalesce(t.cost, e.cost, o.unit_cost_price),
         case
           when e.product_id is null then format('order %s', o.status)
           else format('order changed: status=%s qty=%s%s', o.status, coalesce(t.line_qty, 0),
                       case when o.deleted_at is not null then ' (deleted)' else '' end)
         end,
         e.product_id is not null
    from t
    full outer join e on e.product_id = t.product_id and e.type = t.type
   where coalesce(t.qty, 0) - coalesce(e.qty, 0) <> 0;
end;
$function$;

-- create or replace (Postgres 14+): no DROP, so no approval step and no moment without the trigger.
create or replace trigger trg_orders_sync_stock
  after update of status, quantity, deleted_at, return_disposition, product_id, shipped_at, returned_at, upsell_items
  on public.orders
  for each row execute function public.orders_sync_stock();

-- 5. Adding a product to an order -----------------------------------------------
create table if not exists public.order_item_requests (
  request_key text primary key check (length(request_key) between 8 and 200),
  order_id uuid not null references public.orders(id) on delete cascade,
  result jsonb not null,
  created_at timestamptz not null default now()
);
alter table public.order_item_requests enable row level security;
revoke all on public.order_item_requests from public, anon, authenticated;

create or replace function public.order_add_item(
  p_order uuid, p_product uuid, p_quantity integer, p_unit_price numeric,
  p_source text default 'bot', p_request_key text default null, p_user uuid default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_o public.orders%rowtype;
  v_p record;
  v_prev jsonb;
  v_items jsonb;
  v_line jsonb;
  v_idx int;
  v_add numeric;
  v_qty int;
  v_unit numeric;
  v_total numeric;
  v_merged boolean := false;
  v_result jsonb;
begin
  if p_quantity is null or p_quantity < 1 or p_quantity > 1000 then
    return jsonb_build_object('ok', false, 'error', 'invalid_quantity');
  end if;
  if p_unit_price is null or p_unit_price < 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_price');
  end if;
  if p_source is null or p_source not in ('bot', 'admin', 'agent') then
    return jsonb_build_object('ok', false, 'error', 'invalid_source');
  end if;
  if p_request_key is not null then
    select r.result into v_prev from public.order_item_requests r where r.request_key = p_request_key;
    if found then
      return v_prev || jsonb_build_object('duplicate', true);
    end if;
  end if;

  select * into v_o from public.orders where id = p_order for update;
  if not found or v_o.deleted_at is not null then
    return jsonb_build_object('ok', false, 'error', 'order_not_found');
  end if;
  if v_o.status not in ('pending', 'confirmed') then
    return jsonb_build_object('ok', false, 'error', 'order_not_open', 'status', v_o.status);
  end if;
  -- The same key again while we waited for the lock.
  if p_request_key is not null then
    select r.result into v_prev from public.order_item_requests r where r.request_key = p_request_key;
    if found then
      return v_prev || jsonb_build_object('duplicate', true);
    end if;
  end if;

  select p.id, p.name_ar, p.cost_price, p.country_id, p.fulfillment_type, p.deleted_at
    into v_p from public.products p where p.id = p_product;
  if v_p.id is null or v_p.deleted_at is not null then
    return jsonb_build_object('ok', false, 'error', 'product_not_found');
  end if;
  if v_p.country_id is distinct from v_o.country_id then
    return jsonb_build_object('ok', false, 'error', 'product_other_country');
  end if;
  if v_p.fulfillment_type <> 'owned' then
    return jsonb_build_object('ok', false, 'error', 'product_not_owned');
  end if;

  v_add := round(p_unit_price * p_quantity, 2);
  if v_o.product_id = p_product then
    v_merged := true;
    v_qty := v_o.quantity + p_quantity;
    v_unit := round((coalesce(v_o.unit_price, 0) * v_o.quantity + v_add) / v_qty, 2);
    update public.orders
       set quantity = v_qty, unit_price = v_unit, total_price = total_price + v_add
     where id = p_order
     returning total_price into v_total;
  else
    v_items := case when jsonb_typeof(v_o.upsell_items) = 'array' then v_o.upsell_items else '[]'::jsonb end;
    select (x.ord - 1)::int into v_idx
      from jsonb_array_elements(v_items) with ordinality x(i, ord)
     where lower(x.i ->> 'product_id') = p_product::text
     limit 1;
    if v_idx is not null then
      v_merged := true;
      v_line := v_items -> v_idx;
      v_qty := coalesce((v_line ->> 'quantity')::int, 1) + p_quantity;
      v_unit := round((coalesce((v_line ->> 'unit_price')::numeric, 0) * coalesce((v_line ->> 'quantity')::int, 1) + v_add) / v_qty, 2);
      v_items := jsonb_set(v_items, array[v_idx::text], v_line || jsonb_build_object('quantity', v_qty, 'unit_price', v_unit));
    else
      v_qty := p_quantity;
      v_unit := round(p_unit_price, 2);
      v_items := v_items || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
        'product_id', p_product, 'name_ar', v_p.name_ar, 'quantity', p_quantity, 'unit_price', v_unit,
        'unit_cost', v_p.cost_price, 'kind', 'item')));
    end if;
    update public.orders
       set upsell_items = v_items, total_price = total_price + v_add
     where id = p_order
     returning total_price into v_total;
  end if;

  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  values (p_order, v_o.status, 'item added', p_user,
          jsonb_build_object('source', p_source, 'product_id', p_product, 'name_ar', v_p.name_ar,
                             'quantity', p_quantity, 'unit_price', round(p_unit_price, 2), 'merged', v_merged,
                             'old_total', v_o.total_price, 'new_total', v_total));

  v_result := jsonb_build_object(
    'ok', true, 'order_id', p_order, 'short_code', v_o.short_code, 'status', v_o.status,
    'delivery_state', v_o.delivery_state, 'delivery_agent_id', v_o.delivery_agent_id,
    'currency', v_o.currency, 'old_total', v_o.total_price, 'total_price', v_total,
    'added', jsonb_build_object('product_id', p_product, 'name_ar', v_p.name_ar, 'quantity', p_quantity,
                                'unit_price', round(p_unit_price, 2), 'line_quantity', v_qty, 'merged', v_merged),
    'lines', public.order_lines(p_order));
  if p_request_key is not null then
    insert into public.order_item_requests (request_key, order_id, result)
    values (p_request_key, p_order, v_result)
    on conflict (request_key) do nothing;
  end if;
  return v_result;
end;
$function$;
revoke all on function public.order_add_item(uuid, uuid, integer, numeric, text, text, uuid) from public, anon, authenticated;
grant execute on function public.order_add_item(uuid, uuid, integer, numeric, text, text, uuid) to service_role;

-- 6. Add-on offers ---------------------------------------------------------------
create or replace function public.wa_upsell_respond(p_event uuid, p_accept boolean)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_e public.wa_upsell_events%rowtype;
  v_o public.orders%rowtype;
  v_name text;
  v_cost numeric;
  v_total numeric;
  v_qty integer;
begin
  select * into v_e from public.wa_upsell_events where id = p_event for update;
  if not found or v_e.status <> 'sent' then
    return jsonb_build_object('ok', false, 'error', 'no pending offer');
  end if;
  if not p_accept then
    update public.wa_upsell_events set status = 'declined', responded_at = now() where id = p_event;
    return jsonb_build_object('ok', true, 'accepted', false);
  end if;

  select * into v_o from public.orders where id = v_e.order_id for update;
  if not found or v_o.status not in ('pending', 'confirmed') or v_o.deleted_at is not null then
    return jsonb_build_object('ok', false, 'error', 'order is no longer open');
  end if;
  select name_ar, cost_price into v_name, v_cost from public.products where id = v_e.product_id;

  if v_o.product_id = v_e.product_id then
    -- "One more piece": only while the order is still one piece.
    if v_o.quantity <> 1 then
      return jsonb_build_object('ok', false, 'error', 'order quantity is no longer 1');
    end if;
    update public.orders set
      quantity = quantity + 1,
      total_price = total_price + v_e.unit_price,
      note = left(concat_ws(' | ', nullif(btrim(note), ''),
                  'عرض تكميلي مقبول: قطعة إضافية من ' || coalesce(v_name, 'المنتج') || ' = '
                  || trim_scale(v_e.unit_price) || ' أوقية'), 2000)
    where id = v_o.id
    returning total_price, quantity into v_total, v_qty;

    update public.wa_upsell_events set status = 'accepted', added_revenue = v_e.unit_price, responded_at = now()
    where id = p_event;
    return jsonb_build_object('ok', true, 'accepted', true, 'order_id', v_o.id, 'total', v_total,
                              'currency', v_o.currency, 'product_name', v_name, 'unit_price', v_e.unit_price,
                              'quantity', v_qty, 'same_product', true);
  end if;

  if v_o.upsell_items @> jsonb_build_array(jsonb_build_object('product_id', v_e.product_id)) then
    return jsonb_build_object('ok', false, 'error', 'product already in the order');
  end if;

  update public.orders set
    upsell_items = upsell_items || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
      'product_id', v_e.product_id, 'name_ar', v_name, 'quantity', 1,
      'unit_price', v_e.unit_price, 'unit_cost', v_cost, 'kind', 'upsell', 'offer_id', v_e.offer_id))),
    total_price = total_price + v_e.unit_price,
    note = left(concat_ws(' | ', nullif(btrim(note), ''),
                'عرض تكميلي مقبول: ' || coalesce(v_name, 'منتج') || ' × 1 = ' || v_e.unit_price || ' ' || v_o.currency), 2000)
  where id = v_o.id
  returning total_price, quantity into v_total, v_qty;

  update public.wa_upsell_events set status = 'accepted', added_revenue = v_e.unit_price, responded_at = now()
  where id = p_event;
  return jsonb_build_object('ok', true, 'accepted', true, 'order_id', v_o.id, 'total', v_total,
                            'currency', v_o.currency, 'product_name', v_name, 'unit_price', v_e.unit_price,
                            'quantity', v_qty, 'same_product', false);
end;
$function$;

create or replace function public.wa_upsell_record_sent(p_offer uuid, p_order uuid, p_conversation uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_price numeric;
  v_currency text;
  v_id uuid;
begin
  -- 140: never a product already on a line of the order; "one more piece" of the
  -- main product only for a one-line, one-piece order (as before).
  select coalesce(o.special_price, p.discount_price, p.price), p.currency into v_price, v_currency
  from public.wa_upsell_offers o
  join public.products p on p.id = o.offer_product_id
  join public.orders r on r.id = p_order
  where o.id = p_offer and o.is_active and p.bot_enabled and p.deleted_at is null
    and r.status = 'confirmed' and r.deleted_at is null and r.wa_conversation_id = p_conversation
    and coalesce(r.delivery_state, '') not in ('delivered', 'cancelled')
    and (r.product_id <> o.offer_product_id
         or (r.quantity = 1 and coalesce(jsonb_array_length(case when jsonb_typeof(r.upsell_items) = 'array'
                                                               then r.upsell_items end), 0) = 0))
    and not (r.upsell_items @> jsonb_build_array(jsonb_build_object('product_id', o.offer_product_id)));
  if v_price is null or v_price <= 0 then
    return null;
  end if;
  insert into public.wa_upsell_events (offer_id, order_id, conversation_id, product_id, unit_price, currency)
  select p_offer, p_order, p_conversation, o.offer_product_id, v_price, v_currency
  from public.wa_upsell_offers o where o.id = p_offer
  on conflict (order_id) where status in ('sent', 'accepted', 'declined') do nothing
  returning id into v_id;
  if v_id is null then
    return null;
  end if;
  return jsonb_build_object('id', v_id, 'unit_price', v_price, 'currency', v_currency);
end;
$function$;

-- 7. Price of the whole order ----------------------------------------------------
create or replace function public.order_set_price_core(
  p_order uuid, p_new_total numeric, p_user uuid, p_agent uuid, p_source text, p_distribute boolean)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_o public.orders%rowtype;
  v_new numeric := round(p_new_total, 2);
  v_items jsonb;
  v_base numeric;
  v_sum numeric;
  v_addons numeric;
  v_unit numeric;
  v_rest numeric;
  v_idx int;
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

  v_items := case when jsonb_typeof(v_o.upsell_items) = 'array' then v_o.upsell_items else '[]'::jsonb end;
  v_base := greatest(v_new - coalesce(v_o.station_fee, 0), 0);
  if not p_distribute then
    -- The caller set the lines itself (order_admin_edit with explicit lines): the total only.
    v_unit := v_o.unit_price;
  elsif jsonb_array_length(v_items) = 0 then
    v_unit := round(v_base / greatest(v_o.quantity, 1), 2);
  else
    select coalesce(sum(coalesce((i ->> 'unit_price')::numeric, 0) * coalesce((i ->> 'quantity')::numeric, 1)), 0)
      into v_addons from jsonb_array_elements(v_items) i;
    v_sum := coalesce(v_o.unit_price, 0) * greatest(v_o.quantity, 1) + v_addons;
    if v_sum <= 0 then
      select jsonb_agg(case when jsonb_typeof(x.i) = 'object' then x.i || jsonb_build_object('unit_price', 0) else x.i end
                       order by x.ord)
        into v_items from jsonb_array_elements(v_items) with ordinality x(i, ord);
      v_unit := round(v_base / greatest(v_o.quantity, 1), 2);
    else
      -- Each extra line keeps its share of the order's value; the main product takes the rest.
      select jsonb_agg(case when jsonb_typeof(x.i) = 'object'
                            then x.i || jsonb_build_object('unit_price',
                                   round(coalesce((x.i ->> 'unit_price')::numeric, 0) * v_base / v_sum, 2))
                            else x.i end order by x.ord)
        into v_items from jsonb_array_elements(v_items) with ordinality x(i, ord);
      select coalesce(sum(coalesce((i ->> 'unit_price')::numeric, 0) * coalesce((i ->> 'quantity')::numeric, 1)), 0)
        into v_addons from jsonb_array_elements(v_items) i;
      v_unit := round(greatest(v_base - v_addons, 0) / greatest(v_o.quantity, 1), 2);
      -- Rounding left over when the main quantity does not divide it: on a one-piece extra line.
      v_rest := round(v_base - v_addons - v_unit * greatest(v_o.quantity, 1), 2);
      if v_rest <> 0 then
        select (x.ord - 1)::int into v_idx
          from jsonb_array_elements(v_items) with ordinality x(i, ord)
         where coalesce((x.i ->> 'quantity')::int, 1) = 1
           and coalesce((x.i ->> 'unit_price')::numeric, 0) + v_rest >= 0
         order by x.ord limit 1;
        if v_idx is not null then
          v_items := jsonb_set(v_items, array[v_idx::text, 'unit_price'],
                               to_jsonb(round(coalesce((v_items -> v_idx ->> 'unit_price')::numeric, 0) + v_rest, 2)));
        end if;
      end if;
    end if;
  end if;
  v_settled := exists (select 1 from public.treasury_settlement_orders so where so.order_id = p_order and not so.voided)
            or coalesce(v_o.payment_state = 'paid', false)
            or exists (select 1 from public.treasury_transactions t where t.order_id = p_order and t.kind = 'collection'
                         and t.reverses_id is null and t.deleted_at is null and t.collection_voided_at is null);

  update public.orders
     set total_price = v_new,
         unit_price = v_unit,
         upsell_items = case when v_items is distinct from v_o.upsell_items
                                  and jsonb_typeof(v_o.upsell_items) = 'array' then v_items
                             else upsell_items end
   where id = p_order;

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
    'delivery_agent_id', v_o.delivery_agent_id, 'status', v_o.status, 'currency', v_o.currency,
    'lines', public.order_lines(p_order));
end;
$function$;
revoke all on function public.order_set_price_core(uuid, numeric, uuid, uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.order_set_price_core(uuid, numeric, uuid, uuid, text, boolean) to service_role;

create or replace function public.order_set_price(
  p_order uuid, p_new_total numeric, p_user uuid default null::uuid, p_agent uuid default null::uuid,
  p_source text default 'admin'::text)
returns jsonb
language sql
security definer
set search_path to 'public', 'pg_temp'
as $$
  select public.order_set_price_core(p_order, p_new_total, p_user, p_agent, p_source, true);
$$;

-- 8. Admin edit -------------------------------------------------------------------
-- Cleans the extra lines an editor sent: a product of the order's country
-- (owned and live for a new line), no product twice, the cost set here (the
-- old line's snapshot, else the product's cost), the name from the product.
-- A free-text line of an old order stays only as it was.
create or replace function public.order_clean_items(p_new jsonb, p_old jsonb, p_country uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_item jsonb;
  v_old jsonb;
  v_out jsonb := '[]'::jsonb;
  v_seen text[] := '{}';
  v_pid text;
  v_prod record;
  v_qty numeric;
  v_price numeric;
  v_kind text;
  v_olds jsonb := case when jsonb_typeof(p_old) = 'array' then p_old else '[]'::jsonb end;
begin
  if p_new is null or jsonb_typeof(p_new) <> 'array' then
    return jsonb_build_object('ok', false, 'error', 'invalid_upsell');
  end if;
  for v_item in select * from jsonb_array_elements(p_new) loop
    if jsonb_typeof(v_item) <> 'object' then
      return jsonb_build_object('ok', false, 'error', 'invalid_upsell');
    end if;
    v_qty := coalesce((v_item ->> 'quantity')::numeric, 1);
    v_price := coalesce((v_item ->> 'unit_price')::numeric, -1);
    if v_price < 0 or v_qty < 1 or v_qty > 1000 or v_qty <> trunc(v_qty) then
      return jsonb_build_object('ok', false, 'error', 'invalid_upsell');
    end if;
    v_pid := lower(nullif(btrim(coalesce(v_item ->> 'product_id', '')), ''));
    v_old := null;
    if v_pid is null then
      select e.value into v_old from jsonb_array_elements(v_olds) e
       where jsonb_typeof(e.value) = 'object' and nullif(e.value ->> 'product_id', '') is null
         and e.value ->> 'name_ar' is not distinct from v_item ->> 'name_ar'
       limit 1;
      if v_old is null then
        return jsonb_build_object('ok', false, 'error', 'item_not_in_list');
      end if;
      v_out := v_out || jsonb_build_array(v_old || jsonb_build_object('quantity', v_qty::int, 'unit_price', round(v_price, 2)));
      continue;
    end if;
    if v_pid !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('ok', false, 'error', 'product_not_found');
    end if;
    if v_pid = any(v_seen) then
      return jsonb_build_object('ok', false, 'error', 'duplicate_product');
    end if;
    v_seen := v_seen || v_pid;
    select e.value into v_old from jsonb_array_elements(v_olds) e
     where jsonb_typeof(e.value) = 'object' and lower(e.value ->> 'product_id') = v_pid
     limit 1;
    select p.id, p.name_ar, p.cost_price, p.country_id, p.fulfillment_type, p.deleted_at
      into v_prod from public.products p where p.id = v_pid::uuid;
    if v_prod.id is null then
      return jsonb_build_object('ok', false, 'error', 'product_not_found');
    end if;
    if v_prod.country_id is distinct from p_country then
      return jsonb_build_object('ok', false, 'error', 'product_other_country');
    end if;
    if v_old is null and (v_prod.deleted_at is not null or v_prod.fulfillment_type <> 'owned') then
      return jsonb_build_object('ok', false, 'error', 'product_not_available');
    end if;
    v_kind := coalesce(v_old ->> 'kind',
                       case when v_item ->> 'kind' in ('item', 'upsell') then v_item ->> 'kind' end, 'item');
    v_out := v_out || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
      'product_id', v_prod.id, 'name_ar', v_prod.name_ar, 'quantity', v_qty::int, 'unit_price', round(v_price, 2),
      'unit_cost', case when v_old ? 'unit_cost' then v_old -> 'unit_cost' else to_jsonb(v_prod.cost_price) end,
      'kind', v_kind, 'offer_id', v_old -> 'offer_id')));
  end loop;
  return v_out;
end;
$function$;
revoke all on function public.order_clean_items(jsonb, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.order_clean_items(jsonb, jsonb, uuid) to service_role;

-- Edits in place of the production body; each replacement must match once.
create or replace function pg_temp.m140_replace(p_def text, p_old text, p_new text, p_what text)
returns text language plpgsql as $$
begin
  if position(p_old in p_def) = 0 then
    raise exception '140: % not found', p_what;
  end if;
  if position(p_old in substr(p_def, position(p_old in p_def) + length(p_old))) > 0 then
    raise exception '140: % found more than once', p_what;
  end if;
  return replace(p_def, p_old, p_new);
end $$;

do $m140$
declare
  d text;
begin
  -- order_admin_edit ---------------------------------------------------------
  d := pg_get_functiondef('public.order_admin_edit(uuid, uuid, timestamptz, jsonb)'::regprocedure);
  d := pg_temp.m140_replace(d, $o$  v_new_j jsonb;
begin$o$, $n$  v_new_j jsonb;
  -- 140: the editor sent the main line's unit price (explicit lines).
  v_explicit boolean := false;
  v_distribute boolean := false;
  v_expected numeric;
  v_old_lines numeric;
  v_new_lines numeric;
begin$n$, 'admin_edit declare');
  d := pg_temp.m140_replace(d, $o$'station_fee', 'delivery_cost', 'delivery_agent_id', 'customer_language', 'note'];$o$,
                               $n$'station_fee', 'delivery_cost', 'delivery_agent_id', 'customer_language', 'note', 'unit_price'];$n$,
                               'admin_edit fields');
  d := pg_temp.m140_replace(d, $o$v_n.unit_cost_price := v_prod.cost_price;$o$,
    $n$-- 140: a product that was an extra line keeps its cost snapshot (the first extra line becomes the main one).
    v_n.unit_cost_price := coalesce((select (i ->> 'unit_cost')::numeric
        from jsonb_array_elements(case when jsonb_typeof(v_o.upsell_items) = 'array' then v_o.upsell_items else '[]'::jsonb end) i
       where jsonb_typeof(i) = 'object' and lower(i ->> 'product_id') = v_prod.id::text and i ? 'unit_cost'
       limit 1), v_prod.cost_price);$n$, 'admin_edit product cost');
  d := pg_temp.m140_replace(d, $o$v_n.upsell_items := p_patch -> 'upsell_items';$o$,
    $n$v_n.upsell_items := public.order_clean_items(p_patch -> 'upsell_items', v_o.upsell_items, v_o.country_id);
    if jsonb_typeof(v_n.upsell_items) = 'object' then
      return v_n.upsell_items;
    end if;$n$, 'admin_edit items');
  d := pg_temp.m140_replace(d, $o$  if p_patch ? 'total_price' then$o$, $n$  if p_patch ? 'unit_price' then
    v_num := round((p_patch ->> 'unit_price')::numeric, 2);
    if v_num is null or v_num < 0 then
      return jsonb_build_object('ok', false, 'error', 'invalid_amount');
    end if;
    v_n.unit_price := v_num;
    v_explicit := true;
  end if;
  if exists (select 1 from jsonb_array_elements(case when jsonb_typeof(v_n.upsell_items) = 'array' then v_n.upsell_items else '[]'::jsonb end) i
              where jsonb_typeof(i) = 'object' and lower(i ->> 'product_id') = v_n.product_id::text) then
    return jsonb_build_object('ok', false, 'error', 'duplicate_product');
  end if;
  if p_patch ? 'total_price' then$n$, 'admin_edit unit price');
  d := pg_temp.m140_replace(d, $o$    v_total_changed := v_new_total is distinct from v_o.total_price;
  end if;$o$, $n$    v_total_changed := v_new_total is distinct from v_o.total_price;
  end if;
  if v_explicit then
    -- The total moves by what the lines moved (whatever else the old total held stays);
    -- a total typed by hand that differs is shared over the lines (order_set_price).
    select coalesce(v_o.unit_price, v_o.total_price / greatest(v_o.quantity, 1)) * v_o.quantity
           + coalesce((select sum(coalesce((i ->> 'unit_price')::numeric, 0) * coalesce((i ->> 'quantity')::numeric, 1))
                         from jsonb_array_elements(case when jsonb_typeof(v_o.upsell_items) = 'array' then v_o.upsell_items else '[]'::jsonb end) i
                        where jsonb_typeof(i) = 'object'), 0)
      into v_old_lines;
    select v_n.unit_price * v_n.quantity
           + coalesce((select sum(coalesce((i ->> 'unit_price')::numeric, 0) * coalesce((i ->> 'quantity')::numeric, 1))
                         from jsonb_array_elements(case when jsonb_typeof(v_n.upsell_items) = 'array' then v_n.upsell_items else '[]'::jsonb end) i
                        where jsonb_typeof(i) = 'object'), 0)
      into v_new_lines;
    v_expected := round(v_o.total_price - v_old_lines + v_new_lines, 2);
    if not (p_patch ? 'total_price') then
      if v_expected <= 0 then
        return jsonb_build_object('ok', false, 'error', 'invalid_amount');
      end if;
      v_new_total := v_expected;
      v_total_changed := v_new_total is distinct from v_o.total_price;
    end if;
    v_distribute := v_new_total is distinct from v_expected;
  end if;$n$, 'admin_edit expected total');
  d := pg_temp.m140_replace(d, $o$unit_price = case$o$, $n$unit_price = case
           when v_explicit then v_n.unit_price$n$, 'admin_edit unit_price update');
  d := pg_temp.m140_replace(d, $o$v_price := public.order_set_price(p_order, v_new_total, p_user, null, 'admin');$o$,
    $n$v_price := public.order_set_price_core(p_order, v_new_total, p_user, null, 'admin', not v_explicit or v_distribute);$n$,
    'admin_edit set price');
  d := pg_temp.m140_replace(d, $o$'group_order_ids', to_jsonb(v_group_ids),$o$,
    $n$'group_order_ids', to_jsonb(v_group_ids),
    'lines', public.order_lines(p_order),$n$, 'admin_edit return');
  execute d;

  -- Readers: the lines next to the old fields -----------------------------
  d := pg_get_functiondef('public.automation_order_brief(uuid)'::regprocedure);
  d := pg_temp.m140_replace(d, $o$'upsell_items', o.upsell_items,$o$, $n$'upsell_items', o.upsell_items, 'items', public.order_lines(o.id),$n$, 'order_brief');
  execute d;
  d := pg_get_functiondef('public.automation_agent_order(uuid)'::regprocedure);
  d := pg_temp.m140_replace(d, $o$'upsell_items', o.upsell_items,$o$, $n$'upsell_items', o.upsell_items, 'items', public.order_lines(o.id),$n$, 'agent_order');
  execute d;
  d := pg_get_functiondef('public.automation_agent_open_orders(uuid)'::regprocedure);
  d := pg_temp.m140_replace(d, $o$'product_name', p.name_ar,$o$,
    $n$'product_name', p.name_ar, 'items', public.order_lines(o.id), 'total_price', o.total_price, 'quantity', o.quantity,$n$, 'agent_open_orders');
  execute d;
  d := pg_get_functiondef('public.automation_customer_order(uuid)'::regprocedure);
  d := pg_temp.m140_replace(d, $o$'product_name', p.name_ar,$o$, $n$'product_name', p.name_ar, 'items', public.order_lines(o.id),$n$, 'customer_order');
  execute d;
  d := pg_get_functiondef('public.agent_portal_view(text)'::regprocedure);
  d := pg_temp.m140_replace(d, $o$'product', p.name_ar, 'quantity', o.quantity,$o$,
    $n$'product', p.name_ar, 'quantity', o.quantity, 'items', public.order_lines(o.id),$n$, 'agent_portal');
  execute d;
  d := pg_get_functiondef('public.wa_invoice_context(uuid)'::regprocedure);
  d := pg_temp.m140_replace(d, $o$left join public.products ep on ep.id = (e ->> 'product_id')::uuid$o$,
    $n$left join public.products ep on ep.id = nullif(e ->> 'product_id', '')::uuid$n$, 'invoice_context');
  execute d;

  -- Orders list filter: a product on any line --------------------------------
  d := pg_get_functiondef('public.admin_orders_filtered(uuid, jsonb)'::regprocedure);
  d := pg_temp.m140_replace(d, $o$or o.product_id = (p_filters->>'product_id')::uuid)$o$,
    $n$or o.product_id = (p_filters->>'product_id')::uuid
         or o.upsell_items @> jsonb_build_array(jsonb_build_object('product_id', lower(p_filters->>'product_id'))))$n$, 'orders_filtered');
  execute d;
  d := pg_get_functiondef('public.admin_orders_filtered_lite(uuid, jsonb)'::regprocedure);
  d := pg_temp.m140_replace(d, $o$or o.product_id = (p_filters->>'product_id')::uuid)$o$,
    $n$or o.product_id = (p_filters->>'product_id')::uuid
         or o.upsell_items @> jsonb_build_array(jsonb_build_object('product_id', lower(p_filters->>'product_id'))))$n$, 'orders_filtered_lite');
  execute d;

  -- Marketing audiences ------------------------------------------------------
  d := pg_get_functiondef('public.marketing_audience_confirmed(uuid, uuid)'::regprocedure);
  d := pg_temp.m140_replace(d, $o$(p_product_id is null or o.product_id = p_product_id)$o$,
    $n$(p_product_id is null or o.product_id = p_product_id
         or o.upsell_items @> jsonb_build_array(jsonb_build_object('product_id', p_product_id)))$n$, 'audience_confirmed');
  execute d;
  d := pg_get_functiondef('public.marketing_shipped_phones(uuid[])'::regprocedure);
  d := pg_temp.m140_replace(d, $o$and o.product_id = any(p_product_ids)$o$,
    $n$and (o.product_id = any(p_product_ids)
         or exists (select 1 from jsonb_array_elements(case when jsonb_typeof(o.upsell_items) = 'array' then o.upsell_items else '[]'::jsonb end) i
                     where jsonb_typeof(i) = 'object' and nullif(i ->> 'product_id', '')::uuid = any(p_product_ids)))$n$, 'shipped_phones');
  execute d;

  -- Home summary: the cost of the extra lines in the COGS --------------------
  d := pg_get_functiondef('public.admin_home_summary(uuid)'::regprocedure);
  d := pg_temp.m140_replace(d, $o$o.quantity, o.unit_cost_price, o.phone$o$,
    $n$o.quantity, o.unit_cost_price, o.phone, public.order_extra_cost(o.upsell_items) as extra_cost,
           case when jsonb_typeof(o.upsell_items) = 'array' then jsonb_array_length(o.upsell_items) else 0 end as extra_lines$n$, 'home ord');
  d := pg_temp.m140_replace(d, $o$else 1 end)) as cogs,$o$, $n$else 1 end) + o.extra_cost) as cogs,$n$, 'home cogs');
  d := pg_temp.m140_replace(d, $o$select o.id, o.product_id, o.phone, o.status, o.total_price, o.ordered_at$o$,
    $n$select o.id, o.product_id, o.phone, o.status, o.total_price, o.ordered_at, o.extra_lines$n$, 'home recent');
  d := pg_temp.m140_replace(d, $o$'productName', p.name_ar,$o$,
    $n$'productName', p.name_ar || case when r.extra_lines > 0 then ' +' || r.extra_lines else '' end,$n$, 'home name');
  execute d;

  -- Owner daily report: profit with the extra lines' cost, "+N" after the name
  d := pg_get_functiondef('public.automation_daily_report_v2(date)'::regprocedure);
  d := pg_temp.m140_replace(d, $o$o.quantity, o.cancel_reason,$o$,
    $n$o.quantity, public.order_extra_cost(o.upsell_items) as extra_cost, o.cancel_reason,$n$, 'report lo');
  d := pg_temp.m140_replace(d, $o$p.name_ar as product_name, coalesce(p.discount_price, p.price) as catalog_price,$o$,
    $n$p.name_ar || case when jsonb_typeof(o.upsell_items) = 'array' and jsonb_array_length(o.upsell_items) > 0
                        then ' +' || jsonb_array_length(o.upsell_items) else '' end as product_name,
           coalesce(p.discount_price, p.price) as catalog_price,$n$, 'report name');
  d := pg_temp.m140_replace(d, $o$sum(total_price - coalesce(unit_cost_price, 0) * quantity - coalesce(delivery_cost, 0))$o$,
    $n$sum(total_price - coalesce(unit_cost_price, 0) * quantity - extra_cost - coalesce(delivery_cost, 0))$n$, 'report profit');
  execute d;
end
$m140$;

-- Treasury: every line with its price -------------------------------------------
create or replace function public.treasury_order_items(p_order uuid)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'name', coalesce(l ->> 'name_ar', '—'), 'name_fr', l ->> 'name_fr',
           'quantity', coalesce((l ->> 'quantity')::numeric, 1),
           'unit_price', (l ->> 'unit_price')::numeric, 'line_total', (l ->> 'line_total')::numeric)
         order by (l ->> 'line_no')::int), '[]'::jsonb)
    from jsonb_array_elements(public.order_lines(p_order)) l;
$$;

-- Usage videos of every product of the order (main first) -----------------------
create or replace function public.automation_usage_videos_order(p_order uuid)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  select coalesce(jsonb_agg(vv.v || jsonb_build_object('order_sent', o.usage_video_sent) order by l.line_no), '[]'::jsonb)
    from public.orders o
   cross join lateral (
     select distinct on (x.product_id) x.product_id, x.line_no
       from public.order_items_v x
      where x.order_id = o.id and x.product_id is not null
      order by x.product_id, x.line_no) l
   cross join lateral (select public.automation_usage_video(l.product_id, o.wa_conversation_id) as v) vv
   where o.id = p_order and o.wa_conversation_id is not null and vv.v is not null;
$$;
revoke all on function public.automation_usage_videos_order(uuid) from public, anon, authenticated;
grant execute on function public.automation_usage_videos_order(uuid) to service_role;

-- 2. Old extra lines: unit_cost (current products.cost_price) and kind.
--    Applied last in production (140c); the old shipped orders are before the start time, so the
--    trigger watching upsell_items moves no stock for them.
update public.orders o
   set upsell_items = (
     select jsonb_agg(
              case when jsonb_typeof(x.i) <> 'object' then x.i
                   else x.i
                        || case when not (x.i ? 'unit_cost') and nullif(x.i ->> 'product_id', '') is not null
                                then jsonb_build_object('unit_cost',
                                       (select p.cost_price from public.products p
                                         where p.id = nullif(x.i ->> 'product_id', '')::uuid))
                                else '{}'::jsonb end
                        || case when not (x.i ? 'kind')
                                then jsonb_build_object('kind',
                                       case when nullif(x.i ->> 'offer_id', '') is not null then 'upsell' else 'item' end)
                                else '{}'::jsonb end
              end order by x.ord)
       from jsonb_array_elements(o.upsell_items) with ordinality x(i, ord))
 where jsonb_typeof(o.upsell_items) = 'array'
   and jsonb_array_length(o.upsell_items) > 0
   and exists (select 1 from jsonb_array_elements(o.upsell_items) e
                where jsonb_typeof(e) = 'object' and (not (e ? 'kind')
                      or (not (e ? 'unit_cost') and nullif(e ->> 'product_id', '') is not null)));
