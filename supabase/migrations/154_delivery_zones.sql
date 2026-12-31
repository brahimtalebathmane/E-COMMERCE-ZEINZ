-- 154: delivery zones. Each zone (a moughataa / district of Nouakchott, or
-- the interior) can belong to ONE delivery agent. A confirmed order whose
-- address falls in a zone goes straight to that agent (no offer to the
-- others, no competition). No agent on the zone, or the agent is not
-- available / not reachable: the order is offered to every agent as before.
-- Purely additive: a new table, one nullable column, new functions.

create table if not exists public.delivery_zones (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 2 and 60),
  -- other spellings the customers write (Arabic / French), matched after normalisation
  aliases text[] not null default '{}'::text[],
  -- district: matched in the order's area / address; interior: every interior order
  kind text not null default 'district' check (kind in ('district', 'interior')),
  agent_id uuid references public.treasury_parties(id) on delete set null,
  sort integer not null default 100,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists delivery_zones_name_key on public.delivery_zones (lower(btrim(name)));
create index if not exists delivery_zones_agent_idx on public.delivery_zones (agent_id);
alter table public.delivery_zones enable row level security;
revoke all on public.delivery_zones from anon, authenticated;

alter table public.orders add column if not exists delivery_zone_id uuid references public.delivery_zones(id) on delete set null;

-- Lower case, no diacritics / tatweel, أإآ → ا, ة → ه, ى → ي, «ال» dropped at a word start,
-- no spaces or punctuation: «الكصر» = «لكصر» ⊃ «كصر», «دار النعيم» = «دار نعيم».
create or replace function public.delivery_zone_norm(p text)
returns text
language sql
immutable
set search_path to 'public', 'pg_temp'
as $$
  select regexp_replace(
           regexp_replace(
             regexp_replace(
               translate(lower(coalesce(p, '')), 'أإآٱةىؤئéèêëàâäîïôöûüùç', 'ااااهيويeeeeaaaiioouuuc'),
               '[\u064B-\u0652\u0670\u0640]', '', 'g'),
             '(^|[[:space:][:punct:]،؛])ال', '\1', 'g'),
           '[[:space:][:punct:]،؛؟]', '', 'g')
$$;

-- The zone of an address: interior orders → the interior zone; else the longest
-- name / alias found in the area, then in the address.
create or replace function public.delivery_zone_match(p_area text, p_address text, p_interior boolean)
returns public.delivery_zones
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  with z as (
    select dz.*, public.delivery_zone_norm(a) as key
    from public.delivery_zones dz
    cross join lateral unnest(array[dz.name] || dz.aliases) a
    where dz.kind = 'district'
  ), hits as (
    select z.id, length(z.key) as len, 1 as src from z
    where length(z.key) >= 3 and position(z.key in public.delivery_zone_norm(p_area)) > 0
    union all
    select z.id, length(z.key), 2 from z
    where length(z.key) >= 3 and position(z.key in public.delivery_zone_norm(p_address)) > 0
  )
  select dz.* from public.delivery_zones dz
  where coalesce(p_interior, false) and dz.kind = 'interior'
  union all
  select * from (
    select dz.* from hits h join public.delivery_zones dz on dz.id = h.id
    where not coalesce(p_interior, false)
    order by h.src, h.len desc, dz.sort, dz.name
    limit 1
  ) d
  limit 1
$$;

-- The zone of an order and its agent (null: no zone, or nobody on it).
create or replace function public.automation_zone_agent(p_order uuid)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  select jsonb_build_object('zone_id', z.id, 'zone_name', z.name, 'agent_id', z.agent_id,
           'agent', case when p.id is null then null else public.automation_agent_json(p) end)
  from public.orders o
  cross join lateral public.delivery_zone_match(o.delivery_area, o.delivery_address,
           coalesce(o.is_interior, false) or o.delivery_wilaya is not null) z
  left join public.treasury_parties p on p.id = z.agent_id and p.type = 'delivery_agent'
  where o.id = p_order and z.id is not null
$$;

-- Gives the order to the zone's agent (same claim as «أقبل الطلب»), records the zone.
create or replace function public.automation_zone_assign(p_order uuid, p_agent uuid, p_zone uuid)
returns text
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v text;
begin
  if not exists (select 1 from public.delivery_zones where id = p_zone and agent_id = p_agent) then
    return 'not_open';
  end if;
  v := public.dispatch_claim_order(p_order, p_agent);
  if v = 'won' then
    update public.orders set delivery_zone_id = p_zone where id = p_order and delivery_agent_id = p_agent;
    insert into public.order_delivery_events (order_id, agent_id, action, from_state, to_state, detail)
    values (p_order, p_agent, 'zone_assigned', 'offered', 'accepted', jsonb_build_object('zone_id', p_zone));
  end if;
  return v;
end;
$$;

-- On «بدء العمل»: the orders of his zones still waiting for an agent (offered, nobody holds them).
create or replace function public.automation_zone_candidates(p_agent uuid, p_limit integer, p_languages text[])
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  select coalesce(jsonb_agg(x.id order by x.created_at), '[]'::jsonb) from (
    select o.id, o.created_at from public.orders o
    cross join lateral public.delivery_zone_match(o.delivery_area, o.delivery_address,
             coalesce(o.is_interior, false) or o.delivery_wilaya is not null) z
    where o.status = 'confirmed' and o.deleted_at is null and o.delivery_agent_id is null and o.delivery_state = 'offered'
      and z.agent_id = p_agent
      and coalesce(o.customer_language, 'ar') = any(coalesce(p_languages, array['ar']::text[]))
      and not exists (select 1 from public.order_dispatch_offers d
                       where d.order_id = o.id and d.agent_id = p_agent and d.withdrawn_at is not null)
    order by o.created_at
    limit greatest(0, least(coalesce(p_limit, 50), 50))
  ) x
$$;

-- Admin page: the areas of the last p_days days that match no zone (to add an alias).
create or replace function public.delivery_zones_unmatched(p_days integer default 30)
returns table (area text, orders bigint)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  select btrim(o.delivery_area), count(*)
  from public.orders o
  where o.deleted_at is null and o.created_at > now() - make_interval(days => greatest(1, least(coalesce(p_days, 30), 180)))
    and coalesce(btrim(o.delivery_area), '') <> ''
    and not coalesce(o.is_interior, false) and o.delivery_wilaya is null
    and o.delivery_area not like 'داخلت%'
    and (public.delivery_zone_match(o.delivery_area, o.delivery_address, false)).id is null
  group by 1
  order by 2 desc, 1
  limit 40
$$;

-- Admin page: how many orders of the last p_days days fall in each zone.
create or replace function public.delivery_zones_counts(p_days integer default 30)
returns table (zone_id uuid, orders bigint)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  select z.id, count(*)
  from public.orders o
  cross join lateral public.delivery_zone_match(o.delivery_area, o.delivery_address,
           coalesce(o.is_interior, false) or o.delivery_wilaya is not null) z
  where o.deleted_at is null and o.created_at > now() - make_interval(days => greatest(1, least(coalesce(p_days, 30), 180)))
    and z.id is not null
  group by 1
$$;

revoke all on function public.delivery_zone_match(text, text, boolean) from public, anon, authenticated;
revoke all on function public.automation_zone_agent(uuid) from public, anon, authenticated;
revoke all on function public.automation_zone_assign(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.automation_zone_candidates(uuid, integer, text[]) from public, anon, authenticated;
revoke all on function public.delivery_zones_unmatched(integer) from public, anon, authenticated;
revoke all on function public.delivery_zones_counts(integer) from public, anon, authenticated;
grant execute on function public.delivery_zone_match(text, text, boolean) to service_role;
grant execute on function public.automation_zone_agent(uuid) to service_role;
grant execute on function public.automation_zone_assign(uuid, uuid, uuid) to service_role;
grant execute on function public.automation_zone_candidates(uuid, integer, text[]) to service_role;
grant execute on function public.delivery_zones_unmatched(integer) to service_role;
grant execute on function public.delivery_zones_counts(integer) to service_role;
grant all on public.delivery_zones to service_role;

-- The nine moughataas of Nouakchott, Tensweilim and the interior, with no agent yet
-- (nothing changes until an agent is put on a zone).
insert into public.delivery_zones (name, aliases, kind, sort) values
  ('تفرغ زينة', array['تفرغ زينه', 'تفرق زينة', 'تفرق زينه', 'تفرغ زين', 'تفرق زين', 'Tevragh Zeina', 'Tevragh-Zeina', 'Tevragh Zeine'], 'district', 10),
  ('لكصر', array['الكصر', 'Ksar', 'El Ksar'], 'district', 20),
  ('السبخة', array['سبخه', 'Sebkha'], 'district', 30),
  ('الميناء', array['ميناء', 'El Mina', 'Elmina'], 'district', 40),
  ('تيارت', array['تيارة', 'تيارات', 'Teyarett', 'Teyaret', 'Tayaret'], 'district', 50),
  ('دار النعيم', array['دار نعيم', 'Dar Naim', 'Dar Naïm', 'Darnaim'], 'district', 60),
  ('توجنين', array['توجونين', 'توجنيين', 'Toujounine', 'Toujounin'], 'district', 70),
  ('عرفات', array['Arafat'], 'district', 80),
  ('الرياض', array['رياض', 'Riyad', 'Riad', 'Riyadh'], 'district', 90),
  ('تنسويلم', array['تنسويلمي', 'Tensweilim', 'Tensoueilim', 'Tensweilem'], 'district', 95),
  ('الداخل', array[]::text[], 'interior', 200)
on conflict do nothing;
