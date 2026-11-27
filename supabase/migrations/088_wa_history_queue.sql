-- 088_wa_history_queue.sql
-- Incident 2026-11-27 12:35–12:55 UTC: a WhatsApp history re-sync (~5,000
-- `whatsapp.smb.history` events, ~9,100 deliveries with retries) made the
-- webhook issue ~24,000 REST calls in 20 minutes (bot_settings read per
-- request, insert + finish, ingest, a stale sweep per request) and exhausted
-- the database. From now on:
--   * a history event is only INSERTED by the webhook (one call) and stays
--     queued (processed_at null);
--   * a single drainer ingests history in batches, globally rate-limited
--     (wa_history_claim: at most one claim per interval for the whole project);
--   * the stale sweep never touches history events (the drainer owns them).
-- Additive for old code: the old webhook keeps working (it ingests history
-- itself; the drainer then finds nothing to claim).

-- 1. Global throttle for the drainer: one row.
create table if not exists public.wa_history_drain_state (
  id boolean primary key default true check (id),
  last_claim_at timestamptz not null default '-infinity'
);
insert into public.wa_history_drain_state (id) values (true) on conflict (id) do nothing;
alter table public.wa_history_drain_state enable row level security;
revoke all on table public.wa_history_drain_state from anon, authenticated;

-- 2. Queue lookup (unprocessed history, oldest first).
create index if not exists wa_webhook_events_history_queue_idx
  on public.wa_webhook_events (received_at)
  where processed_at is null and type = 'whatsapp.smb.history';

-- 3. Claims the next batch of queued history events, at most once per
--    p_min_interval_ms for the whole project. Returns nothing when another
--    drainer claimed recently (or nothing is queued).
create or replace function public.wa_history_claim(p_limit integer, p_min_interval_ms integer)
returns table (event_id text, payload jsonb)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.wa_history_drain_state s
  set last_claim_at = now()
  where s.id and s.last_claim_at < now() - make_interval(secs => greatest(p_min_interval_ms, 0) / 1000.0);
  if not found then
    return;
  end if;
  return query
  update public.wa_webhook_events e set
    claimed_at = now(),
    attempts = e.attempts + 1
  where e.event_id in (
    select q.event_id from public.wa_webhook_events q
    where q.processed_at is null
      and q.type = 'whatsapp.smb.history'
      and q.attempts < 10
      and (q.claimed_at is null or q.claimed_at < now() - interval '2 minutes')
    order by q.received_at
    limit greatest(least(p_limit, 500), 1)
    for update skip locked
  )
  returning e.event_id, e.payload;
end;
$$;

-- 4. Ingests a batch of parsed history messages and marks their events
--    processed, in one call. A bad message is skipped (recorded on its event),
--    never fails the batch.
--    p_items: [{ "event_id": text, "messages": [<wa_ingest_message payload>, ...] }, ...]
create or replace function public.wa_ingest_history_batch(p_items jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_item jsonb;
  v_msg jsonb;
  v_ok integer := 0;
  v_failed integer := 0;
  v_err text;
begin
  if jsonb_typeof(p_items) <> 'array' then
    raise exception 'wa_ingest_history_batch: p_items must be an array';
  end if;
  for v_item in select * from jsonb_array_elements(p_items) loop
    v_err := null;
    for v_msg in select * from jsonb_array_elements(coalesce(v_item->'messages', '[]'::jsonb)) loop
      begin
        if v_msg->>'kind' <> 'history' then
          raise exception 'only history messages';
        end if;
        perform public.wa_ingest_message(v_msg);
        v_ok := v_ok + 1;
      exception when others then
        v_failed := v_failed + 1;
        v_err := left(sqlerrm, 300);
      end;
    end loop;
    update public.wa_webhook_events e
    set processed_at = now(), error = case when v_err is null then e.error else 'history: ' || v_err end
    where e.event_id = v_item->>'event_id' and e.processed_at is null;
  end loop;
  return jsonb_build_object('ingested', v_ok, 'failed', v_failed);
end;
$$;

-- 5. The stale sweep leaves history to the drainer.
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
      and s.type <> 'whatsapp.smb.history'
      and s.attempts < 5
      and (s.claimed_at is null or s.claimed_at < now() - interval '2 minutes')
    order by s.received_at
    limit greatest(least(p_limit, 50), 0)
    for update skip locked
  )
  returning e.*;
$$;

revoke execute on function public.wa_history_claim(integer, integer) from anon, authenticated, public;
revoke execute on function public.wa_ingest_history_batch(jsonb) from anon, authenticated, public;
grant execute on function public.wa_history_claim(integer, integer) to service_role;
grant execute on function public.wa_ingest_history_batch(jsonb) to service_role;
