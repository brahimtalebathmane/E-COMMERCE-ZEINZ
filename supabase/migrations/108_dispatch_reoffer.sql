-- 108_dispatch_reoffer.sql
-- Owner brief 2026-12-04: «إعادة الإرسال للمندوبين» (staff re-offers a stuck
-- confirmed order, withdrawing it from its agent if needed) + automatic
-- re-offer when an agent presses «بدء العمل».
--
-- ADDITIVE ONLY: four new nullable / defaulted columns, new functions, and two
-- existing functions replaced with the same signature and the same behaviour
-- plus the "withdrawn" case (dispatch_claim_order, automation_record_offer).
-- No DROP, no RENAME, no type change, no constraint touched, no existing row
-- updated.
--
-- Down: rollbacks/108_dispatch_reoffer.down.sql

-- 1. Columns ------------------------------------------------------------------
alter table public.automation_settings
  add column if not exists auto_reoffer_on_available boolean not null default true;
comment on column public.automation_settings.auto_reoffer_on_available is
  'When an agent presses «بدء العمل», offer him every confirmed order nobody holds yet (oldest first, up to his open-order limit; never one withdrawn from him in the last hour). 108.';

alter table public.orders
  add column if not exists reoffered_at timestamptz;
comment on column public.orders.reoffered_at is
  'Last staff «إعادة الإرسال للمندوبين» (one per order per 60 s). 108.';

alter table public.order_dispatch_offers
  add column if not exists withdrawn_at timestamptz;
comment on column public.order_dispatch_offers.withdrawn_at is
  'The staff withdrew the order from this agent. His later taps on it are refused until he is offered it again (which clears this). 108.';

alter table public.order_status_history
  add column if not exists detail jsonb;
comment on column public.order_status_history.detail is
  'Extra facts of a non-status row (108: re-offered / auto re-offered on availability → agents, previous agent).';

-- 2. Withdrawn agents cannot claim -------------------------------------------
-- 099's claim + 'withdrawn' first. Exactly one winner is still the single
-- UPDATE … WHERE delivery_agent_id IS NULL.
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
  if exists (select 1 from public.order_dispatch_offers
              where order_id = p_order and agent_id = p_agent and withdrawn_at is not null) then
    return 'withdrawn';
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

-- 099's record + a delivered offer clears a withdrawal (he may take it again).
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
        response = excluded.response, responded_at = excluded.responded_at,
        withdrawn_at = case when excluded.error is null then null else order_dispatch_offers.withdrawn_at end
$$;

create or replace function public.automation_agent_withdrawn(p_order uuid, p_agent uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (select 1 from public.order_dispatch_offers
                  where order_id = p_order and agent_id = p_agent and withdrawn_at is not null)
$$;

-- 3. Staff re-offer -----------------------------------------------------------
-- Compare-and-set, under the order's row lock:
--   not_found / not_open (not confirmed, delivered or cancelled) /
--   changed (the agent is not the one the staff member saw: someone accepted meanwhile) /
--   rate_limited (re-offered less than 60 s ago).
-- On ok: the order is unassigned and back to «offered» with a new offered_at
-- (the «nobody accepted» timeout restarts), the previous agent is marked
-- withdrawn, his open question on it is dropped.
create or replace function public.automation_reoffer_prepare(p_order uuid, p_user uuid, p_expected_agent uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_o public.orders%rowtype;
begin
  select * into v_o from public.orders where id = p_order and deleted_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if v_o.status <> 'confirmed' or coalesce(v_o.delivery_state, '') in ('delivered', 'cancelled') then
    return jsonb_build_object('ok', false, 'error', 'not_open');
  end if;
  if v_o.delivery_agent_id is distinct from p_expected_agent then
    return jsonb_build_object('ok', false, 'error', 'changed', 'delivery_agent_id', v_o.delivery_agent_id);
  end if;
  if v_o.reoffered_at is not null and v_o.reoffered_at > now() - interval '60 seconds' then
    return jsonb_build_object('ok', false, 'error', 'rate_limited',
      'retry_in', ceil(extract(epoch from v_o.reoffered_at + interval '60 seconds' - now()))::int);
  end if;
  update public.orders
     set delivery_agent_id = null, delivery_state = 'offered', offered_at = now(), accepted_at = null,
         dispatch_alerted_at = null, reoffered_at = now()
   where id = p_order;
  if v_o.delivery_agent_id is not null then
    insert into public.order_dispatch_offers (order_id, agent_id, withdrawn_at)
    values (p_order, v_o.delivery_agent_id, now())
    on conflict (order_id, agent_id) do update set withdrawn_at = now();
    update public.agent_sessions set order_id = null, kind = null, failures = 0, updated_at = now()
     where agent_id = v_o.delivery_agent_id and order_id = p_order;
    insert into public.order_delivery_events (order_id, agent_id, action, from_state, to_state, detail)
    values (p_order, v_o.delivery_agent_id, 'withdrawn', v_o.delivery_state, 'offered', jsonb_build_object('by', p_user));
  end if;
  insert into public.order_delivery_events (order_id, agent_id, action, from_state, to_state, detail)
  values (p_order, null, 're_offered', v_o.delivery_state, 'offered',
          jsonb_build_object('by', p_user, 'previous_agent_id', v_o.delivery_agent_id));
  return jsonb_build_object('ok', true, 'previous_agent_id', v_o.delivery_agent_id, 'from_state', v_o.delivery_state);
end;
$$;

-- One row in order_status_history per re-offer (status unchanged; new_status
-- carries the label, detail the agents count and the previous agent).
create or replace function public.automation_reoffer_log(p_order uuid, p_user uuid, p_label text, p_detail jsonb default '{}'::jsonb)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  select o.id, o.status, p_label, p_user, coalesce(p_detail, '{}'::jsonb)
  from public.orders o where o.id = p_order
    and p_label in ('re-offered', 'auto re-offered on availability')
$$;

-- 4. Auto re-offer on «بدء العمل» --------------------------------------------
-- Confirmed orders on offer that nobody holds, oldest first, except the ones
-- withdrawn from this agent in the last hour.
create or replace function public.automation_reoffer_candidates(p_agent uuid, p_limit integer default 10)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(x.id order by x.created_at), '[]'::jsonb) from (
    select o.id, o.created_at from public.orders o
    where o.status = 'confirmed' and o.deleted_at is null and o.delivery_agent_id is null and o.delivery_state = 'offered'
      and not exists (select 1 from public.order_dispatch_offers d
                       where d.order_id = o.id and d.agent_id = p_agent and d.withdrawn_at > now() - interval '1 hour')
    order by o.created_at
    limit greatest(0, least(coalesce(p_limit, 10), 50))
  ) x
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.dispatch_claim_order(uuid, uuid)',
    'public.automation_record_offer(uuid, uuid, text, text)',
    'public.automation_agent_withdrawn(uuid, uuid)',
    'public.automation_reoffer_prepare(uuid, uuid, uuid)',
    'public.automation_reoffer_log(uuid, uuid, text, jsonb)',
    'public.automation_reoffer_candidates(uuid, integer)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;
