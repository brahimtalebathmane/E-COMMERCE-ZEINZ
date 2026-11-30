-- 097: the WhatsApp add-on offer goes only after the team confirms the order.
--
-- Owner (2026-11-30): the bot must not send the upsell during the chat; it is
-- sent once the staff changes the order to "confirmed".
--
-- 1. pg_net (async HTTP from Postgres; the request leaves only if the
--    transaction commits).
-- 2. wa_upsell_events also records skips: status skipped_window /
--    skipped_opted_out / skipped_no_offer / skipped_cancelled. A skip may have
--    no offer (offer_id, product_id, unit_price, currency become nullable; a
--    check keeps them required for sent / accepted / declined). "One offer per
--    order" is now a unique index on order_id for sent / accepted / declined
--    only, so skips never block a later send and are all kept.
-- 3. wa_upsell_record_sent: the order must be CONFIRMED (was pending).
--    wa_upsell_respond: accept works on a pending or confirmed order.
--    wa_bot_run_context: the offer waiting for an answer may belong to a
--    pending or confirmed order (otherwise identical to 095).
-- 4. wa_upsell_confirmed_context(order) and wa_upsell_record_skip(...) for
--    wa-bot's new action "upsell_confirmed" (service role only).
-- 5. Trigger trg_orders_wa_upsell_on_confirm: AFTER UPDATE OF status, only on a
--    change to 'confirmed' with wa_conversation_id, calls wa-bot through
--    pg_net. The key comes from the Vault secret "wa_bot_service_key" (never
--    in this file). Missing secret or any error: a warning, never a failed
--    status change.
-- Down: rollbacks/097_wa_upsell_on_confirm.down.sql

-- 1.
create extension if not exists pg_net with schema extensions;

-- 2.
alter table public.wa_upsell_events alter column offer_id drop not null;
alter table public.wa_upsell_events alter column product_id drop not null;
alter table public.wa_upsell_events alter column unit_price drop not null;
alter table public.wa_upsell_events alter column currency drop not null;
alter table public.wa_upsell_events drop constraint if exists wa_upsell_events_status_check;
alter table public.wa_upsell_events add constraint wa_upsell_events_status_check check (status in (
  'sent', 'accepted', 'declined', 'skipped_window', 'skipped_opted_out', 'skipped_no_offer', 'skipped_cancelled'));
alter table public.wa_upsell_events drop constraint if exists wa_upsell_events_offer_required;
alter table public.wa_upsell_events add constraint wa_upsell_events_offer_required check (
  status not in ('sent', 'accepted', 'declined')
  or (offer_id is not null and product_id is not null and unit_price is not null and currency is not null));
alter table public.wa_upsell_events drop constraint if exists wa_upsell_events_order_id_key;
create unique index if not exists wa_upsell_events_order_once on public.wa_upsell_events (order_id)
  where status in ('sent', 'accepted', 'declined');
create index if not exists wa_upsell_events_order_idx on public.wa_upsell_events (order_id);
comment on table public.wa_upsell_events is
  'WhatsApp add-on offers: at most one sent per order (sent/accepted/declined, index wa_upsell_events_order_once), sent only after the order is confirmed (097). skipped_* rows record why no offer went (window closed, opted out, no offer, cancelled).';

-- 3.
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
    and r.status = 'confirmed' and r.deleted_at is null and r.wa_conversation_id = p_conversation
    and r.product_id <> o.offer_product_id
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
$$;

-- The customer's answer. Accept: the item joins the SAME pending or confirmed order, total_price grows.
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
  if not found or v_o.status not in ('pending', 'confirmed') or v_o.deleted_at is not null then
    return jsonb_build_object('ok', false, 'error', 'order is no longer open');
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
        and o.status in ('pending', 'confirmed') and o.deleted_at is null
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

-- 4.
create or replace function public.wa_upsell_confirmed_context(p_order uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'order', jsonb_build_object('id', o.id, 'status', o.status, 'product_id', o.product_id,
                                'deleted_at', o.deleted_at, 'wa_conversation_id', o.wa_conversation_id),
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
$$;

create or replace function public.wa_upsell_record_skip(p_order uuid, p_conversation uuid, p_status text, p_offer uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  if p_status not in ('skipped_window', 'skipped_opted_out', 'skipped_no_offer', 'skipped_cancelled') then
    raise exception 'wa_upsell_record_skip: unknown status %', p_status;
  end if;
  insert into public.wa_upsell_events (offer_id, order_id, conversation_id, product_id, status)
  values (p_offer, p_order, p_conversation,
          (select o.offer_product_id from public.wa_upsell_offers o where o.id = p_offer), p_status)
  returning id into v_id;
  return v_id;
end;
$$;

-- 5.
create or replace function public.orders_wa_upsell_on_confirm()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_key text;
begin
  begin
    select s.decrypted_secret into v_key from vault.decrypted_secrets s where s.name = 'wa_bot_service_key' limit 1;
    if coalesce(btrim(v_key), '') = '' then
      raise warning 'wa upsell: Vault secret wa_bot_service_key is missing, no offer for order %', new.id;
      return null;
    end if;
    perform net.http_post(
      url := 'https://ultlrcfsamyekgeerqcv.supabase.co/functions/v1/wa-bot',
      body := jsonb_build_object('action', 'upsell_confirmed', 'order_id', new.id),
      headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || btrim(v_key)),
      timeout_milliseconds := 10000);
  exception when others then
    raise warning 'wa upsell: could not queue the offer for order %: %', new.id, sqlerrm;
  end;
  return null;
end;
$$;

drop trigger if exists trg_orders_wa_upsell_on_confirm on public.orders;
create trigger trg_orders_wa_upsell_on_confirm
  after update of status on public.orders
  for each row
  when (new.status = 'confirmed' and old.status is distinct from new.status and new.wa_conversation_id is not null)
  execute function public.orders_wa_upsell_on_confirm();

revoke execute on function public.wa_upsell_confirmed_context(uuid) from anon, authenticated, public;
revoke execute on function public.wa_upsell_record_skip(uuid, uuid, text, uuid) from anon, authenticated, public;
revoke execute on function public.orders_wa_upsell_on_confirm() from anon, authenticated, public;
grant execute on function public.wa_upsell_confirmed_context(uuid) to service_role;
grant execute on function public.wa_upsell_record_skip(uuid, uuid, text, uuid) to service_role;
