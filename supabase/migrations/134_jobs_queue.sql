-- 134: one durable job queue for background work (phase 3 of the 2026-12-25 review).
-- A job is a row: claimed with FOR UPDATE SKIP LOCKED and a lease, retried with
-- backoff, "dead" after max_attempts (shown by system_health). First user: a
-- WhatsApp message whose hand-off to wa-bot failed even after ycloud-webhook's
-- retries is queued as kind 'wa_bot_post' and replayed by the minute tick, so a
-- customer is answered even when wa-bot was down for a while.
create table if not exists public.jobs (
  id bigserial primary key,
  kind text not null,
  payload jsonb not null default '{}'::jsonb,
  dedupe_key text,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'dead')),
  attempts integer not null default 0,
  max_attempts integer not null default 5 check (max_attempts between 1 and 50),
  run_after timestamptz not null default now(),
  locked_until timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  done_at timestamptz
);
create unique index if not exists jobs_dedupe_key_uidx on public.jobs (dedupe_key) where dedupe_key is not null;
create index if not exists jobs_due_idx on public.jobs (kind, run_after) where status in ('queued', 'running');
alter table public.jobs enable row level security;
revoke all on table public.jobs from anon, authenticated;

-- Queue a job; a second job with the same dedupe_key is ignored (returns null).
create or replace function public.jobs_enqueue(p_kind text, p_payload jsonb, p_dedupe_key text default null, p_delay_seconds integer default 0, p_max_attempts integer default 5)
returns bigint
language sql
security definer
set search_path to 'public'
as $$
  insert into public.jobs (kind, payload, dedupe_key, run_after, max_attempts)
  values (p_kind, coalesce(p_payload, '{}'::jsonb), p_dedupe_key, now() + make_interval(secs => greatest(p_delay_seconds, 0)), least(greatest(coalesce(p_max_attempts, 5), 1), 50))
  on conflict (dedupe_key) where dedupe_key is not null do nothing
  returning id;
$$;

-- Claim up to p_limit due jobs of a kind for p_lease_seconds (a crashed worker's job comes back after the lease).
create or replace function public.jobs_claim(p_kind text, p_limit integer default 10, p_lease_seconds integer default 120)
returns setof public.jobs
language sql
security definer
set search_path to 'public'
as $$
  with due as (
    select id from public.jobs
    where kind = p_kind
      and ((status = 'queued' and run_after <= now()) or (status = 'running' and locked_until < now()))
    order by run_after
    limit least(greatest(p_limit, 1), 100)
    for update skip locked
  )
  update public.jobs j
  set status = 'running', attempts = j.attempts + 1, locked_until = now() + make_interval(secs => greatest(p_lease_seconds, 10))
  from due where j.id = due.id
  returning j.*;
$$;

create or replace function public.jobs_complete(p_id bigint)
returns void
language sql
security definer
set search_path to 'public'
as $$
  update public.jobs set status = 'done', done_at = now(), locked_until = null, last_error = null where id = p_id;
$$;

-- A failed try: back to the queue after an exponential wait (30 s, 1 min, 2 min…), or dead after max_attempts.
create or replace function public.jobs_fail(p_id bigint, p_error text)
returns void
language sql
security definer
set search_path to 'public'
as $$
  update public.jobs
  set status = case when attempts >= max_attempts then 'dead' else 'queued' end,
      run_after = now() + make_interval(secs => least(30 * power(2, greatest(attempts - 1, 0))::integer, 3600)),
      locked_until = null,
      last_error = left(p_error, 500)
  where id = p_id;
$$;

revoke execute on function public.jobs_enqueue(text, jsonb, text, integer, integer) from public, anon, authenticated;
revoke execute on function public.jobs_claim(text, integer, integer) from public, anon, authenticated;
revoke execute on function public.jobs_complete(bigint) from public, anon, authenticated;
revoke execute on function public.jobs_fail(bigint, text) from public, anon, authenticated;
grant execute on function public.jobs_enqueue(text, jsonb, text, integer, integer) to service_role;
grant execute on function public.jobs_claim(text, integer, integer) to service_role;
grant execute on function public.jobs_complete(bigint) to service_role;
grant execute on function public.jobs_fail(bigint, text) to service_role;

-- system_health: dead jobs and jobs waiting more than 10 minutes.
create or replace function public.system_health()
returns jsonb
language sql
stable
security definer
set search_path to 'public'
as $$
  with expected(job, minutes) as (
    values ('wa-automation-tick', 5), ('wa-campaign-tick', 5), ('wa-bot-followups', 30),
           ('meta-stuck-events', 90), ('wa-webhook-cleanup', 26 * 60)
  ), jobs as (
    select e.job, h.last_run_at, h.last_ok_at, h.last_error_at, h.last_error, h.runs, h.failures,
           (coalesce(h.last_ok_at, timestamptz '2026-12-25 19:10:00+00') < now() - make_interval(mins => e.minutes)) as late,
           (h.last_error_at is not null and (h.last_ok_at is null or h.last_error_at > h.last_ok_at)) as failing
    from expected e left join public.system_heartbeats h on h.job = e.job
  )
  select jsonb_build_object(
    'checked_at', now(),
    'jobs', coalesce((select jsonb_agg(to_jsonb(j) order by j.job) from jobs j), '[]'::jsonb),
    'unprocessed_events', (select count(*) from public.wa_webhook_events where processed_at is null and received_at < now() - interval '10 minutes'),
    'failed_bot_runs_1h', (select count(*) from public.bot_runs where outcome = 'failed' and dry_run = false and created_at > now() - interval '1 hour'),
    'dead_jobs_24h', (select count(*) from public.jobs where status = 'dead' and created_at > now() - interval '24 hours'),
    'waiting_jobs', (select count(*) from public.jobs where status in ('queued', 'running') and created_at < now() - interval '10 minutes'),
    'tracking_started', exists (select 1 from public.system_heartbeats)
  );
$$;
revoke execute on function public.system_health() from public, anon, authenticated;
grant execute on function public.system_health() to service_role;
