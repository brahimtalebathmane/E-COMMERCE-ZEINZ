-- 149: follow-up after the promo campaign buttons (Brahim, 2026-12-28).
--
--   «اطلب الآن»   wa-bot answers with a fixed message + the districts list
--                 (raw.purpose promo_order_area) instead of running the bot;
--                 wa_followup_candidates lets the stage-A reminders (+1 h, +20 h)
--                 reach these chats even when the number has an older order,
--                 and returns what planFollowup needs (last purpose, promo
--                 answer, marketing_opt_out).
--   «لست مهتمًا»  one list «ما السبب؟»: price / later / question / stop.
--                 marketing_promo_decline_reason records it (same number only,
--                 the same tap twice changes nothing); question clears the
--                 decline so the offer price still holds.
--   team list     marketing_promo_followup_list: tapped «اطلب الآن» 21 h ago or
--                 more, no order for the product since, not declined, not
--                 stopped, not called; marketing_promo_mark_called («تم الاتصال»).
--   same product  marketing_settings.same_product_days (default 30): a campaign
--                 for a product is not sent to a number that got an offer for
--                 that product in the last N days (skipped, same_product_recent).
--   results       marketing_campaign_results: sent, order taps, orders recorded,
--                 delivered, decline taps, each decline reason.
--
-- Additive: new columns (nullable / defaulted), new functions; three functions
-- replaced in place (create or replace, same signature, same grants):
-- marketing_promo_respond, wa_followup_candidates, marketing_claim_recipients_v3.
-- Their previous bodies are saved in migration_function_backups (migration '149').
-- No data deleted; existing campaigns, drafts and recipients unchanged apart from
-- the backfill of the two new tap times from responded_at.

insert into public.migration_function_backups (migration, signature, definition)
select '149', p.oid::regprocedure::text, pg_get_functiondef(p.oid)
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('marketing_promo_respond', 'wa_followup_candidates', 'marketing_claim_recipients_v3')
on conflict (migration, signature) do nothing;

-- 1. Columns --------------------------------------------------------------------
alter table public.marketing_campaign_recipients
  add column if not exists order_tapped_at timestamptz,
  add column if not exists declined_at timestamptz,
  add column if not exists decline_reason text check (decline_reason is null or decline_reason in ('price', 'later', 'question', 'stop')),
  add column if not exists decline_reason_at timestamptz,
  add column if not exists team_called_at timestamptz,
  add column if not exists team_called_by uuid;

comment on column public.marketing_campaign_recipients.order_tapped_at is '149: first «اطلب الآن» tap (kept when the answer changes).';
comment on column public.marketing_campaign_recipients.declined_at is '149: first «لست مهتمًا» tap (kept when the answer changes).';
comment on column public.marketing_campaign_recipients.decline_reason is '149: the reason picked after «لست مهتمًا» (price / later / question / stop).';
comment on column public.marketing_campaign_recipients.team_called_at is '149: «تم الاتصال» in the list «ضغط اطلب ولم يكمل».';

update public.marketing_campaign_recipients
   set order_tapped_at = responded_at
 where response = 'ordered' and order_tapped_at is null and responded_at is not null;
update public.marketing_campaign_recipients
   set declined_at = responded_at
 where response = 'declined' and declined_at is null and responded_at is not null;

create index if not exists marketing_recipients_order_tap_idx
  on public.marketing_campaign_recipients (responded_at)
  where response = 'ordered' and team_called_at is null;

alter table public.marketing_settings
  add column if not exists same_product_days integer not null default 30
    check (same_product_days >= 0 and same_product_days <= 365);

comment on column public.marketing_settings.same_product_days is
  '149: a campaign for a product is not sent to a number that got an offer for the same product in the last N days (0 = off).';

-- 2. Helper: an order for the product since a time --------------------------------
create or replace function public.marketing_promo_ordered_after(p_key text, p_conv uuid, p_product uuid, p_after timestamptz)
returns boolean
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  select exists (
    select 1 from public.orders o
    where o.deleted_at is null
      and o.created_at > p_after
      and ((p_key is not null and public.marketing_phone_key(o.phone) = p_key)
           or (p_conv is not null and o.wa_conversation_id = p_conv))
      and (p_product is null
           or o.product_id = p_product
           or coalesce(o.upsell_items, '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('product_id', p_product::text)))
  )
$$;

-- 3. marketing_promo_respond (replaced in place) ----------------------------------
create or replace function public.marketing_promo_respond(p_recipient uuid, p_wa_id text, p_answer text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  r record;
  v_key text := public.marketing_phone_key(p_wa_id);
  v_conv record;
  v_available boolean;
  v_product jsonb;
  v_price numeric;
begin
  if p_answer not in ('ordered', 'declined') then
    return jsonb_build_object('ok', false, 'reason', 'bad_answer');
  end if;
  select x.id, x.phone_key, x.response, x.campaign_id, c.promo_product_id, c.promo_name_ar, c.promo_name_fr, c.promo_price
    into r
  from public.marketing_campaign_recipients x
  join public.marketing_campaigns c on c.id = x.campaign_id
  where x.id = p_recipient
  for update of x;
  if not found or r.promo_product_id is null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if v_key is null or r.phone_key is distinct from v_key then
    return jsonb_build_object('ok', false, 'reason', 'not_owner');
  end if;

  select c.id, c.mode, c.human_until, c.language, c.customer_name into v_conv
  from public.wa_conversations c where c.wa_id = v_key;

  select to_jsonb(x) into v_product
  from jsonb_array_elements(public.wa_bot_catalog()) x
  where x->>'id' = r.promo_product_id::text;
  v_available := v_product is not null;
  -- 149: the price the «اطلب الآن» answer quotes: the campaign's own price.
  v_price := coalesce(nullif(r.promo_price, 0), nullif(v_product->>'price', '')::numeric);

  if r.response is not distinct from p_answer then
    return jsonb_build_object('ok', true, 'changed', false, 'answer', p_answer, 'previous', r.response,
      'campaign_id', r.campaign_id, 'product_id', r.promo_product_id, 'available', v_available,
      'promo_price', v_price,
      'conversation_id', v_conv.id, 'mode', v_conv.mode, 'human_until', v_conv.human_until, 'language', v_conv.language);
  end if;

  update public.marketing_campaign_recipients set
    response = p_answer,
    responded_at = now(),
    order_tapped_at = case when p_answer = 'ordered' then coalesce(order_tapped_at, now()) else order_tapped_at end,
    declined_at = case when p_answer = 'declined' then coalesce(declined_at, now()) else declined_at end
  where id = r.id;
  if p_answer = 'ordered' and v_conv.id is not null then
    update public.wa_conversations set product_id = r.promo_product_id, updated_at = now() where id = v_conv.id;
  end if;

  return jsonb_build_object('ok', true, 'changed', true, 'answer', p_answer, 'previous', r.response,
    'campaign_id', r.campaign_id, 'product_id', r.promo_product_id, 'available', v_available,
    'product_name_ar', coalesce(v_product->>'name_ar', r.promo_name_ar),
    'product_name_fr', coalesce(public.product_name_fr(r.promo_product_id), r.promo_name_fr),
    'promo_price', v_price,
    'conversation_id', v_conv.id, 'mode', v_conv.mode, 'human_until', v_conv.human_until, 'language', v_conv.language,
    'customer_name', v_conv.customer_name);
end;
$function$;

-- 4. Decline reasons ------------------------------------------------------------
create or replace function public.marketing_promo_decline_reason(p_recipient uuid, p_wa_id text, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  r record;
  v_key text := public.marketing_phone_key(p_wa_id);
  v_conv record;
begin
  if p_reason not in ('price', 'later', 'question') then
    return jsonb_build_object('ok', false, 'reason', 'bad_reason');
  end if;
  select x.id, x.phone_key, x.response, x.responded_at, x.decline_reason, x.decline_reason_at, x.campaign_id,
         c.promo_product_id
    into r
  from public.marketing_campaign_recipients x
  join public.marketing_campaigns c on c.id = x.campaign_id
  where x.id = p_recipient
  for update of x;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if v_key is null or r.phone_key is distinct from v_key then
    return jsonb_build_object('ok', false, 'reason', 'not_owner');
  end if;

  select c.id, c.mode, c.human_until, c.language into v_conv
  from public.wa_conversations c where c.wa_id = v_key;

  -- Only after «لست مهتمًا», once per decline: a repeated or late tap changes nothing.
  if r.response is distinct from 'declined'
     or (r.decline_reason is not null and r.decline_reason_at >= coalesce(r.responded_at, '-infinity'::timestamptz)) then
    return jsonb_build_object('ok', true, 'changed', false, 'reason', coalesce(r.decline_reason, p_reason),
      'campaign_id', r.campaign_id, 'language', v_conv.language);
  end if;

  update public.marketing_campaign_recipients set
    decline_reason = p_reason,
    decline_reason_at = now(),
    -- «عندي سؤال»: not a decline any more, so the offer price still holds (marketing_offer_prices).
    response = case when p_reason = 'question' then null else response end
  where id = r.id;

  if p_reason = 'question' and v_conv.id is not null and r.promo_product_id is not null then
    update public.wa_conversations set product_id = r.promo_product_id, updated_at = now() where id = v_conv.id;
  end if;

  return jsonb_build_object('ok', true, 'changed', true, 'reason', p_reason, 'campaign_id', r.campaign_id,
    'conversation_id', v_conv.id, 'mode', v_conv.mode, 'human_until', v_conv.human_until, 'language', v_conv.language);
end;
$function$;

-- «إيقاف كل العروض» picked in the reasons list: recorded on the decline it answers.
create or replace function public.marketing_promo_stop_reason(p_wa_id text)
returns boolean
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_key text := public.marketing_phone_key(p_wa_id);
  v_id uuid;
begin
  if v_key is null then
    return false;
  end if;
  select x.id into v_id
  from public.marketing_campaign_recipients x
  where x.phone_key = v_key
    and x.response = 'declined'
    and x.responded_at > now() - interval '7 days'
    and (x.decline_reason is null or x.decline_reason_at < x.responded_at)
  order by x.responded_at desc
  limit 1
  for update;
  if v_id is null then
    return false;
  end if;
  update public.marketing_campaign_recipients set decline_reason = 'stop', decline_reason_at = now() where id = v_id;
  return true;
end;
$function$;

-- 5. wa_followup_candidates (replaced in place) -----------------------------------
create or replace function public.wa_followup_candidates(p_limit integer)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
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
               li.text as last_image_caption,
               -- 149: what planFollowup needs for the promo «اطلب الآن» reminders.
               lr.purpose as last_purpose,
               coalesce(c.marketing_opt_out, false) as marketing_opt_out,
               pr.response as promo_response,
               pr.responded_at as promo_responded_at
        from public.wa_conversations c
        cross join lateral (
          select m.text, m.type, m.sender, m.sent_at, m.raw->>'purpose' as purpose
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
        left join lateral (
          select r.response, r.responded_at
          from public.marketing_campaign_recipients r
          where lr.purpose = 'promo_order_area'
            and r.phone_key = public.marketing_phone_key(c.wa_id)
            and r.responded_at is not null
          order by r.responded_at desc
          limit 1
        ) pr on true
        where c.mode = 'bot'
          and not c.opted_out
          and c.last_message_direction = 'out'
          and c.last_customer_message_at > now() - interval '23 hours'
          and (c.bot_lock_until is null or c.bot_lock_until < now())
          and (
            not exists (select 1 from public.orders o where o.wa_conversation_id = c.id and o.deleted_at is null)
            -- 149: after «اطلب الآن» only an order recorded since the tap stops the reminders.
            or (lr.purpose = 'promo_order_area'
                and pr.response = 'ordered'
                and not public.marketing_promo_ordered_after(public.marketing_phone_key(c.wa_id), c.id, null, pr.responded_at))
          )
        order by c.last_customer_message_at
        limit greatest(least(p_limit, 200), 1)
      ) x), '[]'::jsonb));
$function$;

-- 6. marketing_claim_recipients_v3 (replaced in place): same_product_days --------
create or replace function public.marketing_claim_recipients_v3(p_limit integer, p_tier_limit integer)
returns table(recipient_id uuid, campaign_id uuid, phone text, customer_name text, language text, template_name text, template_language text, template_params jsonb, header_image_url text, header_video_url text, stop_button_index integer, order_button_index integer, decline_button_index integer, promo_product_id uuid, template_text text, video_button_index integer)
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  s public.marketing_settings%rowtype;
  v_local timestamp := now() at time zone 'Africa/Nouakchott';
  v_day_start timestamptz := date_trunc('day', now() at time zone 'Africa/Nouakchott') at time zone 'Africa/Nouakchott';
  v_cap integer;
  v_used integer;
  v_room integer;
  v_claimed integer := 0;
  v_ids uuid[] := '{}';
  v_phones text[] := '{}';
  v_team text[];
  v_reason text;
  v_lang text;
  v_last timestamptz;
  r record;
begin
  select * into s from public.marketing_settings where id;
  if not found then
    s.daily_cap := 250; s.reserve_pct := 20; s.send_start_hour := 9; s.send_end_hour := 21; s.min_days_between := 7;
    s.same_product_days := 30;
  end if;
  -- Sending hours (Nouakchott): nothing outside them; the next tick inside them goes on.
  if extract(hour from v_local) < s.send_start_hour or extract(hour from v_local) >= s.send_end_hour then
    return;
  end if;

  v_cap := s.daily_cap;
  if p_tier_limit is not null and p_tier_limit > 0 then
    -- Room left for order and invoice messages.
    v_cap := least(v_cap, p_tier_limit - ceil(p_tier_limit * s.reserve_pct / 100.0)::integer);
  end if;
  select count(*)::integer into v_used
  from public.marketing_campaign_recipients x
  where (x.status = 'sent' and x.sent_at >= v_day_start)
     or (x.status = 'sending' and x.claimed_at >= v_day_start);
  v_room := greatest(least(p_limit, v_cap - v_used), 0);
  if v_room <= 0 then
    return;
  end if;

  select coalesce(array_agg(t), '{}') into v_team from public.marketing_team_phones() t where t is not null;

  for r in
    select x.id, x.phone_key, x.language, c.promo_product_id, c.template_language_fr,
           conv.language as conv_language,
           (coalesce(conv.opted_out, false) or coalesce(conv.marketing_opt_out, false)) as stopped
    from public.marketing_campaign_recipients x
    join public.marketing_campaigns c on c.id = x.campaign_id
    left join public.wa_conversations conv on conv.wa_id = x.phone_key
    where c.status = 'sending' and c.channel = 'template' and x.status = 'pending'
      and (x.next_try_at is null or x.next_try_at <= now())
    order by c.created_at, x.sort_at desc nulls last, x.created_at
    limit v_room * 10
    for update of x skip locked
  loop
    exit when v_claimed >= v_room;
    v_reason := null;
    if r.phone_key is null then
      v_reason := 'no_number';
    elsif r.stopped then
      v_reason := 'opted_out';
    elsif r.phone_key = any(v_team) then
      v_reason := 'team_number';
    elsif r.promo_product_id is not null and public.marketing_declined_product(r.phone_key, r.promo_product_id) then
      v_reason := 'declined_product';
    elsif r.promo_product_id is not null and public.marketing_has_open_order(r.phone_key, r.promo_product_id) then
      v_reason := 'open_order';
    elsif r.promo_product_id is not null and coalesce(s.same_product_days, 30) > 0 and exists (
      -- 149: an offer for the same product reached this number in the last same_product_days days.
      select 1
      from public.marketing_campaign_recipients y
      join public.marketing_campaigns yc on yc.id = y.campaign_id
      where y.phone_key = r.phone_key and y.id <> r.id
        and y.status in ('sent', 'sending')
        and yc.promo_product_id = r.promo_product_id
        and coalesce(y.sent_at, y.claimed_at) > now() - make_interval(days => coalesce(s.same_product_days, 30))
    ) then
      v_reason := 'same_product_recent';
    end if;
    v_lang := case when coalesce(r.language, r.conv_language) = 'fr' then 'fr' else 'ar' end;
    if v_reason is null and r.promo_product_id is not null and v_lang = 'fr' and r.template_language_fr is null then
      v_reason := 'fr_unavailable';
    end if;
    if v_reason is not null then
      update public.marketing_campaign_recipients set status = 'skipped', error_message = v_reason, language = v_lang where id = r.id;
      continue;
    end if;
    -- Two campaigns for the same person in one tick: the second waits.
    if r.phone_key = any(v_phones) then
      continue;
    end if;
    -- At most one marketing message per person every min_days_between days (all campaigns).
    select max(coalesce(y.sent_at, y.claimed_at)) into v_last
    from public.marketing_campaign_recipients y
    where y.phone_key = r.phone_key and y.status in ('sent', 'sending')
      and coalesce(y.sent_at, y.claimed_at) > now() - make_interval(days => s.min_days_between);
    if v_last is not null then
      update public.marketing_campaign_recipients
        set next_try_at = v_last + make_interval(days => s.min_days_between)
        where id = r.id;
      continue;
    end if;
    update public.marketing_campaign_recipients
      set status = 'sending', claimed_at = now(), language = v_lang
      where id = r.id;
    v_ids := v_ids || r.id;
    v_phones := v_phones || r.phone_key;
    v_claimed := v_claimed + 1;
  end loop;

  -- A campaign whose last people were all skipped is finished.
  update public.marketing_campaigns c set status = 'completed'
  where c.status = 'sending' and c.channel = 'template'
    and not exists (select 1 from public.marketing_campaign_recipients y
                    where y.campaign_id = c.id and y.status in ('pending', 'sending'));

  return query
  select x.id, x.campaign_id, x.phone, x.customer_name, x.language,
         c.template_name,
         case when x.language = 'fr' and c.template_language_fr is not null then c.template_language_fr else c.template_language end,
         case when x.language = 'fr' and c.template_language_fr is not null and c.template_params_fr is not null then c.template_params_fr else c.template_params end,
         c.header_image_url, c.header_video_url,
         c.stop_button_index, c.order_button_index, c.decline_button_index,
         c.promo_product_id,
         case when x.language = 'fr' and c.template_language_fr is not null then c.template_text_fr else c.template_text_ar end,
         c.video_button_index
  from public.marketing_campaign_recipients x
  join public.marketing_campaigns c on c.id = x.campaign_id
  where x.id = any(v_ids);
end;
$function$;

-- 7. Team list «ضغط اطلب ولم يكمل» ------------------------------------------------
create or replace function public.marketing_promo_followup_list(p_country uuid, p_hours integer default 21)
returns table(recipient_id uuid, campaign_id uuid, campaign_template text, campaign_created_at timestamptz,
              phone text, customer_name text, conversation_id uuid, product_id uuid, product_name text,
              promo_price numeric, tapped_at timestamptz)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  select x.id, c.id, c.template_name, c.created_at,
         x.phone, coalesce(nullif(btrim(conv.customer_name), ''), nullif(btrim(x.customer_name), '')),
         conv.id, c.promo_product_id, coalesce(p.name_ar, c.promo_name_ar),
         coalesce(nullif(c.promo_price, 0), p.discount_price, p.price),
         x.responded_at
  from public.marketing_campaign_recipients x
  join public.marketing_campaigns c on c.id = x.campaign_id
  left join public.products p on p.id = c.promo_product_id
  left join public.wa_conversations conv on conv.wa_id = x.phone_key
  where x.response = 'ordered'
    and x.team_called_at is null
    and x.responded_at <= now() - make_interval(hours => greatest(coalesce(p_hours, 21), 1))
    and c.promo_product_id is not null
    and (p_country is null or c.country_id = p_country)
    and not coalesce(conv.opted_out, false)
    and not coalesce(conv.marketing_opt_out, false)
    and not public.marketing_promo_ordered_after(x.phone_key, conv.id, c.promo_product_id, x.responded_at)
  order by x.responded_at desc
  limit 500
$$;

create or replace function public.marketing_promo_mark_called(p_recipient uuid, p_user uuid)
returns boolean
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  update public.marketing_campaign_recipients
     set team_called_at = now(), team_called_by = p_user
   where id = p_recipient and team_called_at is null;
  return found;
end;
$function$;

-- 8. Campaign results -----------------------------------------------------------
create or replace function public.marketing_campaign_results(p_campaigns uuid[])
returns table(campaign_id uuid, sent bigint, order_taps bigint, ordered bigint, delivered bigint, declined_taps bigint,
              reason_price bigint, reason_later bigint, reason_question bigint, reason_stop bigint)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  with rec as (
    select x.id, x.campaign_id, x.phone_key, x.sent_at, x.order_tapped_at, x.declined_at, x.decline_reason,
           c.promo_product_id, conv.id as conv_id
    from public.marketing_campaign_recipients x
    join public.marketing_campaigns c on c.id = x.campaign_id
    left join public.wa_conversations conv on conv.wa_id = x.phone_key
    where x.campaign_id = any(p_campaigns) and x.status = 'sent' and x.sent_at is not null
  ),
  ord as (
    select o.id, o.created_at, o.status, o.product_id, o.upsell_items, public.marketing_phone_key(o.phone) as k, o.wa_conversation_id
    from public.orders o
    where o.deleted_at is null
      and o.created_at >= (select coalesce(min(rec.sent_at), now()) from rec)
  ),
  hit as (
    select rec.id, bool_or(ord.status = 'shipped') as delivered
    from rec
    join ord on (ord.k = rec.phone_key or ord.wa_conversation_id = rec.conv_id)
            and ord.created_at >= rec.sent_at
            and (rec.promo_product_id is null
                 or ord.product_id = rec.promo_product_id
                 or coalesce(ord.upsell_items, '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('product_id', rec.promo_product_id::text)))
    group by rec.id
  )
  select rec.campaign_id,
         count(*),
         count(*) filter (where rec.order_tapped_at is not null),
         count(hit.id),
         count(hit.id) filter (where hit.delivered),
         count(*) filter (where rec.declined_at is not null),
         count(*) filter (where rec.decline_reason = 'price'),
         count(*) filter (where rec.decline_reason = 'later'),
         count(*) filter (where rec.decline_reason = 'question'),
         count(*) filter (where rec.decline_reason = 'stop')
  from rec
  left join hit on hit.id = rec.id
  group by rec.campaign_id
$$;

-- 9. Grants: service role only (as 141–148) -----------------------------------------
revoke all on function public.marketing_promo_ordered_after(text, uuid, uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.marketing_promo_decline_reason(uuid, text, text) from public, anon, authenticated;
revoke all on function public.marketing_promo_stop_reason(text) from public, anon, authenticated;
revoke all on function public.marketing_promo_followup_list(uuid, integer) from public, anon, authenticated;
revoke all on function public.marketing_promo_mark_called(uuid, uuid) from public, anon, authenticated;
revoke all on function public.marketing_campaign_results(uuid[]) from public, anon, authenticated;
grant execute on function public.marketing_promo_ordered_after(text, uuid, uuid, timestamptz) to service_role;
grant execute on function public.marketing_promo_decline_reason(uuid, text, text) to service_role;
grant execute on function public.marketing_promo_stop_reason(text) to service_role;
grant execute on function public.marketing_promo_followup_list(uuid, integer) to service_role;
grant execute on function public.marketing_promo_mark_called(uuid, uuid) to service_role;
grant execute on function public.marketing_campaign_results(uuid[]) to service_role;
