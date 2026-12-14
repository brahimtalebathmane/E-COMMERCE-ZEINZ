-- 117 — The add-on offer waits after confirmation; "one more piece" offers (owner brief, 2026-12-14)
--
-- A. Delay. Until now trg_orders_wa_upsell_on_confirm called wa-bot (pg_net,
--    action upsell_confirmed) the moment the order became confirmed. Now:
--    - automation_settings.upsell_delay_minutes (default 5, 0–1440), editable
--      in /admin/whatsapp/automation;
--    - the trigger (now BEFORE UPDATE OF status, same WHEN) only stamps
--      orders.upsell_due_at = now() + delay (no HTTP call);
--    - wa-bot's minute tick (Netlify wa-automation-tick-scheduled → action
--      automation_tick) claims the due orders with wa_upsell_claim_due() and
--      sends or skips each one (re-checks: still confirmed, not deleted, not
--      delivered / cancelled, no offer already sent, 24 h window open).
--      Skips are recorded in wa_upsell_events with their reason; new reasons
--      skipped_delivered and skipped_quantity.
-- B. Same-product offer ("قطعة إضافية"): an offer whose product is also its
--    trigger matches only an order of quantity 1.
--    - wa_upsell_record_sent: "r.product_id <> o.offer_product_id" becomes
--      "(r.product_id <> o.offer_product_id or r.quantity = 1)" (the brief
--      named this function wa_upsell_start; no function of that name exists,
--      this is the one holding the condition); also refuses an order whose
--      delivery_state is delivered / cancelled.
--    - wa_upsell_respond: accepting the order's own product adds a piece to the
--      order (quantity + 1, total_price + unit_price, note line) instead of an
--      upsell_items entry; refused when the quantity is no longer 1. Returns
--      quantity and same_product. Other offers unchanged.
--    - wa_upsell_confirmed_context: the order also carries quantity and
--      delivery_state.
--
-- Bodies replaced here were read from production (pg_get_functiondef) on
-- 2026-12-14 before the change; the down file restores them verbatim.
-- Run through the MCP (execute_sql, not apply_migration: CLI history stays as it is).
-- Re-runnable.

-- Run in one transaction; every lock first (116's first run deadlocked with live order updates).
set local lock_timeout = '15s';
lock table public.orders, public.wa_upsell_events, public.automation_settings in access exclusive mode;

-- ---------------------------------------------------------------------------
-- A.1 Settings and the due stamp
-- ---------------------------------------------------------------------------
alter table public.automation_settings add column if not exists upsell_delay_minutes integer not null default 5;
alter table public.automation_settings drop constraint if exists automation_settings_upsell_delay_minutes_check;
alter table public.automation_settings add constraint automation_settings_upsell_delay_minutes_check
  check (upsell_delay_minutes between 0 and 1440);

alter table public.orders add column if not exists upsell_due_at timestamptz;
comment on column public.orders.upsell_due_at is
  '117: when the add-on offer of this confirmed order is due (set by trg_orders_wa_upsell_on_confirm, cleared by wa_upsell_claim_due).';
create index if not exists orders_upsell_due_at_idx on public.orders (upsell_due_at) where upsell_due_at is not null;

-- ---------------------------------------------------------------------------
-- A.2 The trigger only stamps the due time (no pg_net call any more)
-- ---------------------------------------------------------------------------
create or replace function public.orders_wa_upsell_on_confirm()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_delay integer;
begin
  begin
    -- One offer per order: nothing to schedule once one was sent.
    if exists (select 1 from public.wa_upsell_events e
               where e.order_id = new.id and e.status in ('sent', 'accepted', 'declined')) then
      return new;
    end if;
    select a.upsell_delay_minutes into v_delay from public.automation_settings a where a.id;
    new.upsell_due_at := now() + make_interval(mins => greatest(coalesce(v_delay, 5), 0));
  exception when others then
    -- The status change never fails because of the offer.
    raise warning 'wa upsell: could not schedule the offer for order %: %', new.id, sqlerrm;
  end;
  return new;
end;
$function$;

drop trigger if exists trg_orders_wa_upsell_on_confirm on public.orders;
create trigger trg_orders_wa_upsell_on_confirm
  before update of status on public.orders
  for each row
  when (new.status = 'confirmed' and old.status is distinct from new.status and new.wa_conversation_id is not null)
  execute function public.orders_wa_upsell_on_confirm();

-- ---------------------------------------------------------------------------
-- A.3 Claim the due offers (wa-bot's minute tick). At most once: the stamp is
-- cleared in the same statement; concurrent ticks skip locked rows.
-- ---------------------------------------------------------------------------
create or replace function public.wa_upsell_claim_due(p_limit integer default 20)
returns uuid[]
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_ids uuid[];
begin
  with due as (
    select o.id
    from public.orders o
    where o.upsell_due_at is not null and o.upsell_due_at <= now()
    order by o.upsell_due_at
    limit greatest(1, least(coalesce(p_limit, 20), 100))
    for update skip locked
  ), done as (
    update public.orders o set upsell_due_at = null
    from due where o.id = due.id
    returning o.id
  )
  select coalesce(array_agg(id), '{}'::uuid[]) into v_ids from done;
  return v_ids;
end;
$function$;

revoke all on function public.wa_upsell_claim_due(integer) from public, anon, authenticated;
grant execute on function public.wa_upsell_claim_due(integer) to service_role;

-- ---------------------------------------------------------------------------
-- A.4 Skip reasons
-- ---------------------------------------------------------------------------
alter table public.wa_upsell_events drop constraint if exists wa_upsell_events_status_check;
alter table public.wa_upsell_events add constraint wa_upsell_events_status_check check (status = any (array[
  'sent', 'accepted', 'declined', 'skipped_window', 'skipped_opted_out', 'skipped_no_offer', 'skipped_cancelled',
  'skipped_delivered', 'skipped_quantity']));

create or replace function public.wa_upsell_record_skip(p_order uuid, p_conversation uuid, p_status text, p_offer uuid)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_id uuid;
begin
  if p_status not in ('skipped_window', 'skipped_opted_out', 'skipped_no_offer', 'skipped_cancelled',
                      'skipped_delivered', 'skipped_quantity') then
    raise exception 'wa_upsell_record_skip: unknown status %', p_status;
  end if;
  insert into public.wa_upsell_events (offer_id, order_id, conversation_id, product_id, status)
  values (p_offer, p_order, p_conversation,
          (select o.offer_product_id from public.wa_upsell_offers o where o.id = p_offer), p_status)
  returning id into v_id;
  return v_id;
end;
$function$;

create or replace function public.wa_upsell_confirmed_context(p_order uuid)
returns jsonb
language sql
stable security definer
set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_object(
    'order', jsonb_build_object('id', o.id, 'status', o.status, 'product_id', o.product_id,
                                'deleted_at', o.deleted_at, 'wa_conversation_id', o.wa_conversation_id,
                                'quantity', o.quantity, 'delivery_state', o.delivery_state),
    'conversation', (
      select jsonb_build_object(
        'id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id, 'customer_name', c.customer_name,
        'language', c.language, 'mode', c.mode, 'human_until', c.human_until, 'opted_out', c.opted_out,
        'marketing_opt_out', c.marketing_opt_out, 'bot_last_input_at', c.bot_last_input_at,
        'last_customer_message_at', c.last_customer_message_at)
      from public.wa_conversations c where c.id = o.wa_conversation_id),
    'already_offered', exists (select 1 from public.wa_upsell_events e
                               where e.order_id = o.id and e.status in ('sent', 'accepted', 'declined')),
    'offers', public.wa_upsell_offers_active(),
    'products', public.wa_bot_catalog())
  from public.orders o
  where o.id = p_order;
$function$;

-- ---------------------------------------------------------------------------
-- B.2 Record the offer: the order's own product is allowed when quantity = 1
-- ---------------------------------------------------------------------------
create or replace function public.wa_upsell_record_sent(p_offer uuid, p_order uuid, p_conversation uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_price numeric;
  v_currency text;
  v_id uuid;
begin
  select coalesce(o.special_price, p.discount_price, p.price), p.currency into v_price, v_currency
  from public.wa_upsell_offers o
  join public.products p on p.id = o.offer_product_id
  join public.orders r on r.id = p_order
  where o.id = p_offer and o.is_active and p.bot_enabled and p.deleted_at is null
    and r.status = 'confirmed' and r.deleted_at is null and r.wa_conversation_id = p_conversation
    and coalesce(r.delivery_state, '') not in ('delivered', 'cancelled')
    and (r.product_id <> o.offer_product_id or r.quantity = 1)
    and not (r.upsell_items @> jsonb_build_array(jsonb_build_object('product_id', o.offer_product_id)));
  if v_price is null or v_price <= 0 then
    return null;
  end if;
  insert into public.wa_upsell_events (offer_id, order_id, conversation_id, product_id, unit_price, currency)
  select p_offer, p_order, p_conversation, o.offer_product_id, v_price, v_currency
  from public.wa_upsell_offers o where o.id = p_offer
  on conflict (order_id) where status in ('sent', 'accepted', 'declined') do nothing
  returning id into v_id;
  if v_id is null then
    return null;
  end if;
  return jsonb_build_object('id', v_id, 'unit_price', v_price, 'currency', v_currency);
end;
$function$;

-- ---------------------------------------------------------------------------
-- B.3 The answer: one more piece of the same product, or an added product
-- ---------------------------------------------------------------------------
create or replace function public.wa_upsell_respond(p_event uuid, p_accept boolean)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_e public.wa_upsell_events%rowtype;
  v_o public.orders%rowtype;
  v_name text;
  v_total numeric;
  v_qty integer;
begin
  select * into v_e from public.wa_upsell_events where id = p_event for update;
  if not found or v_e.status <> 'sent' then
    return jsonb_build_object('ok', false, 'error', 'no pending offer');
  end if;
  if not p_accept then
    update public.wa_upsell_events set status = 'declined', responded_at = now() where id = p_event;
    return jsonb_build_object('ok', true, 'accepted', false);
  end if;

  select * into v_o from public.orders where id = v_e.order_id for update;
  if not found or v_o.status not in ('pending', 'confirmed') or v_o.deleted_at is not null then
    return jsonb_build_object('ok', false, 'error', 'order is no longer open');
  end if;
  select name_ar into v_name from public.products where id = v_e.product_id;

  if v_o.product_id = v_e.product_id then
    -- "One more piece": only while the order is still one piece.
    if v_o.quantity <> 1 then
      return jsonb_build_object('ok', false, 'error', 'order quantity is no longer 1');
    end if;
    update public.orders set
      quantity = quantity + 1,
      total_price = total_price + v_e.unit_price,
      note = left(concat_ws(' | ', nullif(btrim(note), ''),
                  'عرض تكميلي مقبول: قطعة إضافية من ' || coalesce(v_name, 'المنتج') || ' = '
                  || trim_scale(v_e.unit_price) || ' أوقية'), 2000)
    where id = v_o.id
    returning total_price, quantity into v_total, v_qty;

    update public.wa_upsell_events set status = 'accepted', added_revenue = v_e.unit_price, responded_at = now()
    where id = p_event;
    return jsonb_build_object('ok', true, 'accepted', true, 'order_id', v_o.id, 'total', v_total,
                              'currency', v_o.currency, 'product_name', v_name, 'unit_price', v_e.unit_price,
                              'quantity', v_qty, 'same_product', true);
  end if;

  if v_o.upsell_items @> jsonb_build_array(jsonb_build_object('product_id', v_e.product_id)) then
    return jsonb_build_object('ok', false, 'error', 'product already in the order');
  end if;

  update public.orders set
    upsell_items = upsell_items || jsonb_build_array(jsonb_build_object(
      'product_id', v_e.product_id, 'name_ar', v_name, 'quantity', 1,
      'unit_price', v_e.unit_price, 'offer_id', v_e.offer_id)),
    total_price = total_price + v_e.unit_price,
    note = left(concat_ws(' | ', nullif(btrim(note), ''),
                'عرض تكميلي مقبول: ' || coalesce(v_name, 'منتج') || ' × 1 = ' || v_e.unit_price || ' ' || v_o.currency), 2000)
  where id = v_o.id
  returning total_price, quantity into v_total, v_qty;

  update public.wa_upsell_events set status = 'accepted', added_revenue = v_e.unit_price, responded_at = now()
  where id = p_event;
  return jsonb_build_object('ok', true, 'accepted', true, 'order_id', v_o.id, 'total', v_total,
                            'currency', v_o.currency, 'product_name', v_name, 'unit_price', v_e.unit_price,
                            'quantity', v_qty, 'same_product', false);
end;
$function$;

-- Same grants as 091 / 097: service role only.
revoke all on function public.wa_upsell_record_skip(uuid, uuid, text, uuid) from public, anon, authenticated;
revoke all on function public.wa_upsell_confirmed_context(uuid) from public, anon, authenticated;
revoke all on function public.wa_upsell_record_sent(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.wa_upsell_respond(uuid, boolean) from public, anon, authenticated;
grant execute on function public.wa_upsell_record_skip(uuid, uuid, text, uuid) to service_role;
grant execute on function public.wa_upsell_confirmed_context(uuid) to service_role;
grant execute on function public.wa_upsell_record_sent(uuid, uuid, uuid) to service_role;
grant execute on function public.wa_upsell_respond(uuid, boolean) to service_role;

-- ---------------------------------------------------------------------------
-- C. The offer «عرض المصباح الاحتياطي الثاني» (data; inserted once)
-- ---------------------------------------------------------------------------
insert into public.wa_upsell_offers (name, image_url, message, offer_product_id, special_price, trigger_product_ids, is_active)
select 'عرض المصباح الاحتياطي الثاني', null,
       '🎁 *مصباح ثانٍ بسعر خاص لك!*' || chr(10)
       || 'مصباح للصالة وآخر لغرفة النوم، فلا يبقى بيتك في الظلام عند انقطاع الكهرباء.' || chr(10)
       || '⏳ العرض ينتهي عند خروج طلبك للتوصيل.',
       'e9db1785-481b-4390-bbc6-7ba955932b47'::uuid, 400,
       array['e9db1785-481b-4390-bbc6-7ba955932b47'::uuid], true
where exists (select 1 from public.products where id = 'e9db1785-481b-4390-bbc6-7ba955932b47')
  and not exists (select 1 from public.wa_upsell_offers where name = 'عرض المصباح الاحتياطي الثاني');
