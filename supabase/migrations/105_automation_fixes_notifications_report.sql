-- 105_automation_fixes_notifications_report.sql
-- Automation track 1 fixes, phase 4 (owner brief 2026-12-03): sections 9
-- (which pushes the team gets: one on/off per kind) and 10 (the daily report
-- rebuilt so the owner needs neither the app nor WhatsApp to know the day).
--
-- ADDITIVE ONLY: two settings columns (defaults = the brief's list), one new
-- read-only report function (101's automation_daily_report stays as it was).
-- No DROP, no RENAME, no type change, no DELETE, no UPDATE of existing data.
-- Down: rollbacks/105_automation_fixes_notifications_report.down.sql

alter table public.automation_settings
  -- { "<kind>": true|false }; a kind not listed takes its default (NOTIFY_KINDS in the code).
  add column if not exists notify_kinds jsonb not null default '{}'::jsonb,
  -- The report's thresholds (section 10.3), editable in the automation page.
  add column if not exists report_thresholds jsonb not null default
    '{"human_reply_minutes":15,"confirmed_unassigned_minutes":30,"pending_hours":2,"agent_cash_days":1,"stale_hours":24}'::jsonb;

comment on column public.automation_settings.notify_kinds is
  'Push kinds on/off (brief 2026-12-03 §9). Missing kind = its default: call_list, needs_attention, voice, bot_notice, dispatch, postponed_due, parse_failed, customer_cancel, wallet_payment, delivered, automation_error on; new_order, meta_failure off.';
comment on column public.automation_settings.report_thresholds is
  'Daily report thresholds (§10.3): human_reply_minutes, confirmed_unassigned_minutes, pending_hours, agent_cash_days, stale_hours.';

-- The rebuilt daily report. p_day = the day (Nouakchott = UTC); "now"
-- sections (open problems) are as of the call.
create or replace function public.automation_daily_report_v2(p_day date)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with
  th as (
    select coalesce((a.report_thresholds ->> 'human_reply_minutes')::int, 15) as reply_min,
           coalesce((a.report_thresholds ->> 'confirmed_unassigned_minutes')::int, 30) as unassigned_min,
           coalesce((a.report_thresholds ->> 'pending_hours')::int, 2) as pending_h,
           coalesce((a.report_thresholds ->> 'agent_cash_days')::int, 1) as cash_days,
           coalesce((a.report_thresholds ->> 'stale_hours')::int, 24) as stale_h
    from (select 1) x left join public.automation_settings a on a.id
  ),
  bounds as (select p_day::timestamp at time zone 'UTC' as d0, (p_day + 1)::timestamp at time zone 'UTC' as d1),
  staff as (select p.id, coalesce(nullif(btrim(p.display_name), ''), p.email, 'موظف') as name from public.profiles p),
  lo as (
    select o.*, p.name_ar as product_name, coalesce(p.discount_price, p.price) as catalog_price,
           coalesce('#' || o.short_code, '#' || upper(left(o.id::text, 6))) as code
    from public.orders o join public.products p on p.id = o.product_id
    where o.deleted_at is null and public.is_local_operations_country(o.country_id)
  ),
  day_orders as (select lo.* from lo, bounds b where lo.ordered_at >= b.d0 and lo.ordered_at < b.d1),
  shipped_today as (select lo.* from lo, bounds b where lo.status = 'shipped' and lo.shipped_at >= b.d0 and lo.shipped_at < b.d1),
  status_today as (
    select h.*, lo.code, lo.product_name
    from public.order_status_history h join lo on lo.id = h.order_id, bounds b
    where h.created_at >= b.d0 and h.created_at < b.d1
  ),
  last_confirm as (
    select distinct on (h.order_id) h.order_id, h.created_at, h.changed_by
    from public.order_status_history h where h.new_status = 'confirmed'
    order by h.order_id, h.created_at desc
  ),
  cancelled_today as (
    select distinct on (s.order_id) s.order_id, s.changed_by, s.created_at
    from status_today s where s.new_status = 'cancelled'
    order by s.order_id, s.created_at desc
  ),
  -- 2. Open problems (now).
  p_attention as (
    select c.id as conversation_id, coalesce(c.customer_name, c.wa_id) as name, c.attention_reason as reason, coalesce(c.attention_at, c.updated_at) as since
    from public.wa_conversations c
    where c.needs_attention and coalesce(c.attention_reason, '') not like '%صوتية%'
    order by coalesce(c.attention_at, c.updated_at) limit 50
  ),
  p_voice as (
    select c.id as conversation_id, coalesce(c.customer_name, c.wa_id) as name, coalesce(c.attention_at, c.updated_at) as since
    from public.wa_conversations c
    where c.needs_attention and c.attention_reason like '%صوتية%'
    order by coalesce(c.attention_at, c.updated_at) limit 50
  ),
  p_call as (
    select lo.id, lo.code, lo.product_name as product, lo.customer_name as customer, lo.wa_conversation_id as conversation_id, lo.ordered_at as since
    from lo where lo.status = 'pending' and lo.confirm_state = 'call_list' order by lo.ordered_at limit 50
  ),
  p_unaccepted as (
    select lo.id, lo.code, lo.product_name as product, lo.delivery_area as area, lc.created_at as confirmed_at
    from lo left join last_confirm lc on lc.order_id = lo.id
    where lo.status = 'confirmed' and lo.delivery_agent_id is null
    order by lc.created_at nulls first limit 50
  ),
  p_overdue as (
    select lo.id, lo.code, lo.product_name as product, lo.postponed_until as until, tp.name as agent
    from lo left join public.treasury_parties tp on tp.id = lo.delivery_agent_id
    where lo.status in ('pending', 'confirmed', 'requires_human_intervention') and lo.postponed_until < now()
      and coalesce(lo.delivery_state, '') not in ('delivered', 'cancelled')
    order by lo.postponed_until limit 50
  ),
  p_payment as (
    select lo.id, lo.code, lo.product_name as product, lo.total_price as total, lo.delivery_area as area
    from lo where lo.payment_state = 'awaiting_payment' and lo.status in ('confirmed', 'shipped')
    order by lo.ordered_at limit 50
  ),
  p_old_pending as (
    select lo.id, lo.code, lo.product_name as product, lo.customer_name as customer, lo.ordered_at
    from lo, th where lo.status = 'pending' and lo.ordered_at < now() - make_interval(hours => th.pending_h)
    order by lo.ordered_at limit 50
  ),
  -- 3. Staff errors and delays.
  staff_out as (
    select m.id, m.conversation_id, m.sent_at
    from public.wa_messages m, bounds b
    where m.direction = 'out' and m.sender = 'staff' and not m.is_history and m.sent_at >= b.d0 and m.sent_at < b.d1
  ),
  s_slow as (
    select so.conversation_id, coalesce(c.customer_name, c.wa_id) as name,
           round(extract(epoch from so.sent_at - fi.sent_at) / 60)::int as minutes, so.sent_at as replied_at
    from staff_out so
    join public.wa_conversations c on c.id = so.conversation_id
    cross join lateral (
      select max(m.sent_at) as at from public.wa_messages m
      where m.conversation_id = so.conversation_id and m.direction = 'out' and m.sent_at < so.sent_at and not m.is_history
    ) prev
    cross join lateral (
      select min(m.sent_at) as sent_at from public.wa_messages m
      where m.conversation_id = so.conversation_id and m.direction = 'in' and not m.is_history
        and m.sent_at < so.sent_at and (prev.at is null or m.sent_at > prev.at)
    ) fi, th
    where fi.sent_at is not null and so.sent_at - fi.sent_at > make_interval(mins => th.reply_min)
    order by 3 desc limit 30
  ),
  s_waiting as (
    -- Chats waiting for a person right now, past the threshold.
    select c.id as conversation_id, coalesce(c.customer_name, c.wa_id) as name,
           round(extract(epoch from now() - li.sent_at) / 60)::int as minutes
    from public.wa_conversations c
    cross join lateral (
      select m.sent_at, m.direction from public.wa_messages m
      where m.conversation_id = c.id and not m.is_history order by m.sent_at desc limit 1
    ) li, th
    where (c.needs_attention or c.mode = 'human') and li.direction = 'in'
      and li.sent_at < now() - make_interval(mins => th.reply_min)
    order by li.sent_at limit 30
  ),
  s_unassigned as (
    select lo.id, lo.code, lo.product_name as product,
           round(extract(epoch from now() - lc.created_at) / 60)::int as minutes, st.name as confirmed_by
    from lo join last_confirm lc on lc.order_id = lo.id
    left join staff st on st.id = lc.changed_by, th
    where lo.status = 'confirmed' and lo.delivery_agent_id is null
      and lc.created_at < now() - make_interval(mins => th.unassigned_min)
    order by lc.created_at limit 50
  ),
  s_price as (
    select pc.order_id as id, lo.code, lo.product_name as product, pc.old_total, pc.new_total, pc.source,
           coalesce(st.name, tp.name, case pc.source when 'bot' then 'البوت' else '—' end) as by, pc.created_at as at
    from public.order_price_changes pc join lo on lo.id = pc.order_id
    left join staff st on st.id = pc.changed_by
    left join public.treasury_parties tp on tp.id = pc.changed_by_agent_id, bounds b
    where pc.created_at >= b.d0 and pc.created_at < b.d1
    order by pc.created_at limit 100
  ),
  s_cancel_no_reason as (
    select lo.id, lo.code, lo.product_name as product, coalesce(st.name, tp.name, '—') as by
    from cancelled_today ct join lo on lo.id = ct.order_id
    left join staff st on st.id = ct.changed_by
    left join public.treasury_parties tp on tp.id = lo.delivery_agent_id and lo.cancel_source = 'agent'
    where lo.status = 'cancelled' and lo.cancel_reason is null and nullif(btrim(coalesce(lo.cancel_note, '')), '') is null
    limit 50
  ),
  s_shipped_incomplete as (
    select st_.id, st_.code, st_.product_name as product, st_.delivery_agent_id is null as no_agent, st_.delivery_cost is null as no_cost,
           (select s.name from status_today h join staff s on s.id = h.changed_by
             where h.order_id = st_.id and h.new_status = 'shipped' order by h.created_at desc limit 1) as by
    from shipped_today st_
    join public.products p on p.id = st_.product_id
    where p.fulfillment_type = 'owned' and (st_.delivery_agent_id is null or st_.delivery_cost is null)
    limit 50
  ),
  s_stock_negative as (
    select p.name_ar as product, sum(m.quantity)::int as on_hand
    from public.inventory_movements m join public.products p on p.id = m.product_id
    group by p.id, p.name_ar having sum(m.quantity) < 0
  ),
  s_stock_missing as (
    select st_.id, st_.code, st_.product_name as product
    from shipped_today st_
    join public.products p on p.id = st_.product_id
    join public.inventory_settings i on i.country_id = st_.country_id
    where p.fulfillment_type = 'owned' and st_.shipped_at >= i.go_live_at
      and not exists (select 1 from public.inventory_movements m where m.order_id = st_.id and m.type = 'sale_out')
    limit 50
  ),
  s_cash_late as (
    select tp.name as agent, sum(u.total_price) as amount, count(*)::int as orders, min(u.shipped_at) as oldest
    from public.treasury_unsettled_orders u join public.treasury_parties tp on tp.id = u.delivery_agent_id, th
    where u.kind = 'sale' and u.shipped_at < now() - make_interval(days => th.cash_days)
    group by tp.name order by 2 desc
  ),
  s_stale as (
    select lo.id, lo.code, lo.product_name as product, lo.status,
           round(extract(epoch from now() - coalesce(lh.at, lo.ordered_at)) / 3600)::int as hours
    from lo
    left join lateral (select max(h.created_at) as at from public.order_status_history h where h.order_id = lo.id) lh on true, th
    where lo.status in ('pending', 'confirmed', 'requires_human_intervention')
      and coalesce(lh.at, lo.ordered_at) < now() - make_interval(hours => th.stale_h)
    order by coalesce(lh.at, lo.ordered_at) limit 50
  ),
  -- 4. Per agent (the day).
  ev as (
    select e.* from public.order_delivery_events e, bounds b where e.created_at >= b.d0 and e.created_at < b.d1
  ),
  agents as (
    select tp.id, tp.name,
      (select count(*) from lo, bounds b where lo.delivery_agent_id = tp.id and lo.accepted_at >= b.d0 and lo.accepted_at < b.d1)::int as accepted,
      (select count(*) from shipped_today s where s.delivery_agent_id = tp.id)::int as delivered,
      (select count(*) from ev where ev.agent_id = tp.id and ev.action = 'cancelled')::int as cancelled,
      (select count(*) from ev where ev.agent_id = tp.id and ev.to_state = 'no_answer')::int as no_answer,
      (select count(*) from ev where ev.agent_id = tp.id and ev.to_state = 'postponed')::int as postponed,
      coalesce((select h.cash_held from public.treasury_agent_holdings h where h.party_id = tp.id), 0) as cash_due,
      coalesce((select sum(coalesce(u.delivery_cost, 0)) from public.treasury_unsettled_orders u where u.delivery_agent_id = tp.id), 0) as fees_due
    from public.treasury_parties tp
    where tp.type = 'delivery_agent' and tp.is_active
  ),
  -- 5. Cancellations of the day, with the notes.
  c_list as (
    select lo.id, lo.code, lo.product_name as product, coalesce(lo.cancel_reason, 'unknown') as reason,
           lo.cancel_source as source, lo.cancel_note as note, tp.name as agent
    from cancelled_today ct join lo on lo.id = ct.order_id
    left join public.treasury_parties tp on tp.id = lo.delivery_agent_id
    where lo.status = 'cancelled'
    order by ct.created_at
  ),
  -- 6. Negotiation (orders of the day below the catalog price).
  neg as (
    select product_id, product_name, count(*)::int as orders, round(avg(catalog_price - unit_price), 2) as avg_discount
    from day_orders where unit_price is not null and unit_price < catalog_price
    group by product_id, product_name
  ),
  summary as (
    select
      (select count(*) from day_orders)::int as orders,
      (select count(*) from day_orders where status in ('confirmed', 'shipped', 'internal_return'))::int as confirmed,
      (select count(*) from day_orders where status in ('shipped', 'internal_return'))::int as delivered_of_day,
      (select count(*) from shipped_today)::int as delivered,
      (select count(*) from c_list)::int as cancelled,
      (select coalesce(sum(total_price), 0) from shipped_today) as sales,
      (select coalesce(sum(total_price - coalesce(unit_cost_price, 0) * quantity - coalesce(delivery_cost, 0)), 0) from shipped_today) as profit
  )
  select jsonb_build_object(
    'day', p_day,
    'generated_at', now(),
    'thresholds', (select to_jsonb(th) from th),
    'summary', (select jsonb_build_object(
        'orders', s.orders, 'confirmed', s.confirmed,
        'confirmation_rate', case when s.orders = 0 then null else round(100.0 * s.confirmed / s.orders, 1) end,
        'delivered', s.delivered,
        'delivery_rate', case when s.confirmed = 0 then null else round(100.0 * s.delivered_of_day / s.confirmed, 1) end,
        'cancelled', s.cancelled, 'sales', s.sales, 'profit', round(s.profit, 2)) from summary s),
    'problems', jsonb_build_object(
      'needs_attention', coalesce((select jsonb_agg(to_jsonb(x)) from p_attention x), '[]'::jsonb),
      'voice', coalesce((select jsonb_agg(to_jsonb(x)) from p_voice x), '[]'::jsonb),
      'call_list', coalesce((select jsonb_agg(to_jsonb(x)) from p_call x), '[]'::jsonb),
      'unaccepted', coalesce((select jsonb_agg(to_jsonb(x)) from p_unaccepted x), '[]'::jsonb),
      'overdue_postponed', coalesce((select jsonb_agg(to_jsonb(x)) from p_overdue x), '[]'::jsonb),
      'awaiting_payment', coalesce((select jsonb_agg(to_jsonb(x)) from p_payment x), '[]'::jsonb),
      'old_pending', coalesce((select jsonb_agg(to_jsonb(x)) from p_old_pending x), '[]'::jsonb),
      'total', (select count(*) from p_attention) + (select count(*) from p_voice) + (select count(*) from p_call)
             + (select count(*) from p_unaccepted) + (select count(*) from p_overdue) + (select count(*) from p_payment)
             + (select count(*) from p_old_pending)),
    'staff', jsonb_build_object(
      'slow_replies', coalesce((select jsonb_agg(to_jsonb(x)) from s_slow x), '[]'::jsonb),
      'waiting_now', coalesce((select jsonb_agg(to_jsonb(x)) from s_waiting x), '[]'::jsonb),
      'unassigned', coalesce((select jsonb_agg(to_jsonb(x)) from s_unassigned x), '[]'::jsonb),
      'price_edits', coalesce((select jsonb_agg(to_jsonb(x)) from s_price x), '[]'::jsonb),
      'cancels_without_reason', coalesce((select jsonb_agg(to_jsonb(x)) from s_cancel_no_reason x), '[]'::jsonb),
      'shipped_incomplete', coalesce((select jsonb_agg(to_jsonb(x)) from s_shipped_incomplete x), '[]'::jsonb),
      'stock_negative', coalesce((select jsonb_agg(to_jsonb(x)) from s_stock_negative x), '[]'::jsonb),
      'stock_missing', coalesce((select jsonb_agg(to_jsonb(x)) from s_stock_missing x), '[]'::jsonb),
      'agent_cash_late', coalesce((select jsonb_agg(to_jsonb(x)) from s_cash_late x), '[]'::jsonb),
      'stale', coalesce((select jsonb_agg(to_jsonb(x)) from s_stale x), '[]'::jsonb)),
    'agents', coalesce((select jsonb_agg(to_jsonb(a) order by a.delivered desc, a.name) from agents a), '[]'::jsonb),
    'cancellations', jsonb_build_object(
      'by_reason', coalesce((select jsonb_object_agg(reason, n) from (select reason, count(*) as n from c_list group by reason) r), '{}'::jsonb),
      'list', coalesce((select jsonb_agg(to_jsonb(x)) from c_list x), '[]'::jsonb)),
    'negotiation', coalesce((select jsonb_agg(to_jsonb(n) order by n.orders desc) from neg n), '[]'::jsonb)
  )
$$;

revoke all on function public.automation_daily_report_v2(date) from public, anon, authenticated;
grant execute on function public.automation_daily_report_v2(date) to service_role;
