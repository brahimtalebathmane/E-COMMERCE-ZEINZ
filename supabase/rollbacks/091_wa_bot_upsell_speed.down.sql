-- Down for 091: no upsell offers, no run context RPC, no timings; wa_bot_latest
-- and wa_bot_record_run back to 087. Upsell items already added to orders stay
-- in total_price and the note (only the upsell_items column is dropped).
begin;
drop function if exists public.wa_bot_run_context(uuid, integer, boolean);
drop function if exists public.wa_upsell_respond(uuid, boolean);
drop function if exists public.wa_upsell_record_sent(uuid, uuid, uuid);
drop function if exists public.wa_upsell_offers_active();
drop table if exists public.wa_upsell_events;
drop table if exists public.wa_upsell_offers;
alter table public.orders drop column if exists upsell_items;
create or replace function public.wa_bot_latest(p_conversation uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'settings', (select to_jsonb(s) from public.bot_settings s limit 1),
    'conversation', jsonb_build_object(
      'id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id, 'mode', c.mode, 'human_until', c.human_until,
      'opted_out', c.opted_out, 'bot_last_input_at', c.bot_last_input_at, 'language', c.language),
    'last_customer_at', (select max(m.sent_at) from public.wa_messages m
                         where m.conversation_id = c.id and m.direction = 'in' and not m.is_history),
    'last_staff_at', (select max(m.sent_at) from public.wa_messages m
                      where m.conversation_id = c.id and m.sender = 'staff' and not m.is_history))
  from public.wa_conversations c
  where c.id = p_conversation;
$$;

create or replace function public.wa_bot_record_run(p_run jsonb, p_message_ids uuid[])
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  insert into public.bot_runs (
    id, conversation_id, dry_run, trigger_message_id, model, effort, outcome, skip_reason,
    model_calls, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd,
    latency_ms, tool_calls, stop_reason, error
  )
  select coalesce(r.id, gen_random_uuid()), r.conversation_id, coalesce(r.dry_run, false), r.trigger_message_id,
         r.model, r.effort, r.outcome, left(r.skip_reason, 200),
         coalesce(r.model_calls, 0), coalesce(r.input_tokens, 0), coalesce(r.output_tokens, 0),
         coalesce(r.cache_read_tokens, 0), coalesce(r.cache_write_tokens, 0), coalesce(r.cost_usd, 0),
         r.latency_ms,
         case when jsonb_typeof(p_run->'tool_calls') = 'array' then p_run->'tool_calls' else '[]'::jsonb end,
         left(r.stop_reason, 100), left(r.error, 2000)
  from jsonb_populate_record(null::public.bot_runs, p_run - 'tool_calls') r
  returning id into v_id;

  if p_message_ids is not null and cardinality(p_message_ids) > 0 then
    update public.wa_messages set bot_run_id = v_id where id = any (p_message_ids);
  end if;
  return v_id;
end;
$$;
alter table public.bot_runs drop column if exists timings;
commit;
