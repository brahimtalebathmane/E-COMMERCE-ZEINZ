-- Down for 105_automation_fixes_notifications_report.sql (settings columns and the report function only).
drop function if exists public.automation_daily_report_v2(date);
alter table public.automation_settings
  drop column if exists notify_kinds,
  drop column if exists report_thresholds;
