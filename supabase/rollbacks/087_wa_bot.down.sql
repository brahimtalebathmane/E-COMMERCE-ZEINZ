-- Down for 087: removes the bot tables, functions and columns. DESTRUCTIVE:
-- rules, their history, settings and the run ledger are lost; bot orders keep
-- their rows but lose wa_conversation_id / delivery_area / delivery_address /
-- the no-answer marker (take a backup first).
begin;

drop function if exists public.wa_bot_record_run(jsonb, uuid[]);
drop function if exists public.wa_bot_update_conversation(uuid, jsonb);
drop function if exists public.wa_bot_dry_context();
drop function if exists public.wa_bot_context(uuid, integer);
drop function if exists public.wa_bot_latest(uuid);
drop function if exists public.wa_bot_rules_active();
drop function if exists public.wa_bot_catalog();
drop function if exists public.bot_cost_by_day(integer);
drop function if exists public.wa_bot_unlock(uuid, uuid);
drop function if exists public.wa_bot_try_lock(uuid, uuid, integer);

alter table public.meta_lead_submitted drop column if exists wa_conversation_id;

drop index if exists public.orders_wa_conversation_idx;
alter table public.orders drop constraint if exists orders_call_outcome_check;
alter table public.orders
  drop column if exists wa_conversation_id,
  drop column if exists delivery_area,
  drop column if exists delivery_address,
  drop column if exists call_outcome,
  drop column if exists call_attempts,
  drop column if exists last_call_attempt_at;

alter table public.products
  drop column if exists bot_enabled,
  drop column if exists bot_notes,
  drop column if exists bot_image_url,
  drop column if exists bot_sort_order;

alter table public.wa_conversations drop column if exists bot_last_input_at;

alter table public.wa_messages drop constraint if exists wa_messages_bot_run_id_fkey;
drop table if exists public.bot_runs;

drop trigger if exists trg_bot_rules_history on public.bot_rules;
drop function if exists public.bot_rules_log_history();
drop table if exists public.bot_rules_history;
drop table if exists public.bot_rules;
drop table if exists public.bot_settings;

commit;
