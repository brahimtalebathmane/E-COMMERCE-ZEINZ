-- Rollback of 128_agent_unlimited_open_orders.sql.
-- Restores the default 5 and the 103 body of automation_agent_open_orders (limit 10).
-- The row's value is put back to 20 (production value before 128); change it in the settings page if needed.

alter table public.automation_settings alter column max_open_orders_per_agent set default 5;
update public.automation_settings set max_open_orders_per_agent = 20 where id and max_open_orders_per_agent is null;

comment on column public.automation_settings.max_open_orders_per_agent is
  'An agent holding this many open orders (accepted / no answer / postponed) gets no new offer. Null = no limit.';

create or replace function public.automation_agent_open_orders(p_agent uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(x order by x ->> 'sort'), '[]'::jsonb) from (
    select jsonb_build_object('id', o.id, 'short_code', o.short_code, 'product_name', p.name_ar,
             'customer_name', o.customer_name, 'delivery_area', o.delivery_area, 'delivery_state', o.delivery_state,
             'postponed_until', o.postponed_until,
             'sort', coalesce(to_char(o.postponed_until, 'YYYYMMDDHH24MI'), to_char(o.accepted_at, 'YYYYMMDDHH24MI'))) x
    from public.orders o join public.products p on p.id = o.product_id
    where o.delivery_agent_id = p_agent and o.deleted_at is null and o.status = 'confirmed'
      and o.delivery_state in ('accepted', 'no_answer', 'postponed')
    order by o.accepted_at
    limit 10
  ) s
$$;

revoke all on function public.automation_agent_open_orders(uuid) from public, anon, authenticated;
grant execute on function public.automation_agent_open_orders(uuid) to service_role;
