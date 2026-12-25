-- system_health: re-run 134's function block first.
drop function if exists public.treasury_integrity();
drop view if exists public.treasury_journal_v;
