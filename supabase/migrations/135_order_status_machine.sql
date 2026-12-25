-- 135: the order state machine lives in the database (phase 3 of the review).
-- order_status_transitions mirrors src/lib/order-state-machine.ts. Every status
-- change on orders, from any path (app RPCs, wa-bot functions, the owner's
-- edit), is checked by trigger. Observe mode first: a change outside the table
-- is recorded in order_status_violations and allowed. After a quiet week the
-- owner can switch order_status_policy.enforce on, and an invalid change is
-- then refused.
create table if not exists public.order_status_transitions (
  from_status text not null,
  to_status text not null,
  primary key (from_status, to_status)
);
insert into public.order_status_transitions (from_status, to_status) values
  ('pending', 'confirmed'), ('pending', 'cancelled'), ('pending', 'requires_human_intervention'),
  ('confirmed', 'shipped'), ('confirmed', 'cancelled'), ('confirmed', 'internal_return'),
  ('shipped', 'internal_return'),
  ('requires_human_intervention', 'confirmed'), ('requires_human_intervention', 'cancelled')
on conflict do nothing;

create table if not exists public.order_status_violations (
  id bigserial primary key,
  order_id uuid not null,
  from_status text,
  to_status text,
  db_user text not null default current_user,
  at timestamptz not null default now()
);
create index if not exists order_status_violations_at_idx on public.order_status_violations (at desc);

create table if not exists public.order_status_policy (
  id boolean primary key default true check (id),
  enforce boolean not null default false,
  updated_at timestamptz not null default now()
);
insert into public.order_status_policy (id) values (true) on conflict do nothing;

alter table public.order_status_transitions enable row level security;
alter table public.order_status_violations enable row level security;
alter table public.order_status_policy enable row level security;
revoke all on table public.order_status_transitions, public.order_status_violations, public.order_status_policy from anon, authenticated;

create or replace function public.orders_status_guard()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if new.status is distinct from old.status
     and not exists (select 1 from public.order_status_transitions t where t.from_status = old.status and t.to_status = new.status) then
    if coalesce((select enforce from public.order_status_policy where id), false) then
      raise exception 'invalid_status_transition: % -> %', old.status, new.status using errcode = '23514';
    end if;
    insert into public.order_status_violations (order_id, from_status, to_status) values (new.id, old.status, new.status);
  end if;
  return null;
end;
$$;
revoke execute on function public.orders_status_guard() from public, anon, authenticated;

do $$
begin
  if not exists (select 1 from pg_trigger where tgname = 'trg_orders_zz_status_guard' and tgrelid = 'public.orders'::regclass) then
    create trigger trg_orders_zz_status_guard
      after update of status on public.orders
      for each row execute function public.orders_status_guard();
  end if;
end $$;
