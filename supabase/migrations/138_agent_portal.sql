-- 138: read-only delivery-agent portal (phase 3 of the review). The team creates
-- a private link per agent on the agents page and hands it over themselves; the
-- link opens /agent/<token>: the agent's open orders (customer, phone, place,
-- amount to collect, state) and his running account. Nothing can be changed from
-- the portal: status updates stay in WhatsApp as today. A new link revokes the
-- old one; links expire after 30 days.
create table if not exists public.agent_portal_tokens (
  token text primary key,
  party_id uuid not null references public.treasury_parties(id) on delete cascade,
  created_by uuid,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '30 days',
  revoked_at timestamptz,
  last_seen_at timestamptz
);
create index if not exists agent_portal_tokens_party_idx on public.agent_portal_tokens (party_id);
alter table public.agent_portal_tokens enable row level security;
revoke all on table public.agent_portal_tokens from anon, authenticated;

create or replace function public.agent_portal_issue(p_party uuid, p_user uuid)
returns text
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  t text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
begin
  if not exists (select 1 from public.treasury_parties where id = p_party and type = 'delivery_agent') then
    raise exception 'not_an_agent';
  end if;
  update public.agent_portal_tokens set revoked_at = now() where party_id = p_party and revoked_at is null;
  insert into public.agent_portal_tokens (token, party_id, created_by) values (t, p_party, p_user);
  return t;
end;
$$;

create or replace function public.agent_portal_view(p_token text)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  tok public.agent_portal_tokens;
  agent public.treasury_parties;
  orders jsonb;
  account jsonb;
begin
  select * into tok from public.agent_portal_tokens
  where token = p_token and revoked_at is null and expires_at > now();
  if not found then return null; end if;
  select * into agent from public.treasury_parties where id = tok.party_id;
  update public.agent_portal_tokens set last_seen_at = now() where token = p_token;

  select coalesce(jsonb_agg(jsonb_build_object(
           'short_code', o.short_code, 'product', p.name_ar, 'quantity', o.quantity,
           'total', o.total_price, 'customer', o.customer_name, 'phone', o.phone,
           'area', coalesce(o.delivery_area, o.delivery_moughataa), 'address', o.delivery_address,
           'interior', coalesce(o.is_interior, false), 'state', o.delivery_state,
           'postponed_until', o.postponed_until) order by o.created_at), '[]'::jsonb)
  into orders
  from public.orders o
  left join public.products p on p.id = o.product_id
  where o.id in (select (e->>'id')::uuid from jsonb_array_elements(coalesce(public.automation_agent_open_orders(agent.id), '[]'::jsonb)) e);

  select to_jsonb(b) into account
  from public.treasury_agent_account_balances(agent.country_id) b
  where b.party_id = agent.id;

  return jsonb_build_object('name', agent.name, 'orders', orders, 'account', account, 'expires_at', tok.expires_at);
end;
$$;

revoke execute on function public.agent_portal_issue(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.agent_portal_view(text) from public, anon, authenticated;
grant execute on function public.agent_portal_issue(uuid, uuid) to service_role;
grant execute on function public.agent_portal_view(text) to service_role;
