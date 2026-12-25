drop trigger if exists trg_orders_zz_status_guard on public.orders;
drop function if exists public.orders_status_guard();
drop table if exists public.order_status_policy;
drop table if exists public.order_status_violations;
drop table if exists public.order_status_transitions;
