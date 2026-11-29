-- 086_wa_outbound_template_campaigns.sql
-- Railway/Baileys retirement (owner decision 2026-11-26): business-initiated
-- WhatsApp messages go through the official API (YCloud) via the wa-send
-- Edge Function instead of the Railway worker.
--
-- 1. wa_ingest_message() learns kind 'outbound': a message WE sent through the
--    API (order confirmation, campaign, later the bot). Stored with its ids so
--    the inbox shows it, delivery statuses update it, and an echo of it is a
--    duplicate, never a "staff reply".
-- 2. Promotions opt-out: the "إيقاف العروض" quick-reply button of the marketing
--    templates carries the payload ZEINZ_STOP_PROMO; tapping it sets
--    wa_conversations.marketing_opt_out. Campaigns skip those customers (and
--    customers with opted_out). The bot keeps answering them.
-- 3. wa_conversation_state(): what wa-send needs to choose free text (24h
--    window open) or a template, and to honour opt-outs.
-- 4. Campaigns sent as approved templates: template fields on
--    marketing_campaigns, recipient statuses 'sending' and 'skipped', claim and
--    finish functions for the scheduled sender (one recipient is never sent
--    twice: a claimed row is 'sending' and is not reclaimed automatically).
--
-- Additive for old code: old campaigns get channel 'baileys_text' and keep
-- their rows; nothing old reads the new columns or functions.

-- 1. Opt-out of promotions only.
alter table public.wa_conversations
  add column if not exists marketing_opt_out boolean not null default false,
  add column if not exists marketing_opt_out_at timestamptz;

comment on column public.wa_conversations.marketing_opt_out is
  'Customer tapped the stop-promotions button (payload ZEINZ_STOP_PROMO) of a marketing template. Campaigns skip them; the bot still answers.';

-- 2. Ingest, now with kind 'outbound' and the stop-promotions button.
-- Same contract as 085 plus these p_event keys:
--   kind            'outbound'  (direction out, sender p_event.sender: 'system' | 'bot')
--   status          initial delivery status of an outbound message ('accepted', 'sent')
--   button_payload  payload of a tapped template quick-reply button (inbound)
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
  v_button_payload text := nullif(btrim(coalesce(p_event->>'button_payload', '')), '');
  v_clid text;
  v_hours integer := greatest(coalesce((p_event->>'takeover_hours')::integer, 12), 0);
  v_direction text;
  v_sender text;
  v_status text;
  v_conv uuid;
  v_msg uuid;
  v_inserted boolean := false;
  v_preview text;
begin
  if v_kind not in ('inbound', 'echo', 'history', 'outbound') then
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
  elsif v_kind = 'outbound' then
    v_direction := 'out';
    v_sender := coalesce(nullif(btrim(coalesce(p_event->>'sender', '')), ''), 'system');
    if v_sender not in ('system', 'bot') then
      raise exception 'wa_ingest_message: bad outbound sender %', v_sender;
    end if;
    v_status := nullif(btrim(coalesce(p_event->>'status', '')), '');
  else
    v_direction := coalesce(p_event->>'direction', 'in');
    if v_direction not in ('in', 'out') then
      raise exception 'wa_ingest_message: bad direction %', v_direction;
    end if;
    v_sender := case when v_direction = 'in' then 'customer' else 'staff' end;
  end if;

  v_clid := nullif(btrim(coalesce(v_referral->>'ctwa_clid', '')), '');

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
      customer_name = case when v_direction = 'in' then coalesce(v_name, c.customer_name) else c.customer_name end
    where c.id = v_conv;
  end if;

  insert into public.wa_messages (
    conversation_id, direction, sender, type, text, media_mime, media_status,
    provider_message_id, wamid, status, status_at, is_history, reply_to_wamid, sent_at, raw
  ) values (
    v_conv, v_direction, v_sender, v_type, v_text,
    nullif(btrim(coalesce(p_event->>'media_mime', '')), ''),
    case when v_has_media then (case when v_kind = 'history' then 'skipped' else 'pending' end) end,
    v_provider_id, v_wamid, v_status, case when v_status is not null then v_sent end,
    v_kind = 'history',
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
    mode = case when v_kind = 'echo' then 'human' else c.mode end,
    human_until = case
      when v_kind <> 'echo' then c.human_until
      when c.mode = 'human' and c.human_until is null then null
      else greatest(coalesce(c.human_until, '-infinity'::timestamptz), v_sent + make_interval(hours => v_hours))
    end,
    marketing_opt_out = case when v_kind = 'inbound' and v_button_payload = 'ZEINZ_STOP_PROMO'
                             then true else c.marketing_opt_out end,
    marketing_opt_out_at = case when v_kind = 'inbound' and v_button_payload = 'ZEINZ_STOP_PROMO' and not c.marketing_opt_out
                                then v_sent else c.marketing_opt_out_at end,
    updated_at = now()
  where c.id = v_conv;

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
      on conflict (ctwa_clid) do nothing;
    end if;
  end if;

  return jsonb_build_object('conversation_id', v_conv, 'message_id', v_msg, 'inserted', v_inserted);
end;
$$;

comment on function public.wa_ingest_message(jsonb) is
  'Stores one WhatsApp message (inbound, staff echo, history, or outbound API send) and updates its conversation in one transaction; idempotent by wamid / provider id. Live inbound messages also feed whatsapp_contacts and whatsapp_ad_clicks; the ZEINZ_STOP_PROMO button sets marketing_opt_out. Service role only.';

-- 3. Conversation state for a send decision (null when we never talked).
create or replace function public.wa_conversation_state(p_wa_id text, p_wa_user_id text)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'last_customer_message_at', c.last_customer_message_at,
    'opted_out', c.opted_out,
    'marketing_opt_out', c.marketing_opt_out
  )
  from public.wa_conversations c
  where (p_wa_id is not null and c.wa_id = p_wa_id)
     or (p_wa_id is null and p_wa_user_id is not null and c.wa_user_id = p_wa_user_id)
  order by (c.wa_id = p_wa_id) desc nulls last
  limit 1;
$$;

-- 4. Template campaigns.
alter table public.marketing_campaigns
  add column if not exists channel text not null default 'baileys_text',
  add column if not exists template_name text,
  add column if not exists template_language text,
  -- One entry per body variable, in order: {"kind":"customer_name"} or {"kind":"text","value":"…"}.
  add column if not exists template_params jsonb not null default '[]'::jsonb,
  add column if not exists header_image_url text,
  -- Index of the template's stop-promotions quick-reply button, if it has one.
  add column if not exists stop_button_index integer;

alter table public.marketing_campaigns drop constraint if exists marketing_campaigns_channel_check;
alter table public.marketing_campaigns add constraint marketing_campaigns_channel_check
  check (channel in ('baileys_text', 'template'));
alter table public.marketing_campaigns drop constraint if exists marketing_campaigns_template_check;
alter table public.marketing_campaigns add constraint marketing_campaigns_template_check
  check (channel <> 'template' or (template_name is not null and template_language is not null
                                   and jsonb_typeof(template_params) = 'array'));

comment on table public.marketing_campaigns is
  'One row per admin-initiated WhatsApp broadcast. channel=template campaigns are sent through the official API by the wa-send Edge Function (campaign_tick, called every minute by a Netlify scheduled function). channel=baileys_text rows are historical (Railway worker, retired). sent_count/failed_count/consecutive_failures are maintained by a trigger.';

alter table public.marketing_campaign_recipients
  add column if not exists claimed_at timestamptz,
  add column if not exists provider_message_id text,
  add column if not exists wamid text;

alter table public.marketing_campaign_recipients drop constraint if exists marketing_campaign_recipients_status_check;
alter table public.marketing_campaign_recipients add constraint marketing_campaign_recipients_status_check
  check (status in ('pending', 'sending', 'sent', 'failed', 'skipped'));

comment on column public.marketing_campaign_recipients.status is
  'pending → sending (claimed by the sender; never re-sent automatically) → sent | failed | skipped (opted out).';

-- Claims the next recipients of the oldest sending template campaign(s),
-- within today's remaining budget (Nouakchott = UTC). Claimed rows become
-- 'sending' in the same statement, so two overlapping ticks never get the
-- same row (for update skip locked) and a crashed tick never re-sends.
create or replace function public.marketing_claim_recipients(p_limit integer, p_daily_cap integer)
returns table (
  recipient_id uuid, campaign_id uuid, phone text, customer_name text,
  template_name text, template_language text, template_params jsonb,
  header_image_url text, stop_button_index integer
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_room integer;
begin
  select greatest(least(p_limit, p_daily_cap - count(*)), 0)::integer into v_room
  from public.marketing_campaign_recipients r
  where (r.status = 'sent' and r.sent_at >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC')
     or (r.status = 'sending' and r.claimed_at >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC');
  if v_room <= 0 then
    return;
  end if;

  return query
  with picked as (
    select r.id
    from public.marketing_campaign_recipients r
    join public.marketing_campaigns c on c.id = r.campaign_id
    where c.status = 'sending' and c.channel = 'template' and r.status = 'pending'
    order by c.created_at, r.created_at
    limit v_room
    for update of r skip locked
  ), claimed as (
    update public.marketing_campaign_recipients r
    set status = 'sending', claimed_at = now()
    from picked
    where r.id = picked.id
    returning r.id, r.campaign_id, r.phone, r.customer_name
  )
  select cl.id, cl.campaign_id, cl.phone, cl.customer_name,
         c.template_name, c.template_language, c.template_params, c.header_image_url, c.stop_button_index
  from claimed cl
  join public.marketing_campaigns c on c.id = cl.campaign_id;
end;
$$;

-- Records one send outcome, then pauses the campaign after 3 failures in a
-- row (as the Railway worker did) or completes it when nothing is left.
-- Returns the campaign's status afterwards.
create or replace function public.marketing_finish_recipient(
  p_recipient_id uuid,
  p_status text,
  p_error text,
  p_provider_message_id text,
  p_wamid text
) returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_campaign uuid;
  v_status text;
begin
  if p_status not in ('sent', 'failed', 'skipped') then
    raise exception 'marketing_finish_recipient: bad status %', p_status;
  end if;

  update public.marketing_campaign_recipients r set
    status = p_status,
    sent_at = case when p_status = 'sent' then now() else r.sent_at end,
    error_message = case when p_status = 'sent' then null else left(p_error, 1000) end,
    provider_message_id = coalesce(p_provider_message_id, r.provider_message_id),
    wamid = coalesce(p_wamid, r.wamid)
  where r.id = p_recipient_id and r.status = 'sending'
  returning r.campaign_id into v_campaign;

  if v_campaign is null then
    return null;
  end if;

  update public.marketing_campaigns c set status = 'failed'
  where c.id = v_campaign and c.status = 'sending' and c.consecutive_failures >= 3;

  update public.marketing_campaigns c set status = 'completed'
  where c.id = v_campaign and c.status = 'sending'
    and not exists (select 1 from public.marketing_campaign_recipients r
                    where r.campaign_id = v_campaign and r.status in ('pending', 'sending'));

  select c.status into v_status from public.marketing_campaigns c where c.id = v_campaign;
  return v_status;
end;
$$;

-- Puts claimed-but-unsent recipients back to pending (a campaign was paused in
-- the middle of a batch). Only rows still 'sending' are touched.
create or replace function public.marketing_release_recipients(p_ids uuid[])
returns integer
language sql
security definer
set search_path = public, pg_temp
as $$
  with released as (
    update public.marketing_campaign_recipients r
    set status = 'pending', claimed_at = null
    where r.id = any(p_ids) and r.status = 'sending'
    returning 1
  )
  select count(*)::integer from released;
$$;

revoke execute on function public.marketing_release_recipients(uuid[]) from anon, authenticated, public;
grant execute on function public.marketing_release_recipients(uuid[]) to service_role;
revoke execute on function public.wa_conversation_state(text, text) from anon, authenticated, public;
revoke execute on function public.marketing_claim_recipients(integer, integer) from anon, authenticated, public;
revoke execute on function public.marketing_finish_recipient(uuid, text, text, text, text) from anon, authenticated, public;
grant execute on function public.wa_conversation_state(text, text) to service_role;
grant execute on function public.marketing_claim_recipients(integer, integer) to service_role;
grant execute on function public.marketing_finish_recipient(uuid, text, text, text, text) to service_role;
-- wa_ingest_message keeps 085's grants (create or replace preserves them).
