-- Down for 097_wa_upsell_on_confirm.sql: back to 091 / 095 (offer sent by the
-- bot right after the order, at most one row per order). Deletes the skipped_*
-- rows. pg_net is left installed (harmless; drop it by hand if wanted).
-- Redeploy the previous wa-bot (with the in-chat upsell) after this, or no offer is sent at all.

drop trigger if exists trg_orders_wa_upsell_on_confirm on public.orders;
drop function if exists public.orders_wa_upsell_on_confirm();
drop function if exists public.wa_upsell_record_skip(uuid, uuid, text, uuid);
drop function if exists public.wa_upsell_confirmed_context(uuid);

delete from public.wa_upsell_events where status like 'skipped\_%';
drop index if exists public.wa_upsell_events_order_once;
drop index if exists public.wa_upsell_events_order_idx;
alter table public.wa_upsell_events drop constraint if exists wa_upsell_events_offer_required;
alter table public.wa_upsell_events drop constraint if exists wa_upsell_events_status_check;
alter table public.wa_upsell_events add constraint wa_upsell_events_status_check check (status in ('sent', 'accepted', 'declined'));
alter table public.wa_upsell_events alter column offer_id set not null;
alter table public.wa_upsell_events alter column product_id set not null;
alter table public.wa_upsell_events alter column unit_price set not null;
alter table public.wa_upsell_events alter column currency set not null;
alter table public.wa_upsell_events add constraint wa_upsell_events_order_id_key unique (order_id);
comment on table public.wa_upsell_events is null;

-- 091 versions of wa_upsell_record_sent and wa_upsell_respond.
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

-- 095 version of wa_bot_run_context.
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
      'ad_headline', c.ad_source->>'headline', 'ad_welcome', c.ad_source->'welcome_message'->>'text', 'ad_body', left(c.ad_source->>'body', 1000), 'product_id', c.product_id,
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
      where m.conversation_id = c.id and m.direction = 'out' and m.type = 'image' and coalesce(m.status, '') <> 'failed'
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
