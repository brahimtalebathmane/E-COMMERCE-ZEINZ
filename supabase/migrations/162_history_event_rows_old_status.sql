-- 162: order_status_history.old_status is NOT NULL, but event rows written by
-- several functions from 103/108/124/153b/160 put null there, so the whole
-- call failed. Seen Jan 2 2027: «لا يرد» (order_mark_no_answer) and «مؤجل»
-- (order_customer_postpone) always errored; the 48 h automatic cancel
-- (order_auto_cancel_done / _resume) and the postponement flows
-- (order_postpone_*) would have failed the same way.
-- Fix: those event rows carry the order's current status in old_status, as
-- every other event row already does. Bodies are rewritten in place; the
-- originals go to migration_function_backups ('162'). Safe to run again.

do $do$
declare
  r record;
  v_def text;
  v_new text;
  n int;
begin
  for r in
    select p.oid, p.oid::regprocedure::text as sig
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
       and pg_get_functiondef(p.oid) ~ 'order_status_history[^;]*values \([a-z_.]+, null,'
  loop
    v_def := pg_get_functiondef(r.oid);
    insert into public.migration_function_backups (migration, signature, definition)
    select '162', r.sig, v_def
    where not exists (select 1 from public.migration_function_backups where migration = '162' and signature = r.sig);
    v_new := regexp_replace(v_def,
      '(insert into public\.order_status_history[^;]*?values \()([a-z_.]+), null,',
      '\1\2, coalesce((select hs.status from public.orders hs where hs.id = \2), ''pending''),', 'g');
    execute v_new;
  end loop;

  select count(*) into n from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
     and pg_get_functiondef(p.oid) ~ 'order_status_history[^;]*values \([a-z_.]+, null,';
  if n > 0 then
    raise exception '162: % functions still write a null old_status', n;
  end if;
end
$do$;
