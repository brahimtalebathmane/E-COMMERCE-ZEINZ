-- Rollback of 160 / 160b / 160c / 160d (never run automatically; read before running).
--
-- Order of the rollback:
--   1. Deploy the application and wa-bot / wa-automation from the commit before 160
--      (the new code calls the functions dropped below).
--   2. Orders in the two new states go back to what the old code knows:
--        no_answer → pending (confirm_state call_list, call_outcome no_answer).
--      customer_postponed keeps its value (153 knew it).
--   3. Every function body replaced by 160 / 160d is restored from
--      migration_function_backups (migration '160' and '160d').
--   4. The new functions and the trigger are dropped. The new columns, the
--      confirm_tap_retries table and the widened CHECK constraints stay (they
--      are additive and harmless for the old code); drop them by hand if needed.
--   5. The bot rule gets its previous text back ('160d_bot_rules').

begin;

update public.orders
   set status = 'pending', confirm_state = 'call_list', call_outcome = 'no_answer', updated_at = now()
 where status = 'no_answer';

-- 3. Restore the previous bodies (each backup is a full CREATE OR REPLACE FUNCTION).
do $do$
declare r record;
begin
  for r in
    select signature, definition from public.migration_function_backups
     where migration in ('160', '160d') and signature like 'public.%'
     order by saved_at
  loop
    execute r.definition;
  end loop;
end
$do$;

-- 4. New functions and the trigger.
drop trigger if exists trg_orders_auto_cancel_guard on public.orders;
drop function if exists public.orders_auto_cancel_guard();
drop function if exists public.order_display_status(text, timestamptz, text, uuid, text);
drop function if exists public.order_mark_no_answer(uuid, uuid, text);
drop function if exists public.order_no_answer_notice_claim(uuid);
drop function if exists public.order_auto_cancel_resume(integer);
drop function if exists public.order_auto_cancel_claim(integer);
drop function if exists public.order_auto_cancel_check(uuid);
drop function if exists public.order_auto_cancel_done(uuid, boolean, text, text);
drop function if exists public.order_postpone_alert_claim(uuid);
drop function if exists public.order_typed_confirm_target(uuid);
drop function if exists public.confirm_tap_stuck_claim(integer);
drop function if exists public.confirm_tap_retry_done(uuid, text);

-- The transitions added by 160 (the old code never asks for them).
delete from public.order_status_transitions
 where (from_status, to_status) in (
   ('pending', 'no_answer'), ('customer_postponed', 'no_answer'), ('no_answer', 'pending'), ('no_answer', 'confirmed'),
   ('no_answer', 'customer_postponed'), ('no_answer', 'cancelled'), ('customer_postponed', 'cancelled'));

-- 5. The bot rule.
update public.bot_rules r
   set content = b.definition, updated_at = now()
  from public.migration_function_backups b
 where b.migration = '160d_bot_rules' and b.signature = 'bot_rules:' || r.id::text;

commit;
