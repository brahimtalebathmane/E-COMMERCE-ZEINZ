-- 094_product_sales_channel.sql
-- How a product is sold: through its landing page, or through WhatsApp only.
--   landing_page: its public page (storefront order form) is shown, but only
--                 once that page is complete (checked in the app with the
--                 same rules as the backfill below: src/lib/landing-completeness.ts).
--   whatsapp:     no public page (its URL redirects to the homepage), not
--                 listed on the storefront, storefront orders refused.
-- Landing page content is never deleted: switching back to landing_page
-- restores the page as it was. Product fields save without any landing page
-- requirement. Manual sales, the WhatsApp bot, stock, treasury, profits,
-- CAPI and analytics do not read this column.
--
-- Backfill: landing_page for products whose landing page is complete (the
-- rules the old product form enforced), whatsapp for every other owned
-- product. Affiliate (COD Partner) products sell through the storefront form
-- and are always landing_page (check below; on 2026-11-29 both are complete).
-- Reversible: rollbacks/094_product_sales_channel.down.sql.

begin;

alter table public.products
  add column if not exists sales_channel text not null default 'landing_page';

alter table public.products
  add constraint products_sales_channel_check
  check (sales_channel in ('landing_page', 'whatsapp'));

alter table public.products
  add constraint products_sales_channel_whatsapp_owned_check
  check (sales_channel = 'landing_page' or fulfillment_type = 'owned');

update public.products set sales_channel = 'whatsapp'
where fulfillment_type = 'owned'
  and not (
    coalesce(trim(name_ar), '') <> ''
    and coalesce(trim(hero_subtitle_ar), '') <> ''
    and coalesce(trim(cta_text_ar), '') <> ''
    and coalesce(trim(features_title_ar), '') <> ''
    and coalesce(trim(testimonials_title_ar), '') <> ''
    and coalesce(trim(media_caption_ar), '') <> ''
    and coalesce(trim(faq_title_ar), '') <> ''
    and coalesce(trim(contact_title_ar), '') <> ''
    and coalesce(trim(description_ar), '') <> ''
    and coalesce(trim(media_url), '') <> ''
    and coalesce(price, 0) > 0
    and (select count(*) from unnest(coalesce(features_ar, '{}')) x where trim(x) <> '') >= 4
    and (select count(*) from jsonb_array_elements(
           case when jsonb_typeof(testimonials_ar) = 'array' then testimonials_ar else '[]'::jsonb end) t
         where trim(coalesce(t->>'name', '') || ' ' || coalesce(t->>'quote', '')) <> '') >= 4
    and (select count(*) from jsonb_array_elements(
           case when jsonb_typeof(faqs_ar) = 'array' then faqs_ar else '[]'::jsonb end) f
         where trim(coalesce(f->>'q', '') || ' ' || coalesce(f->>'a', '')) <> '') >= 4
    and (select count(*) from unnest(coalesce(stats_ar, '{}')) x where trim(x) <> '') >= 3
    and (select count(*) from unnest(coalesce(contact_lines_ar, '{}')) x where trim(x) <> '') >= 3
  );

comment on column public.products.sales_channel is
  'landing_page: sold through its public page (shown only once complete). whatsapp: WhatsApp only; no public page, hidden from the storefront, the URL redirects home. Landing content is kept either way. whatsapp is for owned products only.';

-- Append the column to the storefront view (create or replace keeps grants).
create or replace view public.products_public as
select
  id, slug, old_slugs, price, discount_price, display_currency, currency,
  media_type, media_url, secondary_media_type, secondary_media_url,
  tertiary_media_type, tertiary_media_url, gallery, default_language,
  brand_color, logo_url, whatsapp_e164, whatsapp_message_template, country_id,
  fulfillment_type, affiliate_country, test_status, created_at,
  name_ar, name_fr, hero_subtitle_ar, hero_subtitle_fr,
  header_bar_text_ar, header_bar_text_fr, header_offer_text_ar, header_offer_text_fr,
  header_discount_text_ar, header_discount_text_fr, header_promo_text_ar, header_promo_text_fr,
  header_announcement_text_ar, header_announcement_text_fr, header_cta_text_ar, header_cta_text_fr,
  header_bar_max_lines, header_bar_font_size_px, description_ar, description_fr,
  cta_text_ar, cta_text_fr, features_title_ar, features_title_fr, features_ar, features_fr,
  testimonials_title_ar, testimonials_title_fr, testimonials_ar, testimonials_fr,
  testimonials_badge_ar, testimonials_badge_fr, faq_title_ar, faq_title_fr, faqs_ar, faqs_fr,
  specs_title_ar, specs_title_fr, specs_ar, specs_fr,
  stats_section_title_ar, stats_section_title_fr, stats_ar, stats_fr,
  contact_title_ar, contact_title_fr, contact_lines_ar, contact_lines_fr,
  media_caption_ar, media_caption_fr, footer_note_ar, footer_note_fr,
  cta_banner_background_color, cta_banner_background_image_url, cta_banner_image_overlay,
  sticky_footer_offer_ends_at, sticky_footer_timer_label_ar, sticky_footer_timer_label_fr,
  sticky_footer_savings_badge_ar, sticky_footer_savings_badge_fr,
  sticky_footer_bar_bg_color, sticky_footer_badge_bg_color, sticky_footer_timer_box_bg_color,
  sticky_footer_timer_digit_color, sticky_footer_cta_bg_color, sticky_footer_cta_text_color,
  sticky_footer_show_timer,
  sales_channel
from public.products
where deleted_at is null;

commit;
