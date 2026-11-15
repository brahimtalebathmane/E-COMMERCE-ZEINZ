-- 079_public_views_select_only.sql
-- Security fix: the two storefront views are writable with the public anon key.
--
-- products_public and countries_public are plain one-table views, so Postgres
-- makes them automatically updatable. They are owned by postgres (bypasses
-- RLS), and Supabase's default privileges gave anon and authenticated
-- INSERT/UPDATE/DELETE on them when 057/059 created them. 060 assumed "only
-- SELECT is granted"; production shows otherwise (has_table_privilege, checked
-- 2026-11-15). Through PostgREST that allows, with the anon key alone,
-- changing a product's price, slug or WhatsApp confirmation template, deleting
-- a product that has no orders, or changing a country's public pixel id or
-- currency.
--
-- Fix: keep SELECT, remove every write privilege. No app code writes through
-- either view. Reversible: rollbacks/079_public_views_select_only.down.sql.

begin;

revoke insert, update, delete, truncate, references, trigger
  on public.products_public, public.countries_public
  from anon, authenticated;

grant select on public.products_public, public.countries_public to anon, authenticated;

commit;
