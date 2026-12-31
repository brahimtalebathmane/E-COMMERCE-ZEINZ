-- 156: products.ad_destination (ads engine brief, Part 1, 2026-12-31).
-- Where a product's ads send people: 'landing_page' (its public product page)
-- or 'whatsapp_only' (Click-to-WhatsApp, no public page). The app already
-- models this as products.sales_channel (migration 094: landing_page | whatsapp,
-- set in the product form, Mauritania defaults to whatsapp). ad_destination is
-- a generated column of sales_channel, so the two can never disagree and every
-- existing reader and writer keeps working. Existing products with a landing
-- page read 'landing_page'; WhatsApp products read 'whatsapp_only'.
-- Additive only. Rollback: rollbacks/156_products_ad_destination.down.sql
alter table public.products
  add column if not exists ad_destination text
  generated always as (case when sales_channel = 'whatsapp' then 'whatsapp_only' else 'landing_page' end) stored;

comment on column public.products.ad_destination is
  '156: where the product''s ads send people: landing_page | whatsapp_only. Generated from sales_channel (094); change sales_channel to change it.';
