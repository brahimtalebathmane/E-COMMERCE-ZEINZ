-- Down for 149: restores marketing_promo_respond, wa_followup_candidates and
-- marketing_claim_recipients_v3 as they were before 149 (saved in
-- migration_function_backups, migration '149') and drops the new functions.
-- The new columns are left in place (nothing reads them after this); drop them
-- by hand only if their data is not needed:
--   alter table public.marketing_campaign_recipients drop column order_tapped_at, drop column declined_at,
--     drop column decline_reason, drop column decline_reason_at, drop column team_called_at, drop column team_called_by;
--   alter table public.marketing_settings drop column same_product_days;
do $down$
declare
  r record;
begin
  for r in select definition from public.migration_function_backups where migration = '149'
  loop
    execute r.definition;
  end loop;
end
$down$;

drop function if exists public.marketing_campaign_results(uuid[]);
drop function if exists public.marketing_promo_mark_called(uuid, uuid);
drop function if exists public.marketing_promo_followup_list(uuid, integer);
drop function if exists public.marketing_promo_stop_reason(text);
drop function if exists public.marketing_promo_decline_reason(uuid, text, text);
drop function if exists public.marketing_promo_ordered_after(text, uuid, uuid, timestamptz);
drop index if exists public.marketing_recipients_order_tap_idx;
