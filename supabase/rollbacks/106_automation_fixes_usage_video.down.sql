-- Rollback of 106_automation_fixes_usage_video.sql (only what 106 added).
drop function if exists public.automation_report_video(date);
drop function if exists public.automation_message_status(text);
drop function if exists public.automation_usage_video_mark(uuid);
drop function if exists public.automation_usage_video_order(uuid);
drop function if exists public.automation_usage_video(uuid, uuid);

update public.automation_settings set switch_rule_patches = switch_rule_patches - 'usage_video_enabled' where id;

alter table public.orders drop column if exists usage_video_sent_at, drop column if exists usage_video_sent;
alter table public.products drop constraint if exists products_usage_video_bytes_check;
alter table public.products
  drop column if exists usage_video_bytes,
  drop column if exists usage_video_media_id,
  drop column if exists usage_video_url;
alter table public.automation_settings drop column if exists usage_video_enabled;
