-- 095: the bot reads the ad's text; photos that never arrived are not "sent".
--
-- 1) An ad whose automatic welcome text is Meta's generic "Welcome! Please
--    fill out the form below" does not name the product, but its body does
--    (ad_source->>'body'). The bot never saw the body and asked "which product
--    did you see?" in 8 chats on 2026-11-29. Both context functions now return
--    conversation.ad_body (first 1000 characters); wa-bot also matches it
--    against the catalog.
-- 2) photos_sent skipped no failed photo: when WhatsApp could not download a
--    product photo (status failed, 16 times on 2026-11-29), the bot believed
--    the customer had it. Failed images are no longer counted.
-- Nothing else changes from 092. Additive: older wa-bot versions ignore ad_body.
create or replace function public.wa_bot_context(p_conversation uuid, p_history integer)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'settings', (select to_jsonb(s) from public.bot_settings s limit 1),
    'conversation', jsonb_build_object(
      'id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id, 'customer_name', c.customer_name,
      'language', c.language, 'mode', c.mode, 'human_until', c.human_until, 'opted_out', c.opted_out,
      'area', c.area, 'ctwa_clid', c.ctwa_clid, 'ad_referral_at', c.ad_referral_at,
      'lead_submitted_sent', c.lead_submitted_sent, 'bot_last_input_at', c.bot_last_input_at,
      'ad_headline', c.ad_source->>'headline', 'ad_welcome', c.ad_source->'welcome_message'->>'text', 'ad_body', left(c.ad_source->>'body', 1000), 'product_id', c.product_id),
    'rules', public.wa_bot_rules_active(),
    'products', public.wa_bot_catalog(),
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
    -- The product's name when the bot recorded which product (raw.product_id;
    -- a photo + reply in one message has the whole reply as caption), else the
    -- start of the caption (photos the team sent by hand).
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
        select o.id, o.product_id, o.quantity, o.status, o.created_at
        from public.orders o
        where o.wa_conversation_id = c.id and o.deleted_at is null
        order by o.created_at desc
        limit 5
      ) o), '[]'::jsonb))
  from public.wa_conversations c
  where c.id = p_conversation;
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

