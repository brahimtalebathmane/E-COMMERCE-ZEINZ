-- Rollback of 161: the two statuses allowed again, the transitions rows and the
-- previous function bodies back (migration_function_backups '161').
begin;
alter table public.orders
  drop constraint if exists orders_status_check,
  add constraint orders_status_check check (status = any (array['pending', 'no_answer', 'customer_postponed', 'confirmed', 'shipped', 'cancelled', 'internal_return', 'requires_human_intervention', 'closed_incomplete']));
insert into public.order_status_transitions (from_status, to_status)
select x ->> 'from_status', x ->> 'to_status'
  from public.migration_function_backups b, jsonb_array_elements(b.definition::jsonb) x
 where b.migration = '161' and b.signature = 'order_status_transitions'
   and not exists (select 1 from public.order_status_transitions t where t.from_status = x ->> 'from_status' and t.to_status = x ->> 'to_status');
do $do$
declare r record;
begin
  for r in select definition from public.migration_function_backups where migration = '161' and signature like 'public.%' loop
    execute r.definition;
  end loop;
end
$do$;
commit;
