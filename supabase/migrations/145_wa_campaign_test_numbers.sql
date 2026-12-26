-- 145: «إرسال تجريبي» for campaigns (owner 2026-12-26): a campaign can be sent
-- once as a test to one of the team's own numbers, the same numbers every
-- campaign leaves out (marketing_team_phones). This function lists them with a
-- label for the marketing page; the server action accepts no other number.
-- A test send writes no campaign recipient, so it counts in no statistic, is
-- not held by the 7-day rule or the daily cap, and gives no offer price
-- (marketing_offer_prices reads campaign recipients only).
--
-- Purely additive: one new function, nothing replaced or dropped.

create or replace function public.marketing_team_numbers()
returns table(phone text, label text)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select k, string_agg(distinct l, ' · ' order by l)
  from (
    select public.marketing_phone_key(p.whatsapp_phone) as k, p.name as l
    from public.treasury_parties p
    where p.whatsapp_phone is not null
    union all
    select public.marketing_phone_key(a.owner_report_phone), 'رقم تقارير المالك'
    from public.automation_settings a
    where a.owner_report_phone is not null
    union all
    select public.marketing_phone_key(w), 'رقم مسموح في البوت'
    from public.bot_settings b
    cross join lateral unnest(coalesce(b.whitelist_numbers, '{}'::text[])) w
  ) t
  where k is not null
  group by k
  order by k;
$$;

revoke all on function public.marketing_team_numbers() from public, anon, authenticated;
grant execute on function public.marketing_team_numbers() to service_role;

comment on function public.marketing_team_numbers() is
  '145: the team numbers a campaign test can go to (same set as marketing_team_phones), with a label. Service role only.';
