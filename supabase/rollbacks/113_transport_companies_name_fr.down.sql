-- Rollback of 113: drops the French name column (the bot falls back to its built-in spellings).
alter table if exists public.transport_companies drop column if exists name_fr;
