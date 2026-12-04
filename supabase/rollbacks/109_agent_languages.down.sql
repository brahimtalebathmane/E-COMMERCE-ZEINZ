-- Down for 109_agent_languages.sql: the 103 / 099 / 108 bodies back, the new
-- functions and trigger dropped, the two columns dropped (loses the agents'
-- languages and every order's customer_language).
begin;

drop trigger if exists trg_orders_customer_language on public.orders;
drop function if exists public.orders_fill_customer_language();
drop function if exists public.order_set_customer_language(uuid, text, uuid);
drop function if exists public.automation_reoffer_candidates_lang(uuid, integer, text[]);

create or replace function public.automation_reoffer_log(p_order uuid, p_user uuid, p_label text, p_detail jsonb default '{}'::jsonb)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  select o.id, o.status, p_label, p_user, coalesce(p_detail, '{}'::jsonb)
  from public.orders o where o.id = p_order
    and p_label in ('re-offered', 'auto re-offered on availability')
$$;

create or replace function public.automation_agent_json(p public.treasury_parties)
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $$
  select jsonb_build_object('id', p.id, 'name', p.name, 'whatsapp_phone', p.whatsapp_phone,
    'default_delivery_fee', p.default_delivery_fee, 'is_available', p.is_available,
    'dispatch_enabled', p.dispatch_enabled, 'is_active', p.is_active)
$$;

create or replace function public.automation_agent_order(p_order uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'id', o.id, 'status', o.status, 'delivery_state', o.delivery_state, 'delivery_agent_id', o.delivery_agent_id,
    'customer_name', o.customer_name, 'phone', o.phone, 'delivery_area', o.delivery_area,
    'delivery_address', o.delivery_address, 'product_name', p.name_ar, 'quantity', o.quantity,
    'total_price', o.total_price, 'station_fee', o.station_fee, 'is_interior', o.is_interior, 'note', o.note,
    'call_attempts', o.call_attempts, 'postponed_until', o.postponed_until, 'upsell_items', o.upsell_items,
    'wa_conversation_id', o.wa_conversation_id, 'payment_state', o.payment_state, 'short_code', o.short_code,
    'conversation', (select jsonb_build_object('id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id,
                       'opted_out', c.opted_out, 'last_customer_message_at', c.last_customer_message_at, 'language', c.language)
                     from public.wa_conversations c where c.id = o.wa_conversation_id))
  from public.orders o join public.products p on p.id = o.product_id
  where o.id = p_order and o.deleted_at is null
$$;

alter table public.orders drop constraint if exists orders_customer_language_check;
alter table public.orders drop column if exists customer_language;
alter table public.treasury_parties drop constraint if exists treasury_parties_delivery_languages_check;
alter table public.treasury_parties drop column if exists delivery_languages;

commit;
