-- 148: products ordered by movement (Brahim, 2026-12-27).
--
-- «ترتيب المنتجات عند تحديدها داخل الطلب عبر الأكثر حركة وليس عبر الاسم، ونفس الشيء في المخزون»
--
-- product_movement(country, days) = per product, the pieces ordered in the
-- last p_days days (default 30) on every line of an order (main product +
-- orders.upsell_items, as order_items_v), and the number of orders.
-- Counted: orders not deleted and not cancelled (pending, confirmed, shipped,
-- internal_return). Products with no order in the window are absent (= 0).
-- Uses orders_active_created_at_idx; ~12 ms on 834 orders / 30 days.
-- Purely additive (new function only). Service role only.

create or replace function public.product_movement(p_country uuid, p_days integer default 30)
returns table (product_id uuid, units bigint, orders bigint)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  with o as (
    select o.id, o.product_id, o.quantity, o.upsell_items
      from public.orders o
     where o.deleted_at is null
       and o.created_at >= now() - make_interval(days => greatest(1, least(coalesce(p_days, 30), 365)))
       and o.status <> 'cancelled'
       and o.country_id = p_country
  ), l as (
    select o.id, o.product_id, greatest(coalesce(o.quantity, 1), 0)::bigint as q from o
    union all
    select o.id, nullif(u ->> 'product_id', '')::uuid,
           greatest(coalesce((u ->> 'quantity')::int, 1), 0)::bigint
      from o
     cross join lateral jsonb_array_elements(
       case when jsonb_typeof(o.upsell_items) = 'array' then o.upsell_items else '[]'::jsonb end) u
     where jsonb_typeof(u) = 'object'
  )
  select l.product_id, sum(l.q)::bigint, count(distinct l.id)::bigint
    from l
   where l.product_id is not null
   group by l.product_id;
$$;

revoke all on function public.product_movement(uuid, integer) from public, anon, authenticated;
grant execute on function public.product_movement(uuid, integer) to service_role;
