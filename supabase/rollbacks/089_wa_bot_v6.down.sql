-- Down for 089: back to the 087 bot (no night texts, no no_reply outcome, no
-- follow-up state, context without orders). Runs recorded as no_reply become
-- skipped; follow-up columns and the conversation product are dropped.
begin;

drop function if exists public.wa_followup_mark(uuid, text, integer, timestamptz, timestamptz);
drop function if exists public.wa_followup_candidates(integer);

create or replace function public.wa_bot_context(p_conversation uuid, p_history integer)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'settings', (select to_jsonb(s) from public.bot_settings s limit 1),
    'conversation', jsonb_build_object(
      'id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id, 'customer_name', c.customer_name,
      'language', c.language, 'mode', c.mode, 'human_until', c.human_until, 'opted_out', c.opted_out,
      'area', c.area, 'ctwa_clid', c.ctwa_clid, 'ad_referral_at', c.ad_referral_at,
      'lead_submitted_sent', c.lead_submitted_sent, 'bot_last_input_at', c.bot_last_input_at,
      'ad_headline', c.ad_source->>'headline'),
    'rules', public.wa_bot_rules_active(),
    'products', public.wa_bot_catalog(),
    'messages', coalesce((
      select jsonb_agg(to_jsonb(x) order by x.sent_at, x.id)
      from (
        select m.id, m.direction, m.sender, m.type, m.text, m.media_path, m.media_mime, m.media_status, m.sent_at, m.is_history
        from public.wa_messages m
        where m.conversation_id = c.id
        order by m.sent_at desc, m.id desc
        limit greatest(least(p_history, 60), 1)
      ) x), '[]'::jsonb))
  from public.wa_conversations c
  where c.id = p_conversation;
$$;


create or replace function public.wa_bot_update_conversation(p_conversation uuid, p_patch jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_patch ? 'mode' and p_patch->>'mode' not in ('bot', 'human') then
    raise exception 'wa_bot_update_conversation: bad mode';
  end if;
  if p_patch ? 'language' and p_patch->>'language' is not null and p_patch->>'language' not in ('ar', 'fr') then
    raise exception 'wa_bot_update_conversation: bad language';
  end if;
  update public.wa_conversations c set
    mode = case when p_patch ? 'mode' then p_patch->>'mode' else c.mode end,
    human_until = case when p_patch ? 'human_until' then (p_patch->>'human_until')::timestamptz else c.human_until end,
    needs_attention = case when p_patch ? 'needs_attention' then (p_patch->>'needs_attention')::boolean else c.needs_attention end,
    attention_reason = case when p_patch ? 'attention_reason' then left(p_patch->>'attention_reason', 300) else c.attention_reason end,
    attention_at = case when p_patch ? 'needs_attention' and (p_patch->>'needs_attention')::boolean then now()
                        when p_patch ? 'needs_attention' then null else c.attention_at end,
    opted_out = case when p_patch ? 'opted_out' then (p_patch->>'opted_out')::boolean else c.opted_out end,
    opted_out_at = case when p_patch ? 'opted_out' and (p_patch->>'opted_out')::boolean and not c.opted_out then now()
                        else c.opted_out_at end,
    area = case when p_patch ? 'area' then left(nullif(btrim(p_patch->>'area'), ''), 200) else c.area end,
    language = case when p_patch ? 'language' then p_patch->>'language' else c.language end,
    lead_submitted_sent = case when p_patch ? 'lead_submitted_sent' then (p_patch->>'lead_submitted_sent')::boolean else c.lead_submitted_sent end,
    bot_last_input_at = case when p_patch ? 'bot_last_input_at'
                             then greatest(coalesce(c.bot_last_input_at, '-infinity'::timestamptz), (p_patch->>'bot_last_input_at')::timestamptz)
                             else c.bot_last_input_at end,
    updated_at = now()
  where c.id = p_conversation;
end;
$$;


alter table public.wa_conversations drop constraint if exists wa_conversations_followup_stage_check;
alter table public.wa_conversations
  drop column if exists product_id,
  drop column if exists followup_stage,
  drop column if exists followup_count,
  drop column if exists last_followup_at;

update public.bot_runs set outcome = 'skipped', skip_reason = coalesce(skip_reason, 'no_reply') where outcome = 'no_reply';
alter table public.bot_runs drop constraint if exists bot_runs_outcome_check;
alter table public.bot_runs add constraint bot_runs_outcome_check
  check (outcome in ('replied', 'discarded', 'skipped', 'handoff', 'voice_note', 'fallback', 'failed', 'dry_run'));

alter table public.bot_settings
  drop column if exists handoff_message_night_ar,
  drop column if exists handoff_message_night_fr,
  drop column if exists followups_enabled;

commit;
