-- 151: admin speed (mobile). Additive only: indexes and RLS policies rewritten
-- with the same expressions, wrapped in (select …) so each permission check
-- runs once per query instead of once per row. Who can see what is unchanged.

-- Inbox search (ConversationsView): name / number contains the typed text.
-- Built on production with CREATE INDEX CONCURRENTLY (no write lock); kept here
-- with IF NOT EXISTS for a fresh database.
create index if not exists wa_conversations_customer_name_trgm_idx
  on public.wa_conversations using gin (customer_name extensions.gin_trgm_ops)
  where customer_name is not null;
create index if not exists wa_conversations_wa_id_trgm_idx
  on public.wa_conversations using gin (wa_id extensions.gin_trgm_ops)
  where wa_id is not null;

-- Foreign keys read by the treasury reports and the ad-lead join.
create index if not exists treasury_transactions_category_idx
  on public.treasury_transactions (category_id) where category_id is not null;
create index if not exists meta_lead_submitted_wa_conversation_idx
  on public.meta_lead_submitted (wa_conversation_id) where wa_conversation_id is not null;

-- RLS: same conditions, evaluated once per statement.
alter policy treasury_transactions_select on public.treasury_transactions
  using (
    ((select public.has_panel_permission('view_treasury'::text)) or (select public.has_panel_permission('manage_treasury'::text)))
    and public.is_local_operations_country(country_id)
  );

alter policy products_select_panel on public.products
  using ((select public.is_active_panel_user()));

alter policy products_admin_write on public.products
  using ((select public.is_admin((select auth.uid()))))
  with check ((select public.is_admin((select auth.uid()))));

alter policy products_update_admin on public.products
  using ((select public.has_panel_permission('manage_products'::text)));

alter policy products_delete_admin on public.products
  using ((select public.has_panel_permission('manage_products'::text)));

alter policy products_insert_admin on public.products
  with check ((select public.has_panel_permission('manage_products'::text)));
