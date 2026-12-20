-- Rollback of 121_performance.sql. Deploy the previous app version FIRST: the
-- new one calls these functions (orders list, orders summary, home summary).
drop function if exists public.admin_home_summary(uuid);
drop function if exists public.admin_orders_summary(uuid, jsonb);
drop function if exists public.admin_orders_filtered(uuid, jsonb);

-- The duplicate GIN index, as it was.
create index if not exists products_old_slugs_idx on public.products using gin (old_slugs);

-- The five policies with bare auth.uid(), as they were.
alter policy admins_select_self on public.admins
  using ((user_id = auth.uid()) or is_admin(auth.uid()));
alter policy payment_methods_admin_write on public.payment_methods
  using (is_admin(auth.uid()))
  with check (is_admin(auth.uid()));
alter policy payment_methods_public_read_active on public.payment_methods
  using ((active = true) or is_admin(auth.uid()));
alter policy products_admin_write on public.products
  using (is_admin(auth.uid()))
  with check (is_admin(auth.uid()));
alter policy profiles_select_own on public.profiles
  using ((auth.uid() = id));
