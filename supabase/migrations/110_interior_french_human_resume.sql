-- 110 — owner brief 2026-12-04: interior orders, French product names, chats stuck in human mode.
--
-- Uses what the owner already created by hand (not recreated here):
--   orders.delivery_wilaya / delivery_moughataa / transport_company (trigger trg_orders_parse_interior),
--   product_quantity_prices, automation_settings.interior_station_fee = 0, products.bot_last_price.
--
-- 1. product_name_fr(product): the «الاسم بالفرنسية:» line under the product in the active bot rule
--    «ملاحظات بيع المنتجات» (read only, bot_rules is not changed), else products.name_fr.
-- 2. automation_order_brief / automation_agent_order also return the interior fields, the French name,
--    and is_interior = true when the address names a wilaya or a transport company.
-- 3. wa_conversations.human_resume_at + wa_human_resume_due(): a customer message left without a staff
--    reply for 10 minutes in human mode (or human_until expired) is handed back to the bot, once per
--    customer message; complaint / cancellation handoffs are only alerted. Only messages of the last
--    23 hours (WhatsApp's free reply window).
-- 4. negotiation rule (automation_settings.negotiation_rule_text, not bot_rules): the 100-MRU sentence.

-- 1 ------------------------------------------------------------------------------------------
create or replace function public.product_name_fr(p_product uuid)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    (select nullif(btrim(substring(blk from 'الاسم بالفرنسية:[ \t]*([^\r\n]+)')), '')
       from public.products p
       join public.bot_rules r
         on r.title = 'ملاحظات بيع المنتجات' and r.is_active and r.deleted_at is null
       cross join lateral regexp_split_to_table(r.content, 'المنتج في الكتالوج:') as blk
      where p.id = p_product
        and btrim(split_part(blk, E'\n', 1)) = btrim(p.name_ar)
      limit 1),
    (select nullif(nullif(btrim(p.name_fr), ''), '-') from public.products p where p.id = p_product)
  )
$$;
revoke all on function public.product_name_fr(uuid) from public, anon, authenticated;
grant execute on function public.product_name_fr(uuid) to service_role;

-- 2 ------------------------------------------------------------------------------------------
create or replace function public.automation_order_brief(p_order uuid)
 returns jsonb
 language sql
 stable security definer
 set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_object(
    'id', o.id, 'status', o.status, 'quantity', o.quantity, 'total_price', o.total_price, 'unit_price', o.unit_price,
    'currency', o.currency, 'delivery_area', o.delivery_area, 'delivery_address', o.delivery_address,
    'station_fee', o.station_fee,
    'is_interior', coalesce(o.is_interior, false) or nullif(btrim(o.delivery_wilaya), '') is not null or nullif(btrim(o.transport_company), '') is not null,
    'delivery_wilaya', o.delivery_wilaya, 'delivery_moughataa', o.delivery_moughataa, 'transport_company', o.transport_company,
    'confirm_state', o.confirm_state,
    'confirm_sent_at', o.confirm_sent_at, 'confirm_reminders', o.confirm_reminders,
    'wa_conversation_id', o.wa_conversation_id, 'product_id', o.product_id, 'product_name', p.name_ar,
    'product_name_fr', public.product_name_fr(o.product_id),
    'deleted', o.deleted_at is not null, 'meta_purchase_sent', coalesce(o.meta_purchase_sent, false),
    'upsell_items', o.upsell_items, 'short_code', o.short_code, 'delivery_state', o.delivery_state,
    'delivery_agent_id', o.delivery_agent_id,
    'conversation', (select jsonb_build_object('id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id,
                       'language', c.language, 'opted_out', c.opted_out, 'last_customer_message_at', c.last_customer_message_at)
                     from public.wa_conversations c where c.id = o.wa_conversation_id))
  from public.orders o join public.products p on p.id = o.product_id
  where o.id = p_order
$function$;

create or replace function public.automation_agent_order(p_order uuid)
 returns jsonb
 language sql
 stable security definer
 set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_object(
    'id', o.id, 'status', o.status, 'delivery_state', o.delivery_state, 'delivery_agent_id', o.delivery_agent_id,
    'customer_name', o.customer_name, 'phone', o.phone, 'delivery_area', o.delivery_area,
    'delivery_address', o.delivery_address, 'product_name', p.name_ar, 'quantity', o.quantity,
    'total_price', o.total_price, 'station_fee', o.station_fee,
    'is_interior', coalesce(o.is_interior, false) or nullif(btrim(o.delivery_wilaya), '') is not null or nullif(btrim(o.transport_company), '') is not null,
    'delivery_wilaya', o.delivery_wilaya, 'delivery_moughataa', o.delivery_moughataa, 'transport_company', o.transport_company,
    'note', o.note,
    'call_attempts', o.call_attempts, 'postponed_until', o.postponed_until, 'upsell_items', o.upsell_items,
    'wa_conversation_id', o.wa_conversation_id, 'payment_state', o.payment_state, 'short_code', o.short_code,
    'customer_language', coalesce(o.customer_language, 'ar'),
    'conversation', (select jsonb_build_object('id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id,
                       'opted_out', c.opted_out, 'last_customer_message_at', c.last_customer_message_at, 'language', c.language)
                     from public.wa_conversations c where c.id = o.wa_conversation_id))
  from public.orders o join public.products p on p.id = o.product_id
  where o.id = p_order and o.deleted_at is null
$function$;

-- 3 ------------------------------------------------------------------------------------------
alter table public.wa_conversations add column if not exists human_resume_at timestamptz;

create or replace function public.wa_human_resume_due(p_limit integer default 20)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
  v_alert boolean;
  v_out jsonb := '[]'::jsonb;
begin
  for r in
    select c.id, c.customer_name, c.attention_reason, c.human_until, c.last_customer_message_at
      from public.wa_conversations c
     where c.mode = 'human'
       and not c.opted_out
       and c.last_message_direction = 'in'
       and c.last_customer_message_at is not null
       and c.last_customer_message_at > now() - interval '23 hours'
       and (c.human_resume_at is null or c.human_resume_at < c.last_customer_message_at)
       and ((c.human_until is not null and c.human_until <= now())
            or c.last_customer_message_at <= now() - interval '10 minutes')
     order by c.last_customer_message_at
     limit greatest(1, least(coalesce(p_limit, 20), 100))
     for update skip locked
  loop
    -- Complaint / cancellation handoffs stay with the team (alert only), unless human_until already ended.
    v_alert := (r.human_until is null or r.human_until > now())
      and coalesce(r.attention_reason, '') ~* '(شكو|شكا|يشتكي|اشتكى|إلغاء|الغاء|إلغ|يلغي|ألغي|complain|plainte|annul|cancel)';
    update public.wa_conversations
       set human_resume_at = now(),
           mode = case when v_alert then mode else 'bot' end,
           human_until = case when v_alert then human_until else null end
     where id = r.id;
    v_out := v_out || jsonb_build_object(
      'conversation_id', r.id,
      'action', case when v_alert then 'alert' else 'resume' end,
      'expired', r.human_until is not null and r.human_until <= now(),
      'reason', r.attention_reason,
      'customer_name', r.customer_name);
  end loop;
  return v_out;
end
$$;
revoke all on function public.wa_human_resume_due(integer) from public, anon, authenticated;
grant execute on function public.wa_human_resume_due(integer) to service_role;

-- 4 ------------------------------------------------------------------------------------------
update public.automation_settings
   set negotiation_rule_text = replace(
         negotiation_rule_text,
         '- give_discount_with_reason أو accept_offer_with_reason: قل جملة السبب كما هي («بما أنك في {المقاطعة}، سنخفض لك السعر إلى {السعر}، لأننا أصلاً ندفع هذا المبلغ لمحطات الشحن عند التوصيل للداخل»).',
         '- give_discount_with_reason أو already_discounted: قل جملة الأداة كما هي («بما أنك في نواكشوط، سنخصم لك رسوم محطة النقل 100 أوقية، فيصبح السعر {السعر} أوقية»).')
 where id;
