-- admin_orders_summary: restore the body from 121_performance.sql (it called admin_orders_filtered twice).
drop index if exists public.wa_conversations_recent_customer_idx;
-- automation_daily_report_v2: restore the lo CTE's "select o.*" from its creating migration.
-- After restoring admin_orders_summary:
drop function if exists public.admin_orders_filtered_lite(uuid, jsonb);
