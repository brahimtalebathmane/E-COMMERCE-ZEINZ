-- 101_automation_daily_report.sql
-- Automation track 1, phase 4 (owner brief 2026-12-02): G — the daily report
-- (a panel page, always available; the 22:00 WhatsApp summary to the owner
-- only while automation_settings.daily_report_enabled).
--
-- ADDITIVE ONLY: two read-only report functions and one compare-and-set on
-- automation_settings.last_report_on (098). No table or data change.
-- Down: rollbacks/101_automation_daily_report.down.sql

-- One day (Nouakchott = UTC) of the local-operations country's orders.
create or replace function public.automation_daily_report(p_day date)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with day_orders as (
    select o.*, coalesce(p.discount_price, p.price) as catalog_price, p.name_ar as product_name
    from public.orders o
    join public.products p on p.id = o.product_id
    where o.deleted_at is null
      and public.is_local_operations_country(o.country_id)
      and o.ordered_at >= p_day::timestamp at time zone 'UTC'
      and o.ordered_at < (p_day + 1)::timestamp at time zone 'UTC'
  ),
  cancelled_today as (
    select o.id, o.cancel_reason
    from public.orders o
    join public.order_status_history h on h.order_id = o.id and h.new_status = 'cancelled'
    where o.deleted_at is null and o.status = 'cancelled'
      and public.is_local_operations_country(o.country_id)
      and h.created_at >= p_day::timestamp at time zone 'UTC'
      and h.created_at < (p_day + 1)::timestamp at time zone 'UTC'
  ),
  discounted as (
    select product_id, product_name,
           count(*)::int as orders,
           round(avg(catalog_price - unit_price), 2) as avg_discount
    from day_orders
    where unit_price is not null and unit_price < catalog_price
    group by product_id, product_name
  ),
  agents as (
    select p.id, p.name,
           coalesce(h.cash_held, 0) as cash_held,
           coalesce((select sum(coalesce(u.delivery_cost, 0)) from public.treasury_unsettled_orders u where u.delivery_agent_id = p.id), 0) as fees_due,
           coalesce((select count(*) from public.orders o where o.delivery_agent_id = p.id and o.status = 'shipped'
                       and o.shipped_at >= p_day::timestamp at time zone 'UTC' and o.shipped_at < (p_day + 1)::timestamp at time zone 'UTC'), 0) as delivered_today
    from public.treasury_parties p
    left join public.treasury_agent_holdings h on h.party_id = p.id
    where p.type = 'delivery_agent' and p.is_active
  )
  select jsonb_build_object(
    'day', p_day,
    'orders', (select count(*) from day_orders),
    'confirmed', (select count(*) from day_orders where status in ('confirmed', 'shipped', 'internal_return')),
    'delivered', (select count(*) from day_orders where status in ('shipped', 'internal_return')),
    'cancelled', (select count(*) from day_orders where status = 'cancelled'),
    'pending', (select count(*) from day_orders where status in ('pending', 'requires_human_intervention')),
    'confirmation_rate', (select case when count(*) = 0 then null else round(100.0 * count(*) filter (where status in ('confirmed', 'shipped', 'internal_return')) / count(*), 1) end from day_orders),
    'delivery_rate', (select case when count(*) filter (where status in ('confirmed', 'shipped', 'internal_return')) = 0 then null
                         else round(100.0 * count(*) filter (where status in ('shipped', 'internal_return'))
                                    / count(*) filter (where status in ('confirmed', 'shipped', 'internal_return')), 1) end from day_orders),
    'cancellations_by_reason', coalesce((select jsonb_object_agg(coalesce(cancel_reason, 'unknown'), n)
                                          from (select cancel_reason, count(*) as n from cancelled_today group by cancel_reason) c), '{}'::jsonb),
    'postponed', (select count(*) from public.orders o where o.deleted_at is null and o.delivery_state = 'postponed' and o.status = 'confirmed'),
    'unaccepted', (select count(*) from public.orders o where o.deleted_at is null and o.delivery_state = 'offered'
                     and o.delivery_agent_id is null and o.status = 'confirmed'),
    'discounted', coalesce((select jsonb_agg(to_jsonb(d) order by d.orders desc) from discounted d), '[]'::jsonb),
    'agents', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'cash_held', a.cash_held, 'fees_due', a.fees_due,
                                                            'delivered_today', a.delivered_today) order by a.cash_held desc) from agents a), '[]'::jsonb),
    'cash_held_total', (select coalesce(sum(cash_held), 0) from agents),
    'fees_due_total', (select coalesce(sum(fees_due), 0) from agents)
  )
$$;

-- The 22:00 WhatsApp summary goes once per day.
create or replace function public.automation_mark_report_sent(p_day date)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ok boolean;
begin
  update public.automation_settings set last_report_on = p_day
   where id and (last_report_on is null or last_report_on < p_day)
  returning true into v_ok;
  return coalesce(v_ok, false);
end;
$$;

revoke all on function public.automation_daily_report(date) from public, anon, authenticated;
revoke all on function public.automation_mark_report_sent(date) from public, anon, authenticated;
grant execute on function public.automation_daily_report(date) to service_role;
grant execute on function public.automation_mark_report_sent(date) to service_role;
