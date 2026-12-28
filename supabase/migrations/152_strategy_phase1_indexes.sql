-- 152: strategy 2026-12-28, phase 1 (speed). Additive only: two indexes and a
-- fixed search_path on one pure function. No table, row, policy or function
-- body changes; every result stays identical.
--
-- The two indexes were first built on production with CREATE INDEX
-- CONCURRENTLY (no write lock on wa_messages / bot_runs); IF NOT EXISTS keeps
-- this file a no-op there and builds them on a fresh database.
--
-- 1. automation_daily_report_v2 (daily report, read by the 5-minute report
--    page cache and by wa-automation): its staff_out CTE (staff messages of the
--    day) walked the second column of wa_messages_conversation_sent_at_idx
--    (537 ms). Partial index on sent_at for staff messages only.
--    Report: 3,012 ms -> ~170 ms (measured 2026-12-28).
create index if not exists wa_messages_staff_out_sent_at_idx
  on public.wa_messages (sent_at)
  where direction = 'out' and sender = 'staff' and not is_history;

-- 2. bot_cost_by_day (bot settings page): covering index, so the 30-day sum is
--    an index-only scan instead of reading every wide bot_runs row.
--    1,173 ms -> 10-18 ms (measured 2026-12-28).
create index if not exists bot_runs_created_cost_idx
  on public.bot_runs (created_at)
  include (dry_run, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd);

-- 3. Security advisor "function_search_path_mutable": pin the search_path of a
--    pure regex function (no table access, same result).
alter function public.marketing_recipient_level_error(text) set search_path = public, pg_temp;
