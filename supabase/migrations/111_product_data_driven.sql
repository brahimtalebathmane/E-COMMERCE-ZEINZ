-- 111 — owner brief 2026-12-07: a new product never needs code or bot-rule edits; everything per
-- product is data on the products row (admin product page, section «البوت").
--
-- Uses what the owner already created by hand (not recreated here): products.interior_transport_fee
-- (numeric default 0), product_quantity_prices, trigger trg_orders_interior_transport_fee.
--
-- 1. orders.interior_transport_fee: the transport-company fee added to an interior order's total, stored
--    on the order (so later product edits never change an old order). The trigger function now fills it
--    instead of writing a note line.
-- 2. product_name_fr(product): the «الاسم بالفرنسية:» line of products.bot_notes first, then the old
--    «ملاحظات بيع المنتجات» rule block, then products.name_fr.
-- 3. automation_order_brief / automation_agent_order also return interior_transport_fee (older orders:
--    read from the note line the trigger used to write).
-- 4. wa_bot_catalog(): + interior_transport_fee and quantity_prices per product, French name via 2.

-- 1 ------------------------------------------------------------------------------------------
alter table public.orders add column if not exists interior_transport_fee numeric;

create or replace function public.orders_add_interior_transport_fee()
 returns trigger
 language plpgsql
 set search_path to 'public', 'pg_temp'
as $function$
declare fee numeric;
begin
  if coalesce(new.is_interior, false)
     or position('شركة النقل:' in coalesce(new.delivery_address, '')) > 0
     or nullif(btrim(new.delivery_wilaya), '') is not null
     or nullif(btrim(new.transport_company), '') is not null then
    select interior_transport_fee into fee from public.products where id = new.product_id;
    if coalesce(fee, 0) > 0 and coalesce(new.interior_transport_fee, 0) = 0 then
      new.total_price := coalesce(new.total_price, 0) + fee;
      new.interior_transport_fee := fee;
    end if;
  end if;
  return new;
end $function$;

-- 2 ------------------------------------------------------------------------------------------
create or replace function public.product_name_fr(p_product uuid)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    (select nullif(btrim(substring(p.bot_notes from 'الاسم بالفرنسية:[ \t]*([^\r\n]+)')), '')
       from public.products p where p.id = p_product),
    (select nullif(btrim(substring(blk from 'الاسم بالفرنسية:[ \t]*([^\r\n]+)')), '')
       from public.products p
       join public.bot_rules r
         on r.title = 'ملاحظات بيع المنتجات' and r.is_active and r.deleted_at is null
       cross join lateral regexp_split_to_table(r.content, 'المنتج في الكتالوج:') as blk
      where p.id = p_product
        and btrim(split_part(blk, E'\n', 1)) = btrim(p.name_ar)
      limit 1),
    (select nullif(nullif(btrim(p.name_fr), ''), '-') from public.products p where p.id = p_product)
  )
$$;
revoke all on function public.product_name_fr(uuid) from public, anon, authenticated;
grant execute on function public.product_name_fr(uuid) to service_role;

-- The fee of an order: the column, else the note line written by the hand-made trigger before 111.
create or replace function public.order_interior_transport_fee(p_fee numeric, p_note text)
returns numeric
language sql
immutable
set search_path = public, pg_temp
as $$
  select coalesce(nullif(p_fee, 0),
                  nullif(substring(coalesce(p_note, '') from 'رسوم شركة النقل ([0-9]+) أوقية مضافة'), '')::numeric,
                  0)
$$;
revoke all on function public.order_interior_transport_fee(numeric, text) from public, anon, authenticated;
grant execute on function public.order_interior_transport_fee(numeric, text) to service_role;

-- 3 ------------------------------------------------------------------------------------------
create or replace function public.automation_order_brief(p_order uuid)
 returns jsonb
 language sql
 stable security definer
 set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_object(
    'id', o.id, 'status', o.status, 'quantity', o.quantity, 'total_price', o.total_price, 'unit_price', o.unit_price,
    'currency', o.currency, 'delivery_area', o.delivery_area, 'delivery_address', o.delivery_address,
    'station_fee', o.station_fee,
    'interior_transport_fee', public.order_interior_transport_fee(o.interior_transport_fee, o.note),
    'is_interior', coalesce(o.is_interior, false) or nullif(btrim(o.delivery_wilaya), '') is not null or nullif(btrim(o.transport_company), '') is not null,
    'delivery_wilaya', o.delivery_wilaya, 'delivery_moughataa', o.delivery_moughataa, 'transport_company', o.transport_company,
    'confirm_state', o.confirm_state,
    'confirm_sent_at', o.confirm_sent_at, 'confirm_reminders', o.confirm_reminders,
    'wa_conversation_id', o.wa_conversation_id, 'product_id', o.product_id, 'product_name', p.name_ar,
    'product_name_fr', public.product_name_fr(o.product_id),
    'deleted', o.deleted_at is not null, 'meta_purchase_sent', coalesce(o.meta_purchase_sent, false),
    'upsell_items', o.upsell_items, 'short_code', o.short_code, 'delivery_state', o.delivery_state,
    'delivery_agent_id', o.delivery_agent_id,
    'conversation', (select jsonb_build_object('id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id,
                       'language', c.language, 'opted_out', c.opted_out, 'last_customer_message_at', c.last_customer_message_at)
                     from public.wa_conversations c where c.id = o.wa_conversation_id))
  from public.orders o join public.products p on p.id = o.product_id
  where o.id = p_order
$function$;

create or replace function public.automation_agent_order(p_order uuid)
 returns jsonb
 language sql
 stable security definer
 set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_object(
    'id', o.id, 'status', o.status, 'delivery_state', o.delivery_state, 'delivery_agent_id', o.delivery_agent_id,
    'customer_name', o.customer_name, 'phone', o.phone, 'delivery_area', o.delivery_area,
    'delivery_address', o.delivery_address, 'product_name', p.name_ar, 'quantity', o.quantity,
    'total_price', o.total_price, 'station_fee', o.station_fee,
    'interior_transport_fee', public.order_interior_transport_fee(o.interior_transport_fee, o.note),
    'is_interior', coalesce(o.is_interior, false) or nullif(btrim(o.delivery_wilaya), '') is not null or nullif(btrim(o.transport_company), '') is not null,
    'delivery_wilaya', o.delivery_wilaya, 'delivery_moughataa', o.delivery_moughataa, 'transport_company', o.transport_company,
    'note', o.note,
    'call_attempts', o.call_attempts, 'postponed_until', o.postponed_until, 'upsell_items', o.upsell_items,
    'wa_conversation_id', o.wa_conversation_id, 'payment_state', o.payment_state, 'short_code', o.short_code,
    'customer_language', coalesce(o.customer_language, 'ar'),
    'conversation', (select jsonb_build_object('id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id,
                       'opted_out', c.opted_out, 'last_customer_message_at', c.last_customer_message_at, 'language', c.language)
                     from public.wa_conversations c where c.id = o.wa_conversation_id))
  from public.orders o join public.products p on p.id = o.product_id
  where o.id = p_order and o.deleted_at is null
$function$;

-- 4 ------------------------------------------------------------------------------------------
create or replace function public.wa_bot_catalog()
 returns jsonb
 language sql
 stable security definer
 set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(jsonb_agg(x order by x.sort, x.name_ar), '[]'::jsonb)
  from (
    select p.id, p.name_ar, public.product_name_fr(p.id) as name_fr,
           coalesce(p.discount_price, p.price) as price,
           case when p.discount_price is not null and p.discount_price < p.price then p.price end as old_price,
           p.currency,
           left(nullif(btrim(p.description_ar), ''), 800) as description,
           nullif(btrim(p.bot_notes), '') as bot_notes,
           coalesce(nullif(btrim(p.bot_image_url), ''), case when p.media_type = 'image' then nullif(btrim(p.media_url), '') end) as image_url,
           p.bot_sort_order as sort,
           nullif(coalesce(p.interior_transport_fee, 0), 0) as interior_transport_fee,
           (select jsonb_agg(jsonb_build_object('quantity', q.quantity, 'total', q.total_price) order by q.quantity)
              from public.product_quantity_prices q
             where q.product_id = p.id and q.total_price > 0) as quantity_prices
    from public.products p
    join public.countries c on c.id = p.country_id
    where p.bot_enabled and p.deleted_at is null and p.fulfillment_type = 'owned' and c.has_local_operations
  ) x;
$function$;
revoke execute on function public.wa_bot_catalog() from anon, authenticated, public;
grant execute on function public.wa_bot_catalog() to service_role;
