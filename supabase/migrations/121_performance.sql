-- 121_performance.sql — speed only (owner brief 2026-12-20: "Zeina fast on every device").
--
-- No business logic changes. Every function below is SECURITY INVOKER: it runs
-- with the caller's rights, so Row Level Security decides exactly what it sees,
-- as the PostgREST queries it replaces did.
--
--   1. admin_orders_filtered(country, filters)  — the admin orders list query
--      (same filters as the URL filters + product tab + text search), returned
--      as `setof orders` so PostgREST can still embed `products(...)`, order
--      and page it (keyset cursor on ordered_at desc, id asc).
--   2. admin_orders_summary(country, filters)   — every count of the orders
--      page in one call: product tabs with per-status counts, matching count
--      and totals per currency, per-day counts.
--   3. admin_home_summary(country)              — the /admin home figures
--      (owned products only, same definitions as src/lib/analytics/profit.ts:
--      shipped orders, per-product start-date cutoff, cost snapshot first).
--   4. Duplicate index products_old_slugs_idx dropped (products_old_slugs_gin
--      is the same GIN index on old_slugs).
--   5. Five RLS policies flagged by the Supabase advisor (auth_rls_initplan):
--      auth.uid() -> (select auth.uid()), conditions otherwise word for word.
--      ALTER POLICY keeps each policy's command, roles and permissiveness.
--
-- Down: supabase/rollbacks/121_performance.down.sql

-- 1 ---------------------------------------------------------------------------
create or replace function public.admin_orders_filtered(p_country uuid, p_filters jsonb default '{}'::jsonb)
returns setof public.orders
language sql
stable
security invoker
set search_path = public
as $$
  select o.*
  from public.orders o
  join public.products p on p.id = o.product_id
  where p.country_id = p_country
    and o.deleted_at is null
    and (
      jsonb_array_length(coalesce(p_filters->'statuses', '[]'::jsonb)) = 0
      or o.status::text in (select jsonb_array_elements_text(p_filters->'statuses'))
    )
    and (nullif(p_filters->>'product_id', '') is null or o.product_id = (p_filters->>'product_id')::uuid)
    and (nullif(p_filters->>'tab_product_id', '') is null or o.product_id = (p_filters->>'tab_product_id')::uuid)
    and (nullif(p_filters->>'source', '') is null or o.source = p_filters->>'source')
    and (
      case
        when nullif(p_filters->>'delivery', '') is null then true
        when p_filters->>'delivery' = 'unaccepted' then o.delivery_state = 'offered' and o.delivery_agent_id is null
        else o.delivery_state = p_filters->>'delivery'
      end
    )
    and (nullif(p_filters->>'feedback', '') is null or o.feedback_status = p_filters->>'feedback')
    and (nullif(p_filters->>'gte', '') is null or o.ordered_at >= (p_filters->>'gte')::timestamptz)
    and (nullif(p_filters->>'lt', '') is null or o.ordered_at < (p_filters->>'lt')::timestamptz)
    and (
      nullif(p_filters->>'q', '') is null
      or strpos(lower(coalesce(o.customer_name, '')), lower(p_filters->>'q')) > 0
      or (
        nullif(p_filters->>'q_digits', '') is not null
        and regexp_replace(coalesce(o.phone, ''), '\D', '', 'g') like '%' || (p_filters->>'q_digits') || '%'
      )
      or strpos(lower(coalesce(o.short_code, '')), lower(p_filters->>'q')) > 0
    )
    and (
      nullif(p_filters->>'before_at', '') is null
      or o.ordered_at < (p_filters->>'before_at')::timestamptz
      or (
        o.ordered_at = (p_filters->>'before_at')::timestamptz
        and o.id > (p_filters->>'before_id')::uuid
      )
    );
$$;

comment on function public.admin_orders_filtered(uuid, jsonb) is
  '121: admin orders list (filters, product tab, search name/phone/short code, keyset cursor). SECURITY INVOKER: RLS applies.';

-- 2 ---------------------------------------------------------------------------
create or replace function public.admin_orders_summary(p_country uuid, p_filters jsonb default '{}'::jsonb)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  with
  -- The filters bar only (no product tab, no search): product tabs + segment counts.
  base as (
    select o.product_id, o.status, o.ordered_at, o.id
    from public.admin_orders_filtered(
      p_country,
      coalesce(p_filters, '{}'::jsonb) - 'tab_product_id' - 'q' - 'q_digits' - 'before_at' - 'before_id'
    ) o
  ),
  -- Filters + product tab + search: the "N matching" line and day headers.
  matching as (
    select o.id, o.total_price, o.currency, o.ordered_at
    from public.admin_orders_filtered(
      p_country,
      coalesce(p_filters, '{}'::jsonb) - 'before_at' - 'before_id'
    ) o
  ),
  tabs as (
    select
      b.product_id,
      max(b.ordered_at) as latest,
      count(*) as total,
      count(*) filter (where b.status = 'pending') as pending,
      count(*) filter (where b.status = 'confirmed') as confirmed,
      count(*) filter (where b.status = 'shipped') as shipped,
      count(*) filter (where b.status = 'cancelled') as cancelled,
      count(*) filter (where b.status = 'requires_human_intervention') as needs_attention,
      count(*) filter (where b.status = 'internal_return') as internal_return
    from base b
    group by b.product_id
  ),
  totals as (
    select upper(coalesce(m.currency, '')) as currency,
           round(sum(coalesce(m.total_price, 0))::numeric, 2) as amount,
           max(m.ordered_at) as latest
    from matching m
    group by upper(coalesce(m.currency, ''))
  ),
  days as (
    select coalesce(to_char(m.ordered_at at time zone 'Africa/Nouakchott', 'YYYY-MM-DD'), '__unknown__') as day,
           count(*) as n
    from matching m
    group by 1
  )
  select jsonb_build_object(
    'tabs', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', t.product_id,
        'name', p.name_ar,
        'total', t.total,
        'pending', t.pending,
        'confirmed', t.confirmed,
        'shipped', t.shipped,
        'cancelled', t.cancelled,
        'needsAttention', t.needs_attention,
        'internalReturn', t.internal_return
      ) order by t.latest desc nulls last, t.product_id)
      from tabs t left join public.products p on p.id = t.product_id
    ), '[]'::jsonb),
    'matchingCount', (select count(*) from matching),
    'matchingTotals', coalesce((
      select jsonb_agg(jsonb_build_object('currency', x.currency, 'amount', x.amount) order by x.latest desc nulls last)
      from totals x
    ), '[]'::jsonb),
    'days', coalesce((select jsonb_object_agg(d.day, d.n) from days d), '{}'::jsonb)
  );
$$;

comment on function public.admin_orders_summary(uuid, jsonb) is
  '121: all counts of the admin orders page in one call. SECURITY INVOKER: RLS applies.';

-- 3 ---------------------------------------------------------------------------
create or replace function public.admin_home_summary(p_country uuid)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  with
  prod as (
    select p.id, p.cost_price, p.profit_calculation_start_date as start_date
    from public.products p
    where p.country_id = p_country and p.fulfillment_type = 'owned'
  ),
  ord as (
    select o.id, o.product_id, o.status, o.ordered_at, o.total_price, o.delivery_cost,
           o.quantity, o.unit_cost_price, o.phone
    from public.orders o
    join prod on prod.id = o.product_id
    where o.deleted_at is null
  ),
  -- Revenue rows: shipped, on/after the product's start date (UTC midnight,
  -- as `new Date('YYYY-MM-DD')`); an order without a date is never dropped.
  rev as (
    select o.product_id,
           sum(coalesce(o.total_price, 0)) as revenue,
           sum(coalesce(o.unit_cost_price, pr.cost_price, 0)
               * (case when o.quantity > 0 then o.quantity else 1 end)) as cogs,
           sum(coalesce(o.delivery_cost, 0)) as delivery
    from ord o
    join prod pr on pr.id = o.product_id
    where o.status = 'shipped'
      and (pr.start_date is null or o.ordered_at is null
           or o.ordered_at >= (pr.start_date::timestamp at time zone 'UTC'))
    group by o.product_id
  ),
  ads as (
    select coalesce(sum(coalesce(s.amount, 0)), 0) as amount
    from public.product_ad_spend_daily s
    join prod pr on pr.id = s.product_id
    where pr.start_date is null or s.date >= pr.start_date
  ),
  recent as (
    select o.id, o.product_id, o.phone, o.status, o.total_price, o.ordered_at
    from ord o
    order by o.ordered_at desc nulls last, o.id
    limit 6
  )
  select jsonb_build_object(
    'totalOrders', (select count(*) from ord),
    'ordersToday', (
      select count(*) from ord o
      where to_char(o.ordered_at at time zone 'Africa/Nouakchott', 'YYYY-MM-DD')
          = to_char(now() at time zone 'Africa/Nouakchott', 'YYYY-MM-DD')
    ),
    'pendingOrders', (select count(*) from ord o where o.status = 'pending'),
    'grossRevenue', (select coalesce(sum(r.revenue), 0) from rev r),
    'cogs', (select coalesce(sum(r.cogs), 0) from rev r),
    'deliveryCost', (select coalesce(sum(r.delivery), 0) from rev r),
    'adSpend', (select amount from ads),
    'productsMissingCost', (
      select count(*) from rev r join prod pr on pr.id = r.product_id
      where pr.cost_price is null and r.revenue > 0
    ),
    'recent', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', r.id,
        'productName', p.name_ar,
        'phone', r.phone,
        'status', r.status,
        'total', r.total_price,
        'orderedAt', r.ordered_at
      ) order by r.ordered_at desc nulls last, r.id)
      from recent r left join public.products p on p.id = r.product_id
    ), '[]'::jsonb)
  );
$$;

comment on function public.admin_home_summary(uuid) is
  '121: /admin home figures (owned products) in one call. SECURITY INVOKER: RLS applies.';

revoke all on function public.admin_orders_filtered(uuid, jsonb) from public, anon;
revoke all on function public.admin_orders_summary(uuid, jsonb) from public, anon;
revoke all on function public.admin_home_summary(uuid) from public, anon;
grant execute on function public.admin_orders_filtered(uuid, jsonb) to authenticated, service_role;
grant execute on function public.admin_orders_summary(uuid, jsonb) to authenticated, service_role;
grant execute on function public.admin_home_summary(uuid) to authenticated, service_role;

-- 4 ---------------------------------------------------------------------------
drop index if exists public.products_old_slugs_idx;

-- 5 ---------------------------------------------------------------------------
alter policy admins_select_self on public.admins
  using ((user_id = (select auth.uid())) or is_admin((select auth.uid())));

alter policy payment_methods_admin_write on public.payment_methods
  using (is_admin((select auth.uid())))
  with check (is_admin((select auth.uid())));

alter policy payment_methods_public_read_active on public.payment_methods
  using ((active = true) or is_admin((select auth.uid())));

alter policy products_admin_write on public.products
  using (is_admin((select auth.uid())))
  with check (is_admin((select auth.uid())));

alter policy profiles_select_own on public.profiles
  using (((select auth.uid()) = id));
