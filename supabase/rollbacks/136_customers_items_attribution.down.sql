drop view if exists public.order_attribution_v;
drop view if exists public.order_items_v;
drop view if exists public.customer_stats;
drop trigger if exists trg_orders_zz_upsert_customer on public.orders;
drop function if exists public.orders_upsert_customer();
drop table if exists public.customers;
drop function if exists public.normalize_phone(text);
