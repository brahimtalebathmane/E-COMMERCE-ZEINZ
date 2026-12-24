-- 128_agent_unlimited_open_orders.sql
-- Owner brief 2026-12-24: a delivery agent can take and accept any number of
-- open orders, and «طلباتي» shows all of them (paged by wa-bot, 9 per page).
--
-- 1. automation_settings.max_open_orders_per_agent: default null (= no limit),
--    and the current row set to null. The column, its check (null or 1..50)
--    and the setting stay: a number is still an optional limit.
-- 2. automation_agent_open_orders(uuid): the same fields, conditions, order
--    and grants as 103 (production body checked identical to 103 before),
--    without "limit 10".
-- dispatch_claim_order is NOT touched (first agent to accept takes the order).
-- Down: rollbacks/128_agent_unlimited_open_orders.down.sql

alter table public.automation_settings alter column max_open_orders_per_agent set default null;
update public.automation_settings set max_open_orders_per_agent = null where id;

comment on column public.automation_settings.max_open_orders_per_agent is
  'Optional: an agent holding this many open orders (accepted / no answer / postponed) gets no new offer. Null (default, 128) = no limit.';

create or replace function public.automation_agent_open_orders(p_agent uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  -- 128: no row limit (wa-bot pages «طلباتي»).
  select coalesce(jsonb_agg(x order by x ->> 'sort'), '[]'::jsonb) from (
    select jsonb_build_object('id', o.id, 'short_code', o.short_code, 'product_name', p.name_ar,
             'customer_name', o.customer_name, 'delivery_area', o.delivery_area, 'delivery_state', o.delivery_state,
             'postponed_until', o.postponed_until,
             'sort', coalesce(to_char(o.postponed_until, 'YYYYMMDDHH24MI'), to_char(o.accepted_at, 'YYYYMMDDHH24MI'))) x
    from public.orders o join public.products p on p.id = o.product_id
    where o.delivery_agent_id = p_agent and o.deleted_at is null and o.status = 'confirmed'
      and o.delivery_state in ('accepted', 'no_answer', 'postponed')
    order by o.accepted_at
  ) s
$$;

revoke all on function public.automation_agent_open_orders(uuid) from public, anon, authenticated;
grant execute on function public.automation_agent_open_orders(uuid) to service_role;
