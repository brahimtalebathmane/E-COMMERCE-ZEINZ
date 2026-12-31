-- 158: Ads engine data layer (brief 2026-12-31). Read-only functions over the
-- current schema, called by the engine (service role) only.
--
-- Conversation (binding definition): an ad click on WhatsApp — a wa_conversations
-- row with an ad referral (ad_source.source_id, since 2026-11-27) or a
-- whatsapp_ad_clicks row (every click since 2026-09-14). Both sources are read
-- together and the same phone + ad within 7 days counts once (a click counts
-- when the previous click of that phone on that ad is 7 days or more earlier).
--
-- Attributed order: an order whose ad click is within 7 days before its
-- created_at (2 minutes of clock slack), found in this order:
--   1. its conversation (orders.wa_conversation_id → ad_source / ad_referral_at),
--   2. its click id (orders.meta_ctwa_clid → whatsapp_ad_clicks),
--   3. the latest click of the same phone (the order's own ad id first).
-- ordered_at is never used. Days are bucketed in the ad account's timezone.
-- Rollback: rollbacks/158_ads_engine_functions.down.sql

create or replace function public.ads_engine_conversations(p_since date, p_until date, p_tz text)
returns jsonb
language sql
stable
security definer
set search_path to 'public'
as $$
  with bounds as (
    select (p_since::timestamp at time zone p_tz) as t0, ((p_until + 1)::timestamp at time zone p_tz) as t1
  ), ev as (
    select regexp_replace(k.phone, '\D', '', 'g') as ph, k.ad_source_id as ad_id, k.clicked_at as at, null::uuid as product_id
    from public.whatsapp_ad_clicks k, bounds b
    where k.ad_source_id is not null and k.phone is not null
      and k.clicked_at >= b.t0 - interval '7 days' and k.clicked_at < b.t1
    union all
    select regexp_replace(c.wa_id, '\D', '', 'g'), c.ad_source->>'source_id', coalesce(c.ad_referral_at, c.created_at), c.product_id
    from public.wa_conversations c, bounds b
    where c.ad_source->>'source_id' is not null and c.wa_id is not null
      and coalesce(c.ad_referral_at, c.created_at) >= b.t0 - interval '7 days'
      and coalesce(c.ad_referral_at, c.created_at) < b.t1
  ), s as (
    select ev.*, lag(at) over (partition by ph, ad_id order by at) as prev from ev
  ), counted as (
    select s.* from s, bounds b
    where (s.prev is null or s.at - s.prev >= interval '7 days') and s.at >= b.t0
  )
  select jsonb_build_object(
    'daily', coalesce((
      select jsonb_agg(jsonb_build_array(ad_id, day, n))
      from (select ad_id, (at at time zone p_tz)::date as day, count(*) as n from counted group by 1, 2) d
    ), '[]'::jsonb),
    'products', coalesce((
      select jsonb_agg(jsonb_build_array(ad_id, product_id, n))
      from (select ad_id, product_id, count(*) as n from ev where product_id is not null group by 1, 2) p
    ), '[]'::jsonb)
  );
$$;

create or replace function public.ads_engine_orders(p_since date, p_until date, p_tz text)
returns jsonb
language sql
stable
security definer
set search_path to 'public'
as $$
  select coalesce(jsonb_agg(to_jsonb(r)), '[]'::jsonb)
  from (
    select
      o.id,
      o.created_at,
      (o.created_at at time zone p_tz)::date as day,
      o.product_id,
      o.country_id,
      o.status,
      o.confirm_state,
      o.delivery_state,
      o.total_price,
      coalesce(o.quantity, 1) as quantity,
      coalesce(o.unit_cost_price, p.cost_price) as unit_cost,
      o.upsell_items,
      o.delivery_cost,
      o.station_fee,
      o.accepted_at,
      o.cancel_reason,
      o.cancel_source,
      coalesce(h.confirmed_hist, false) as confirmed_hist,
      h.resolved_at,
      fee.fee_sum,
      a.ad_id,
      a.click_at,
      a.src as attribution,
      o.meta_ad_source_id,
      (o.meta_ad_source_id is not null and a.ad_id is null and exists (
         select 1 from public.whatsapp_ad_clicks k2
         where k2.phone = regexp_replace(o.phone, '\D', '', 'g') and k2.ad_source_id = o.meta_ad_source_id
           and k2.clicked_at > o.created_at + interval '2 minutes')
       and not exists (
         select 1 from public.whatsapp_ad_clicks k3
         where k3.phone = regexp_replace(o.phone, '\D', '', 'g') and k3.ad_source_id = o.meta_ad_source_id
           and k3.clicked_at <= o.created_at + interval '2 minutes')
      ) as created_before_click
    from public.orders o
    left join public.products p on p.id = o.product_id
    left join lateral (
      select bool_or(x.new_status = 'confirmed') as confirmed_hist,
             min(x.created_at) filter (where x.new_status in ('shipped', 'cancelled', 'internal_return', 'closed_incomplete')) as resolved_at
      from public.order_status_history x where x.order_id = o.id
    ) h on true
    left join lateral (
      select sum(-t.amount) as fee_sum
      from public.treasury_transactions t
      where t.order_id = o.id and t.order_role = 'delivery_fee' and t.deleted_at is null and t.kind <> 'reversal'
    ) fee on true
    left join lateral (
      select y.ad_id, y.click_at, y.src
      from (
        select c.ad_source->>'source_id' as ad_id, coalesce(c.ad_referral_at, c.created_at) as click_at, 'conversation' as src, 1 as pri
        from public.wa_conversations c
        where c.id = o.wa_conversation_id and c.ad_source->>'source_id' is not null
        union all
        select k.ad_source_id, k.clicked_at, 'ctwa_clid', 2
        from public.whatsapp_ad_clicks k
        where o.meta_ctwa_clid is not null and k.ctwa_clid = o.meta_ctwa_clid and k.ad_source_id is not null
        union all
        select * from (
          select k.ad_source_id, k.clicked_at, 'phone', 3
          from public.whatsapp_ad_clicks k
          where k.phone = regexp_replace(o.phone, '\D', '', 'g') and k.ad_source_id is not null
            and k.clicked_at between o.created_at - interval '7 days' and o.created_at + interval '2 minutes'
          order by (k.ad_source_id = o.meta_ad_source_id) desc nulls last, k.clicked_at desc
          limit 1
        ) ph
      ) y
      where y.click_at between o.created_at - interval '7 days' and o.created_at + interval '2 minutes'
      order by y.pri
      limit 1
    ) a on true
    where o.deleted_at is null
      and o.created_at >= (p_since::timestamp at time zone p_tz)
      and o.created_at < ((p_until + 1)::timestamp at time zone p_tz)
  ) r;
$$;

-- Health inputs the engine cannot read through the REST API cheaply.
create or replace function public.ads_engine_health_inputs(p_since date, p_until date, p_tz text)
returns jsonb
language sql
stable
security definer
set search_path to 'public'
as $$
  with b as (select (p_since::timestamp at time zone p_tz) t0, ((p_until + 1)::timestamp at time zone p_tz) t1)
  select jsonb_build_object(
    'meta_events', (select coalesce(jsonb_object_agg(k, n), '{}'::jsonb) from (
        select event_type || ':' || state as k, count(*) as n from public.meta_event_log l, b
        where l.created_at >= b.t0 and l.created_at < b.t1 group by 1) e),
    'account_spend', (select coalesce(jsonb_object_agg(date::text, amount), '{}'::jsonb) from public.ad_account_spend_daily
        where date between p_since and p_until),
    'treasury_ads', (select coalesce(sum(-t.amount), 0) from public.treasury_transactions t
        join public.treasury_categories c on c.id = t.category_id
        where c.system_key = 'ads' and t.deleted_at is null and t.occurred_on between p_since and p_until),
    'insights_latest_date', (select max(date) from public.ad_insights_daily),
    'insights_latest_as_of', (select max(as_of) from public.ad_insights_daily)
  );
$$;

-- Messages of conversations that did not reach confirmation, for objection
-- classification (customer messages only; redacted in the app before any API call).
create or replace function public.ads_engine_objection_samples(p_product uuid, p_since timestamptz, p_limit integer default 40)
returns jsonb
language sql
stable
security definer
set search_path to 'public'
as $$
  with convs as (
    select c.id, o.cancel_reason
    from public.wa_conversations c
    left join lateral (
      select o2.status, o2.cancel_reason, o2.confirm_state from public.orders o2
      where o2.wa_conversation_id = c.id and o2.deleted_at is null order by o2.created_at desc limit 1
    ) o on true
    where c.product_id = p_product and c.created_at >= p_since and c.ad_source is not null
      and (o.status is null or o.status in ('cancelled', 'closed_incomplete'))
      and coalesce(o.confirm_state, '') <> 'confirmed'
    order by c.created_at desc
    limit least(greatest(p_limit, 1), 80)
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'reason', cv.cancel_reason,
    'texts', (select coalesce(jsonb_agg(m.body order by m.created_at), '[]'::jsonb) from (
       select left(coalesce(wm.text, ''), 300) as body, wm.created_at from public.wa_messages wm
       where wm.conversation_id = cv.id and wm.direction = 'in' and coalesce(wm.text, '') <> ''
       order by wm.created_at limit 8) m)
  )), '[]'::jsonb)
  from convs cv;
$$;

revoke execute on function public.ads_engine_conversations(date, date, text) from public, anon, authenticated;
revoke execute on function public.ads_engine_orders(date, date, text) from public, anon, authenticated;
revoke execute on function public.ads_engine_health_inputs(date, date, text) from public, anon, authenticated;
revoke execute on function public.ads_engine_objection_samples(uuid, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.ads_engine_conversations(date, date, text) to service_role;
grant execute on function public.ads_engine_orders(date, date, text) to service_role;
grant execute on function public.ads_engine_health_inputs(date, date, text) to service_role;
grant execute on function public.ads_engine_objection_samples(uuid, timestamptz, integer) to service_role;

-- system_health: the engine's daily heartbeat ('ads-engine', late after 26 h),
-- and engine jobs (spaced on purpose) left out of 'waiting_jobs'.
insert into public.migration_function_backups (migration, signature, definition)
select '158', 'public.system_health()', pg_get_functiondef('public.system_health()'::regprocedure)
where not exists (select 1 from public.migration_function_backups where migration = '158' and signature = 'public.system_health()');

create or replace function public.system_health()
returns jsonb
language sql
stable security definer
set search_path to 'public'
as $function$
  with expected(job, minutes) as (
    values ('wa-automation-tick', 5), ('wa-campaign-tick', 5), ('wa-bot-followups', 30),
           ('meta-stuck-events', 90), ('wa-webhook-cleanup', 26 * 60), ('ads-engine', 26 * 60)
  ), jobs as (
    select e.job, h.last_run_at, h.last_ok_at, h.last_error_at, h.last_error, h.runs, h.failures,
           (coalesce(h.last_ok_at, case when e.job = 'ads-engine' then now() else timestamptz '2026-12-25 19:10:00+00' end) < now() - make_interval(mins => e.minutes)) as late,
           (h.last_error_at is not null and (h.last_ok_at is null or h.last_error_at > h.last_ok_at)) as failing
    from expected e left join public.system_heartbeats h on h.job = e.job
  )
  select jsonb_build_object(
    'checked_at', now(),
    'jobs', coalesce((select jsonb_agg(to_jsonb(j) order by j.job) from jobs j), '[]'::jsonb),
    'unprocessed_events', (select count(*) from public.wa_webhook_events where processed_at is null and received_at < now() - interval '10 minutes'),
    'failed_bot_runs_1h', (select count(*) from public.bot_runs where outcome = 'failed' and dry_run = false and created_at > now() - interval '1 hour'),
    'dead_jobs_24h', (select count(*) from public.jobs where status = 'dead' and created_at > now() - interval '24 hours'),
    'waiting_jobs', (select count(*) from public.jobs where status in ('queued', 'running') and kind <> 'ads_engine' and created_at < now() - interval '10 minutes'),
    'treasury_issues', public.treasury_integrity(),
    'status_violations_24h', (select count(*) from public.order_status_violations where at > now() - interval '24 hours'),
    'tracking_started', exists (select 1 from public.system_heartbeats)
  );
$function$;
revoke execute on function public.system_health() from public, anon, authenticated;
grant execute on function public.system_health() to service_role;
