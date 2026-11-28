-- 091: WhatsApp bot — upsell offers after the order, speed (typing, cached
-- catalog, per-stage timings).
--
-- 1. wa_upsell_offers: "العروض التكميلية" (admin /admin/whatsapp/upsells).
--    wa_upsell_events: at most one offer per order (unique order_id), with
--    sent / accepted / declined and the revenue an acceptance added.
--    orders.upsell_items: the items an accepted offer added to the SAME order
--    (total_price grows; the note says it for the team). Stock is NOT synced
--    for those items (orders_sync_stock follows orders.product_id only).
-- 2. wa_bot_latest also returns the newest customer message's wamid (typing
--    indicator before the debounce) and marketing_opt_out.
-- 3. wa_bot_run_context: wa_bot_context without the rules / catalog unless
--    p_static (wa-bot caches them for 60 s), plus marketing_opt_out, the active
--    offers and the pending offer of this chat.
-- 4. bot_runs.timings: milliseconds per stage of a run.
-- 5. debounce 2 s (bursts are still merged; typing shows before the wait).

-- 1. Offers and events.
create table if not exists public.wa_upsell_offers (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 120),
  image_url text check (image_url is null or image_url ~ '^https://'),
  message text not null check (length(btrim(message)) between 1 and 1000),
  offer_product_id uuid not null references public.products (id) on delete restrict,
  special_price numeric(12, 2) check (special_price is null or special_price > 0),
  trigger_product_ids uuid[] not null check (cardinality(trigger_product_ids) between 1 and 200),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by uuid,
  updated_by uuid
);

create table if not exists public.wa_upsell_events (
  id uuid primary key default gen_random_uuid(),
  offer_id uuid not null references public.wa_upsell_offers (id) on delete cascade,
  order_id uuid not null unique references public.orders (id) on delete cascade,
  conversation_id uuid references public.wa_conversations (id) on delete set null,
  product_id uuid not null references public.products (id) on delete cascade,
  unit_price numeric(12, 2) not null check (unit_price > 0),
  currency text not null,
  status text not null default 'sent' check (status in ('sent', 'accepted', 'declined')),
  added_revenue numeric(12, 2) not null default 0,
  sent_at timestamptz not null default now(),
  responded_at timestamptz
);
create index if not exists wa_upsell_events_offer_idx on public.wa_upsell_events (offer_id);
create index if not exists wa_upsell_events_conversation_idx on public.wa_upsell_events (conversation_id, sent_at desc);

alter table public.orders add column if not exists upsell_items jsonb not null default '[]'::jsonb;
comment on column public.orders.upsell_items is
  'Items an accepted WhatsApp upsell added to this order: [{product_id, name_ar, quantity, unit_price, offer_id}]. Included in total_price. Stock is not synced for them.';

alter table public.wa_upsell_offers enable row level security;
alter table public.wa_upsell_events enable row level security;
drop policy if exists "wa_upsell_offers_select" on public.wa_upsell_offers;
create policy "wa_upsell_offers_select" on public.wa_upsell_offers for select to authenticated
  using ((select public.has_panel_permission('manage_whatsapp_bot')));
drop policy if exists "wa_upsell_events_select" on public.wa_upsell_events;
create policy "wa_upsell_events_select" on public.wa_upsell_events for select to authenticated
  using ((select public.has_panel_permission('manage_whatsapp_bot')));
revoke all on public.wa_upsell_offers, public.wa_upsell_events from anon, authenticated;
grant select on public.wa_upsell_offers, public.wa_upsell_events to authenticated;
grant all on public.wa_upsell_offers, public.wa_upsell_events to service_role;

-- Active offers whose offered product the bot may sell (same rules as wa_bot_catalog).
create or replace function public.wa_upsell_offers_active()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', o.id, 'image_url', o.image_url, 'message', o.message,
           'offer_product_id', o.offer_product_id, 'special_price', o.special_price,
           'trigger_product_ids', to_jsonb(o.trigger_product_ids), 'updated_at', o.updated_at)
         order by o.updated_at desc), '[]'::jsonb)
  from public.wa_upsell_offers o
  join public.products p on p.id = o.offer_product_id
  join public.countries c on c.id = p.country_id
  where o.is_active and p.bot_enabled and p.deleted_at is null and p.fulfillment_type = 'owned' and c.has_local_operations;
$$;

-- Records the offer as sent for this order, before it is sent (at most once per order).
-- null: not allowed (order not pending, product already in it, offer inactive, already offered).
create or replace function public.wa_upsell_record_sent(p_offer uuid, p_order uuid, p_conversation uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
    and r.status = 'pending' and r.deleted_at is null and r.wa_conversation_id = p_conversation
    and r.product_id <> o.offer_product_id
    and not (r.upsell_items @> jsonb_build_array(jsonb_build_object('product_id', o.offer_product_id)));
  if v_price is null or v_price <= 0 then
    return null;
  end if;
  insert into public.wa_upsell_events (offer_id, order_id, conversation_id, product_id, unit_price, currency)
  select p_offer, p_order, p_conversation, o.offer_product_id, v_price, v_currency
  from public.wa_upsell_offers o where o.id = p_offer
  on conflict (order_id) do nothing
  returning id into v_id;
  if v_id is null then
    return null;
  end if;
  return jsonb_build_object('id', v_id, 'unit_price', v_price, 'currency', v_currency);
end;
$$;

-- The customer's answer. Accept: the item joins the SAME pending order, total_price grows.
create or replace function public.wa_upsell_respond(p_event uuid, p_accept boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_e public.wa_upsell_events%rowtype;
  v_o public.orders%rowtype;
  v_name text;
  v_total numeric;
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
  if not found or v_o.status <> 'pending' or v_o.deleted_at is not null then
    return jsonb_build_object('ok', false, 'error', 'order is no longer pending');
  end if;
  if v_o.product_id = v_e.product_id
     or v_o.upsell_items @> jsonb_build_array(jsonb_build_object('product_id', v_e.product_id)) then
    return jsonb_build_object('ok', false, 'error', 'product already in the order');
  end if;
  select name_ar into v_name from public.products where id = v_e.product_id;

  update public.orders set
    upsell_items = upsell_items || jsonb_build_array(jsonb_build_object(
      'product_id', v_e.product_id, 'name_ar', v_name, 'quantity', 1,
      'unit_price', v_e.unit_price, 'offer_id', v_e.offer_id)),
    total_price = total_price + v_e.unit_price,
    note = left(concat_ws(' | ', nullif(btrim(note), ''),
                'عرض تكميلي مقبول: ' || coalesce(v_name, 'منتج') || ' × 1 = ' || v_e.unit_price || ' ' || v_o.currency), 2000)
  where id = v_o.id
  returning total_price into v_total;

  update public.wa_upsell_events set status = 'accepted', added_revenue = v_e.unit_price, responded_at = now()
  where id = p_event;
  return jsonb_build_object('ok', true, 'accepted', true, 'order_id', v_o.id, 'total', v_total,
                            'currency', v_o.currency, 'product_name', v_name, 'unit_price', v_e.unit_price);
end;
$$;

-- 2. Freshness checks + the newest customer message's wamid (typing indicator).
create or replace function public.wa_bot_latest(p_conversation uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'settings', (select to_jsonb(s) from public.bot_settings s limit 1),
    'conversation', jsonb_build_object(
      'id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id, 'mode', c.mode, 'human_until', c.human_until,
      'opted_out', c.opted_out, 'bot_last_input_at', c.bot_last_input_at, 'language', c.language,
      'marketing_opt_out', c.marketing_opt_out),
    'last_customer_at', (select max(m.sent_at) from public.wa_messages m
                         where m.conversation_id = c.id and m.direction = 'in' and not m.is_history),
    'last_customer_wamid', (select m.wamid from public.wa_messages m
                            where m.conversation_id = c.id and m.direction = 'in' and not m.is_history
                            order by m.sent_at desc, m.id desc limit 1),
    'last_staff_at', (select max(m.sent_at) from public.wa_messages m
                      where m.conversation_id = c.id and m.sender = 'staff' and not m.is_history))
  from public.wa_conversations c
  where c.id = p_conversation;
$$;

-- 3. One run's context; rules, catalog and offers only when p_static.
create or replace function public.wa_bot_run_context(p_conversation uuid, p_history integer, p_static boolean)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v jsonb;
begin
  select jsonb_build_object(
    'settings', (select to_jsonb(s) from public.bot_settings s limit 1),
    'conversation', jsonb_build_object(
      'id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id, 'customer_name', c.customer_name,
      'language', c.language, 'mode', c.mode, 'human_until', c.human_until, 'opted_out', c.opted_out,
      'area', c.area, 'ctwa_clid', c.ctwa_clid, 'ad_referral_at', c.ad_referral_at,
      'lead_submitted_sent', c.lead_submitted_sent, 'bot_last_input_at', c.bot_last_input_at,
      'ad_headline', c.ad_source->>'headline', 'product_id', c.product_id,
      'marketing_opt_out', c.marketing_opt_out),
    'messages', coalesce((
      select jsonb_agg(to_jsonb(x) order by x.sent_at, x.id)
      from (
        select m.id, m.direction, m.sender, m.type, m.text, m.media_path, m.media_mime, m.media_status, m.sent_at, m.is_history
        from public.wa_messages m
        where m.conversation_id = c.id
        order by m.sent_at desc, m.id desc
        limit greatest(least(p_history, 60), 1)
      ) x), '[]'::jsonb),
    'sent_count', (select count(*) from public.wa_messages m where m.conversation_id = c.id and m.direction = 'out'),
    'photos_sent', coalesce((
      select jsonb_agg(distinct coalesce(p.name_ar, left(btrim(m.text), 30)))
      from public.wa_messages m
      left join public.products p on p.id::text = m.raw->>'product_id'
      where m.conversation_id = c.id and m.direction = 'out' and m.type = 'image'
        and (p.id is not null or nullif(btrim(m.text), '') is not null)
    ), '[]'::jsonb),
    'orders', coalesce((
      select jsonb_agg(to_jsonb(o) order by o.created_at desc)
      from (
        select o.id, o.product_id, o.quantity, o.status, o.created_at, o.total_price, o.upsell_items
        from public.orders o
        where o.wa_conversation_id = c.id and o.deleted_at is null
        order by o.created_at desc
        limit 5
      ) o), '[]'::jsonb),
    'upsell', (
      select jsonb_build_object('id', e.id, 'product_id', e.product_id, 'product_name', p.name_ar,
                                'unit_price', e.unit_price, 'currency', e.currency, 'order_id', e.order_id,
                                'order_total', o.total_price)
      from public.wa_upsell_events e
      join public.orders o on o.id = e.order_id
      join public.products p on p.id = e.product_id
      where e.conversation_id = c.id and e.status = 'sent' and e.sent_at > now() - interval '24 hours'
        and o.status = 'pending' and o.deleted_at is null
      order by e.sent_at desc
      limit 1))
  into v
  from public.wa_conversations c
  where c.id = p_conversation;

  if v is null then
    return null;
  end if;
  if p_static then
    v := v || jsonb_build_object('rules', public.wa_bot_rules_active(), 'products', public.wa_bot_catalog(),
                                 'offers', public.wa_upsell_offers_active());
  end if;
  return v;
end;
$$;

-- 4. Per-stage timings of a run.
alter table public.bot_runs add column if not exists timings jsonb;

create or replace function public.wa_bot_record_run(p_run jsonb, p_message_ids uuid[])
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  insert into public.bot_runs (
    id, conversation_id, dry_run, trigger_message_id, model, effort, outcome, skip_reason,
    model_calls, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd,
    latency_ms, tool_calls, stop_reason, error, timings
  )
  select coalesce(r.id, gen_random_uuid()), r.conversation_id, coalesce(r.dry_run, false), r.trigger_message_id,
         r.model, r.effort, r.outcome, left(r.skip_reason, 200),
         coalesce(r.model_calls, 0), coalesce(r.input_tokens, 0), coalesce(r.output_tokens, 0),
         coalesce(r.cache_read_tokens, 0), coalesce(r.cache_write_tokens, 0), coalesce(r.cost_usd, 0),
         r.latency_ms,
         case when jsonb_typeof(p_run->'tool_calls') = 'array' then p_run->'tool_calls' else '[]'::jsonb end,
         left(r.stop_reason, 100), left(r.error, 2000),
         case when jsonb_typeof(p_run->'timings') = 'object' then p_run->'timings' end
  from jsonb_populate_record(null::public.bot_runs, p_run - 'tool_calls' - 'timings') r
  returning id into v_id;

  if p_message_ids is not null and cardinality(p_message_ids) > 0 then
    update public.wa_messages set bot_run_id = v_id where id = any (p_message_ids);
  end if;
  return v_id;
end;
$$;

-- 5. Debounce 2 s.
update public.bot_settings set debounce_seconds = 2 where debounce_seconds <> 2;

revoke execute on function public.wa_upsell_offers_active() from anon, authenticated, public;
revoke execute on function public.wa_upsell_record_sent(uuid, uuid, uuid) from anon, authenticated, public;
revoke execute on function public.wa_upsell_respond(uuid, boolean) from anon, authenticated, public;
revoke execute on function public.wa_bot_run_context(uuid, integer, boolean) from anon, authenticated, public;
revoke execute on function public.wa_bot_latest(uuid) from anon, authenticated, public;
revoke execute on function public.wa_bot_record_run(jsonb, uuid[]) from anon, authenticated, public;
grant execute on function public.wa_upsell_offers_active() to service_role;
grant execute on function public.wa_upsell_record_sent(uuid, uuid, uuid) to service_role;
grant execute on function public.wa_upsell_respond(uuid, boolean) to service_role;
grant execute on function public.wa_bot_run_context(uuid, integer, boolean) to service_role;
grant execute on function public.wa_bot_latest(uuid) to service_role;
grant execute on function public.wa_bot_record_run(jsonb, uuid[]) to service_role;
