-- 122_wa_chat_replies.sql — staff reply from the admin inbox (owner brief 2026-12-20:
-- "واجهة محادثات واتساب داخل برنامج زينة … الرد بالنص والصوت والصور والفيديو").
--
--   1. wa_messages.sent_by — the panel user who sent a reply from the inbox
--      (null for bot / system / replies typed in the WhatsApp Business app).
--   2. New panel permission reply_whatsapp_conversations, granted here to every
--      staff member who already has view_whatsapp_conversations (nothing changes
--      for current staff). The owner has every permission (has_panel_permission).
--   3. wa_ingest_message: kind 'outbound' now accepts sender 'staff' (wa-send
--      purpose staff_reply). Such a message:
--        - is stored with sent_by, media_path and media_status 'stored' (the file
--          was uploaded to wa-media/outbound/… before the send);
--        - hands the chat to the team EXACTLY like an echo (a reply from the
--          WhatsApp app): mode 'human', human_until = max(current, sent_at +
--          bot_settings.human_takeover_hours), an open-ended stop stays open-ended;
--        - updates last_message_* like every other message.
--      Everything that reads sender = 'staff' (wa_bot_latest.last_staff_at,
--      wa_clear_attention_on_staff_reply, the daily report) therefore treats it
--      as a staff reply too. The rest of the body is production's, unchanged
--      (pg_get_functiondef on 2026-12-20, backup next to the dump).
--
-- Backup first: Documents\zeinz-before-122-2026-12-20.dump (wa_messages,
-- wa_conversations, profiles, bot_settings) + zeinz-before-122-wa_ingest_message.sql.
-- Down: supabase/rollbacks/122_wa_chat_replies.down.sql

-- 1 ---------------------------------------------------------------------------
alter table public.wa_messages
  add column if not exists sent_by uuid null references auth.users(id) on delete set null;

-- 2 ---------------------------------------------------------------------------
update public.profiles
   set permissions = permissions || '["reply_whatsapp_conversations"]'::jsonb
 where role = 'staff'
   and permissions @> '["view_whatsapp_conversations"]'::jsonb
   and not permissions @> '["reply_whatsapp_conversations"]'::jsonb;

-- 3 ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.wa_ingest_message(p_event jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
  v_upgraded boolean := false;
  v_preview text;
  -- 122: staff replies sent from the admin inbox (wa-send purpose staff_reply).
  v_media_path text := nullif(btrim(coalesce(p_event->>'media_path', '')), '');
  v_sent_by uuid := nullif(btrim(coalesce(p_event->>'sent_by', '')), '')::uuid;
  v_staff boolean := false;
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
    if v_sender not in ('system', 'bot', 'staff') then
      raise exception 'wa_ingest_message: bad outbound sender %', v_sender;
    end if;
    -- 122: a reply typed in the admin inbox hands the chat to the team exactly
    -- like a reply from the WhatsApp Business app (echo): same mode/human_until.
    if v_sender = 'staff' then
      v_staff := true;
      if p_event->>'takeover_hours' is null then
        select greatest(coalesce(max(s.human_takeover_hours), 12), 0) into v_hours from public.bot_settings s;
      end if;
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
    conversation_id, direction, sender, type, text, media_path, media_mime, media_status,
    provider_message_id, wamid, status, status_at, is_history, reply_to_wamid, sent_at, raw, sent_by
  ) values (
    v_conv, v_direction, v_sender, v_type, v_text,
    case when v_kind = 'outbound' then v_media_path end,
    nullif(btrim(coalesce(p_event->>'media_mime', '')), ''),
    case when v_kind = 'outbound' and v_media_path is not null then 'stored'
         when v_has_media then (case when v_kind = 'history' then 'skipped' else 'pending' end) end,
    v_provider_id, v_wamid, v_status, case when v_status is not null then v_sent end,
    v_kind = 'history',
    nullif(btrim(coalesce(p_event->>'reply_to_wamid', '')), ''),
    v_sent, p_event->'raw',
    case when v_kind = 'outbound' then v_sent_by end
  )
  on conflict do nothing
  returning id into v_msg;

  if v_msg is null then
    select id into v_msg from public.wa_messages
    where (v_wamid is not null and wamid = v_wamid)
       or (v_provider_id is not null and provider_message_id = v_provider_id)
    limit 1;

    -- 107: the real version of a message first stored as 'unsupported' (131060).
    if v_msg is not null and v_type <> 'unsupported' then
      update public.wa_messages m set
        type = v_type,
        text = v_text,
        raw = coalesce(p_event->'raw', m.raw),
        media_mime = nullif(btrim(coalesce(p_event->>'media_mime', '')), ''),
        media_status = case when v_has_media then (case when v_kind = 'history' then 'skipped' else 'pending' end) end,
        reply_to_wamid = coalesce(nullif(btrim(coalesce(p_event->>'reply_to_wamid', '')), ''), m.reply_to_wamid)
      where m.id = v_msg
        and m.type = 'unsupported'
        and m.direction = v_direction
      returning m.id into v_msg;
      if found then
        v_upgraded := true;
        -- The stored row's conversation and time are what the follow-up updates.
        select conversation_id, sent_at into v_conv, v_sent from public.wa_messages where id = v_msg;
      else
        select id into v_msg from public.wa_messages
        where (v_wamid is not null and wamid = v_wamid)
           or (v_provider_id is not null and provider_message_id = v_provider_id)
        limit 1;
      end if;
    end if;

    if not v_upgraded then
      return jsonb_build_object('conversation_id', v_conv, 'message_id', v_msg, 'inserted', false, 'upgraded', false);
    end if;
  else
    v_inserted := true;
  end if;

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
    ad_source = case when v_kind = 'inbound' and v_referral is not null
                      and v_sent >= coalesce(c.ad_referral_at, '-infinity'::timestamptz)
                     then v_referral else c.ad_source end,
    ad_referral_at = case when v_kind = 'inbound' and v_referral is not null
                           and v_sent >= coalesce(c.ad_referral_at, '-infinity'::timestamptz)
                          then v_sent else c.ad_referral_at end,
    mode = case when v_kind = 'echo' or v_staff then 'human' else c.mode end,
    human_until = case
      when v_kind <> 'echo' and not v_staff then c.human_until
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
    if v_upgraded then
      -- Same message: the unsupported version was already counted.
      update public.whatsapp_contacts set inbound_count = greatest(inbound_count - 1, 1)
      where phone = v_wa_id;
    end if;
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

  return jsonb_build_object('conversation_id', v_conv, 'message_id', v_msg, 'inserted', v_inserted, 'upgraded', v_upgraded);
end;
$function$;

revoke all on function public.wa_ingest_message(jsonb) from public, anon, authenticated;
grant execute on function public.wa_ingest_message(jsonb) to service_role;
