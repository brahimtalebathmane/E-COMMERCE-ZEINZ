-- 142: free-text offer campaigns with the team's own price (owner brief 2026-12-26).
--
-- The offer templates (zeinz_offer_video_N / zeinz_offer_image_N, N = 1..3
-- paragraphs written by the team) carry no customer name and no program text:
-- the team writes the whole offer and sets the price for the promoted product
-- (marketing_campaigns.promo_price). This function tells the bot and the order
-- code which price a conversation was offered, so the bot quotes it and the
-- order is created at it.
--
-- The offer price holds for 7 days after the message was sent to that number,
-- for the promoted product only, unless that person answered «لست مهتمًا».
-- The newest offer wins when there are several for the same product.
--
-- Purely additive: one new function, nothing replaced or dropped.

create or replace function public.marketing_offer_prices(p_conversation uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with conv as (
    select public.marketing_phone_key(c.wa_id) as k
    from public.wa_conversations c
    where c.id = p_conversation
  ),
  hits as (
    select distinct on (m.promo_product_id)
           m.promo_product_id as product_id,
           m.promo_price as price,
           m.id as campaign_id,
           r.sent_at
    from conv
    join public.marketing_campaign_recipients r on r.phone_key = conv.k
    join public.marketing_campaigns m on m.id = r.campaign_id
    where conv.k is not null
      and r.status = 'sent'
      and r.sent_at > now() - interval '7 days'
      and r.response is distinct from 'declined'
      and m.promo_product_id is not null
      and m.promo_price > 0
      and m.template_name like 'zeinz\_offer\_%'
    order by m.promo_product_id, r.sent_at desc
  )
  select coalesce(
    jsonb_agg(jsonb_build_object('product_id', product_id, 'price', price, 'campaign_id', campaign_id, 'sent_at', sent_at)),
    '[]'::jsonb
  )
  from hits;
$$;

revoke all on function public.marketing_offer_prices(uuid) from public, anon, authenticated;
grant execute on function public.marketing_offer_prices(uuid) to service_role;

comment on function public.marketing_offer_prices(uuid) is
  '142: the offer prices a conversation was sent (free-text offer campaigns, 7 days, not declined). Service role only.';
