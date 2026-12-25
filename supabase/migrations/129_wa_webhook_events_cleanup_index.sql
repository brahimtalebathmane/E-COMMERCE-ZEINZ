-- 129: the nightly wa_webhook_events cleanup (125) timed out on 2026-12-25
-- 03:30 UTC (PostgREST statement_timeout 8s, three tries, nothing deleted):
-- each batch seq-scanned the whole table (15k pages) to find old processed
-- events, and the loop's last empty batch scanned it again. This partial index
-- makes each batch an index range scan (1.45 s -> 3 ms for 2000 rows).
-- Applied CONCURRENTLY in production on 2026-12-25.
create index if not exists wa_webhook_events_processed_received_idx
  on public.wa_webhook_events (received_at) where processed_at is not null;
