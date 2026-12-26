-- Down for 143: restores marketing_contacts_filtered as it was before 143
-- (saved in migration_function_backups, migration '143'). Filters with
-- prev_campaign_id are then ignored (the audience is wider again).
do $down$
declare
  r record;
begin
  for r in select definition from public.migration_function_backups where migration = '143'
  loop
    execute r.definition;
  end loop;
end
$down$;
