-- 099_automation_agents_dispatch.sql
-- Automation track 1, phase 2 (owner brief 2026-12-02): E (delivery agents on
-- WhatsApp: start / stop work, isolated from the sales bot) and F (confirmed
-- orders offered to every available agent; first accept wins; no answer /
-- postponed / delivered / cancelled from the agent's WhatsApp).
--
-- ADDITIVE ONLY: new nullable / defaulted columns on treasury_parties, orders
-- and order_status_history, three new tables, new functions. No DROP, no
-- RENAME, no type change, no existing check touched, no UPDATE/DELETE of
-- existing rows. orders.status gets NO new value: delivery progress is the new
-- column delivery_state; shipped / cancelled still go through the app's
-- updateOrderStatusWithEffects (change_order_status).
--
-- Nothing here runs unless automation_settings.agents_dispatch_enabled is on.
-- Down: rollbacks/099_automation_agents_dispatch.down.sql

-- 1. Agents -----------------------------------------------------------------
alter table public.treasury_parties
  add column if not exists whatsapp_phone text,
  add column if not exists default_delivery_fee numeric(12, 2),
  add column if not exists is_available boolean not null default false,
  add column if not exists available_since timestamptz,
  add column if not exists dispatch_enabled boolean not null default false;

alter table public.treasury_parties drop constraint if exists treasury_parties_whatsapp_phone_check;
alter table public.treasury_parties add constraint treasury_parties_whatsapp_phone_check
  check (whatsapp_phone is null or whatsapp_phone ~ '^[0-9]{8,15}$');
alter table public.treasury_parties drop constraint if exists treasury_parties_default_fee_check;
alter table public.treasury_parties add constraint treasury_parties_default_fee_check
  check (default_delivery_fee is null or default_delivery_fee >= 0);
create unique index if not exists treasury_parties_whatsapp_phone_key
  on public.treasury_parties (whatsapp_phone) where whatsapp_phone is not null;

comment on column public.treasury_parties.whatsapp_phone is
  'Delivery agent WhatsApp number, E.164 digits without +. Messages from it go to the agents handler, never to the sales bot (automation E).';
comment on column public.treasury_parties.is_available is
  'Agent said «بدء» today (reset to false after midnight Nouakchott).';

-- 2. Orders: delivery progress ---------------------------------------------
alter table public.orders
  add column if not exists delivery_state text,
  add column if not exists postponed_until timestamptz,
  add column if not exists postponed_notified_at timestamptz,
  add column if not exists cancel_reason text,
  add column if not exists offered_at timestamptz,
  add column if not exists accepted_at timestamptz,
  add column if not exists dispatch_alerted_at timestamptz;

alter table public.orders drop constraint if exists orders_delivery_state_check;
alter table public.orders add constraint orders_delivery_state_check check (
  delivery_state is null or delivery_state in ('offered', 'accepted', 'no_answer', 'postponed', 'delivered', 'cancelled'));
alter table public.orders drop constraint if exists orders_cancel_reason_check;
alter table public.orders add constraint orders_cancel_reason_check check (
  cancel_reason is null or cancel_reason in ('refused', 'price', 'changed_mind', 'unreachable', 'wrong_number', 'other'));

create index if not exists orders_delivery_state_idx on public.orders (delivery_state)
  where delivery_state is not null and deleted_at is null;

comment on column public.orders.delivery_state is
  'Delivery agent progress (automation F): offered → accepted → no_answer / postponed → delivered / cancelled. orders.status keeps its meaning.';

-- 3. Who did it -------------------------------------------------------------
alter table public.order_status_history
  add column if not exists changed_by_agent_id uuid references public.treasury_parties (id);
create index if not exists order_status_history_agent_idx on public.order_status_history (changed_by_agent_id)
  where changed_by_agent_id is not null;
comment on column public.order_status_history.changed_by_agent_id is
  'Delivery agent who made the change from WhatsApp (automation F); changed_by stays null for these.';

create table if not exists public.order_dispatch_offers (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  agent_id uuid references public.treasury_parties (id),
  sent_at timestamptz not null default now(),
  response text check (response is null or response in ('accepted', 'rejected', 'taken', 'failed')),
  responded_at timestamptz,
  wamid text,
  error text
);
create unique index if not exists order_dispatch_offers_once on public.order_dispatch_offers (order_id, agent_id);
create index if not exists order_dispatch_offers_agent_idx on public.order_dispatch_offers (agent_id);

create table if not exists public.order_delivery_events (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  agent_id uuid references public.treasury_parties (id),
  action text not null,
  from_state text,
  to_state text,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists order_delivery_events_order_idx on public.order_delivery_events (order_id, created_at desc);
create index if not exists order_delivery_events_agent_idx on public.order_delivery_events (agent_id) where agent_id is not null;

drop trigger if exists trg_order_delivery_events_append_only on public.order_delivery_events;
create trigger trg_order_delivery_events_append_only
  before update or delete on public.order_delivery_events
  for each row execute function public.forbid_update_delete();

-- What an agent is typing in answer to a question (amount, date).
create table if not exists public.agent_sessions (
  agent_id uuid primary key references public.treasury_parties (id) on delete cascade,
  order_id uuid references public.orders (id) on delete cascade,
  kind text check (kind is null or kind in ('amount', 'date')),
  failures integer not null default 0,
  updated_at timestamptz not null default now()
);
create index if not exists agent_sessions_order_idx on public.agent_sessions (order_id) where order_id is not null;

alter table public.order_dispatch_offers enable row level security;
alter table public.order_delivery_events enable row level security;
alter table public.agent_sessions enable row level security;
drop policy if exists "order_dispatch_offers_select" on public.order_dispatch_offers;
create policy "order_dispatch_offers_select" on public.order_dispatch_offers for select to authenticated
  using ((select public.has_panel_permission('view_orders')));
drop policy if exists "order_delivery_events_select" on public.order_delivery_events;
create policy "order_delivery_events_select" on public.order_delivery_events for select to authenticated
  using ((select public.has_panel_permission('view_orders')));
-- agent_sessions: no policy on purpose (service role only).
revoke all on public.order_dispatch_offers, public.order_delivery_events, public.agent_sessions from anon, authenticated;
grant select on public.order_dispatch_offers, public.order_delivery_events to authenticated;
grant all on public.order_dispatch_offers, public.order_delivery_events, public.agent_sessions to service_role;

-- 4. Functions (service role only) -----------------------------------------

-- Numbers ycloud-webhook diverts to the agents handler (none while dispatch is off).
create or replace function public.automation_agent_phones()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object('phones', coalesce(jsonb_agg(p.whatsapp_phone), '[]'::jsonb))
  from public.treasury_parties p
  where p.type = 'delivery_agent' and p.is_active and p.whatsapp_phone is not null
    and exists (select 1 from public.automation_settings a where a.id and a.agents_dispatch_enabled)
$$;

create or replace function public.automation_agent_json(p public.treasury_parties)
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $$
  select jsonb_build_object('id', p.id, 'name', p.name, 'whatsapp_phone', p.whatsapp_phone,
    'default_delivery_fee', p.default_delivery_fee, 'is_available', p.is_available,
    'dispatch_enabled', p.dispatch_enabled, 'is_active', p.is_active)
$$;

create or replace function public.automation_agent_by_phone(p_phone text)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select public.automation_agent_json(p)
  from public.treasury_parties p
  where p.type = 'delivery_agent' and p.is_active and p.whatsapp_phone = regexp_replace(coalesce(p_phone, ''), '\D', '', 'g')
  limit 1
$$;

create or replace function public.automation_agent_set_available(p_agent uuid, p_available boolean)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.treasury_parties
     set is_available = p_available,
         available_since = case when p_available then coalesce(case when is_available then available_since end, now()) else null end
   where id = p_agent and type = 'delivery_agent'
$$;

-- Everyone back to "not available" after midnight Nouakchott (UTC+0).
create or replace function public.automation_agents_reset_availability()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_count integer;
begin
  update public.treasury_parties
     set is_available = false, available_since = null
   where type = 'delivery_agent' and is_available
     and (available_since is null or available_since < date_trunc('day', now() at time zone 'UTC') at time zone 'UTC');
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

create or replace function public.automation_available_agents()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(public.automation_agent_json(p) order by p.available_since), '[]'::jsonb)
  from public.treasury_parties p
  where p.type = 'delivery_agent' and p.is_active and p.dispatch_enabled and p.is_available and p.whatsapp_phone is not null
$$;

-- Everything the agent needs (only sent once he won the order).
create or replace function public.automation_agent_order(p_order uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'id', o.id, 'status', o.status, 'delivery_state', o.delivery_state, 'delivery_agent_id', o.delivery_agent_id,
    'customer_name', o.customer_name, 'phone', o.phone, 'delivery_area', o.delivery_area,
    'delivery_address', o.delivery_address, 'product_name', p.name_ar, 'quantity', o.quantity,
    'total_price', o.total_price, 'station_fee', o.station_fee, 'is_interior', o.is_interior, 'note', o.note,
    'call_attempts', o.call_attempts, 'postponed_until', o.postponed_until, 'upsell_items', o.upsell_items,
    'wa_conversation_id', o.wa_conversation_id, 'payment_state', o.payment_state,
    'conversation', (select jsonb_build_object('id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id,
                       'opted_out', c.opted_out, 'last_customer_message_at', c.last_customer_message_at)
                     from public.wa_conversations c where c.id = o.wa_conversation_id))
  from public.orders o join public.products p on p.id = o.product_id
  where o.id = p_order and o.deleted_at is null
$$;

-- The tick's work list. Only orders confirmed after dispatch was switched on.
create or replace function public.automation_dispatch_due(p_limit integer default 50)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with s as (
    select a.agents_dispatch_enabled_at as since, a.dispatch_timeout_minutes as timeout
    from public.automation_settings a where a.id and a.agents_dispatch_enabled
  )
  select jsonb_build_object(
    'to_offer', coalesce((
      select jsonb_agg(o.id) from (
        select o.id from public.orders o
        join public.products p on p.id = o.product_id and p.fulfillment_type = 'owned'
        cross join s
        where o.status = 'confirmed' and o.deleted_at is null and o.delivery_state is null and o.delivery_agent_id is null
          and public.is_local_operations_country(o.country_id)
          and exists (select 1 from public.order_status_history h
                       where h.order_id = o.id and h.new_status = 'confirmed' and h.created_at >= coalesce(s.since, now()))
        order by o.created_at limit greatest(1, least(p_limit, 200))) o), '[]'::jsonb),
    'timed_out', coalesce((
      select jsonb_agg(o.id) from public.orders o cross join s
      where o.delivery_state = 'offered' and o.delivery_agent_id is null and o.dispatch_alerted_at is null
        and o.status = 'confirmed' and o.deleted_at is null
        and o.offered_at < now() - make_interval(mins => s.timeout)), '[]'::jsonb),
    'postponed_due', coalesce((
      select jsonb_agg(o.id) from public.orders o cross join s
      where o.delivery_state = 'postponed' and o.postponed_until <= now() and o.postponed_notified_at is null
        and o.status = 'confirmed' and o.deleted_at is null), '[]'::jsonb))
  from s
$$;

-- Compare-and-set: the order is being offered (once).
create or replace function public.automation_mark_offered(p_order uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  update public.orders set delivery_state = 'offered', offered_at = now()
   where id = p_order and delivery_state is null and delivery_agent_id is null and status = 'confirmed' and deleted_at is null
  returning id into v_id;
  if v_id is not null then
    insert into public.order_delivery_events (order_id, action, from_state, to_state) values (p_order, 'offered', null, 'offered');
  end if;
  return v_id is not null;
end;
$$;

create or replace function public.automation_record_offer(p_order uuid, p_agent uuid, p_wamid text, p_error text)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  insert into public.order_dispatch_offers (order_id, agent_id, wamid, error, response, responded_at)
  values (p_order, p_agent, p_wamid, p_error, case when p_error is not null then 'failed' end, case when p_error is not null then now() end)
  on conflict (order_id, agent_id) do update
    set sent_at = now(), wamid = excluded.wamid, error = excluded.error,
        response = excluded.response, responded_at = excluded.responded_at
$$;

create or replace function public.automation_mark_dispatch_alerted(p_order uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  update public.orders set dispatch_alerted_at = now()
   where id = p_order and dispatch_alerted_at is null and delivery_agent_id is null
  returning id into v_id;
  return v_id is not null;
end;
$$;

-- F.4 — the first accept wins, atomically: one UPDATE … WHERE delivery_agent_id IS NULL.
-- 'won' (also for the winner tapping again), 'taken' (someone else has it), 'not_open'.
create or replace function public.dispatch_claim_order(p_order uuid, p_agent uuid)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
  v_holder uuid;
begin
  if not exists (select 1 from public.treasury_parties where id = p_agent and type = 'delivery_agent' and is_active) then
    return 'not_open';
  end if;
  update public.orders
     set delivery_agent_id = p_agent, delivery_state = 'accepted', accepted_at = now()
   where id = p_order and delivery_agent_id is null and status = 'confirmed' and deleted_at is null
     and (delivery_state is null or delivery_state = 'offered')
  returning id into v_id;
  if v_id is not null then
    update public.order_dispatch_offers set response = 'accepted', responded_at = now() where order_id = p_order and agent_id = p_agent;
    insert into public.order_dispatch_offers (order_id, agent_id, response, responded_at)
    select p_order, p_agent, 'accepted', now()
    where not exists (select 1 from public.order_dispatch_offers where order_id = p_order and agent_id = p_agent);
    insert into public.order_delivery_events (order_id, agent_id, action, from_state, to_state)
    values (p_order, p_agent, 'accepted', 'offered', 'accepted');
    return 'won';
  end if;
  select delivery_agent_id into v_holder from public.orders where id = p_order;
  if v_holder = p_agent then
    return 'won';
  end if;
  if v_holder is not null then
    update public.order_dispatch_offers set response = 'taken', responded_at = now()
     where order_id = p_order and agent_id = p_agent and response is null;
    return 'taken';
  end if;
  return 'not_open';
end;
$$;

create or replace function public.automation_reject_offer(p_order uuid, p_agent uuid)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.order_dispatch_offers set response = 'rejected', responded_at = now()
   where order_id = p_order and agent_id = p_agent and response is null
$$;

-- Compare-and-set of the delivery state by the agent holding the order.
-- p_extra: postponed_until (timestamptz), cancel_reason, inc_call (true → call_attempts + 1,
-- call_outcome no_answer, last_call_attempt_at now).
create or replace function public.automation_set_delivery_state(
  p_order uuid, p_agent uuid, p_from text[], p_to text, p_extra jsonb default '{}'::jsonb)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_from text;
  v_id uuid;
begin
  select delivery_state into v_from from public.orders
   where id = p_order and delivery_agent_id = p_agent and deleted_at is null for update;
  if not found or not (v_from = any(p_from)) then
    return false;
  end if;
  update public.orders
     set delivery_state = p_to,
         postponed_until = case when p_extra ? 'postponed_until' then (p_extra ->> 'postponed_until')::timestamptz else postponed_until end,
         postponed_notified_at = case when p_extra ? 'postponed_until' then null else postponed_notified_at end,
         cancel_reason = case when p_extra ? 'cancel_reason' then p_extra ->> 'cancel_reason' else cancel_reason end,
         call_attempts = call_attempts + case when coalesce((p_extra ->> 'inc_call')::boolean, false) then 1 else 0 end,
         call_outcome = case when coalesce((p_extra ->> 'inc_call')::boolean, false) then 'no_answer' else call_outcome end,
         last_call_attempt_at = case when coalesce((p_extra ->> 'inc_call')::boolean, false) then now() else last_call_attempt_at end
   where id = p_order
  returning id into v_id;
  insert into public.order_delivery_events (order_id, agent_id, action, from_state, to_state, detail)
  values (p_order, p_agent, p_to, v_from, p_to, coalesce(p_extra, '{}'::jsonb));
  return v_id is not null;
end;
$$;

create or replace function public.automation_mark_postponed_notified(p_order uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  update public.orders set postponed_notified_at = now()
   where id = p_order and delivery_state = 'postponed' and postponed_notified_at is null
  returning id into v_id;
  return v_id is not null;
end;
$$;

-- After the app changed the status for an agent (shipped / cancelled through
-- updateOrderStatusWithEffects): the agent on the history row it created, the
-- delivery state, the cancel reason, and his default fee as delivery_cost
-- (only when none is set; the panel can still change it).
create or replace function public.automation_after_agent_transition(p_order uuid, p_agent uuid, p_status text, p_cancel_reason text default null)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_fee numeric;
  v_from text;
begin
  update public.order_status_history
     set changed_by_agent_id = p_agent
   where id = (select h.id from public.order_status_history h
                where h.order_id = p_order and h.new_status = p_status and h.changed_by is null and h.changed_by_agent_id is null
                order by h.created_at desc limit 1);
  select default_delivery_fee into v_fee from public.treasury_parties where id = p_agent;
  select delivery_state into v_from from public.orders where id = p_order;
  update public.orders
     set delivery_state = case p_status when 'shipped' then 'delivered' when 'cancelled' then 'cancelled' else delivery_state end,
         cancel_reason = case when p_status = 'cancelled' and p_cancel_reason in ('refused', 'price', 'changed_mind', 'unreachable', 'wrong_number', 'other')
                              then p_cancel_reason else cancel_reason end,
         delivery_cost = case when p_status = 'shipped' and delivery_cost is null then v_fee else delivery_cost end
   where id = p_order;
  insert into public.order_delivery_events (order_id, agent_id, action, from_state, to_state, detail)
  values (p_order, p_agent, p_status, v_from,
          case p_status when 'shipped' then 'delivered' when 'cancelled' then 'cancelled' else v_from end,
          jsonb_build_object('cancel_reason', p_cancel_reason, 'delivery_fee', v_fee));
end;
$$;

create or replace function public.automation_agent_session_get(p_agent uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object('order_id', s.order_id, 'kind', s.kind, 'failures', s.failures)
  from public.agent_sessions s where s.agent_id = p_agent and s.order_id is not null
    and s.updated_at > now() - interval '6 hours'
$$;

create or replace function public.automation_agent_session_set(p_agent uuid, p_order uuid, p_kind text, p_failures integer default 0)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  insert into public.agent_sessions (agent_id, order_id, kind, failures, updated_at)
  values (p_agent, p_order, p_kind, coalesce(p_failures, 0), now())
  on conflict (agent_id) do update
    set order_id = excluded.order_id, kind = excluded.kind, failures = excluded.failures, updated_at = now()
$$;

-- Orders offered and still unclaimed (sent to an agent who starts work later).
create or replace function public.automation_open_offers()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(o.id order by o.offered_at), '[]'::jsonb)
  from public.orders o
  where o.delivery_state = 'offered' and o.delivery_agent_id is null and o.status = 'confirmed' and o.deleted_at is null
$$;

create or replace function public.automation_agent_by_id(p_agent uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select public.automation_agent_json(p) from public.treasury_parties p where p.id = p_agent and p.type = 'delivery_agent'
$$;

-- The text of an agent's message (amount, date, «بدء»…).
create or replace function public.automation_message_text(p_message uuid)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select m.text from public.wa_messages m where m.id = p_message
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.automation_agent_by_id(uuid)',
    'public.automation_message_text(uuid)',
    'public.automation_agent_phones()',
    'public.automation_agent_json(public.treasury_parties)',
    'public.automation_agent_by_phone(text)',
    'public.automation_agent_set_available(uuid, boolean)',
    'public.automation_agents_reset_availability()',
    'public.automation_available_agents()',
    'public.automation_agent_order(uuid)',
    'public.automation_dispatch_due(integer)',
    'public.automation_mark_offered(uuid)',
    'public.automation_record_offer(uuid, uuid, text, text)',
    'public.automation_mark_dispatch_alerted(uuid)',
    'public.dispatch_claim_order(uuid, uuid)',
    'public.automation_reject_offer(uuid, uuid)',
    'public.automation_set_delivery_state(uuid, uuid, text[], text, jsonb)',
    'public.automation_mark_postponed_notified(uuid)',
    'public.automation_after_agent_transition(uuid, uuid, text, text)',
    'public.automation_agent_session_get(uuid)',
    'public.automation_agent_session_set(uuid, uuid, text, integer)',
    'public.automation_open_offers()'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;
