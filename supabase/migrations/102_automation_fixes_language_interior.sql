-- 102_automation_fixes_language_interior.sql
-- Automation track 1 fixes, phase 1 (owner brief 2026-12-03): sections 1
-- (French chats get French automatic messages), 2 (interior: delivery free,
-- the station fee is OUR cost, inside delivery_cost) and 4 (delivery time).
--
-- ADDITIVE ONLY: one new read function, one replaced function (same
-- signature), column comments, and the owner's rule-text edits (the one
-- exception the brief allows): every rule is snapshotted in
-- bot_rules_history BEFORE it is edited, and an edit only replaces an exact
-- sentence (a rule already edited by hand is left as it is).
-- No DROP, no RENAME, no type change, no DELETE; no UPDATE of orders.
-- Down: rollbacks/102_automation_fixes_language_interior.down.sql

-- 1. The chat's language (customer button answers in the chat's language) --
create or replace function public.automation_conversation_brief(p_conversation uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object('id', c.id, 'language', c.language, 'wa_id', c.wa_id, 'area', c.area)
  from public.wa_conversations c where c.id = p_conversation
$$;
revoke all on function public.automation_conversation_brief(uuid) from public, anon, authenticated;
grant execute on function public.automation_conversation_brief(uuid) to service_role;

-- 2. Interior station fee = a cost of ours -----------------------------------
comment on column public.orders.station_fee is
  'Interior station fee (automation D). Since 102 it is OUR cost: never inside total_price (the customer pays the product only), counted in delivery_cost (agent fee + station fee).';

-- After the app changed the status for an agent: as in 099, plus the station
-- fee in delivery_cost. delivery_cost is set when it is empty or still holds
-- only the station fee written at order time (a cost the panel set by hand is
-- never overwritten).
create or replace function public.automation_after_agent_transition(p_order uuid, p_agent uuid, p_status text, p_cancel_reason text default null)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_fee numeric;
  v_from text;
  v_station numeric;
  v_cost numeric;
begin
  update public.order_status_history
     set changed_by_agent_id = p_agent
   where id = (select h.id from public.order_status_history h
                where h.order_id = p_order and h.new_status = p_status and h.changed_by is null and h.changed_by_agent_id is null
                order by h.created_at desc limit 1);
  select default_delivery_fee into v_fee from public.treasury_parties where id = p_agent;
  select delivery_state, coalesce(station_fee, 0), delivery_cost into v_from, v_station, v_cost from public.orders where id = p_order;
  update public.orders
     set delivery_state = case p_status when 'shipped' then 'delivered' when 'cancelled' then 'cancelled' else delivery_state end,
         cancel_reason = case when p_status = 'cancelled' and p_cancel_reason in ('refused', 'price', 'changed_mind', 'unreachable', 'wrong_number', 'other')
                              then p_cancel_reason else cancel_reason end,
         delivery_cost = case
           when p_status = 'shipped' and (v_cost is null or (v_station > 0 and v_cost = v_station))
             then case when v_fee is null and v_station = 0 then delivery_cost else coalesce(v_fee, 0) + v_station end
           else delivery_cost end
   where id = p_order;
  insert into public.order_delivery_events (order_id, agent_id, action, from_state, to_state, detail)
  values (p_order, p_agent, p_status, v_from,
          case p_status when 'shipped' then 'delivered' when 'cancelled' then 'cancelled' else v_from end,
          jsonb_build_object('cancel_reason', p_cancel_reason, 'delivery_fee', v_fee, 'station_fee', nullif(v_station, 0)));
end;
$$;
revoke all on function public.automation_after_agent_transition(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.automation_after_agent_transition(uuid, uuid, text, text) to service_role;

-- 3. Rule texts (sections 2 and 4) --------------------------------------------
-- The exact sentences replaced (find → replace). Kept in a table so the
-- report lists them and the rollback can put them back.
create table if not exists public.automation_rule_edits (
  id serial primary key,
  migration text not null,
  rule_title text not null,
  find text not null,
  replace text not null,
  applied_at timestamptz,
  unique (migration, rule_title, find)
);
alter table public.automation_rule_edits enable row level security;
drop policy if exists "automation_rule_edits_select" on public.automation_rule_edits;
create policy "automation_rule_edits_select" on public.automation_rule_edits for select to authenticated
  using ((select public.has_panel_permission('manage_whatsapp_bot')));
revoke all on public.automation_rule_edits from anon, authenticated;
grant select on public.automation_rule_edits to authenticated;
grant all on public.automation_rule_edits to service_role;

insert into public.automation_rule_edits (migration, rule_title, find, replace) values
  ('102', 'التوصيل والدفع والضمان والمتجر',
   'من 08:00 إلى 21:59 = "خلال ساعات"',
   'من 08:00 إلى 21:59 = "خلال ساعة أو ساعتين" (التوصيل من 08:00 إلى 22:00)'),
  ('102', 'التوصيل والدفع والضمان والمتجر',
   '- مدة الشحن إلى الداخل غير محددة في بياناتنا: إذا سأل، قل إن المندوب يخبره بها عند الاتصال.',
   '- مدة التوصيل للداخل: إذا سأل، قل "سيتم إيصال طلبك إلى محطة النقل خلال ساعات"، ثم يستلمه من محطة النقل في مدينته. لا تذكر أبداً عدداً من الأيام.'),
  ('102', 'القوالب الثابتة بالعربية',
   '🚚 توصيل مجاني إلى {الولاية}',
   '🚚 توصيل مجاني إلى {الولاية}
سيتم إيصال طلبك إلى محطة النقل خلال ساعات'),
  ('102', 'القوالب الثابتة بالفرنسية',
   '{وقت التوصيل}: dans quelques heures | demain matin | ce matin',
   '{وقت التوصيل}: dans une à deux heures | demain matin | ce matin'),
  ('102', 'القوالب الثابتة بالفرنسية',
   '🚚 Livraison gratuite vers {الولاية}',
   '🚚 Livraison gratuite vers {الولاية}
Déposée à la gare de transport dans quelques heures')
on conflict (migration, rule_title, find) do nothing;

-- Old versions first (owner: keep the old version).
insert into public.bot_rules_history (rule_id, action, title, content, category, is_active, sort_order, changed_by)
select r.id, 'update', r.title, r.content, r.category, r.is_active, r.sort_order, null
from public.bot_rules r
where r.deleted_at is null and r.is_active
  and exists (select 1 from public.automation_rule_edits e
               where e.migration = '102' and e.rule_title = r.title and e.applied_at is null
                 and strpos(r.content, e.find) > 0);

do $$
declare
  e record;
begin
  for e in select * from public.automation_rule_edits where migration = '102' and applied_at is null order by id loop
    update public.bot_rules
       set content = replace(content, e.find, e.replace), updated_at = now()
     where deleted_at is null and is_active and title = e.rule_title and strpos(content, e.find) > 0;
    if found then
      update public.automation_rule_edits set applied_at = now() where id = e.id;
    end if;
  end loop;
end;
$$;
