-- Down for 103_automation_fixes_agents_postpone_cancel.sql. Destructive for the
-- 103 data only (short codes, cancel notes and sources, message links, pending
-- notes, staff postponement authors, the new settings). Rule texts were never
-- edited by 103 (its rule changes are patches applied in memory while
-- customer_cancel_enabled is on), so there is nothing to put back.
drop trigger if exists trg_orders_short_code on public.orders;
drop function if exists public.orders_set_short_code();
drop function if exists public.order_short_code_for(bigint);
drop sequence if exists public.order_short_code_seq;

drop function if exists public.automation_postponed_due_claim(integer);
drop function if exists public.order_staff_postpone(uuid, timestamptz, uuid);
drop function if exists public.automation_customer_order(uuid);
drop function if exists public.automation_after_customer_cancel(uuid);
drop function if exists public.automation_mark_cancel_source(uuid, text, text);
drop function if exists public.automation_agent_note_save(uuid, uuid, text);
drop function if exists public.automation_agent_note_get(uuid);
drop function if exists public.automation_agent_note_request(uuid, uuid);
drop function if exists public.automation_agent_inbound(uuid, uuid);
drop function if exists public.automation_agent_link(text, uuid, uuid);
drop function if exists public.automation_dispatchable_agents();
drop function if exists public.automation_agent_open_orders(uuid);

drop table if exists public.agent_pending_notes;
drop table if exists public.agent_message_links;

-- The two reads 103 replaced, as before (098 / 099).
create or replace function public.automation_order_brief(p_order uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'id', o.id, 'status', o.status, 'quantity', o.quantity, 'total_price', o.total_price, 'unit_price', o.unit_price,
    'currency', o.currency, 'delivery_area', o.delivery_area, 'delivery_address', o.delivery_address,
    'station_fee', o.station_fee, 'is_interior', o.is_interior, 'confirm_state', o.confirm_state,
    'confirm_sent_at', o.confirm_sent_at, 'confirm_reminders', o.confirm_reminders,
    'wa_conversation_id', o.wa_conversation_id, 'product_id', o.product_id, 'product_name', p.name_ar,
    'deleted', o.deleted_at is not null, 'meta_purchase_sent', coalesce(o.meta_purchase_sent, false),
    'upsell_items', o.upsell_items,
    'conversation', (select jsonb_build_object('id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id,
                       'language', c.language, 'opted_out', c.opted_out, 'last_customer_message_at', c.last_customer_message_at)
                     from public.wa_conversations c where c.id = o.wa_conversation_id))
  from public.orders o join public.products p on p.id = o.product_id
  where o.id = p_order
$$;
revoke all on function public.automation_order_brief(uuid) from public, anon, authenticated;
grant execute on function public.automation_order_brief(uuid) to service_role;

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
    'wa_conversation_id', o.wa_conversation_id, 'payment_state', o.payment_state,
    'conversation', (select jsonb_build_object('id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id,
                       'opted_out', c.opted_out, 'last_customer_message_at', c.last_customer_message_at)
                     from public.wa_conversations c where c.id = o.wa_conversation_id))
  from public.orders o join public.products p on p.id = o.product_id
  where o.id = p_order and o.deleted_at is null
$$;
revoke all on function public.automation_agent_order(uuid) from public, anon, authenticated;
grant execute on function public.automation_agent_order(uuid) to service_role;

drop index if exists public.orders_postponed_until_idx;
drop index if exists public.orders_short_code_key;
alter table public.orders drop constraint if exists orders_cancel_source_check;
alter table public.orders drop constraint if exists orders_cancel_note_check;
alter table public.orders
  drop column if exists short_code,
  drop column if exists cancel_note,
  drop column if exists cancel_source,
  drop column if exists postponed_by,
  drop column if exists postponed_at;

alter table public.automation_settings drop constraint if exists automation_settings_max_open_orders_check;
alter table public.automation_settings
  drop column if exists customer_cancel_enabled,
  drop column if exists max_open_orders_per_agent,
  drop column if exists switch_rule_patches;
