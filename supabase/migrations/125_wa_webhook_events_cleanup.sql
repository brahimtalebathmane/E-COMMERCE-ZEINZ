-- 125: wa_webhook_events retention (Disk IO brief, 2026-12-22).
-- Processed events older than 14 days are deleted in batches; an unprocessed
-- event (processed_at is null) is never deleted. Nothing reads processed events
-- after processing (the claim/drain functions only read processed_at is null).
-- Called once a night by the Netlify scheduled function wa-webhook-cleanup-scheduled.

create or replace function public.wa_webhook_events_cleanup(
  p_batch integer default 2000,
  p_max_batches integer default 50
)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_total integer := 0;
  v_n integer;
  v_cutoff timestamptz := now() - interval '14 days';
begin
  for i in 1 .. greatest(least(p_max_batches, 200), 1) loop
    delete from public.wa_webhook_events e
    where e.event_id in (
      select s.event_id from public.wa_webhook_events s
      where s.processed_at is not null
        and s.received_at < v_cutoff
      limit greatest(least(p_batch, 5000), 1)
    )
    and e.processed_at is not null
    and e.received_at < v_cutoff;
    get diagnostics v_n = row_count;
    v_total := v_total + v_n;
    exit when v_n = 0;
  end loop;
  return v_total;
end;
$$;

revoke execute on function public.wa_webhook_events_cleanup(integer, integer) from anon, authenticated, public;
grant execute on function public.wa_webhook_events_cleanup(integer, integer) to service_role;

-- Never scanned (idx_scan = 0 on 2026-12-22).
drop index if exists public.wa_webhook_events_processed_at_idx;
