-- Down for 080: restores the five-value type and each product's old value.
-- A product still in "research" gets back exactly what it had before 080 (from
-- test_status_legacy). A status changed AFTER 080 wins: winner/failed stay;
-- research with no legacy value (created after 080) becomes under_research.
-- Run 081's down first if 081 is applied.

begin;

create type public.product_testing_status_v5 as enum
  ('under_research', 'ready_for_test', 'testing', 'winner', 'failed');

drop view public.products_public;

alter table public.products alter column test_status drop default;
alter table public.products
  alter column test_status type public.product_testing_status_v5
  using (
    case test_status::text
      when 'research' then
        case when test_status_legacy in ('under_research', 'ready_for_test', 'testing')
             then test_status_legacy else 'under_research' end
      else test_status::text
    end
  )::public.product_testing_status_v5;
alter table public.products alter column test_status set default 'under_research';

drop type public.product_testing_status;
alter type public.product_testing_status_v5 rename to product_testing_status;

comment on column public.products.test_status is
  'Admin pipeline stage: research → test → winner/failed.';

alter table public.products drop column test_status_legacy;

create view public.products_public as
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
  sticky_footer_show_timer
from public.products
where deleted_at is null;

comment on view public.products_public is
  'Storefront-safe subset of products, intentionally security-definer (bypasses base-table RLS) to hide cost/sourcing/affiliate-commission columns from anon by omission rather than row filtering. See migration 060 for the full rationale.';

-- SELECT only (see 079): Supabase's default privileges would otherwise give
-- anon/authenticated write access to this auto-updatable view.
revoke all on public.products_public from anon, authenticated;
grant select on public.products_public to anon, authenticated;
grant all on public.products_public to service_role;

commit;
