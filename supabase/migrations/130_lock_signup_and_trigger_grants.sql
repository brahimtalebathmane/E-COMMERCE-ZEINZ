-- 130: self sign-up can no longer become owner; trigger functions are not callable over the API.
--
-- 1) handle_new_user (036) gave role 'owner' to every new auth user unless the
--    user's OWN metadata said 'staff', and a self-registered 'staff' picked its
--    own permissions; is_active defaulted to true. Now every new auth user gets
--    an inactive staff profile with no permissions, whatever its metadata says.
--    The owner's «إضافة موظف» flow (staff/actions.ts) sets role, permissions and
--    is_active with the service role right after auth.admin.createUser, so it
--    keeps working unchanged. A new owner is set by hand in SQL only.
-- 2) SECURITY DEFINER trigger functions were executable by anon/authenticated
--    through /rest/v1/rpc. A trigger fires whatever its function's EXECUTE
--    grants are, so revoking changes nothing for the triggers themselves.
-- 3) treasury_norm gets a fixed search_path (advisor: function_search_path_mutable).

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  meta_display_name text := nullif(trim(coalesce(new.raw_user_meta_data->>'display_name', '')), '');
begin
  insert into public.profiles (id, email, role, permissions, display_name, is_active)
  values (new.id, new.email, 'staff', '[]'::jsonb, meta_display_name, false);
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
    execute format('revoke execute on function %s from public, anon, authenticated', f);
  end loop;
end $$;

alter function public.treasury_norm(text) set search_path = public;
