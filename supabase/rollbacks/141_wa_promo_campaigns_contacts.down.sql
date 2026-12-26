-- Down for 141 (promo campaigns, contacts page, safe sending).
-- Restores the two function bodies saved in migration_function_backups
-- (migration '141'), drops the new functions / table and the added columns.
-- Paused campaigns stay 'failed' (resumable as before); all_contacts campaigns
-- stay 'manual' with the recipients they already have.
-- The contacts added from the conversations stay in whatsapp_contacts (they
-- really wrote to us); backups.whatsapp_contacts_141 holds the table before 141.
do $down$
declare
  r record;
begin
  for r in select definition from public.migration_function_backups where migration = '141'
  loop
    execute r.definition;
  end loop;
end
$down$;

drop function if exists public.marketing_promo_respond(uuid, text, text);
drop function if exists public.marketing_contacts_audience(jsonb, uuid, boolean, uuid);
drop function if exists public.whatsapp_contacts_summary();
drop function if exists public.whatsapp_contacts_list(text, jsonb, integer, integer);
drop function if exists public.marketing_contacts_filtered(text, jsonb);
drop function if exists public.marketing_contacts_base();
drop function if exists public.marketing_record_number_status(text, text, text);
drop function if exists public.marketing_claim_recipients_v2(integer, integer);
drop function if exists public.marketing_declined_product(text, uuid);
drop function if exists public.marketing_has_open_order(text, uuid);
drop function if exists public.marketing_team_phones();

drop index if exists public.marketing_recipients_phone_key_sent_idx;
drop index if exists public.marketing_recipients_declined_idx;
drop index if exists public.marketing_recipients_claim_idx;
alter table public.marketing_campaign_recipients
  drop column if exists phone_key,
  drop column if exists language,
  drop column if exists sort_at,
  drop column if exists next_try_at,
  drop column if exists response,
  drop column if exists responded_at;

alter table public.marketing_campaigns
  drop column if exists promo_product_id,
  drop column if exists promo_kind,
  drop column if exists promo_name_ar,
  drop column if exists promo_name_fr,
  drop column if exists promo_benefit_ar,
  drop column if exists promo_benefit_fr,
  drop column if exists promo_price,
  drop column if exists template_language_fr,
  drop column if exists template_params_fr,
  drop column if exists template_text_ar,
  drop column if exists template_text_fr,
  drop column if exists header_video_url,
  drop column if exists order_button_index,
  drop column if exists decline_button_index,
  drop column if exists audience_filters,
  drop column if exists paused_reason,
  drop column if exists paused_at,
  drop column if exists started_at,
  drop column if exists ordered_count,
  drop column if exists declined_count,
  drop column if exists skipped_count;

drop table if exists public.marketing_settings;
drop index if exists public.orders_phone_key_idx;
drop function if exists public.marketing_recipient_level_error(text);
drop function if exists public.marketing_phone_key(text);
