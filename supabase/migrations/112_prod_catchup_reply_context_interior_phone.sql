-- 112: catch-up — database changes that were applied by hand to production
-- (ultlrcfsamyekgeerqcv) without a migration file, reproduced exactly as they are
-- live on 2026-12-09 (bodies copied from pg_get_functiondef / pg_get_triggerdef).
--
-- ALREADY APPLIED IN PRODUCTION — do not run it there again (see MIGRATIONS_LOG.md).
-- It is idempotent (create or replace / drop trigger if exists) so a fresh
-- database rebuilt from all migrations ends up identical to production.
--
-- 1. wa_bot_run_context: an incoming message that replies to one of ours carries the
--    quoted text: «[العميل يرد على رسالتنا: «…»] …» (via wa_messages.reply_to_wamid).
--    Supersedes the bodies in 091 / 092 / 095 / 097.
-- 2. orders_interior_station_cost + trg_orders_interior_station_cost: interior orders
--    get station_fee 100; on delivery delivery_cost = agent fee + 100.
-- 3. orders_delivery_phone + trg_orders_delivery_phone: the order phone is the
--    customer's WhatsApp number; another number they gave goes to the note
--    «📞 رقم التوصيل (اتصل عليه): …».
-- 4. wa_flag_unreadable_customer (trigger on wa_messages): the bot's generic greeting
--    after an unreadable message (131060) flags the chat for the team.
-- 5. wa_attention_cooldown (trigger on wa_conversations): a routine flag within 24 h of
--    "handled" stays off; complaints / cancellations / receipts / automation come back.
-- 6. orders_parse_interior_fields + trg_orders_parse_interior (delivery_wilaya /
--    delivery_moughataa / transport_company from «الولاية - المقاطعة - شركة النقل: X») and
--    orders_add_interior_transport_fee + trg_orders_interior_transport_fee (products.interior_transport_fee).
--
-- Not in SQL: the Vault secret "wa_bot_service_key" (created 2026-12-09 11:58 UTC in
-- production). Its value is never stored in the repo.

-- 1 ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.wa_bot_run_context(p_conversation uuid, p_history integer, p_static boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
        select m.id, m.direction, m.sender, m.type,
               case when m.direction = 'in' and q.id is not null
                    then '[العميل يرد على رسالتنا: «' || left(coalesce(nullif(btrim(q.text), ''), q.type), 300) || '»] ' || coalesce(m.text, '')
                    else m.text end as text,
               m.media_path, m.media_mime, m.media_status, m.sent_at, m.is_history
        from public.wa_messages m
        left join lateral (select q0.id, q0.text, q0.type from public.wa_messages q0
                            where m.reply_to_wamid is not null and q0.wamid = m.reply_to_wamid limit 1) q on true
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
$function$;

revoke all on function public.wa_bot_run_context(uuid, integer, boolean) from public, anon, authenticated;
grant execute on function public.wa_bot_run_context(uuid, integer, boolean) to service_role;

-- 2 ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.orders_interior_station_cost()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  -- Interior orders: our transport-station cost (100) is recorded on the order; on delivery
  -- automation_after_agent_transition sets delivery_cost = agent fee + station_fee (130 + 100 = 230).
  if coalesce(new.is_interior, false) and coalesce(new.station_fee, 0) = 0 then
    new.station_fee := 100;
    if new.delivery_cost is null then
      new.delivery_cost := 100;
    elsif tg_op = 'UPDATE' and new.status = 'shipped' then
      new.delivery_cost := new.delivery_cost + 100;
    end if;
  end if;
  return new;
end $function$;

drop trigger if exists trg_orders_interior_station_cost on public.orders;
CREATE TRIGGER trg_orders_interior_station_cost BEFORE INSERT OR UPDATE OF is_interior, station_fee ON public.orders FOR EACH ROW EXECUTE FUNCTION orders_interior_station_cost();

-- 3 ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.orders_delivery_phone()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare v_wa text; v_ph text; v_local text;
begin
  -- The order phone is always the customer's WhatsApp number (Meta purchase matching).
  -- A different number the customer gave for delivery goes to the note (shown to the delivery agent).
  if new.wa_conversation_id is null then return new; end if;
  select regexp_replace(coalesce(wa_id, ''), '\D', '', 'g') into v_wa from public.wa_conversations where id = new.wa_conversation_id;
  v_ph := regexp_replace(coalesce(new.phone, ''), '\D', '', 'g');
  if coalesce(v_wa, '') = '' or v_ph = v_wa then return new; end if;
  if v_ph <> '' then
    v_local := case when v_ph ~ '^222\d{8}$' then right(v_ph, 8) else v_ph end;
    if position(v_local in coalesce(new.note, '')) = 0 then
      new.note := concat_ws(E'\n', nullif(btrim(coalesce(new.note, '')), ''), '📞 رقم التوصيل (اتصل عليه): ' || v_local);
    end if;
  end if;
  new.phone := '+' || v_wa;
  return new;
end $function$;

drop trigger if exists trg_orders_delivery_phone on public.orders;
CREATE TRIGGER trg_orders_delivery_phone BEFORE INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION orders_delivery_phone();

-- 4 ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.wa_flag_unreadable_customer()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  -- The bot could not read the customer's messages (WhatsApp 131060) and sent its generic greeting:
  -- the team reads them in the WhatsApp app on the phone and answers.
  if new.direction = 'out' and new.sender = 'bot' and new.text = 'مرحباً بك، كيف يمكننا مساعدتك؟' then
    update public.wa_conversations
       set needs_attention = true,
           attention_reason = 'تعذر على البوت قراءة رسائل الزبون (واتساب لم يرسلها): اقرأها في تطبيق واتساب ورد عليه',
           attention_at = now()
     where id = new.conversation_id and not needs_attention;
  end if;
  return new;
end $function$;

drop trigger if exists wa_flag_unreadable_customer on public.wa_messages;
CREATE TRIGGER wa_flag_unreadable_customer AFTER INSERT ON public.wa_messages FOR EACH ROW EXECUTE FUNCTION wa_flag_unreadable_customer();

-- 5 ---------------------------------------------------------------------------
-- Column used by the cooldown, also added by hand in production (timestamptz, nullable, no default).
alter table public.wa_conversations add column if not exists attention_cleared_at timestamptz;

CREATE OR REPLACE FUNCTION public.wa_attention_cooldown()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  -- Team marked the chat as handled: remember when.
  if coalesce(old.needs_attention, false) and not coalesce(new.needs_attention, false) then
    new.attention_cleared_at := now();
    return new;
  end if;
  -- A routine flag (voice note, inquiry, waiting customer) within 24 h of "handled" stays off.
  -- Complaints, cancellations, returns, payment receipts and order automation always come back.
  if not coalesce(old.needs_attention, false) and coalesce(new.needs_attention, false)
     and old.attention_cleared_at is not null and old.attention_cleared_at > now() - interval '24 hours'
     and coalesce(new.attention_reason, '') !~ '(شكوى|يشتكي|إلغاء|يلغي|استرجاع|إرجاع|إيصال|تحويل مالي|أتمتة:|تالف)' then
    new.needs_attention := false;
    new.attention_reason := old.attention_reason;
    new.attention_at := old.attention_at;
  end if;
  return new;
end $function$;

drop trigger if exists wa_attention_cooldown on public.wa_conversations;
CREATE TRIGGER wa_attention_cooldown BEFORE UPDATE OF needs_attention ON public.wa_conversations FOR EACH ROW EXECUTE FUNCTION wa_attention_cooldown();

-- 6 ---------------------------------------------------------------------------
-- Interior address parsing and the product transport fee, also created by hand in production
-- (110 already relied on them: "not recreated here"). Columns as they are live.
alter table public.orders add column if not exists delivery_wilaya text;
alter table public.orders add column if not exists delivery_moughataa text;
alter table public.orders add column if not exists transport_company text;
alter table public.products add column if not exists interior_transport_fee numeric not null default 0;

CREATE OR REPLACE FUNCTION public.orders_parse_interior_fields()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare a text := coalesce(new.delivery_address, ''); parts text[];
begin
  if position('شركة النقل:' in a) > 0 then
    new.transport_company := coalesce(new.transport_company, nullif(btrim(substring(a from position('شركة النقل:' in a) + 11)), ''));
    parts := regexp_split_to_array(btrim(substring(a from 1 for position('شركة النقل:' in a) - 1)), '\s*-\s*');
    parts := array_remove(parts, '');
    if array_length(parts,1) >= 1 then new.delivery_wilaya := coalesce(new.delivery_wilaya, btrim(regexp_replace(parts[1], '^داخلت\s+', ''))); end if;
    if array_length(parts,1) >= 2 then new.delivery_moughataa := coalesce(new.delivery_moughataa, btrim(parts[2])); end if;
  end if;
  return new;
end $function$;

drop trigger if exists trg_orders_parse_interior on public.orders;
CREATE TRIGGER trg_orders_parse_interior BEFORE INSERT OR UPDATE OF delivery_address ON public.orders FOR EACH ROW EXECUTE FUNCTION orders_parse_interior_fields();

CREATE OR REPLACE FUNCTION public.orders_add_interior_transport_fee()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare fee numeric;
begin
  if coalesce(new.is_interior, false) or position('شركة النقل:' in coalesce(new.delivery_address, '')) > 0 then
    select interior_transport_fee into fee from public.products where id = new.product_id;
    if coalesce(fee, 0) > 0 then
      new.total_price := coalesce(new.total_price, 0) + fee;
      new.note := concat_ws(E'\n', nullif(new.note, ''), 'رسوم شركة النقل ' || fee::int || ' أوقية مضافة إلى السعر (يدفعها الزبون)');
    end if;
  end if;
  return new;
end $function$;

drop trigger if exists trg_orders_interior_transport_fee on public.orders;
CREATE TRIGGER trg_orders_interior_transport_fee BEFORE INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION orders_add_interior_transport_fee();
