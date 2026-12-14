-- Down for 117_wa_upsell_delay_same_product.sql: the trigger (AFTER, pg_net call
-- at confirmation) and the function bodies production had before 117
-- (pg_get_functiondef, 2026-12-14). Skips recorded with the 117 reasons become
-- skipped_cancelled so the old check holds. Orders that got a second piece keep
-- it (quantity / total / note are real order data). The offer row created by 117
-- is left in place (delete it from /admin/whatsapp/upsells if needed: with the
-- old functions a same-product offer simply never matches).
begin;

drop trigger if exists trg_orders_wa_upsell_on_confirm on public.orders;

create or replace function public.orders_wa_upsell_on_confirm()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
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
$function$;

create trigger trg_orders_wa_upsell_on_confirm
  after update of status on public.orders
  for each row
  when (new.status = 'confirmed' and old.status is distinct from new.status and new.wa_conversation_id is not null)
  execute function public.orders_wa_upsell_on_confirm();

drop function if exists public.wa_upsell_claim_due(integer);

update public.wa_upsell_events set status = 'skipped_cancelled' where status in ('skipped_delivered', 'skipped_quantity');
alter table public.wa_upsell_events drop constraint if exists wa_upsell_events_status_check;
alter table public.wa_upsell_events add constraint wa_upsell_events_status_check check (status = any (array[
  'sent', 'accepted', 'declined', 'skipped_window', 'skipped_opted_out', 'skipped_no_offer', 'skipped_cancelled']));

create or replace function public.wa_upsell_record_skip(p_order uuid, p_conversation uuid, p_status text, p_offer uuid)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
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
$function$;

create or replace function public.wa_upsell_confirmed_context(p_order uuid)
 returns jsonb
 language sql
 stable security definer
 set search_path to 'public', 'pg_temp'
as $function$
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
$function$;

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
$function$;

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
$function$;

drop index if exists public.orders_upsell_due_at_idx;
alter table public.orders drop column if exists upsell_due_at;
alter table public.automation_settings drop constraint if exists automation_settings_upsell_delay_minutes_check;
alter table public.automation_settings drop column if exists upsell_delay_minutes;

commit;
