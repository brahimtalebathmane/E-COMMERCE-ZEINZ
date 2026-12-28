-- 150: an order from the location the customer sends on WhatsApp (Brahim, 2026-12-28).
--
--   orders            location_lat, location_lng, location_name, location_url
--                     (https://maps.google.com/?q=LAT,LNG, or the Google Maps link
--                     the customer sent when it gives no coordinates).
--   wa_conversations  pending_location: a location kept while the bot asks which
--                     product (unknown product) or «Nouakchott or the interior?»
--                     (more than 40 km from Nouakchott); cleared once used.
--   wa_location_claims one row per customer message handled as a location: the
--                     same WhatsApp message is never handled twice.
--   automation_order_brief / automation_agent_order: + the four location fields
--                     (replaced in place, same signature and grants; previous
--                     bodies in migration_function_backups, migration '150').
--
-- Additive only: nullable columns, a new table (RLS on, no policy = service role
-- only), two functions replaced in place. No data changed or deleted.

insert into public.migration_function_backups (migration, signature, definition)
select '150', p.oid::regprocedure::text, pg_get_functiondef(p.oid)
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname in ('automation_order_brief', 'automation_agent_order');

alter table public.orders
  add column if not exists location_lat double precision,
  add column if not exists location_lng double precision,
  add column if not exists location_name text,
  add column if not exists location_url text;

comment on column public.orders.location_url is '150: the customer''s WhatsApp location (https://maps.google.com/?q=LAT,LNG) or the Google Maps link they sent.';

alter table public.wa_conversations
  add column if not exists pending_location jsonb;

comment on column public.wa_conversations.pending_location is '150: a location the customer sent, kept until the order is recorded (product asked, or Nouakchott / interior asked).';

create table if not exists public.wa_location_claims (
  message_id uuid primary key,
  conversation_id uuid,
  order_id uuid,
  outcome text,
  created_at timestamptz not null default now()
);
alter table public.wa_location_claims enable row level security;
revoke all on public.wa_location_claims from anon, authenticated;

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
    'is_interior', coalesce(o.is_interior, false) or nullif(btrim(o.delivery_wilaya), '') is not null or nullif(btrim(o.transport_company), '') is not null,
    'delivery_wilaya', o.delivery_wilaya, 'delivery_moughataa', o.delivery_moughataa, 'transport_company', o.transport_company,
    'confirm_state', o.confirm_state,
    'confirm_sent_at', o.confirm_sent_at, 'confirm_reminders', o.confirm_reminders,
    'wa_conversation_id', o.wa_conversation_id, 'product_id', o.product_id, 'product_name', p.name_ar,
    'product_name_fr', public.product_name_fr(o.product_id),
    'deleted', o.deleted_at is not null, 'meta_purchase_sent', coalesce(o.meta_purchase_sent, false),
    'upsell_items', o.upsell_items, 'items', public.order_lines(o.id), 'short_code', o.short_code, 'delivery_state', o.delivery_state,
    'delivery_agent_id', o.delivery_agent_id,
    'conversation', (select jsonb_build_object('id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id,
                       'language', c.language, 'opted_out', c.opted_out, 'last_customer_message_at', c.last_customer_message_at)
                     from public.wa_conversations c where c.id = o.wa_conversation_id))
    || jsonb_build_object('location_lat', o.location_lat, 'location_lng', o.location_lng,
                          'location_name', o.location_name, 'location_url', o.location_url)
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
    'is_interior', coalesce(o.is_interior, false) or nullif(btrim(o.delivery_wilaya), '') is not null or nullif(btrim(o.transport_company), '') is not null,
    'delivery_wilaya', o.delivery_wilaya, 'delivery_moughataa', o.delivery_moughataa, 'transport_company', o.transport_company,
    'note', o.note,
    'call_attempts', o.call_attempts, 'postponed_until', o.postponed_until, 'upsell_items', o.upsell_items, 'items', public.order_lines(o.id),
    'wa_conversation_id', o.wa_conversation_id, 'payment_state', o.payment_state, 'short_code', o.short_code,
    'customer_language', coalesce(o.customer_language, 'ar'),
    'conversation', (select jsonb_build_object('id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id,
                       'opted_out', c.opted_out, 'last_customer_message_at', c.last_customer_message_at, 'language', c.language)
                     from public.wa_conversations c where c.id = o.wa_conversation_id))
    || jsonb_build_object('location_lat', o.location_lat, 'location_lng', o.location_lng,
                          'location_name', o.location_name, 'location_url', o.location_url)
  from public.orders o join public.products p on p.id = o.product_id
  where o.id = p_order and o.deleted_at is null
$function$;
