-- 133: system health. Every Netlify scheduled function records its last run
-- here (system_heartbeat); system_health() tells the owner, on the admin home,
-- when a job stopped running, when webhook events wait unprocessed, or when
-- bot replies failed. Before this, a stopped automation was noticed only when
-- customers or agents complained.
create table if not exists public.system_heartbeats (
  job text primary key,
  last_run_at timestamptz,
  last_ok_at timestamptz,
  last_error_at timestamptz,
  last_status integer,
  last_error text,
  runs bigint not null default 0,
  failures bigint not null default 0
);
alter table public.system_heartbeats enable row level security;
revoke all on table public.system_heartbeats from anon, authenticated;

create or replace function public.system_heartbeat(p_job text, p_ok boolean, p_status integer default null, p_error text default null)
returns void
language sql
security definer
set search_path to 'public'
as $$
  insert into public.system_heartbeats as h (job, last_run_at, last_ok_at, last_error_at, last_status, last_error, runs, failures)
  values (
    left(p_job, 80), now(),
    case when p_ok then now() end,
    case when p_ok then null else now() end,
    p_status,
    case when p_ok then null else left(p_error, 500) end,
    1,
    case when p_ok then 0 else 1 end
  )
  on conflict (job) do update set
    last_run_at = now(),
    last_ok_at = case when p_ok then now() else h.last_ok_at end,
    last_error_at = case when p_ok then h.last_error_at else now() end,
    last_status = p_status,
    last_error = case when p_ok then h.last_error else left(p_error, 500) end,
    runs = h.runs + 1,
    failures = h.failures + case when p_ok then 0 else 1 end;
$$;

-- Expected interval per job (minutes): a job is "late" after 3 missed runs (5 for the minute ticks).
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
           (coalesce(h.last_ok_at, timestamptz '2026-12-25 19:10:00+00') < now() - make_interval(mins => e.minutes)) as late,  -- no run yet: counted from the heartbeat deploy (19:10 UTC)
           (h.last_error_at is not null and (h.last_ok_at is null or h.last_error_at > h.last_ok_at)) as failing
    from expected e left join public.system_heartbeats h on h.job = e.job
  )
  select jsonb_build_object(
    'checked_at', now(),
    'jobs', coalesce((select jsonb_agg(to_jsonb(j) order by j.job) from jobs j), '[]'::jsonb),
    'unprocessed_events', (select count(*) from public.wa_webhook_events where processed_at is null and received_at < now() - interval '10 minutes'),
    'failed_bot_runs_1h', (select count(*) from public.bot_runs where outcome = 'failed' and dry_run = false and created_at > now() - interval '1 hour'),
    'tracking_started', exists (select 1 from public.system_heartbeats)
  );
$$;

revoke execute on function public.system_heartbeat(text, boolean, integer, text) from public, anon, authenticated;
revoke execute on function public.system_health() from public, anon, authenticated;
grant execute on function public.system_heartbeat(text, boolean, integer, text) to service_role;
grant execute on function public.system_health() to service_role;
