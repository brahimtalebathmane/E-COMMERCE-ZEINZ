-- Rollback of 155_staff_commission.sql.
-- Drops the trigger and functions. The tables, treasury_parties.profile_id and the
-- «عمولة موظف» category stay if anything uses them (a payout in the treasury is
-- append-only); drop them by hand only when no transaction references the category.

drop trigger if exists trg_orders_zz_staff_commission on public.orders;
drop function if exists public.orders_staff_commission();
drop function if exists public.staff_commission_payout(uuid, uuid, uuid, numeric, date, text, uuid, uuid);
drop function if exists public.staff_commission_statement(uuid, uuid, date, date);
drop function if exists public.staff_commission_balances(uuid);
drop function if exists public.staff_commission_link_party(uuid, uuid, uuid, boolean, uuid);
drop function if exists public.staff_commission_save_settings(uuid, numeric, date, jsonb, uuid);
drop function if exists public.staff_commission_backfill(uuid);
drop function if exists public.staff_commission_sync(uuid, text);
drop function if exists public.staff_commission_rate(uuid, uuid);
drop function if exists public.staff_commission_confirmer(uuid);
-- Optional, when unused:
-- drop table public.staff_commissions; drop table public.staff_commission_rates; drop table public.staff_commission_settings;
-- alter table public.treasury_parties drop column profile_id;
