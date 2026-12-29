-- Down for 153b (then 153). Run only once no order has status customer_postponed
-- or closed_incomplete (move them back to pending first), or the CHECK fails.
-- 1. The replaced body (migration_function_backups, migration '153b').
do $$
declare r record;
begin
  for r in select definition from public.migration_function_backups where migration = '153b' loop
    execute r.definition;
  end loop;
end $$;
drop trigger if exists trg_orders_postpone_on_status on public.orders;
drop function if exists public.orders_postpone_on_status();
drop function if exists public.postponed_board(uuid);
drop function if exists public.order_postpone_waiting_template();
drop function if exists public.order_postpone_template_status(jsonb);
drop function if exists public.order_postpone_reopen_for_bot(uuid, uuid[]);
drop function if exists public.order_postpone_bot_close(uuid);
drop function if exists public.order_postpone_customer_wrote(uuid, timestamptz);
drop function if exists public.order_postpone_later_pick(uuid, uuid, integer);
drop function if exists public.order_postpone_respond(uuid, uuid, text);
drop function if exists public.order_reopen_incomplete(uuid, text, uuid);
drop function if exists public.order_postpone_staff(uuid, text, timestamptz, uuid);
drop function if exists public.order_postpone_close_due(integer);
drop function if exists public.order_postpone_mark(uuid, text, text, uuid, text);
drop function if exists public.order_postpone_context(uuid);
drop function if exists public.order_postpone_claim_one(uuid, uuid);
drop function if exists public.order_postpone_claim_due(integer, text[]);
drop function if exists public.order_customer_postpone(uuid, text, text, timestamptz, text, text, uuid);
drop function if exists public.postpone_remind_at(text, timestamptz, timestamptz, integer, timestamptz);
drop function if exists public.postpone_fit_hours(timestamptz, timestamptz);
-- The two tables hold the postponement history: keep a copy before dropping them.
drop table if exists public.order_postpone_sends;
drop table if exists public.order_postponements;
delete from public.order_status_transitions
 where (from_status, to_status) in (('pending', 'customer_postponed'), ('requires_human_intervention', 'customer_postponed'),
        ('customer_postponed', 'pending'), ('customer_postponed', 'confirmed'), ('customer_postponed', 'closed_incomplete'),
        ('pending', 'closed_incomplete'), ('closed_incomplete', 'pending'));
alter table public.automation_settings
  drop column if exists postpone_auto_hours,
  drop column if exists postpone_close_days,
  drop column if exists postpone_template_status,
  drop column if exists postpone_template_checked_at;
-- 153: the CHECK without the two statuses.
alter table public.orders
  drop constraint orders_status_check,
  add constraint orders_status_check check (status = any (array['pending','confirmed','shipped','cancelled','requires_human_intervention','internal_return']::text[]));
