-- 123_agent_cancel_rate.sql — cancellation rate per delivery agent (owner brief 2026-12-21).
--
-- rate = (cancelled + internal_return) / (shipped + internal_return + cancelled)
-- Counted orders: not deleted, accepted by the agent (accepted_at not null) and
-- currently assigned to that agent. Open orders are not counted. The default
-- agent's orders auto-assigned at delivery without acceptance drop out by the
-- accepted_at rule. Period filter on accepted_at in Africa/Nouakchott time:
--   'all' | 'month' (this calendar month) | '30d' (last 30 days).
-- One call returns every delivery agent (inactive ones too).
-- Down: supabase/rollbacks/123_agent_cancel_rate.down.sql

create or replace function public.delivery_agent_cancel_stats(p_period text default 'all')
returns table (
  agent_id uuid,
  delivered integer,
  returned integer,
  cancelled integer,
  cancelled_by_agent integer,
  cancelled_by_customer integer,
  cancelled_by_admin integer,
  reasons jsonb
)
language sql
stable
security definer
set search_path to 'public'
as $$
  with bounds as (
    select case p_period
             when 'month' then (date_trunc('month', now() at time zone 'Africa/Nouakchott')) at time zone 'Africa/Nouakchott'
             when '30d' then now() - interval '30 days'
             else null
           end as since
  ),
  o as (
    select o.delivery_agent_id, o.status, o.cancel_source, o.cancel_reason
      from public.orders o, bounds b
     where o.deleted_at is null
       and o.delivery_agent_id is not null
       and o.accepted_at is not null
       and o.status in ('shipped', 'internal_return', 'cancelled')
       and (b.since is null or o.accepted_at >= b.since)
  ),
  r as (
    select delivery_agent_id,
           jsonb_agg(jsonb_build_object('source', src, 'reason', cancel_reason, 'count', n) order by src, n desc) as reasons
      from (
        select delivery_agent_id,
               case when cancel_source in ('agent', 'customer') then cancel_source else 'admin' end as src,
               cancel_reason,
               count(*)::int as n
          from o
         where status = 'cancelled'
         group by 1, 2, 3
      ) x
     group by 1
  )
  select tp.id,
         count(o.*) filter (where o.status = 'shipped')::int,
         count(o.*) filter (where o.status = 'internal_return')::int,
         count(o.*) filter (where o.status = 'cancelled')::int,
         count(o.*) filter (where o.status = 'cancelled' and o.cancel_source = 'agent')::int,
         count(o.*) filter (where o.status = 'cancelled' and o.cancel_source = 'customer')::int,
         count(o.*) filter (where o.status = 'cancelled' and (o.cancel_source is null or o.cancel_source not in ('agent', 'customer')))::int,
         coalesce(r.reasons, '[]'::jsonb)
    from public.treasury_parties tp
    left join o on o.delivery_agent_id = tp.id
    left join r on r.delivery_agent_id = tp.id
   where tp.type = 'delivery_agent'
   group by tp.id, r.reasons;
$$;

revoke all on function public.delivery_agent_cancel_stats(text) from public, anon, authenticated;
grant execute on function public.delivery_agent_cancel_stats(text) to service_role;
