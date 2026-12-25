-- Rollback of 134 (system_health goes back to its 133 body: re-run 133's function block).
drop function if exists public.jobs_fail(bigint, text);
drop function if exists public.jobs_complete(bigint);
drop function if exists public.jobs_claim(text, integer, integer);
drop function if exists public.jobs_enqueue(text, jsonb, text, integer, integer);
drop table if exists public.jobs;
