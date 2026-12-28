-- Down for 152: drop the two indexes and reset the function's search_path.
drop index concurrently if exists public.wa_messages_staff_out_sent_at_idx;
drop index concurrently if exists public.bot_runs_created_cost_idx;
alter function public.marketing_recipient_level_error(text) reset search_path;
