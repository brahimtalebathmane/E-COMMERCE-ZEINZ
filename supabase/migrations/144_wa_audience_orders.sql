-- 144: target a campaign by the customers' orders (owner 2026-12-26): one or
-- more products together with one or more order statuses, the same product
-- choice the exclusion already offers. Examples: everyone with an order for
-- product X, Z or W that is now confirmed; everyone who ordered at all, even
-- an order still pending.
--
-- A phone qualifies when ANY of its orders (not deleted) has its CURRENT status
-- in p_statuses (null / empty = any status) and holds one of p_product_ids as
-- its main product or as an extra line in upsell_items (null / empty = any
-- product). Country: the main product's country, as marketing_audience_confirmed.
-- One row per number (marketing_phone_key), the newest order's phone and name.
-- Every exclusion still applies afterwards: the "already shipped" exclusion of
-- the campaign, and at send time opted out, team numbers, the 7-day rule,
-- declined product and open order (marketing_claim_recipients_v2).
--
-- Purely additive: one new function, nothing replaced or dropped.

create or replace function public.marketing_audience_orders(
  p_product_ids uuid[] default null,
  p_statuses text[] default null,
  p_country_id uuid default null
)
returns table(phone text, customer_name text)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select x.phone, x.customer_name
  from (
    select distinct on (public.marketing_phone_key(o.phone)) o.phone, o.customer_name
    from public.orders o
    left join public.products pr on pr.id = o.product_id
    where o.deleted_at is null
      and o.phone is not null
      and public.marketing_phone_key(o.phone) is not null
      and (p_country_id is null or pr.country_id = p_country_id)
      and (coalesce(cardinality(p_statuses), 0) = 0 or o.status = any(p_statuses))
      and (coalesce(cardinality(p_product_ids), 0) = 0
           or o.product_id = any(p_product_ids)
           or exists (
             select 1
             from jsonb_array_elements(case when jsonb_typeof(o.upsell_items) = 'array' then o.upsell_items else '[]'::jsonb end) i
             where jsonb_typeof(i) = 'object'
               and (case when coalesce(i ->> 'product_id', '') ~* '^[0-9a-f-]{36}$'
                         then (i ->> 'product_id')::uuid end) = any(p_product_ids)))
    order by public.marketing_phone_key(o.phone), o.created_at desc
  ) x
  order by x.phone;
$$;

revoke all on function public.marketing_audience_orders(uuid[], text[], uuid) from public, anon, authenticated;
grant execute on function public.marketing_audience_orders(uuid[], text[], uuid) to service_role;

comment on function public.marketing_audience_orders(uuid[], text[], uuid) is
  '144: campaign audience by orders: products (any of) x current order statuses (any of). Service role only.';
