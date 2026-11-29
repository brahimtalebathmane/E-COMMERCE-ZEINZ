-- 093: handoff texts by time of day (owner, 2026-11-28).
--
-- 22:00–07:59 in Nouakchott the bot sends handoff_message_night_ar/_fr, the
-- rest of the day handoff_message_ar/_fr (engine: settingText + isNight; the
-- night columns came with 089 — "add column if not exists" keeps this safe).
alter table public.bot_settings
  add column if not exists handoff_message_night_ar text not null default 'سيرد عليك فريقنا هنا من الساعة 08:00',
  add column if not exists handoff_message_night_fr text not null default 'Notre équipe vous répond ici dès 08:00';

update public.bot_settings set
  handoff_message_ar = 'شكراً لك، سيرد عليك أحد أفراد فريقنا هنا خلال دقائق',
  handoff_message_fr = 'Merci, un membre de notre équipe vous répond ici dans quelques minutes',
  handoff_message_night_ar = 'شكراً لك، سيرد عليك فريقنا هنا من الساعة 08:00 صباحاً',
  handoff_message_night_fr = 'Merci, notre équipe vous répond ici dès 08:00',
  updated_at = now();
