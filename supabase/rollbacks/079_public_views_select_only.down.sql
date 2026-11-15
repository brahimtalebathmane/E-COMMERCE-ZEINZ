-- Down for 079: restores the pre-079 write grants exactly. Emergency use only:
-- it reopens the hole 079 closes.
begin;
grant insert, update, delete, truncate, references, trigger
  on public.products_public, public.countries_public
  to anon, authenticated;
commit;
