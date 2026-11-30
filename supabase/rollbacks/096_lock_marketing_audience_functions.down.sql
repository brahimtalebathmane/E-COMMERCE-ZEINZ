-- Down for 096: restores the previous (unsafe) grants and the unset search_path.
-- Only run this to undo 096; it re-opens the customer phone list to the anon key.
begin;

grant execute on function public.marketing_audience_confirmed(uuid, uuid) to anon, authenticated;
grant execute on function public.marketing_shipped_phones(uuid[]) to anon, authenticated;

alter function public.enforce_product_brand_identity() reset search_path;
alter function public.inventory_settings_immutable() reset search_path;
alter function public.forbid_update_delete() reset search_path;
alter function public.treasury_today() reset search_path;
alter function public.set_updated_at() reset search_path;
alter function public.is_owner_edit() reset search_path;

commit;
