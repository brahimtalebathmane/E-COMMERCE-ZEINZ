-- Down for 088: history goes back to being processed by the webhook itself.
-- Queued history events stay unprocessed; the restored stale sweep picks
-- them up again (5 per webhook request).
begin;

create or replace function public.wa_claim_stale_webhook_events(p_limit integer default 5)
returns setof public.wa_webhook_events
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.wa_webhook_events e set
    claimed_at = now(),
    attempts = e.attempts + 1
  where e.event_id in (
    select s.event_id from public.wa_webhook_events s
    where s.processed_at is null
      and s.attempts < 5
      and (s.claimed_at is null or s.claimed_at < now() - interval '2 minutes')
    order by s.received_at
    limit greatest(least(p_limit, 50), 0)
    for update skip locked
  )
  returning e.*;
$$;

drop function if exists public.wa_ingest_history_batch(jsonb);
drop function if exists public.wa_history_claim(integer, integer);
drop index if exists public.wa_webhook_events_history_queue_idx;
drop table if exists public.wa_history_drain_state;

commit;
