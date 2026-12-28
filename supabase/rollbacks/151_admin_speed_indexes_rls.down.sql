-- Down for 151: the policies as they were, the indexes removed.
alter policy treasury_transactions_select on public.treasury_transactions
  using ((public.has_panel_permission('view_treasury'::text) or public.has_panel_permission('manage_treasury'::text)) and public.is_local_operations_country(country_id));
alter policy products_select_panel on public.products using (public.is_active_panel_user());
alter policy products_admin_write on public.products using (public.is_admin((select auth.uid()))) with check (public.is_admin((select auth.uid())));
alter policy products_update_admin on public.products using (public.has_panel_permission('manage_products'::text));
alter policy products_delete_admin on public.products using (public.has_panel_permission('manage_products'::text));
alter policy products_insert_admin on public.products with check (public.has_panel_permission('manage_products'::text));
drop index if exists public.wa_conversations_customer_name_trgm_idx;
drop index if exists public.wa_conversations_wa_id_trgm_idx;
drop index if exists public.treasury_transactions_category_idx;
drop index if exists public.meta_lead_submitted_wa_conversation_idx;
