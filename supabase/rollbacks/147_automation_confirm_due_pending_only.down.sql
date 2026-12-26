-- Rollback of 147 (not applied automatically): the 098 body, without status = 'pending'.
-- Warning: this brings back the stall (old delivered / cancelled orders fill the 50 places).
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
    where o.confirm_state in ('awaiting', 'reminded_1', 'reminded_2') and o.deleted_at is null
    order by o.confirm_sent_at
    limit greatest(1, least(p_limit, 200))
  ) s
$function$;
