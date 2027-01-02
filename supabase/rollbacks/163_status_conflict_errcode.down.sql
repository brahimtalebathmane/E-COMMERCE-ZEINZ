-- Rollback for 163 (brings back the endless PostgREST retry on a status conflict).
do $do$
declare r record;
begin
  for r in select definition from public.migration_function_backups where migration = '163' loop
    execute r.definition;
  end loop;
end
$do$;
