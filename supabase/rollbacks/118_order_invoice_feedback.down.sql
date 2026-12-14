-- Down for 118_order_invoice_feedback.sql. First turn invoice_feedback_enabled off
-- and redeploy the wa-bot / app versions from before 118. Invoice numbers, feedback
-- and links are lost; the files stay in the private bucket «invoices» and the
-- order_status_history rows stay (order log).
begin;
set local lock_timeout = '15s';
drop trigger if exists trg_orders_wa_invoice_on_shipped on public.orders;
drop trigger if exists trg_automation_settings_invoice_enabled_at on public.automation_settings;
drop function if exists public.orders_wa_invoice_on_shipped();
drop function if exists public.automation_settings_invoice_enabled_at();
drop function if exists public.wa_invoice_claim_due(integer, text[]);
drop function if exists public.wa_invoice_claim(uuid, boolean, uuid);
drop function if exists public.wa_invoice_mark(uuid, text, text, text, uuid, uuid);
drop function if exists public.wa_invoice_waiting_template();
drop function if exists public.wa_invoice_template_status(jsonb);
drop function if exists public.wa_invoice_context(uuid);
drop function if exists public.wa_invoice_set_url(uuid, text);
drop function if exists public.wa_invoice_feedback(uuid, uuid, text);
drop function if exists public.wa_invoice_log(uuid, text, jsonb, uuid);
drop function if exists public.wa_invoice_language(public.orders);
drop function if exists public.wa_invoice_conversation(public.orders);
drop function if exists public.wa_invoice_covered(public.orders, timestamptz);
drop function if exists public.wa_invoice_is_interior(public.orders);
alter table public.orders
  drop column if exists invoice_due_at, drop column if exists invoice_number, drop column if exists invoice_url,
  drop column if exists invoice_sent_at, drop column if exists invoice_send_status, drop column if exists invoice_send_error,
  drop column if exists invoice_claimed_at, drop column if exists invoice_attempts, drop column if exists invoice_lead_order_id,
  drop column if exists invoice_message_id, drop column if exists feedback_status, drop column if exists feedback_at;
drop sequence if exists public.order_invoice_number_seq;
alter table public.automation_settings
  drop column if exists invoice_feedback_enabled, drop column if exists invoice_enabled_at,
  drop column if exists invoice_delay_minutes, drop column if exists invoice_interior_delay_minutes,
  drop column if exists invoice_template_status, drop column if exists invoice_template_checked_at;
notify pgrst, 'reload schema';
commit;
