-- Down for 099_automation_agents_dispatch.sql. Destructive for the dispatch
-- data only (offers, delivery events, agent sessions, the new columns).
drop function if exists public.automation_message_text(uuid);
drop function if exists public.automation_agent_by_id(uuid);
drop function if exists public.automation_open_offers();
drop function if exists public.automation_agent_session_set(uuid, uuid, text, integer);
drop function if exists public.automation_agent_session_get(uuid);
drop function if exists public.automation_after_agent_transition(uuid, uuid, text, text);
drop function if exists public.automation_mark_postponed_notified(uuid);
drop function if exists public.automation_set_delivery_state(uuid, uuid, text[], text, jsonb);
drop function if exists public.automation_reject_offer(uuid, uuid);
drop function if exists public.dispatch_claim_order(uuid, uuid);
drop function if exists public.automation_mark_dispatch_alerted(uuid);
drop function if exists public.automation_record_offer(uuid, uuid, text, text);
drop function if exists public.automation_mark_offered(uuid);
drop function if exists public.automation_dispatch_due(integer);
drop function if exists public.automation_agent_order(uuid);
drop function if exists public.automation_available_agents();
drop function if exists public.automation_agents_reset_availability();
drop function if exists public.automation_agent_set_available(uuid, boolean);
drop function if exists public.automation_agent_by_phone(text);
drop function if exists public.automation_agent_json(public.treasury_parties);
drop function if exists public.automation_agent_phones();

drop table if exists public.agent_sessions;
drop table if exists public.order_delivery_events;
drop table if exists public.order_dispatch_offers;

drop index if exists public.order_status_history_agent_idx;
alter table public.order_status_history drop column if exists changed_by_agent_id;

drop index if exists public.orders_delivery_state_idx;
alter table public.orders drop constraint if exists orders_delivery_state_check;
alter table public.orders drop constraint if exists orders_cancel_reason_check;
alter table public.orders
  drop column if exists delivery_state,
  drop column if exists postponed_until,
  drop column if exists postponed_notified_at,
  drop column if exists cancel_reason,
  drop column if exists offered_at,
  drop column if exists accepted_at,
  drop column if exists dispatch_alerted_at;

drop index if exists public.treasury_parties_whatsapp_phone_key;
alter table public.treasury_parties drop constraint if exists treasury_parties_whatsapp_phone_check;
alter table public.treasury_parties drop constraint if exists treasury_parties_default_fee_check;
alter table public.treasury_parties
  drop column if exists whatsapp_phone,
  drop column if exists default_delivery_fee,
  drop column if exists is_available,
  drop column if exists available_since,
  drop column if exists dispatch_enabled;
