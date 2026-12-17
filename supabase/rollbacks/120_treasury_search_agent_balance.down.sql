-- Rollback of 120. Deploy the previous app version FIRST: the new one calls these functions.
-- treasury_unsettled_orders keeps its extra last column (station_fee): harmless, and a
-- view column cannot be dropped without dropping treasury_agent_holdings too.
drop function if exists public.treasury_search_transactions(uuid, text, date, date, uuid, uuid, uuid, text, uuid, boolean, integer, integer);
drop function if exists public.treasury_search_ids(uuid, text);
drop function if exists public.treasury_transaction_details(uuid, uuid);
drop function if exists public.treasury_audit_value(text, text);
drop function if exists public.treasury_order_items(uuid);
drop function if exists public.treasury_agent_balances(uuid, date, date);
drop index if exists public.treasury_transactions_note_trgm_idx;
drop index if exists public.orders_customer_name_trgm_idx;
drop index if exists public.orders_phone_digits_trgm_idx;
drop index if exists public.orders_short_code_trgm_idx;
drop index if exists public.orders_id_text_idx;
drop index if exists public.treasury_transactions_abs_amount_idx;
drop index if exists public.treasury_transactions_settlement_idx;
drop index if exists public.treasury_transactions_transfer_idx;
drop index if exists public.treasury_audit_log_entity_idx;
drop function if exists public.treasury_norm(text);
notify pgrst, 'reload schema';
