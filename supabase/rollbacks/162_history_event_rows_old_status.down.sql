-- Rollback for 162: put back the function bodies saved before 162.
-- Warning: this brings back the null old_status, so «لا يرد», «مؤجل» and the
-- automatic cancel fail again.
do $do$
declare r record;
begin
  for r in select definition from public.migration_function_backups where migration = '162' loop
    execute r.definition;
  end loop;
end
$do$;
