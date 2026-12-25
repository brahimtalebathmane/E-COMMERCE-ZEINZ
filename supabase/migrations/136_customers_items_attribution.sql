-- 136: customers, order items and ad attribution (phase 3 of the review), all
-- additive: no column of orders changes and no existing row is rewritten.
--
-- * customers: one row per normalized phone (E.164, Mauritanian 8-digit numbers
--   get +222). Filled from every existing order (backfill) and by an AFTER INSERT
--   trigger on orders. customer_stats gives each customer's orders, delivered,
--   cancelled and delivery rate (useful to spot frequent refusals before shipping).
-- * order_items_v: one line per product in an order: the main product, then each
--   upsell item of orders.upsell_items. Reads can move to it; orders stay as they are.
-- * order_attribution_v: the ad facts of each order in one place (click id, ad id,
--   fbc/fbp, source, product, date).
-- The views are SECURITY INVOKER: the caller's RLS on orders applies.

create or replace function public.normalize_phone(p text)
returns text
language sql
immutable
set search_path to 'public'
as $$
  select case
    when d is null or d = '' then null
    when length(d) = 8 then '+222' || d
    when d like '00%' then '+' || substr(d, 3)
    else '+' || d
  end
  from (select regexp_replace(coalesce(p, ''), '\D', '', 'g') as d) x;
$$;

create table if not exists public.customers (
  id uuid primary key default gen_random_uuid(),
  phone_e164 text not null unique,
  name text,
  language text,
  first_order_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.customers enable row level security;
revoke all on table public.customers from anon;
grant select on table public.customers to authenticated;
do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'customers' and policyname = 'customers_select_panel') then
    create policy customers_select_panel on public.customers for select to authenticated
      using ((select public.has_panel_permission('view_orders')) or (select public.has_panel_permission('view_analytics')));
  end if;
end $$;

-- Backfill: first name and language seen per phone, earliest order date.
insert into public.customers (phone_e164, name, language, first_order_at)
select distinct on (public.normalize_phone(o.phone))
  public.normalize_phone(o.phone), nullif(trim(o.customer_name), ''), o.customer_language, min(o.created_at) over (partition by public.normalize_phone(o.phone))
from public.orders o
where public.normalize_phone(o.phone) is not null
order by public.normalize_phone(o.phone), o.created_at
on conflict (phone_e164) do nothing;

create or replace function public.orders_upsert_customer()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  ph text := public.normalize_phone(new.phone);
begin
  if ph is not null then
    insert into public.customers (phone_e164, name, language, first_order_at)
    values (ph, nullif(trim(new.customer_name), ''), new.customer_language, new.created_at)
    on conflict (phone_e164) do nothing;
  end if;
  return null;
exception when others then
  return null; -- a customer row must never block an order
end;
$$;
revoke execute on function public.orders_upsert_customer() from public, anon, authenticated;

do $$
begin
  if not exists (select 1 from pg_trigger where tgname = 'trg_orders_zz_upsert_customer' and tgrelid = 'public.orders'::regclass) then
    create trigger trg_orders_zz_upsert_customer after insert on public.orders
      for each row execute function public.orders_upsert_customer();
  end if;
end $$;

create or replace view public.customer_stats with (security_invoker = true) as
select c.id as customer_id, c.phone_e164, c.name,
       count(o.id) filter (where o.deleted_at is null) as orders,
       count(o.id) filter (where o.deleted_at is null and o.status = 'shipped') as delivered,
       count(o.id) filter (where o.deleted_at is null and o.status in ('cancelled', 'internal_return')) as cancelled_or_returned,
       round(100.0 * count(o.id) filter (where o.deleted_at is null and o.status = 'shipped')
             / nullif(count(o.id) filter (where o.deleted_at is null and o.status in ('shipped', 'cancelled', 'internal_return')), 0), 1) as delivery_rate_pct,
       max(o.created_at) as last_order_at
from public.customers c
left join public.orders o on public.normalize_phone(o.phone) = c.phone_e164
group by c.id;

create or replace view public.order_items_v with (security_invoker = true) as
select o.id as order_id, 0 as line_no, 'main'::text as kind, o.product_id, o.quantity,
       coalesce(o.unit_price, o.total_price / nullif(o.quantity, 0)) as unit_price,
       o.unit_cost_price as unit_cost, null::uuid as offer_id
from public.orders o
union all
select o.id, u.ord::int, 'upsell', nullif(u.item->>'product_id', '')::uuid,
       coalesce((u.item->>'quantity')::int, 1), (u.item->>'unit_price')::numeric, null::numeric,
       nullif(u.item->>'offer_id', '')::uuid
from public.orders o
cross join lateral jsonb_array_elements(case when jsonb_typeof(o.upsell_items) = 'array' then o.upsell_items else '[]'::jsonb end) with ordinality as u(item, ord);

create or replace view public.order_attribution_v with (security_invoker = true) as
select o.id as order_id, o.product_id, o.country_id, o.source, o.ordered_at,
       o.meta_ctwa_clid as ctwa_clid, o.meta_ad_source_id as ad_id, o.meta_fbc as fbc, o.meta_fbp as fbp,
       o.wa_conversation_id
from public.orders o;

grant select on public.customer_stats, public.order_items_v, public.order_attribution_v to authenticated;
revoke all on public.customer_stats, public.order_items_v, public.order_attribution_v from anon;
