-- 126: Disk IO brief (2026-12-22), part 1 — admin_orders_summary.
-- admin_orders_summary called admin_orders_filtered twice, which returns every
-- column of orders (materialised into temp files). It now reads a narrow copy
-- with the SAME filters, the same SECURITY INVOKER (RLS of the caller) and the
-- same JSON. admin_orders_filtered itself is unchanged (the list still uses it).

create or replace function public.admin_orders_filtered_lite(p_country uuid, p_filters jsonb default '{}'::jsonb)
returns table (id uuid, product_id uuid, status text, ordered_at timestamptz, total_price numeric, currency text)
language sql
stable
set search_path to 'public'
as $function$
  select o.id, o.product_id, o.status::text, o.ordered_at, o.total_price::numeric, o.currency::text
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
$function$;

revoke execute on function public.admin_orders_filtered_lite(uuid, jsonb) from public, anon;
grant execute on function public.admin_orders_filtered_lite(uuid, jsonb) to authenticated, service_role;

create or replace function public.admin_orders_summary(p_country uuid, p_filters jsonb default '{}'::jsonb)
returns jsonb
language sql
stable
set search_path to 'public'
as $function$
  with
  -- The filters bar only (no product tab, no search): product tabs + segment counts.
  base as (
    select o.product_id, o.status, o.ordered_at, o.id
    from public.admin_orders_filtered_lite(
      p_country,
      coalesce(p_filters, '{}'::jsonb) - 'tab_product_id' - 'q' - 'q_digits' - 'before_at' - 'before_id'
    ) o
  ),
  -- Filters + product tab + search: the "N matching" line and day headers.
  matching as (
    select o.id, o.total_price, o.currency, o.ordered_at
    from public.admin_orders_filtered_lite(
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
$function$;

-- Part 2 — automation_daily_report_v2: the lo CTE took o.* (every orders
-- column) and spilled to temp files; it now takes the columns the report
-- uses. Same output (checked equal for several days on 2026-12-24).
do $d$
declare s text; n text;
begin
  select prosrc into s from pg_proc where oid = 'public.automation_daily_report_v2(date)'::regprocedure;
  n := replace(s, 'select o.*, p.name_ar as product_name,',
    'select o.id, o.short_code, o.product_id, o.country_id, o.ordered_at, o.status, o.shipped_at, o.accepted_at, o.confirm_state, o.wa_conversation_id, o.customer_name, o.delivery_agent_id, o.delivery_area, o.delivery_state, o.delivery_cost, o.postponed_until, o.payment_state, o.total_price, o.unit_price, o.unit_cost_price, o.quantity, o.cancel_reason, o.cancel_note, o.cancel_source, p.name_ar as product_name,');
  if n = s then
    raise notice 'automation_daily_report_v2: already narrowed';
    return;
  end if;
  execute 'create or replace function public.automation_daily_report_v2(p_day date) returns jsonb language sql stable security definer set search_path to public, pg_temp as $body$' || n || '$body$';
end $d$;

-- Part 3 — wa_human_resume_due (every minute) and wa_followup_candidates both
-- filter on last_customer_message_at > now() - 23 hours and not opted_out; they
-- seq-scanned wa_conversations (739 pages). Applied CONCURRENTLY in production.
create index if not exists wa_conversations_recent_customer_idx
  on public.wa_conversations (last_customer_message_at) where not opted_out;
