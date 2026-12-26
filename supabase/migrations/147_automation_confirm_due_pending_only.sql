-- 147: the order-confirmation reminders (summary after 5 minutes) and the move
-- to the call list after 60 minutes stopped on 2026-12-26 at 14:21 UTC.
--
-- automation_confirm_due (098) picked orders by confirm_state only, oldest
-- first, 50 at a time. Delivered or cancelled orders still on awaiting /
-- reminded_1 / reminded_2 never left that list (planConfirm skips anything not
-- pending), so they filled the 50 places and new orders were never read.
--
-- Only change: status = 'pending'. Same signature, security, search_path,
-- output and grants (create or replace keeps them). confirm_state of old
-- orders is left as it is.

create or replace function public.automation_confirm_due(p_limit integer default 50)
returns jsonb
language sql
stable security definer
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(jsonb_agg(x order by x ->> 'confirm_sent_at'), '[]'::jsonb) from (
    select jsonb_build_object('id', o.id, 'status', o.status, 'confirm_state', o.confirm_state,
             'confirm_sent_at', o.confirm_sent_at, 'confirm_reminders', o.confirm_reminders) x
    from public.orders o
    where o.status = 'pending'
      and o.confirm_state in ('awaiting', 'reminded_1', 'reminded_2')
      and o.deleted_at is null
    order by o.confirm_sent_at
    limit greatest(1, least(p_limit, 200))
  ) s
$function$;
