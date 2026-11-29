-- 085_wa_inbox.sql
-- WhatsApp inbox for the official number (+222 33713957, YCloud, coexistence
-- with the WhatsApp Business app). Phase 1 of the WhatsApp sales bot: the
-- `ycloud-webhook` Edge Function stores every conversation, message, staff
-- echo and status here. Nothing in this file sends a message.
--
-- Why now: the coexistence onboarding of 2026-11-26 ~18:16 UTC unlinked the
-- Baileys companion device, so the Railway worker stopped writing
-- whatsapp_contacts / whatsapp_ad_clicks (last write 18:09 UTC). Those two
-- tables feed the admin WhatsApp-sale picker and the Click-to-WhatsApp
-- attribution of Purchase / LeadSubmitted. wa_ingest_message() below writes
-- them again, from the webhook, in the same transaction as the message.
--
-- Additive only. Old code never reads the new tables. The only existing
-- objects touched are whatsapp_contacts (through its own function,
-- record_whatsapp_inbound) and whatsapp_ad_clicks (insert, ignore duplicates),
-- exactly as the Railway worker wrote them.

-- 1. Conversations: one per customer, keyed by phone OR WhatsApp user id.
create table if not exists public.wa_conversations (
  id uuid primary key default gen_random_uuid(),
  -- E.164 digits WITHOUT "+", same spelling as whatsapp_contacts.phone.
  -- Null when WhatsApp delivered only a business-scoped user id (usernames).
  wa_id text check (wa_id is null or wa_id ~ '^[0-9]{8,15}$'),
  -- WhatsApp business-scoped user id (BSUID), e.g. "US.13491208655302741918".
  wa_user_id text check (wa_user_id is null or btrim(wa_user_id) <> ''),
  customer_name text,
  -- Language the bot answers in; set by the bot (Phase 3), null until then.
  language text check (language is null or language in ('ar', 'fr')),
  -- bot = the bot may answer; human = staff own the chat. human with
  -- human_until null means "until staff hands it back".
  mode text not null default 'bot' check (mode in ('bot', 'human')),
  human_until timestamptz,
  -- Most recent Click-to-WhatsApp click of this customer (same rule as
  -- whatsapp_contacts.last_ctwa_clid: a newer click replaces an older one, a
  -- message without referral never erases it). Every click stays in
  -- whatsapp_ad_clicks.
  ctwa_clid text,
  -- The full referral object of that click, as WhatsApp sent it.
  ad_source jsonb,
  ad_referral_at timestamptz,
  -- Area / city the customer gave the bot (Phase 3).
  area text,
  -- Last LIVE customer message: drives the 24h customer service window.
  -- History imports never move it (they do not open a window).
  last_customer_message_at timestamptz,
  last_message_at timestamptz,
  last_message_preview text,
  last_message_direction text check (last_message_direction is null or last_message_direction in ('in', 'out')),
  last_message_sender text check (last_message_sender is null or last_message_sender in ('customer', 'bot', 'staff', 'system')),
  lead_submitted_sent boolean not null default false,
  needs_attention boolean not null default false,
  attention_reason text,
  attention_at timestamptz,
  opted_out boolean not null default false,
  opted_out_at timestamptz,
  -- One bot run per conversation (Phase 3): a lease, not an advisory lock,
  -- because PostgREST calls cannot hold a session lock.
  bot_lock_token uuid,
  bot_lock_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint wa_conversations_identity_check check (wa_id is not null or wa_user_id is not null)
);

comment on table public.wa_conversations is
  'One row per WhatsApp customer of the official number, keyed by phone (wa_id) or WhatsApp user id (wa_user_id). Written by the ycloud-webhook Edge Function through wa_ingest_message(); mode/needs_attention also by the admin conversations page.';

create unique index if not exists wa_conversations_wa_id_key
  on public.wa_conversations (wa_id) where wa_id is not null;
create unique index if not exists wa_conversations_wa_user_id_key
  on public.wa_conversations (wa_user_id) where wa_user_id is not null;
create index if not exists wa_conversations_last_message_at_idx
  on public.wa_conversations (last_message_at desc nulls last);
create index if not exists wa_conversations_attention_idx
  on public.wa_conversations (attention_at desc) where needs_attention;

-- 2. Messages, both directions.
create table if not exists public.wa_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.wa_conversations (id) on delete cascade,
  direction text not null check (direction in ('in', 'out')),
  sender text not null check (sender in ('customer', 'bot', 'staff', 'system')),
  -- WhatsApp message type: text, image, audio, video, document, sticker,
  -- location, contacts, reaction, button, interactive, order, system, unsupported…
  type text not null,
  -- Text body, caption, or a readable rendering of the message (location, button…).
  text text,
  -- Object path in the private bucket wa-media; null when there is no media
  -- or it was not stored (see media_status).
  media_path text,
  media_mime text,
  media_status text check (media_status is null or media_status in ('pending', 'stored', 'failed', 'skipped')),
  -- Provider's own message id (YCloud) and WhatsApp's id. Either one is
  -- enough to recognise a duplicate delivery.
  provider_message_id text,
  wamid text,
  -- Delivery status of an outbound API message: accepted, sent, delivered, read, failed.
  status text,
  status_at timestamptz,
  error text,
  -- Imported by the WhatsApp Business app history sync: context only, never
  -- triggers the bot, never opens a 24h window.
  is_history boolean not null default false,
  reply_to_wamid text,
  -- When WhatsApp says the message was sent (provider sendTime).
  sent_at timestamptz not null,
  raw jsonb,
  -- The bot run that produced an outbound bot message (Phase 2 adds the FK).
  bot_run_id uuid,
  created_at timestamptz not null default now()
);

comment on table public.wa_messages is
  'Every WhatsApp message of the official number: customer messages, staff echoes from the WhatsApp Business app, bot replies (Phase 3) and imported history. Duplicates are refused by wamid / provider_message_id.';

create unique index if not exists wa_messages_wamid_key
  on public.wa_messages (wamid) where wamid is not null;
create unique index if not exists wa_messages_provider_message_id_key
  on public.wa_messages (provider_message_id) where provider_message_id is not null;
create index if not exists wa_messages_conversation_sent_at_idx
  on public.wa_messages (conversation_id, sent_at desc);

-- 3. Raw webhook events: idempotency + replay.
create table if not exists public.wa_webhook_events (
  -- The provider's event id. A redelivery carries the same id.
  event_id text primary key,
  type text not null,
  payload jsonb not null,
  received_at timestamptz not null default now(),
  -- Lease: the worker that holds an unprocessed event. A stale claim is
  -- taken over by wa_claim_stale_webhook_events().
  claimed_at timestamptz,
  attempts integer not null default 0 check (attempts >= 0),
  processed_at timestamptz,
  error text
);

comment on table public.wa_webhook_events is
  'Every webhook event received from the WhatsApp provider, stored before the 200 is returned. processed_at null = not processed yet (or failed; see error). Service role only.';

create index if not exists wa_webhook_events_unprocessed_idx
  on public.wa_webhook_events (received_at) where processed_at is null;
create index if not exists wa_webhook_events_processed_at_idx
  on public.wa_webhook_events (processed_at) where processed_at is not null;

-- 4. RLS. Reads for panel users with the conversations permission (the admin
-- page uses Realtime in the browser). All writes go through the Edge Function
-- or server actions on the service role.
alter table public.wa_conversations enable row level security;
alter table public.wa_messages enable row level security;
alter table public.wa_webhook_events enable row level security;

drop policy if exists "wa_conversations_select" on public.wa_conversations;
create policy "wa_conversations_select"
  on public.wa_conversations for select to authenticated
  using ((select public.has_panel_permission('view_whatsapp_conversations')));

drop policy if exists "wa_messages_select" on public.wa_messages;
create policy "wa_messages_select"
  on public.wa_messages for select to authenticated
  using ((select public.has_panel_permission('view_whatsapp_conversations')));

-- wa_webhook_events: no policy on purpose (service role only).

revoke all on public.wa_conversations from anon, authenticated;
revoke all on public.wa_messages from anon, authenticated;
revoke all on public.wa_webhook_events from anon, authenticated;
grant select on public.wa_conversations to authenticated;
grant select on public.wa_messages to authenticated;
grant all on public.wa_conversations to service_role;
grant all on public.wa_messages to service_role;
grant all on public.wa_webhook_events to service_role;

-- 5. Realtime for the conversations page (needs_attention highlight + sound).
do $$
begin
  if not exists (select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'wa_conversations') then
    alter publication supabase_realtime add table public.wa_conversations;
  end if;
  if not exists (select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'wa_messages') then
    alter publication supabase_realtime add table public.wa_messages;
  end if;
end $$;

-- 6. Private bucket for customer and staff media (images, voice notes,
-- documents). No storage policy: only the service role reads or writes; the
-- admin page shows media through short-lived signed URLs.
insert into storage.buckets (id, name, public)
values ('wa-media', 'wa-media', false)
on conflict (id) do nothing;

-- 7. Ingest one message. Atomic and idempotent: a redelivered message (same
-- wamid or provider id) changes nothing and returns inserted = false, so it
-- can never be counted twice in whatsapp_contacts or take a chat over twice.
--
-- p_event keys (all text unless noted):
--   kind              'inbound' | 'echo' | 'history'
--   direction         'in' | 'out'            (history only; inbound = in, echo = out)
--   wa_id, wa_user_id, customer_name
--   wamid, provider_message_id, type, text, media_mime, reply_to_wamid
--   has_media         boolean
--   sent_at           timestamptz (ISO)
--   raw               jsonb
--   referral          jsonb (inbound only; must carry ctwa_clid to count as an ad click)
--   takeover_hours    integer (echo only; default 12)
create or replace function public.wa_ingest_message(p_event jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_kind text := p_event->>'kind';
  v_wa_id text := nullif(btrim(coalesce(p_event->>'wa_id', '')), '');
  v_user text := nullif(btrim(coalesce(p_event->>'wa_user_id', '')), '');
  v_name text := nullif(btrim(coalesce(p_event->>'customer_name', '')), '');
  v_wamid text := nullif(btrim(coalesce(p_event->>'wamid', '')), '');
  v_provider_id text := nullif(btrim(coalesce(p_event->>'provider_message_id', '')), '');
  v_type text := coalesce(nullif(btrim(coalesce(p_event->>'type', '')), ''), 'unknown');
  v_text text := p_event->>'text';
  v_sent timestamptz := coalesce((p_event->>'sent_at')::timestamptz, now());
  v_has_media boolean := coalesce((p_event->>'has_media')::boolean, false);
  v_referral jsonb := case when jsonb_typeof(p_event->'referral') = 'object' then p_event->'referral' end;
  v_clid text;
  v_hours integer := greatest(coalesce((p_event->>'takeover_hours')::integer, 12), 0);
  v_direction text;
  v_sender text;
  v_conv uuid;
  v_msg uuid;
  v_inserted boolean := false;
  v_preview text;
begin
  if v_kind not in ('inbound', 'echo', 'history') then
    raise exception 'wa_ingest_message: unknown kind %', coalesce(v_kind, 'null');
  end if;
  if v_wa_id is null and v_user is null then
    raise exception 'wa_ingest_message: no customer identity';
  end if;
  if v_wamid is null and v_provider_id is null then
    raise exception 'wa_ingest_message: no message id';
  end if;
  if v_wa_id is not null and v_wa_id !~ '^[0-9]{8,15}$' then
    raise exception 'wa_ingest_message: bad wa_id %', v_wa_id;
  end if;

  if v_kind = 'inbound' then
    v_direction := 'in'; v_sender := 'customer';
  elsif v_kind = 'echo' then
    v_direction := 'out'; v_sender := 'staff';
  else
    v_direction := coalesce(p_event->>'direction', 'in');
    if v_direction not in ('in', 'out') then
      raise exception 'wa_ingest_message: bad direction %', v_direction;
    end if;
    -- An outbound history message was sent from the app, i.e. by staff.
    v_sender := case when v_direction = 'in' then 'customer' else 'staff' end;
  end if;

  v_clid := nullif(btrim(coalesce(v_referral->>'ctwa_clid', '')), '');

  -- Conversation: by phone first, then by user id.
  if v_wa_id is not null then
    select id into v_conv from public.wa_conversations where wa_id = v_wa_id;
  end if;
  if v_conv is null and v_user is not null then
    select id into v_conv from public.wa_conversations where wa_user_id = v_user;
  end if;
  if v_conv is null then
    insert into public.wa_conversations (wa_id, wa_user_id, customer_name)
    values (v_wa_id, v_user, case when v_direction = 'in' then v_name end)
    on conflict do nothing
    returning id into v_conv;
    if v_conv is null then
      -- Lost a race with a concurrent first message of the same customer.
      select id into v_conv from public.wa_conversations
      where (v_wa_id is not null and wa_id = v_wa_id) or (v_user is not null and wa_user_id = v_user)
      order by created_at limit 1;
    end if;
  else
    update public.wa_conversations c set
      wa_id = case when c.wa_id is null and v_wa_id is not null
                    and not exists (select 1 from public.wa_conversations o where o.wa_id = v_wa_id)
                   then v_wa_id else c.wa_id end,
      wa_user_id = case when c.wa_user_id is null and v_user is not null
                         and not exists (select 1 from public.wa_conversations o where o.wa_user_id = v_user)
                        then v_user else c.wa_user_id end,
      -- The customer's own profile name, only from messages they sent.
      customer_name = case when v_direction = 'in' then coalesce(v_name, c.customer_name) else c.customer_name end
    where c.id = v_conv;
  end if;

  insert into public.wa_messages (
    conversation_id, direction, sender, type, text, media_mime, media_status,
    provider_message_id, wamid, is_history, reply_to_wamid, sent_at, raw
  ) values (
    v_conv, v_direction, v_sender, v_type, v_text,
    nullif(btrim(coalesce(p_event->>'media_mime', '')), ''),
    case when v_has_media then (case when v_kind = 'history' then 'skipped' else 'pending' end) end,
    v_provider_id, v_wamid, v_kind = 'history',
    nullif(btrim(coalesce(p_event->>'reply_to_wamid', '')), ''),
    v_sent, p_event->'raw'
  )
  on conflict do nothing
  returning id into v_msg;

  if v_msg is null then
    select id into v_msg from public.wa_messages
    where (v_wamid is not null and wamid = v_wamid)
       or (v_provider_id is not null and provider_message_id = v_provider_id)
    limit 1;
    return jsonb_build_object('conversation_id', v_conv, 'message_id', v_msg, 'inserted', false);
  end if;
  v_inserted := true;

  v_preview := left(coalesce(nullif(btrim(coalesce(v_text, '')), ''), '[' || v_type || ']'), 160);

  update public.wa_conversations c set
    last_message_at = greatest(coalesce(c.last_message_at, '-infinity'::timestamptz), v_sent),
    last_message_preview = case when v_sent >= coalesce(c.last_message_at, '-infinity'::timestamptz)
                                then v_preview else c.last_message_preview end,
    last_message_direction = case when v_sent >= coalesce(c.last_message_at, '-infinity'::timestamptz)
                                  then v_direction else c.last_message_direction end,
    last_message_sender = case when v_sent >= coalesce(c.last_message_at, '-infinity'::timestamptz)
                               then v_sender else c.last_message_sender end,
    last_customer_message_at = case when v_kind = 'inbound'
      then greatest(coalesce(c.last_customer_message_at, '-infinity'::timestamptz), v_sent)
      else c.last_customer_message_at end,
    ctwa_clid = case when v_kind = 'inbound' and v_clid is not null
                      and v_sent >= coalesce(c.ad_referral_at, '-infinity'::timestamptz)
                     then v_clid else c.ctwa_clid end,
    ad_source = case when v_kind = 'inbound' and v_clid is not null
                      and v_sent >= coalesce(c.ad_referral_at, '-infinity'::timestamptz)
                     then v_referral else c.ad_source end,
    ad_referral_at = case when v_kind = 'inbound' and v_clid is not null
                           and v_sent >= coalesce(c.ad_referral_at, '-infinity'::timestamptz)
                          then v_sent else c.ad_referral_at end,
    -- A staff reply from the app: the bot steps back for takeover_hours. A
    -- chat already stopped with no end (human, human_until null) stays so.
    mode = case when v_kind = 'echo' then 'human' else c.mode end,
    human_until = case
      when v_kind <> 'echo' then c.human_until
      when c.mode = 'human' and c.human_until is null then null
      else greatest(coalesce(c.human_until, '-infinity'::timestamptz), v_sent + make_interval(hours => v_hours))
    end,
    updated_at = now()
  where c.id = v_conv;

  -- Live customer messages with a phone keep feeding the tables the admin
  -- WhatsApp-sale picker and the Meta attribution read (written by the
  -- Railway worker until 2026-11-26). Same functions and spelling as before.
  if v_kind = 'inbound' and v_wa_id is not null then
    perform public.record_whatsapp_inbound(
      v_wa_id, v_name, v_sent, v_clid,
      nullif(btrim(coalesce(v_referral->>'source_id', '')), '')
    );
    if v_clid is not null then
      insert into public.whatsapp_ad_clicks (phone, ctwa_clid, ad_source_id, source_url, source_type, clicked_at)
      values (
        v_wa_id, v_clid,
        nullif(btrim(coalesce(v_referral->>'source_id', '')), ''),
        nullif(btrim(coalesce(v_referral->>'source_url', '')), ''),
        nullif(btrim(coalesce(v_referral->>'source_type', '')), ''),
        v_sent
      )
      -- The first insert holds the real click time.
      on conflict (ctwa_clid) do nothing;
    end if;
  end if;

  return jsonb_build_object('conversation_id', v_conv, 'message_id', v_msg, 'inserted', v_inserted);
end;
$$;

comment on function public.wa_ingest_message(jsonb) is
  'Stores one WhatsApp message (inbound, staff echo or history) and updates its conversation in one transaction; idempotent by wamid / provider id. Live inbound messages also feed whatsapp_contacts and whatsapp_ad_clicks. Service role only.';

-- 8. Delivery status of an outbound API message. Never moves backwards:
-- accepted < sent < failed < delivered < read (WhatsApp can report delivered
-- after failed on multi-device users; a late "sent" never downgrades "read").
create or replace function public.wa_apply_message_status(
  p_wamid text,
  p_provider_message_id text,
  p_status text,
  p_at timestamptz,
  p_error text
) returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_count integer;
begin
  update public.wa_messages m set
    status = p_status,
    status_at = coalesce(p_at, now()),
    error = case when p_status = 'failed' then left(p_error, 1000) else m.error end
  where ((p_wamid is not null and m.wamid = p_wamid)
      or (p_provider_message_id is not null and m.provider_message_id = p_provider_message_id))
    and (case p_status when 'accepted' then 0 when 'sent' then 10 when 'failed' then 15
                       when 'delivered' then 20 when 'read' then 30 else -1 end)
      > (case m.status when 'accepted' then 0 when 'sent' then 10 when 'failed' then 15
                       when 'delivered' then 20 when 'read' then 30 else -1 end);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- 9. Takes over events whose worker died before finishing (claimed more than
-- 2 minutes ago, not processed, fewer than 5 attempts). The Edge Function
-- calls it opportunistically on later webhooks, so no scheduler is needed.
create or replace function public.wa_claim_stale_webhook_events(p_limit integer default 5)
returns setof public.wa_webhook_events
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.wa_webhook_events e set
    claimed_at = now(),
    attempts = e.attempts + 1
  where e.event_id in (
    select s.event_id from public.wa_webhook_events s
    where s.processed_at is null
      and s.attempts < 5
      and (s.claimed_at is null or s.claimed_at < now() - interval '2 minutes')
    order by s.received_at
    limit greatest(least(p_limit, 50), 0)
    for update skip locked
  )
  returning e.*;
$$;

revoke execute on function public.wa_ingest_message(jsonb) from anon, authenticated, public;
revoke execute on function public.wa_apply_message_status(text, text, text, timestamptz, text) from anon, authenticated, public;
revoke execute on function public.wa_claim_stale_webhook_events(integer) from anon, authenticated, public;
grant execute on function public.wa_ingest_message(jsonb) to service_role;
grant execute on function public.wa_apply_message_status(text, text, text, timestamptz, text) to service_role;
grant execute on function public.wa_claim_stale_webhook_events(integer) to service_role;
