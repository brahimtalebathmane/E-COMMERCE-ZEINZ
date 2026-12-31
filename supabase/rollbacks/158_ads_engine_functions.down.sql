drop function if exists public.ads_engine_conversations(date, date, text);
drop function if exists public.ads_engine_orders(date, date, text);
drop function if exists public.ads_engine_health_inputs(date, date, text);
drop function if exists public.ads_engine_objection_samples(uuid, timestamptz, integer);
-- system_health: re-run the definition saved in migration_function_backups (migration '158').
do $$ declare d text; begin
  select definition into d from public.migration_function_backups where migration = '158' and signature = 'public.system_health()';
  if d is not null then execute d; end if;
end $$;
