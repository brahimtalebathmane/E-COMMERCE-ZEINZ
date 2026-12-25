-- 137: treasury as double entry, read side (phase 3 of the review). Additive:
-- treasury_transactions is not touched.
-- * treasury_journal_v: every transaction as two lines that sum to zero: the cash
--   account (+amount = money in) and its counterpart (the category, the party, or
--   "transfer" for the other leg of a transfer). Reports and an accountant can read
--   the books as debit/credit from here.
-- * treasury_integrity(): checks that must always hold: each transfer group sums to
--   zero, each reversal cancels its original exactly. Any break shows on the owner's
--   health card (system_health.treasury_issues).
create or replace view public.treasury_journal_v with (security_invoker = true) as
select t.id as transaction_id, t.created_at, 1 as leg, 'account'::text as side_kind, t.account_id::text as side_id, t.amount
from public.treasury_transactions t where t.deleted_at is null
union all
select t.id, t.created_at, 2,
       case when t.transfer_group_id is not null then 'transfer' when t.party_id is not null then 'party' else 'category' end,
       coalesce(case when t.transfer_group_id is not null then t.transfer_group_id::text end, t.party_id::text, t.category_id::text),
       -t.amount
from public.treasury_transactions t where t.deleted_at is null;
revoke all on public.treasury_journal_v from anon;
grant select on public.treasury_journal_v to authenticated;

create or replace function public.treasury_integrity()
returns jsonb
language sql
stable
security definer
set search_path to 'public'
as $$
  select jsonb_build_object(
    'unbalanced_transfers', (select count(*) from (select transfer_group_id from public.treasury_transactions
                               where transfer_group_id is not null and deleted_at is null group by 1 having sum(amount) <> 0) x),
    'broken_reversals', (select count(*) from public.treasury_transactions r join public.treasury_transactions o on o.id = r.reverses_id
                          where r.deleted_at is null and o.deleted_at is null and r.amount + o.amount <> 0),
    'journal_imbalance', (select coalesce(sum(amount), 0) from public.treasury_journal_v),
    'owner_deleted_7d', (select count(*) from public.treasury_transactions where deleted_at > now() - interval '7 days')
  );
$$;
revoke execute on function public.treasury_integrity() from public, anon, authenticated;
grant execute on function public.treasury_integrity() to service_role;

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
    'treasury_issues', public.treasury_integrity(),
    'status_violations_24h', (select count(*) from public.order_status_violations where at > now() - interval '24 hours'),
    'tracking_started', exists (select 1 from public.system_heartbeats)
  );
$$;
revoke execute on function public.system_health() from public, anon, authenticated;
grant execute on function public.system_health() to service_role;
