-- Rollback of 146 (not applied automatically). The sender must be back on
-- marketing_claim_recipients_v2 (code before 146) before this runs.
drop function if exists public.marketing_claim_recipients_v3(integer, integer);
drop function if exists public.marketing_promo_video_view(uuid, text, text);
drop table if exists public.marketing_campaign_video_views;
alter table public.marketing_campaign_recipients drop column if exists video_views, drop column if exists video_viewed_at;
alter table public.marketing_campaigns
  drop column if exists followup_video_url, drop column if exists video_button_index,
  drop column if exists video_views_count, drop column if exists video_viewers_count;
