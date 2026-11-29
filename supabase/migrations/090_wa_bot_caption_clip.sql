-- 090: wa_bot_context returns photo captions of at most 30 characters.
--
-- Incident 2026-11-28 09:47 UTC: a caption ending in an emoji ("…\n💰") was cut
-- by the engine at 60 UTF-16 units, leaving half a surrogate pair; the
-- Messages API rejected the whole request ("unexpected end of hex escape") and
-- every run in that chat fell back. 30 code points are at most 60 UTF-16
-- units, so the engine's cut can no longer split one (the engine also cleans
-- lone surrogates from v4 on). Only that line changes from 089.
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
      'ad_headline', c.ad_source->>'headline', 'product_id', c.product_id),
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
      where m.conversation_id = c.id and m.direction = 'out' and m.type = 'image'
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
