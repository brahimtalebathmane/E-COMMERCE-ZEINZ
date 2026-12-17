-- 120 — Treasury: search over every transaction, transaction details, delivery agents' balance (owner brief, 2026-12-17)
--
-- A. treasury_search_transactions(): server-side search (product, order number,
--    customer name / phone, party, account, category, note, amount) + filters,
--    with the total count and sums of ALL matches, one page of rows at a time.
--    Trigram indexes on the text it looks in (pg_trgm).
-- B. treasury_transaction_details(): everything about one transaction (order,
--    settlement, purchase, reversal / transfer links, audit log).
-- C. treasury_agent_balances(): what each delivery agent is owed / took / holds.
--
--    orders.delivery_cost ALREADY CONTAINS orders.station_fee (interior order:
--    agent 130 + station 100 = delivery_cost 230, station_fee 100; see
--    automation_after_agent_transition and orders_interior_station_cost). So the
--    agent's fees are delivery_cost, split into station = station_fee and
--    delivery = delivery_cost - station_fee. Adding the two would count the
--    station twice. treasury_settle() settles delivery_cost: unchanged.
--
-- Nothing existing is replaced except treasury_unsettled_orders, which gets one
-- more column at the end (station_fee). Safe before the code deploy. Re-runnable.

set local lock_timeout = '15s';

create extension if not exists pg_trgm with schema extensions;

-- ------------------------------------------------------------- A. search
-- Same letter written several ways (hamza forms, taa marbuta / haa, alif maqsura / yaa),
-- Arabic digits, vowels, case. Used in index expressions on orders: every role
-- that writes orders must be able to execute it.
create or replace function public.treasury_norm(p text)
 returns text
 language sql
 immutable
 parallel safe
as $function$
  select pg_catalog.translate(pg_catalog.lower(p), 'أإآٱةى٠١٢٣٤٥٦٧٨٩ـًٌٍَُِّْ', 'ااااهي0123456789');
$function$;
grant execute on function public.treasury_norm(text) to public;

create index if not exists treasury_transactions_note_trgm_idx
  on public.treasury_transactions using gin (public.treasury_norm(note) extensions.gin_trgm_ops) where note is not null;
create index if not exists treasury_transactions_abs_amount_idx on public.treasury_transactions (abs(amount));
create index if not exists treasury_transactions_settlement_idx on public.treasury_transactions (settlement_id) where settlement_id is not null;
create index if not exists treasury_transactions_transfer_idx on public.treasury_transactions (transfer_group_id) where transfer_group_id is not null;
create index if not exists treasury_audit_log_entity_idx on public.treasury_audit_log (entity_id, created_at);
create index if not exists orders_customer_name_trgm_idx
  on public.orders using gin (public.treasury_norm(customer_name) extensions.gin_trgm_ops) where customer_name is not null;
create index if not exists orders_phone_digits_trgm_idx
  on public.orders using gin (regexp_replace(phone, '\D', '', 'g') extensions.gin_trgm_ops) where phone is not null;
create index if not exists orders_short_code_trgm_idx
  on public.orders using gin (public.treasury_norm(short_code) extensions.gin_trgm_ops) where short_code is not null;
create index if not exists orders_id_text_idx on public.orders ((id::text) text_pattern_ops);

-- The products of an order, main product first, then the accepted add-ons.
create or replace function public.treasury_order_items(p_order uuid)
 returns jsonb
 language sql
 stable
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_array(jsonb_build_object('name', coalesce(p.name_ar, '—'), 'quantity', coalesce(o.quantity, 1)))
         || coalesce((select jsonb_agg(jsonb_build_object('name', coalesce(i ->> 'name_ar', '—'),
                                                          'quantity', coalesce((i ->> 'quantity')::numeric, 1)))
                        from jsonb_array_elements(case when jsonb_typeof(o.upsell_items) = 'array' then o.upsell_items else '[]'::jsonb end) i),
                     '[]'::jsonb)
    from public.orders o left join public.products p on p.id = o.product_id
   where o.id = p_order;
$function$;

-- Ids of the transactions matching ONE word, in any of the searched fields.
create or replace function public.treasury_search_ids(p_country_id uuid, p_word text)
 returns table (id uuid)
 language plpgsql
 stable
 security definer
 set search_path to 'public', 'extensions', 'pg_temp'
as $function$
#variable_conflict use_column
declare
  v_norm text := public.treasury_norm(ltrim(p_word, '#'));
  v_like text := '%' || replace(replace(replace(v_norm, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  v_clean text := replace(replace(v_norm, ',', ''), '٬', '');
  v_digits text := regexp_replace(v_norm, '\D', '', 'g');
  v_amount numeric := case when v_clean ~ '^[+-]?\d{1,12}(\.\d{1,2})?$' then abs(v_clean::numeric) end;
  -- A phone is compared on its last 8 digits: with or without the country code.
  v_phone text := case when v_norm ~ '^[+\d()./-]+$' and length(v_digits) >= 4
                       then '%' || right(v_digits, 8) || '%' end;
  v_order_id text := case when v_norm ~ '^[0-9a-f-]{6,36}$' then v_norm || '%' end;
begin
  if v_norm = '' then
    return;
  end if;
  return query
  with prods as (
    select p.id from public.products p
     where public.treasury_norm(p.name_ar) like v_like or public.treasury_norm(p.name_fr) like v_like
  ), ords as (
    select o.id from public.orders o where public.treasury_norm(o.customer_name) like v_like
    union select o.id from public.orders o where v_phone is not null and regexp_replace(o.phone, '\D', '', 'g') like v_phone
    union select o.id from public.orders o where public.treasury_norm(o.short_code) like v_like
    union select o.id from public.orders o where v_order_id is not null and o.id::text like v_order_id
    union select o.id from public.orders o where o.product_id in (select prods.id from prods)
    union select o.id from public.orders o
           where o.upsell_items is not null
             and exists (select 1 from jsonb_array_elements(case when jsonb_typeof(o.upsell_items) = 'array' then o.upsell_items else '[]'::jsonb end) i
                          where public.treasury_norm(i ->> 'name_ar') like v_like)
  )
  select t.id from public.treasury_transactions t where t.country_id = p_country_id and t.order_id in (select ords.id from ords)
  union select t.id from public.treasury_transactions t where t.country_id = p_country_id and public.treasury_norm(t.note) like v_like
  union select t.id from public.treasury_transactions t where t.country_id = p_country_id and v_amount is not null and abs(t.amount) = v_amount
  union select t.id from public.treasury_transactions t where t.country_id = p_country_id and t.party_id in (
          select x.id from public.treasury_parties x where x.country_id = p_country_id and public.treasury_norm(x.name) like v_like)
  union select t.id from public.treasury_transactions t where t.country_id = p_country_id and t.account_id in (
          select x.id from public.treasury_accounts x where x.country_id = p_country_id and public.treasury_norm(x.name) like v_like)
  union select t.id from public.treasury_transactions t where t.country_id = p_country_id and t.category_id in (
          select x.id from public.treasury_categories x where x.country_id = p_country_id and public.treasury_norm(x.name_ar) like v_like)
  union select t.id from public.treasury_transactions t where t.country_id = p_country_id and t.stock_purchase_id in (
          select l.purchase_id from public.stock_purchase_lines l where l.deleted_at is null and l.product_id in (select prods.id from prods));
end;
$function$;

-- p_type: income | expense | settlement | collection | transfer | adjustment
create or replace function public.treasury_search_transactions(
  p_country_id uuid, p_q text default null, p_from date default null, p_to date default null,
  p_account uuid default null, p_party uuid default null, p_category uuid default null, p_type text default null,
  p_settlement uuid default null, p_deleted boolean default false, p_limit integer default 50, p_offset integer default 0)
 returns jsonb
 language plpgsql
 stable
 security definer
 set search_path to 'public', 'extensions', 'pg_temp'
as $function$
declare
  v_q text := nullif(trim(regexp_replace(coalesce(p_q, ''), '\s+', ' ', 'g')), '');
  v_word text;
  v_hits uuid[];
  v_next uuid[];
  v_out jsonb;
begin
  if v_q is not null then
    -- «36 12 34 56» is one phone number, not four words.
    if public.treasury_norm(v_q) ~ '^[+\d ()./,-]+$' then
      v_q := replace(v_q, ' ', '');
    end if;
    foreach v_word in array (string_to_array(left(v_q, 120), ' '))[1:8] loop
      select coalesce(array_agg(h.id), '{}') into v_next from public.treasury_search_ids(p_country_id, v_word) h;
      if v_hits is null then
        v_hits := v_next;
      else
        select coalesce(array_agg(x), '{}') into v_hits from unnest(v_hits) x where x = any (v_next);
      end if;
      exit when cardinality(v_hits) = 0;
    end loop;
  end if;

  with m as materialized (
    select t.id, t.amount, t.occurred_on, t.created_at
      from public.treasury_transactions t
      join public.treasury_categories c on c.id = t.category_id
     where t.country_id = p_country_id
       and (t.deleted_at is not null) = coalesce(p_deleted, false)
       and (v_hits is null or t.id = any (v_hits))
       and (p_from is null or t.occurred_on >= p_from)
       and (p_to is null or t.occurred_on <= p_to)
       and (p_account is null or t.account_id = p_account)
       and (p_party is null or t.party_id = p_party)
       and (p_category is null or t.category_id = p_category or c.parent_id = p_category)
       and (p_settlement is null or t.settlement_id = p_settlement)
       and (p_type is null or case p_type
              when 'income' then c.direction = 'income'
              when 'expense' then c.direction = 'expense'
              when 'settlement' then t.settlement_id is not null
              when 'collection' then t.kind = 'collection'
              when 'transfer' then t.transfer_group_id is not null
              when 'adjustment' then t.kind = 'adjustment'
              else false end)
  ), page as (
    select * from m order by occurred_on desc, created_at desc, id
     limit least(greatest(coalesce(p_limit, 50), 1), 200) offset greatest(coalesce(p_offset, 0), 0)
  )
  select jsonb_build_object(
    'count', (select count(*) from m),
    'sum', (select coalesce(sum(amount), 0) from m),
    'sum_in', (select coalesce(sum(amount) filter (where amount > 0), 0) from m),
    'sum_out', (select coalesce(sum(amount) filter (where amount < 0), 0) from m),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', t.id, 'account_id', t.account_id, 'account_name', a.name, 'amount', t.amount,
        'category_id', t.category_id, 'category_name', c.name_ar, 'party_id', t.party_id, 'party_name', pa.name,
        'occurred_on', t.occurred_on, 'note', t.note, 'receipt_path', t.receipt_path, 'kind', t.kind,
        'order_id', t.order_id, 'order_role', t.order_role, 'settlement_id', t.settlement_id,
        'transfer_group_id', t.transfer_group_id, 'reverses_id', t.reverses_id, 'stock_purchase_id', t.stock_purchase_id,
        'created_at', t.created_at, 'deleted_at', t.deleted_at, 'edited_at', t.edited_at,
        'is_reversed', exists (select 1 from public.treasury_transactions r where r.reverses_id = t.id and r.deleted_at is null),
        'order_code', case when o.id is not null then coalesce(o.short_code, upper(left(o.id::text, 8))) end,
        'customer_name', o.customer_name,
        'items', case
          when t.order_id is not null then public.treasury_order_items(t.order_id)
          when t.stock_purchase_id is not null then (
            select jsonb_agg(jsonb_build_object('name', p.name_ar, 'quantity', l.quantity) order by l.id)
              from public.stock_purchase_lines l join public.products p on p.id = l.product_id
             where l.purchase_id = t.stock_purchase_id and l.deleted_at is null)
          end
      ) order by page.occurred_on desc, page.created_at desc, page.id)
        from page
        join public.treasury_transactions t on t.id = page.id
        join public.treasury_accounts a on a.id = t.account_id
        join public.treasury_categories c on c.id = t.category_id
        left join public.treasury_parties pa on pa.id = t.party_id
        left join public.orders o on o.id = t.order_id), '[]'::jsonb))
  into v_out;
  return v_out;
end;
$function$;

-- ------------------------------------------------------------- B. details
-- An audit value as people read it: names instead of ids.
create or replace function public.treasury_audit_value(p_field text, p_value text)
 returns text
 language sql
 stable
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
  select case
    when p_value is null or p_value = '' then null
    when p_field = 'account_id' then coalesce((select name from public.treasury_accounts where id::text = p_value), p_value)
    when p_field = 'category_id' then coalesce((select name_ar from public.treasury_categories where id::text = p_value), p_value)
    when p_field = 'party_id' then coalesce((select name from public.treasury_parties where id::text = p_value), p_value)
    when p_field = 'order_id' then coalesce((select '#' || coalesce(short_code, upper(left(id::text, 8))) from public.orders where id::text = p_value), p_value)
    else p_value end;
$function$;

create or replace function public.treasury_transaction_details(p_country_id uuid, p_id uuid)
 returns jsonb
 language sql
 stable
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
  with who as (
    select id, coalesce(nullif(trim(display_name), ''), email, '—') as name from public.profiles
  )
  select jsonb_build_object(
    'id', t.id, 'amount', t.amount, 'kind', t.kind, 'order_role', t.order_role, 'note', t.note,
    'direction', c.direction, 'category_name', c.name_ar, 'account_name', a.name,
    'party_id', t.party_id, 'party_name', pa.name, 'party_type', pa.type,
    'occurred_on', t.occurred_on, 'receipt_path', t.receipt_path,
    'created_at', t.created_at, 'created_by', (select name from who where id = t.created_by),
    'edited_at', t.edited_at, 'edited_by', (select name from who where id = t.edited_by),
    'deleted_at', t.deleted_at, 'deleted_by', (select name from who where id = t.deleted_by),
    'order', (
      select jsonb_build_object(
        'id', o.id, 'code', coalesce(o.short_code, upper(left(o.id::text, 8))), 'items', public.treasury_order_items(o.id),
        'total_price', o.total_price, 'unit_price', o.unit_price, 'currency', o.currency,
        'delivery_cost', o.delivery_cost, 'station_fee', o.station_fee, 'customer_name', o.customer_name,
        'area', nullif(concat_ws(' · ', nullif(o.delivery_wilaya, ''), nullif(o.delivery_moughataa, ''), nullif(o.delivery_area, '')), ''),
        'agent_name', (select name from public.treasury_parties where id = o.delivery_agent_id),
        'status', o.status, 'deleted', o.deleted_at is not null)
        from public.orders o where o.id = t.order_id),
    'settlement', (
      select jsonb_build_object('id', s.id, 'settled_on', s.settled_on, 'party_name', sp.name, 'collected', s.collected,
                                'fees', s.fees, 'received', s.received, 'voided', s.voided_at is not null)
        from public.treasury_settlements s join public.treasury_parties sp on sp.id = s.party_id
       where s.id = coalesce(t.settlement_id, (
         select so.settlement_id from public.treasury_settlement_orders so
          where so.order_id = t.order_id and not so.voided limit 1))),
    'purchase', (
      select jsonb_build_object('id', sp.id, 'supplier', sp.supplier, 'purchased_on', sp.purchased_on, 'extra_costs', sp.extra_costs,
        'lines', (select coalesce(jsonb_agg(jsonb_build_object('name', p.name_ar, 'quantity', l.quantity, 'unit_cost', l.unit_cost) order by l.id), '[]'::jsonb)
                    from public.stock_purchase_lines l join public.products p on p.id = l.product_id
                   where l.purchase_id = sp.id and l.deleted_at is null))
        from public.stock_purchases sp where sp.id = t.stock_purchase_id),
    'reverses', (select jsonb_build_object('id', r.id, 'amount', r.amount, 'occurred_on', r.occurred_on, 'account_name', ra.name)
                   from public.treasury_transactions r join public.treasury_accounts ra on ra.id = r.account_id where r.id = t.reverses_id),
    'reversed_by', (select jsonb_build_object('id', r.id, 'amount', r.amount, 'occurred_on', r.occurred_on, 'account_name', ra.name)
                      from public.treasury_transactions r join public.treasury_accounts ra on ra.id = r.account_id
                     where r.reverses_id = t.id and r.deleted_at is null limit 1),
    'transfer', (select jsonb_build_object('id', r.id, 'amount', r.amount, 'occurred_on', r.occurred_on, 'account_name', ra.name)
                   from public.treasury_transactions r join public.treasury_accounts ra on ra.id = r.account_id
                  where t.transfer_group_id is not null and r.transfer_group_id = t.transfer_group_id and r.id <> t.id
                    and (r.reverses_id is null) = (t.reverses_id is null) limit 1),
    -- Creation is in treasury_audit_log, the owner's edits / deletes / restores in owner_edit_log.
    'audit', (
      select coalesce(jsonb_agg(jsonb_build_object('at', l.created_at, 'action', l.action, 'by', l.by_name, 'reason', l.reason, 'changes', l.changes)
                                order by l.created_at), '[]'::jsonb)
        from (
          select al.created_at, al.action, (select name from who where id = al.actor) as by_name,
                 al.details ->> 'reason' as reason, null::jsonb as changes
            from public.treasury_audit_log al where al.entity_id = t.id and al.entity = 'treasury_transactions'
          union all
          select ol.created_at, ol.action, (select name from who where id = ol.actor), ol.reason,
                 case when ol.action = 'update' then (
                   select jsonb_agg(jsonb_build_object(
                            'field', n.key,
                            'from', public.treasury_audit_value(n.key, ol.old_data ->> n.key),
                            'to', public.treasury_audit_value(n.key, n.value)))
                     from jsonb_each_text(ol.new_data) n
                    where n.value is distinct from (ol.old_data ->> n.key)
                      and n.key not in ('edited_at', 'edited_by', 'deleted_at', 'deleted_by', 'collection_voided_at')) end
            from public.owner_edit_log ol where ol.entity_id = t.id and ol.entity = 'treasury_transactions'
        ) l))
    from public.treasury_transactions t
    join public.treasury_accounts a on a.id = t.account_id
    join public.treasury_categories c on c.id = t.category_id
    left join public.treasury_parties pa on pa.id = t.party_id
   where t.id = p_id and t.country_id = p_country_id;
$function$;

-- ------------------------------------------------------- C. agents' balance
-- 120: station_fee added at the end (part of delivery_cost, see the header).
create or replace view public.treasury_unsettled_orders
with (security_invoker = true) as
 select order_id, country_id, delivery_agent_id,
        case
            when status = 'shipped' and payment_state = 'awaiting_payment' and not collected then 'interior_payment'::text
            when status = 'shipped' and payment_state is null and not collected then 'sale'::text
            else 'return_fee'::text
        end as kind,
    total_price, delivery_cost, quantity, customer_name, phone, ordered_at, shipped_at, returned_at,
    product_name, carried_over, collected, station_fee
   from ( select o.id as order_id, o.country_id, o.delivery_agent_id, o.status, o.payment_state, o.total_price,
            o.delivery_cost, o.quantity, o.customer_name, o.phone, o.ordered_at, o.shipped_at, o.returned_at,
            p.name_ar as product_name,
            (co.order_id is not null) as carried_over,
            (exists ( select 1
                   from treasury_transactions t
                  where t.order_id = o.id and t.kind = 'collection'::text and t.reverses_id is null
                    and t.deleted_at is null and t.collection_voided_at is null)) as collected,
            o.station_fee
           from orders o
             join products p on p.id = o.product_id
             join treasury_settings s on s.country_id = o.country_id
             left join treasury_carried_over_orders co on co.order_id = o.id
          where o.deleted_at is null and p.fulfillment_type = 'owned'::text
            and (o.status = 'shipped'::text or (o.status = 'internal_return'::text and o.returned_at is not null))
            and (co.order_id is not null or (o.shipped_at is not null and o.shipped_at >= s.go_live_at))
            and not (exists ( select 1 from treasury_settlement_orders so where so.order_id = o.id and not so.voided))) u
  where (not collected) or (delivery_cost is distinct from (0)::numeric);

-- One row per delivery agent. Period: orders by delivery day, money by its date.
--   owed_*      fees of delivered (or returned) orders not settled yet
--   taken_*     fees really taken: settlements + direct payments (category delivery fees), net of reversals
--   cash_*      customers' cash he holds (what he owes us)
--   deferred    fees of settlements saved as «I pay his fees later», minus direct payments; never limited to the period
create or replace function public.treasury_agent_balances(p_country_id uuid, p_from date default null, p_to date default null)
 returns table (party_id uuid, name text, is_active boolean,
                owed_total numeric, owed_station numeric, owed_orders integer, owed_interior_awaiting numeric, owed_missing_fee integer,
                taken_total numeric, taken_station numeric, taken_direct numeric,
                cash_held numeric, cash_orders integer, deferred numeric)
 language sql
 stable
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
  with agents as (
    select p.id, p.name, p.is_active from public.treasury_parties p where p.country_id = p_country_id and p.type = 'delivery_agent'
  ), uns as (
    select u.delivery_agent_id as agent,
           sum(coalesce(u.delivery_cost, 0)) as total,
           sum(least(coalesce(u.station_fee, 0), coalesce(u.delivery_cost, 0))) as station,
           count(*) as orders,
           coalesce(sum(u.delivery_cost) filter (where u.kind = 'interior_payment'), 0) as interior,
           count(*) filter (where u.delivery_cost is null) as missing,
           coalesce(sum(u.total_price) filter (where u.kind = 'sale'), 0) as cash,
           count(*) filter (where u.kind = 'sale') as cash_orders
      from public.treasury_unsettled_orders u
     where u.country_id = p_country_id
       and (p_from is null or (coalesce(u.shipped_at, u.ordered_at) at time zone 'Africa/Nouakchott')::date >= p_from)
       and (p_to is null or (coalesce(u.shipped_at, u.ordered_at) at time zone 'Africa/Nouakchott')::date <= p_to)
     group by 1
  ), fee_rows as (
    select t.party_id as agent, t.occurred_on, -t.amount as amount, t.settlement_id,
           case when t.order_id is null then 0
                else sign(-t.amount) * least(coalesce(o.station_fee, 0), abs(t.amount)) end as station
      from public.treasury_transactions t
      join public.treasury_categories c on c.id = t.category_id
      left join public.treasury_categories cp on cp.id = c.parent_id
      left join public.orders o on o.id = t.order_id
     where t.country_id = p_country_id and t.deleted_at is null
       and (c.system_key = 'delivery_fees' or cp.system_key = 'delivery_fees')
       and t.party_id in (select a.id from agents a)
  ), taken as (
    select f.agent, sum(f.amount) as total, sum(f.station) as station,
           coalesce(sum(f.amount) filter (where f.settlement_id is null), 0) as direct
      from fee_rows f
     where (p_from is null or f.occurred_on >= p_from) and (p_to is null or f.occurred_on <= p_to)
     group by 1
  ), later as (
    select s.party_id as agent,
           greatest(sum(s.fees) - coalesce((select sum(f.amount) from fee_rows f where f.agent = s.party_id and f.settlement_id is null), 0), 0) as amount
      from public.treasury_settlements s
     where s.country_id = p_country_id and s.voided_at is null and not s.agent_kept_fees
     group by 1
  )
  select a.id, a.name, a.is_active,
         coalesce(u.total, 0), coalesce(u.station, 0), coalesce(u.orders, 0)::integer, coalesce(u.interior, 0), coalesce(u.missing, 0)::integer,
         coalesce(t.total, 0), coalesce(t.station, 0), coalesce(t.direct, 0),
         coalesce(u.cash, 0), coalesce(u.cash_orders, 0)::integer, coalesce(l.amount, 0)
    from agents a
    left join uns u on u.agent = a.id
    left join taken t on t.agent = a.id
    left join later l on l.agent = a.id
   order by a.name;
$function$;

revoke all on function public.treasury_order_items(uuid) from public, anon, authenticated;
revoke all on function public.treasury_search_ids(uuid, text) from public, anon, authenticated;
revoke all on function public.treasury_search_transactions(uuid, text, date, date, uuid, uuid, uuid, text, uuid, boolean, integer, integer) from public, anon, authenticated;
revoke all on function public.treasury_audit_value(text, text) from public, anon, authenticated;
revoke all on function public.treasury_transaction_details(uuid, uuid) from public, anon, authenticated;
revoke all on function public.treasury_agent_balances(uuid, date, date) from public, anon, authenticated;
grant execute on function public.treasury_order_items(uuid) to service_role;
grant execute on function public.treasury_search_ids(uuid, text) to service_role;
grant execute on function public.treasury_search_transactions(uuid, text, date, date, uuid, uuid, uuid, text, uuid, boolean, integer, integer) to service_role;
grant execute on function public.treasury_audit_value(text, text) to service_role;
grant execute on function public.treasury_transaction_details(uuid, uuid) to service_role;
grant execute on function public.treasury_agent_balances(uuid, date, date) to service_role;

notify pgrst, 'reload schema';
