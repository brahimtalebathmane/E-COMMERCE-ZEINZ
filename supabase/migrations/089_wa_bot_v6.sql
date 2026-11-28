-- 089_wa_bot_v6.sql
-- The bot follows the shop's v6 selling rules (owner brief 2026-11-27):
--   * night handoff texts (22:00–07:59 Nouakchott);
--   * run outcome 'no_reply' (the bot chose not to answer, e.g. a second "thanks");
--   * the conversation remembers its product and its automatic follow-ups;
--   * wa_bot_context also returns the conversation's recent orders, how many
--     messages we already sent and which product photos were sent;
--   * follow-up candidates and an at-most-once mark for the follow-up sender.
-- Additive for old code (new columns have defaults; old callers ignore new keys).

-- 1. Night handoff texts.
alter table public.bot_settings
  add column if not exists handoff_message_night_ar text not null default 'سيرد عليك فريقنا هنا من الساعة 08:00',
  add column if not exists handoff_message_night_fr text not null default 'Notre équipe vous répond ici dès 08:00',
  -- Automatic follow-ups (Netlify every 10 min → wa-bot followups_tick). Off until the owner turns them on.
  add column if not exists followups_enabled boolean not null default false;

-- 2. Run outcome 'no_reply'.
alter table public.bot_runs drop constraint if exists bot_runs_outcome_check;
alter table public.bot_runs add constraint bot_runs_outcome_check
  check (outcome in ('replied', 'discarded', 'skipped', 'handoff', 'voice_note', 'fallback', 'failed', 'dry_run', 'no_reply'));

-- 3. Product of the conversation and follow-up state.
alter table public.wa_conversations
  add column if not exists product_id uuid references public.products (id) on delete set null,
  add column if not exists followup_stage text,
  add column if not exists followup_count integer not null default 0,
  add column if not exists last_followup_at timestamptz;

alter table public.wa_conversations drop constraint if exists wa_conversations_followup_stage_check;
alter table public.wa_conversations add constraint wa_conversations_followup_stage_check
  check (followup_stage is null or followup_stage in ('A', 'B', 'C'));

comment on column public.wa_conversations.product_id is 'Product the bot showed or ordered last in this chat (send_product_image / create_order); used by follow-ups.';
comment on column public.wa_conversations.followup_stage is 'Automatic follow-up stage: A = first reply sent, no area yet; B = waiting for "هل نؤكد طلبك؟"; C = after [نشوف].';

-- 4. The conversation fields the bot may change (adds product_id).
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
    product_id = case when p_patch ? 'product_id'
                      then coalesce((select p.id from public.products p where p.id = (p_patch->>'product_id')::uuid), c.product_id)
                      else c.product_id end,
    updated_at = now()
  where c.id = p_conversation;
end;
$$;

-- 5. Everything one bot run needs, now with recent orders, sent count and photos sent.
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
      'ad_headline', c.ad_source->>'headline', 'product_id', c.product_id),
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
      ) x), '[]'::jsonb),
    'sent_count', (select count(*) from public.wa_messages m where m.conversation_id = c.id and m.direction = 'out'),
    -- The product's name when the bot recorded which product (raw.product_id;
    -- a photo + reply in one message has the whole reply as caption), else the
    -- start of the caption (photos the team sent by hand).
    'photos_sent', coalesce((
      select jsonb_agg(distinct coalesce(p.name_ar, left(btrim(m.text), 60)))
      from public.wa_messages m
      left join public.products p on p.id::text = m.raw->>'product_id'
      where m.conversation_id = c.id and m.direction = 'out' and m.type = 'image'
        and (p.id is not null or nullif(btrim(m.text), '') is not null)
    ), '[]'::jsonb),
    'orders', coalesce((
      select jsonb_agg(to_jsonb(o) order by o.created_at desc)
      from (
        select o.id, o.product_id, o.quantity, o.status, o.created_at
        from public.orders o
        where o.wa_conversation_id = c.id and o.deleted_at is null
        order by o.created_at desc
        limit 5
      ) o), '[]'::jsonb))
  from public.wa_conversations c
  where c.id = p_conversation;
$$;

-- 6. Follow-up candidates: bot chats whose last message is ours, customer wrote
--    within 23 h, no order, not opted out, bot not replying right now. The
--    sender (wa-bot, every 10 minutes) decides the stage and the timing.
create or replace function public.wa_followup_candidates(p_limit integer)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'settings', (select to_jsonb(s) from public.bot_settings s limit 1),
    'rules', public.wa_bot_rules_active(),
    'products', public.wa_bot_catalog(),
    'candidates', coalesce((
      select jsonb_agg(to_jsonb(x) order by x.last_customer_message_at)
      from (
        select c.id, c.wa_id, c.wa_user_id, c.language, c.mode, c.human_until, c.opted_out, c.area,
               c.bot_last_input_at, c.product_id, c.followup_stage, c.followup_count, c.last_followup_at,
               c.last_customer_message_at,
               lr.text as last_text, lr.type as last_type, lr.sender as last_sender, lr.sent_at as last_sent_at,
               li.text as last_image_caption
        from public.wa_conversations c
        cross join lateral (
          select m.text, m.type, m.sender, m.sent_at
          from public.wa_messages m
          where m.conversation_id = c.id and m.direction = 'out' and not m.is_history
            and coalesce(m.raw->>'purpose', '') <> 'followup'
          order by m.sent_at desc
          limit 1
        ) lr
        left join lateral (
          select m.text
          from public.wa_messages m
          where m.conversation_id = c.id and m.direction = 'out' and m.type = 'image'
          order by m.sent_at desc
          limit 1
        ) li on true
        where c.mode = 'bot'
          and not c.opted_out
          and c.last_message_direction = 'out'
          and c.last_customer_message_at > now() - interval '23 hours'
          and (c.bot_lock_until is null or c.bot_lock_until < now())
          and not exists (select 1 from public.orders o where o.wa_conversation_id = c.id and o.deleted_at is null)
        order by c.last_customer_message_at
        limit greatest(least(p_limit, 200), 1)
      ) x), '[]'::jsonb));
$$;

-- 7. At most once: records a follow-up only if nobody recorded one since the caller read the row.
create or replace function public.wa_followup_mark(p_conversation uuid, p_stage text, p_count integer, p_expected_last timestamptz, p_at timestamptz default now())
returns boolean
language sql
security definer
set search_path = public, pg_temp
as $$
  with marked as (
    update public.wa_conversations c
    set followup_stage = p_stage, followup_count = p_count, last_followup_at = coalesce(p_at, now()), updated_at = now()
    where c.id = p_conversation and c.last_followup_at is not distinct from p_expected_last
    returning 1
  )
  select exists (select 1 from marked);
$$;

revoke execute on function public.wa_followup_candidates(integer) from anon, authenticated, public;
revoke execute on function public.wa_followup_mark(uuid, text, integer, timestamptz, timestamptz) from anon, authenticated, public;
revoke execute on function public.wa_bot_context(uuid, integer) from anon, authenticated, public;
revoke execute on function public.wa_bot_update_conversation(uuid, jsonb) from anon, authenticated, public;
grant execute on function public.wa_followup_candidates(integer) to service_role;
grant execute on function public.wa_followup_mark(uuid, text, integer, timestamptz, timestamptz) to service_role;
grant execute on function public.wa_bot_context(uuid, integer) to service_role;
grant execute on function public.wa_bot_update_conversation(uuid, jsonb) to service_role;
