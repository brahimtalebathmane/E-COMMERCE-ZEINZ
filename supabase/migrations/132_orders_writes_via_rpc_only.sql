-- 132: signed-in users can no longer write the orders table directly.
-- Every order write in the app goes through server actions / API routes with the
-- service role after a permission check (orders/actions.ts, /api/orders, RPCs),
-- or through SECURITY DEFINER functions. The orders_update_admin policy (075)
-- still let any staff member with confirm_orders UPDATE any column straight
-- over /rest/v1, skipping the status rules and order_status_history.
-- SELECT stays (lists, Realtime). The policies stay; without the table grant
-- they no longer open a write path.
revoke insert, update, delete, truncate on table public.orders from anon, authenticated;
