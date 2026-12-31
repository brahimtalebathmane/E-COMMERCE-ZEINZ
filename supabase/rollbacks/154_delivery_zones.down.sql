-- Down for 154_delivery_zones.sql
drop function if exists public.delivery_zones_counts(integer);
drop function if exists public.delivery_zones_unmatched(integer);
drop function if exists public.automation_zone_candidates(uuid, integer, text[]);
drop function if exists public.automation_zone_assign(uuid, uuid, uuid);
drop function if exists public.automation_zone_agent(uuid);
drop function if exists public.delivery_zone_match(text, text, boolean);
drop function if exists public.delivery_zone_norm(text);
alter table public.orders drop column if exists delivery_zone_id;
drop table if exists public.delivery_zones;
