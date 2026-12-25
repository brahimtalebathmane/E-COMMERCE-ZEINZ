-- 131: baseline of the objects that existed only in production (made by hand,
-- never in a migration). Idempotent: on production it changes nothing; on a new
-- database (staging, PGlite) it recreates them, so the repo now describes prod.
--
-- * public.admins + is_admin(uuid): legacy (before profiles/036). The table is
--   empty, so is_admin() matches nobody and the three *_admin_* policies below
--   grant nothing (061 explains). Kept as they are; real access goes through
--   has_panel_permission / is_owner_user.
-- * public.transport_companies: interior transport companies per wilaya
--   (read by wa-bot with the service role; RLS on, no policy = service role only).

create table if not exists public.admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.admins enable row level security;

create or replace function public.is_admin(uid uuid)
returns boolean
language sql
stable security definer
set search_path to 'public'
as $$
  select exists (select 1 from public.admins a where a.user_id = uid);
$$;

create table if not exists public.transport_companies (
  id bigserial primary key,
  wilaya text not null,
  name_ar text not null,
  sort_order integer not null default 0,
  is_active boolean not null default true,
  name_fr text,
  unique (wilaya, name_ar)
);
alter table public.transport_companies enable row level security;

do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'admins' and policyname = 'admins_select_self') then
    create policy admins_select_self on public.admins for select to authenticated
      using ((user_id = (select auth.uid())) or public.is_admin((select auth.uid())));
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'orders' and policyname = 'orders_admin_all') then
    create policy orders_admin_all on public.orders for all to authenticated
      using ((select public.is_admin((select auth.uid())))) with check ((select public.is_admin((select auth.uid()))));
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'products' and policyname = 'products_admin_write') then
    create policy products_admin_write on public.products for all to authenticated
      using (public.is_admin((select auth.uid()))) with check (public.is_admin((select auth.uid())));
  end if;
  if to_regclass('public.payment_methods') is not null
     and not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'payment_methods' and policyname = 'payment_methods_admin_write') then
    create policy payment_methods_admin_write on public.payment_methods for all to authenticated
      using (public.is_admin((select auth.uid()))) with check (public.is_admin((select auth.uid())));
  end if;
end $$;
