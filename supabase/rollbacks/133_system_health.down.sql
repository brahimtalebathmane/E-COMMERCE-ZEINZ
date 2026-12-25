drop function if exists public.system_health();
drop function if exists public.system_heartbeat(text, boolean, integer, text);
drop table if exists public.system_heartbeats;
