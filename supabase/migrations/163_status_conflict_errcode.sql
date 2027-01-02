-- 163: change_order_status raised «status_conflict» with SQLSTATE 40001
-- (serialization_failure). PostgREST retries a request that fails with 40001,
-- and this error never goes away by retrying, so one call (order A932,
-- Jan 1 2027 20:10 UTC) kept retrying about once a second for 19 hours and
-- held a database connection the whole time. Use a plain error code; the
-- message stays the same (the app matches the text «status_conflict»).
-- Original body in migration_function_backups ('163'). Safe to run again.

do $do$
declare
  v_sig text := 'public.change_order_status(uuid,text,text,uuid,text)';
  v_def text := pg_get_functiondef(v_sig::regprocedure);
begin
  insert into public.migration_function_backups (migration, signature, definition)
  select '163', v_sig, v_def
  where not exists (select 1 from public.migration_function_backups where migration = '163' and signature = v_sig);
  if position($o$p_from using errcode = '40001'$o$ in v_def) > 0 then
    execute replace(v_def, $o$p_from using errcode = '40001'$o$, $n$p_from using errcode = 'P0409'$n$);
  elsif position('P0409' in v_def) = 0 then
    raise exception '163: change_order_status not as expected';
  end if;
  if exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and pg_get_functiondef(p.oid) like '%errcode = ''40001''%') then
    raise exception '163: a function still raises 40001';
  end if;
end
$do$;
