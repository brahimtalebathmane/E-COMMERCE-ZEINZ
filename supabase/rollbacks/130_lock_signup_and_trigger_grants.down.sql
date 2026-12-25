-- Rollback of 130: the 036 handle_new_user body, EXECUTE back on the trigger functions, treasury_norm search_path reset.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  meta_role text := coalesce(new.raw_user_meta_data->>'role', '');
  meta_permissions jsonb := coalesce(new.raw_user_meta_data->'permissions', '[]'::jsonb);
  meta_display_name text := nullif(trim(coalesce(new.raw_user_meta_data->>'display_name', '')), '');
begin
  insert into public.profiles (id, email, role, permissions, display_name)
  values (
    new.id,
    new.email,
    case when meta_role = 'staff' then 'staff' else 'owner' end,
    case when meta_role = 'staff' then meta_permissions else '[]'::jsonb end,
    meta_display_name
  );
  return new;
end;
$function$;

do $$
declare
  f regprocedure;
begin
  for f in
    select p.oid::regprocedure
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prosecdef and p.prorettype = 'trigger'::regtype
  loop
    execute format('grant execute on function %s to public, anon, authenticated', f);
  end loop;
end $$;

alter function public.treasury_norm(text) reset search_path;
