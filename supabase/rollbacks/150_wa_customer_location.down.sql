-- Down for 150: put back the two function bodies saved in migration_function_backups
-- (migration '150'), then drop what 150 added.
do $$
declare r record;
begin
  for r in select definition from public.migration_function_backups where migration = '150' loop
    execute r.definition;
  end loop;
end $$;
drop table if exists public.wa_location_claims;
alter table public.wa_conversations drop column if exists pending_location;
alter table public.orders
  drop column if exists location_lat,
  drop column if exists location_lng,
  drop column if exists location_name,
  drop column if exists location_url;
