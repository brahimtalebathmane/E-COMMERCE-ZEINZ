-- Down for 108_dispatch_reoffer.sql: the 099 bodies of dispatch_claim_order and
-- automation_record_offer, the new functions dropped, the four columns dropped
-- (loses re-offer timestamps, withdrawals and the history detail).
begin;

drop function if exists public.automation_reoffer_candidates(uuid, integer);
drop function if exists public.automation_reoffer_log(uuid, uuid, text, jsonb);
drop function if exists public.automation_reoffer_prepare(uuid, uuid, uuid);
drop function if exists public.automation_agent_withdrawn(uuid, uuid);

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

revoke all on function public.automation_record_offer(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.automation_record_offer(uuid, uuid, text, text) to service_role;
revoke all on function public.dispatch_claim_order(uuid, uuid) from public, anon, authenticated;
grant execute on function public.dispatch_claim_order(uuid, uuid) to service_role;

alter table public.order_status_history drop column if exists detail;
alter table public.order_dispatch_offers drop column if exists withdrawn_at;
alter table public.orders drop column if exists reoffered_at;
alter table public.automation_settings drop column if exists auto_reoffer_on_available;

commit;
