-- Down for 086: back to 085's ingest function and the Baileys-era campaign
-- columns. Template-campaign settings are lost; recipients left in the new
-- statuses are kept as 'failed' with the reason in error_message. Outbound
-- messages already stored stay in wa_messages (085 can read them).
begin;

drop function if exists public.marketing_release_recipients(uuid[]);
drop function if exists public.marketing_finish_recipient(uuid, text, text, text, text);
drop function if exists public.marketing_claim_recipients(integer, integer);
drop function if exists public.wa_conversation_state(text, text);

update public.marketing_campaign_recipients
set error_message = 'rolled back from status ' || status || coalesce(': ' || error_message, ''),
    status = 'failed'
where status in ('sending', 'skipped');

alter table public.marketing_campaign_recipients drop constraint if exists marketing_campaign_recipients_status_check;
alter table public.marketing_campaign_recipients add constraint marketing_campaign_recipients_status_check
  check (status in ('pending', 'sent', 'failed'));
alter table public.marketing_campaign_recipients
  drop column if exists claimed_at,
  drop column if exists provider_message_id,
  drop column if exists wamid;
comment on column public.marketing_campaign_recipients.status is null;

-- Template campaigns cannot be sent by anything after the down: stop them.
update public.marketing_campaigns set status = 'failed' where channel = 'template' and status = 'sending';
alter table public.marketing_campaigns drop constraint if exists marketing_campaigns_template_check;
alter table public.marketing_campaigns drop constraint if exists marketing_campaigns_channel_check;
alter table public.marketing_campaigns
  drop column if exists channel,
  drop column if exists template_name,
  drop column if exists template_language,
  drop column if exists template_params,
  drop column if exists header_image_url,
  drop column if exists stop_button_index;
comment on table public.marketing_campaigns is
  'One row per admin-initiated WhatsApp broadcast. The always-on Railway worker (marketing-worker.js) drains pending recipients for rows with status=sending. sent_count/failed_count/consecutive_failures are maintained by a trigger, never written directly by application code.';

-- 085's ingest function, verbatim.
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

alter table public.wa_conversations
  drop column if exists marketing_opt_out,
  drop column if exists marketing_opt_out_at;

commit;
