-- 096_lock_marketing_audience_functions.sql
-- Security fix (bug hunt 2026-11-30).
--
-- 1. marketing_audience_confirmed(uuid, uuid) and marketing_shipped_phones(uuid[])
--    are SECURITY DEFINER and return customers' phone numbers (and names).
--    anon and authenticated could execute them through /rest/v1/rpc/... with
--    the public anon key, so anyone could download the customer list. The app
--    only calls them with the service role (src/app/admin/(dashboard)/marketing/data.ts),
--    so execute is kept for service_role only.
--
-- 2. Six functions had no fixed search_path (Supabase advisor 0011). Their
--    bodies only use pg_catalog or public-qualified names, so pinning
--    search_path = public changes nothing in behaviour.
--
-- No data is read or changed. Reversible: rollbacks/096_lock_marketing_audience_functions.down.sql.

begin;

revoke execute on function public.marketing_audience_confirmed(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.marketing_shipped_phones(uuid[]) from public, anon, authenticated;
grant execute on function public.marketing_audience_confirmed(uuid, uuid) to service_role;
grant execute on function public.marketing_shipped_phones(uuid[]) to service_role;

alter function public.enforce_product_brand_identity() set search_path = public;
alter function public.inventory_settings_immutable() set search_path = public;
alter function public.forbid_update_delete() set search_path = public;
alter function public.treasury_today() set search_path = public;
alter function public.set_updated_at() set search_path = public;
alter function public.is_owner_edit() set search_path = public;

commit;
