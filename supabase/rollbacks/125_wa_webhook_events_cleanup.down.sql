drop function if exists public.wa_webhook_events_cleanup(integer, integer);
create index if not exists wa_webhook_events_processed_at_idx
  on public.wa_webhook_events (processed_at) where processed_at is not null;
-- Deleted events cannot be restored.
