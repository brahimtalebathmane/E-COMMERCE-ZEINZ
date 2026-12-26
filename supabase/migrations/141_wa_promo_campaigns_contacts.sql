-- 141: WhatsApp promo campaigns (video / image templates with «اطلب الآن» /
-- «لست مهتمًا»), one list of everyone who ever wrote to us, and safe sending
-- to all of them (Brahim, 2026-12-26).
--
--   0. Backups: whatsapp_contacts / marketing_* copied to schema backups
--      (*_141), replaced function bodies saved in migration_function_backups.
--   1. marketing_settings (one row): daily cap (default 250, owner), Meta
--      reserve %, price per message, sending hours 09–21 Nouakchott, 7 days
--      between two marketing messages to one person, last number status.
--   2. marketing_campaigns: promo product / name / benefit / price (ar + fr),
--      French template variant, video header, order / decline button
--      indexes, audience filters (kind all_contacts), paused_reason
--      (manual or quality), ordered / declined / skipped counters.
--   3. marketing_campaign_recipients: phone_key (digits, generated), language,
--      sort_at (newest contact first), next_try_at (7-day rule: deferred, never
--      deleted), response ordered / declined + time.
--   4. Counter trigger: recipient-level WhatsApp errors (131049, 131026,
--      131050, 131047, 131051, 131052, 131053) no longer count towards the
--      3 failures in a row that pause a campaign; responses are counted.
--      marketing_finish_recipient: 131050 = the person stopped marketing →
--      marketing_opt_out on the conversation.
--   5. marketing_claim_recipients_v2(limit, tier_limit): hours, cap
--      (min(daily cap, Meta tier − reserve)), re-checks opt-out / decline /
--      team / open order / French variant at send time, 7-day rule, one
--      message per person per tick. The old marketing_claim_recipients stays
--      (wa-send before this deploy) and is no longer called.
--   6. marketing_record_number_status: stores quality / tier, pauses every
--      sending campaign on YELLOW / RED (resume is manual) and says when the
--      owner must be alerted (once per drop).
--   7. Contacts: whatsapp_contacts completed from conversations that have at
--      least one inbound message (history included), no duplicate number;
--      marketing_contacts_base / whatsapp_contacts_list / whatsapp_contacts_summary
--      for the contacts page; marketing_contacts_audience (count + INSERT …
--      SELECT of the all_contacts audience, newest first).
--   8. marketing_promo_respond: the «اطلب الآن» / «لست مهتمًا» taps (number
--      must match, a repeated tap changes nothing).
--
-- Every new function: service_role only. Purely additive (nothing is removed or
-- replaced but two function bodies, saved first), so Supabase asks no approval:
--   * a paused campaign keeps status 'failed' (the existing "stopped" state)
--     with paused_reason 'manual' | 'quality' (null = 3 failures in a row);
--   * the all_contacts audience is audience_type 'manual' with
--     audience_filters.kind = 'all_contacts' (recipients inserted at send time).

-- 0. Backups -----------------------------------------------------------------
-- A new schema: no usage for anon / authenticated (not exposed by the API).
create schema if not exists backups;

create table if not exists backups.whatsapp_contacts_141 as table public.whatsapp_contacts;
create table if not exists backups.marketing_campaigns_141 as table public.marketing_campaigns;
create table if not exists backups.marketing_campaign_recipients_141 as table public.marketing_campaign_recipients;

create table if not exists public.migration_function_backups (
  migration text not null,
  signature text not null,
  definition text not null,
  saved_at timestamptz not null default now(),
  primary key (migration, signature)
);

insert into public.migration_function_backups (migration, signature, definition)
select '141', p.oid::regprocedure::text, pg_get_functiondef(p.oid)
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('marketing_campaign_recipients_sync_counters', 'marketing_finish_recipient')
on conflict (migration, signature) do nothing;

-- Helpers ----------------------------------------------------------------------
-- Digits of a phone in the spelling of whatsapp_contacts.phone / wa_conversations.wa_id
-- ("+222 3…", "222…", "00222…" and 8 local digits all give 222XXXXXXXX).
create or replace function public.marketing_phone_key(p text)
returns text
language sql
immutable
set search_path = public
as $$
  select nullif(ltrim(coalesce(public.normalize_phone(p), ''), '+'), '')
$$;

create index if not exists orders_phone_key_idx on public.orders ((public.marketing_phone_key(phone))) where deleted_at is null;

-- 1. Settings ------------------------------------------------------------------
create table if not exists public.marketing_settings (
  id boolean primary key default true check (id),
  daily_cap integer not null default 250 check (daily_cap between 0 and 100000),
  reserve_pct integer not null default 20 check (reserve_pct between 0 and 90),
  price_per_message numeric(12, 4) not null default 0 check (price_per_message >= 0),
  price_currency text not null default 'USD' check (price_currency in ('USD', 'MRU', 'EUR')),
  send_start_hour integer not null default 9 check (send_start_hour between 0 and 23),
  send_end_hour integer not null default 21 check (send_end_hour between 1 and 24),
  min_days_between integer not null default 7 check (min_days_between between 0 and 60),
  number_status text,
  number_quality text,
  number_messaging_limit text,
  number_checked_at timestamptz,
  quality_alerted_rating text,
  quality_alerted_at timestamptz,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id) on delete set null
);
insert into public.marketing_settings (id) values (true) on conflict (id) do nothing;
-- RLS on and no policy: only the service role reads or writes it.
alter table public.marketing_settings enable row level security;
grant select, insert, update on public.marketing_settings to service_role;

-- 2. Campaigns -----------------------------------------------------------------
alter table public.marketing_campaigns
  add column if not exists promo_product_id uuid references public.products (id) on delete set null,
  add column if not exists promo_kind text check (promo_kind is null or promo_kind in ('video', 'image')),
  add column if not exists promo_name_ar text,
  add column if not exists promo_name_fr text,
  add column if not exists promo_benefit_ar text,
  add column if not exists promo_benefit_fr text,
  add column if not exists promo_price numeric,
  add column if not exists template_language_fr text,
  add column if not exists template_params_fr jsonb,
  add column if not exists template_text_ar text,
  add column if not exists template_text_fr text,
  add column if not exists header_video_url text,
  add column if not exists order_button_index integer,
  add column if not exists decline_button_index integer,
  add column if not exists audience_filters jsonb not null default '{}'::jsonb,
  add column if not exists paused_reason text check (paused_reason is null or paused_reason in ('manual', 'quality')),
  add column if not exists paused_at timestamptz,
  add column if not exists started_at timestamptz,
  add column if not exists ordered_count integer not null default 0,
  add column if not exists declined_count integer not null default 0,
  add column if not exists skipped_count integer not null default 0;


comment on column public.marketing_campaigns.promo_product_id is
  '141: the product the promo templates (zeinz_promo_video / zeinz_promo_image) show; product_id stays the audience filter.';
comment on column public.marketing_campaigns.paused_reason is
  '141: with status failed — manual (إيقاف مؤقت) or quality (number YELLOW / RED); null = paused after 3 failures in a row.';
comment on column public.marketing_campaigns.audience_filters is
  '141: kind = all_contacts (audience_type manual, recipients inserted at send time) + ordered / last_days / product_id / language.';

-- 3. Recipients ----------------------------------------------------------------
alter table public.marketing_campaign_recipients
  add column if not exists phone_key text generated always as (public.marketing_phone_key(phone)) stored,
  add column if not exists language text check (language is null or language in ('ar', 'fr')),
  add column if not exists sort_at timestamptz,
  add column if not exists next_try_at timestamptz,
  add column if not exists response text check (response is null or response in ('ordered', 'declined')),
  add column if not exists responded_at timestamptz;

create index if not exists marketing_recipients_phone_key_sent_idx
  on public.marketing_campaign_recipients (phone_key, sent_at) where status in ('sent', 'sending');
create index if not exists marketing_recipients_declined_idx
  on public.marketing_campaign_recipients (phone_key) where response = 'declined';
create index if not exists marketing_recipients_claim_idx
  on public.marketing_campaign_recipients (campaign_id, sort_at desc nulls last, created_at) where status = 'pending';

-- 4. Counters / finish ---------------------------------------------------------
-- Errors about one person (not about the campaign or the number).
create or replace function public.marketing_recipient_level_error(p_error text)
returns boolean
language sql
immutable
as $$
  select coalesce(p_error, '') ~ '^\s*(131049|131026|131050|131047|131051|131052|131053|opted_out|fr_unavailable)\y'
$$;

create or replace function public.marketing_campaign_recipients_sync_counters()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if (tg_op = 'UPDATE' and old.status is distinct from new.status) then
    if new.status = 'sent' then
      update public.marketing_campaigns
        set sent_count = sent_count + 1,
            consecutive_failures = 0
        where id = new.campaign_id;
    elsif new.status = 'failed' then
      -- 141: an error about this one person never pauses the campaign.
      if public.marketing_recipient_level_error(new.error_message) then
        update public.marketing_campaigns
          set failed_count = failed_count + 1
          where id = new.campaign_id;
      else
        update public.marketing_campaigns
          set failed_count = failed_count + 1,
              consecutive_failures = consecutive_failures + 1
          where id = new.campaign_id;
      end if;
    elsif new.status = 'skipped' then
      update public.marketing_campaigns set skipped_count = skipped_count + 1 where id = new.campaign_id;
    end if;
  end if;
  if (tg_op = 'UPDATE' and old.response is distinct from new.response) then
    update public.marketing_campaigns c set
      ordered_count = greatest(c.ordered_count
        + case when new.response = 'ordered' then 1 else 0 end
        - case when old.response = 'ordered' then 1 else 0 end, 0),
      declined_count = greatest(c.declined_count
        + case when new.response = 'declined' then 1 else 0 end
        - case when old.response = 'declined' then 1 else 0 end, 0)
    where c.id = new.campaign_id;
  end if;
  return new;
end;
$function$;

create or replace function public.marketing_finish_recipient(p_recipient_id uuid, p_status text, p_error text, p_provider_message_id text, p_wamid text)
returns text
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_campaign uuid;
  v_phone text;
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
  returning r.campaign_id, r.phone_key into v_campaign, v_phone;

  if v_campaign is null then
    return null;
  end if;

  -- 141: WhatsApp says this person stopped marketing messages.
  if p_status = 'failed' and coalesce(p_error, '') ~ '^\s*131050\y' and v_phone is not null then
    update public.wa_conversations
      set marketing_opt_out = true, marketing_opt_out_at = coalesce(marketing_opt_out_at, now()), updated_at = now()
      where wa_id = v_phone and not marketing_opt_out;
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
$function$;

-- 5. Exclusions + claim --------------------------------------------------------
-- Registered team numbers: delivery agents / staff in the treasury, the owner's
-- report number, the bot's test whitelist.
create or replace function public.marketing_team_phones()
returns setof text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select public.marketing_phone_key(p.whatsapp_phone) from public.treasury_parties p where p.whatsapp_phone is not null
  union
  select public.marketing_phone_key(a.owner_report_phone) from public.automation_settings a where a.owner_report_phone is not null
  union
  select public.marketing_phone_key(w) from public.bot_settings b cross join lateral unnest(coalesce(b.whitelist_numbers, '{}'::text[])) w
$$;

create or replace function public.marketing_has_open_order(p_key text, p_product uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.orders o
    where o.deleted_at is null
      and o.status in ('pending', 'confirmed')
      and public.marketing_phone_key(o.phone) = p_key
      and (o.product_id = p_product
           or coalesce(o.upsell_items, '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('product_id', p_product::text)))
  )
$$;

create or replace function public.marketing_declined_product(p_key text, p_product uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.marketing_campaign_recipients r
    join public.marketing_campaigns c on c.id = r.campaign_id
    where r.phone_key = p_key and r.response = 'declined' and c.promo_product_id = p_product
  )
$$;

create or replace function public.marketing_claim_recipients_v2(p_limit integer, p_tier_limit integer)
returns table(
  recipient_id uuid, campaign_id uuid, phone text, customer_name text, language text,
  template_name text, template_language text, template_params jsonb,
  header_image_url text, header_video_url text,
  stop_button_index integer, order_button_index integer, decline_button_index integer,
  promo_product_id uuid, template_text text
)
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
         case when x.language = 'fr' and c.template_language_fr is not null then c.template_text_fr else c.template_text_ar end
  from public.marketing_campaign_recipients x
  join public.marketing_campaigns c on c.id = x.campaign_id
  where x.id = any(v_ids);
end;
$function$;

-- 6. Number status / quality pause --------------------------------------------
create or replace function public.marketing_record_number_status(p_status text, p_quality text, p_limit text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_quality text := upper(nullif(btrim(coalesce(p_quality, '')), ''));
  v_bad boolean;
  v_paused integer := 0;
  v_alert boolean := false;
  v_prev text;
begin
  insert into public.marketing_settings (id) values (true) on conflict (id) do nothing;
  select quality_alerted_rating into v_prev from public.marketing_settings where id for update;
  update public.marketing_settings set
    number_status = nullif(btrim(coalesce(p_status, '')), ''),
    number_quality = v_quality,
    number_messaging_limit = nullif(btrim(coalesce(p_limit, '')), ''),
    number_checked_at = now()
  where id;
  v_bad := v_quality in ('YELLOW', 'RED');
  if v_bad then
    update public.marketing_campaigns
      set status = 'failed', paused_reason = 'quality', paused_at = now()
      where status = 'sending' and channel = 'template';
    get diagnostics v_paused = row_count;
    if v_prev is distinct from v_quality then
      v_alert := true;
      update public.marketing_settings set quality_alerted_rating = v_quality, quality_alerted_at = now() where id;
    end if;
  elsif v_quality = 'GREEN' then
    update public.marketing_settings set quality_alerted_rating = null where id and quality_alerted_rating is not null;
  end if;
  return jsonb_build_object('blocked', v_bad, 'paused', v_paused, 'alert', v_alert, 'quality', v_quality);
end;
$function$;

-- 7. Contacts ------------------------------------------------------------------
-- Everyone who wrote to us at least once and is missing from whatsapp_contacts
-- (mostly the imported history), counted from their inbound messages.
insert into public.whatsapp_contacts (phone, display_name, first_inbound_at, last_inbound_at, inbound_count, created_at, updated_at)
select c.wa_id,
       nullif(btrim(coalesce(c.customer_name, '')), ''),
       min(m.sent_at), max(m.sent_at), count(*)::integer, now(), now()
from public.wa_conversations c
join public.wa_messages m on m.conversation_id = c.id and m.direction = 'in' and m.sent_at is not null
where c.wa_id ~ '^[0-9]{8,15}$'
  and not exists (select 1 from public.whatsapp_contacts w where w.phone = c.wa_id)
group by c.wa_id, c.customer_name
on conflict (phone) do nothing;

-- One row per contact with what the page and the audience need.
create or replace function public.marketing_contacts_base()
returns table(
  phone text, name text, wa_name text, language text,
  first_at timestamptz, last_at timestamptz,
  orders_count integer, last_product_id uuid, last_product_name text,
  asked_product_id uuid, stopped boolean, conversation_id uuid
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with ord as (
    select public.marketing_phone_key(o.phone) as k,
           count(*)::integer as n,
           (array_agg(nullif(btrim(o.customer_name), '') order by o.created_at desc)
              filter (where nullif(btrim(o.customer_name), '') is not null))[1] as last_name,
           (array_agg(o.product_id order by o.created_at desc))[1] as last_product
    from public.orders o
    where o.deleted_at is null and o.phone is not null
    group by 1
  )
  select w.phone,
         coalesce(ord.last_name, nullif(btrim(w.display_name), ''), nullif(btrim(c.customer_name), '')),
         coalesce(nullif(btrim(w.display_name), ''), nullif(btrim(c.customer_name), '')),
         case when c.language = 'fr' then 'fr' else 'ar' end,
         w.first_inbound_at, w.last_inbound_at,
         coalesce(ord.n, 0), ord.last_product, p.name_ar,
         c.product_id,
         (coalesce(c.opted_out, false) or coalesce(c.marketing_opt_out, false)),
         c.id
  from public.whatsapp_contacts w
  left join public.wa_conversations c on c.wa_id = w.phone
  left join ord on ord.k = w.phone
  left join public.products p on p.id = ord.last_product
$$;

-- Filters (jsonb): ordered 'yes'|'no', product_id (asked about or ordered on any
-- line), language 'ar'|'fr', last_days int, promo 'allowed'|'stopped'.
create or replace function public.marketing_contacts_filtered(p_search text, p_filters jsonb)
returns table(
  phone text, name text, wa_name text, language text,
  first_at timestamptz, last_at timestamptz,
  orders_count integer, last_product_id uuid, last_product_name text,
  asked_product_id uuid, stopped boolean, conversation_id uuid
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $function$
declare
  f jsonb := coalesce(p_filters, '{}'::jsonb);
  v_ordered text := nullif(f->>'ordered', '');
  v_lang text := nullif(f->>'language', '');
  v_promo text := nullif(f->>'promo', '');
  v_days integer := case when coalesce(f->>'last_days', '') ~ '^[0-9]{1,4}$' then (f->>'last_days')::integer end;
  v_product uuid := case when coalesce(f->>'product_id', '') ~* '^[0-9a-f-]{36}$' then (f->>'product_id')::uuid end;
  v_search text := nullif(btrim(coalesce(p_search, '')), '');
  v_digits text := nullif(regexp_replace(coalesce(p_search, ''), '\D', '', 'g'), '');
begin
  return query
  select b.*
  from public.marketing_contacts_base() b
  where (v_ordered is null or (v_ordered = 'yes' and b.orders_count > 0) or (v_ordered = 'no' and b.orders_count = 0))
    and (v_lang is null or b.language = v_lang)
    and (v_promo is null or (v_promo = 'stopped' and b.stopped) or (v_promo = 'allowed' and not b.stopped))
    and (v_days is null or b.last_at >= now() - make_interval(days => v_days))
    and (v_product is null or b.asked_product_id = v_product or exists (
          select 1 from public.orders o
          where o.deleted_at is null and public.marketing_phone_key(o.phone) = b.phone
            and (o.product_id = v_product
                 or coalesce(o.upsell_items, '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('product_id', v_product::text)))))
    and (v_search is null
         or b.name ilike '%' || v_search || '%'
         or b.wa_name ilike '%' || v_search || '%'
         or (v_digits is not null and length(v_digits) >= 3 and b.phone like '%' || v_digits || '%'));
end;
$function$;

create or replace function public.whatsapp_contacts_list(p_search text, p_filters jsonb, p_limit integer, p_offset integer)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with f as (select * from public.marketing_contacts_filtered(p_search, p_filters)),
  page as (
    select * from f
    order by f.last_at desc nulls last, f.phone
    limit greatest(least(coalesce(p_limit, 50), 5000), 1)
    offset greatest(coalesce(p_offset, 0), 0)
  )
  select jsonb_build_object(
    'total', (select count(*) from f),
    'rows', coalesce((select jsonb_agg(to_jsonb(page) order by page.last_at desc nulls last, page.phone) from page), '[]'::jsonb)
  )
$$;

create or replace function public.whatsapp_contacts_summary()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'total', count(*),
    'today', count(*) filter (where first_inbound_at >= date_trunc('day', now() at time zone 'Africa/Nouakchott') at time zone 'Africa/Nouakchott'),
    'month', count(*) filter (where first_inbound_at >= date_trunc('month', now() at time zone 'Africa/Nouakchott') at time zone 'Africa/Nouakchott')
  )
  from public.whatsapp_contacts
$$;

-- The all_contacts audience: counts, and with p_campaign the INSERT … SELECT of
-- its recipients (newest contact first). p_fr_ok = the French variant can be sent.
create or replace function public.marketing_contacts_audience(p_filters jsonb, p_promo_product uuid, p_fr_ok boolean, p_campaign uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_team text[];
  v_result jsonb;
  v_inserted integer := 0;
  v_skipped integer := 0;
  f jsonb := coalesce(p_filters, '{}'::jsonb) - 'promo' - 'kind';
begin
  select coalesce(array_agg(t), '{}') into v_team from public.marketing_team_phones() t where t is not null;

  if p_campaign is null then
    with a as (
      select b.phone, b.language,
             case
               when b.stopped then 'opted_out'
               when b.phone = any(v_team) then 'team_number'
               when p_promo_product is not null and public.marketing_declined_product(b.phone, p_promo_product) then 'declined_product'
               when p_promo_product is not null and public.marketing_has_open_order(b.phone, p_promo_product) then 'open_order'
               when p_promo_product is not null and b.language = 'fr' and not coalesce(p_fr_ok, false) then 'fr_unavailable'
             end as reason
      from public.marketing_contacts_filtered(null, f) b
    )
    select jsonb_build_object(
      'matched', count(*),
      'eligible', count(*) filter (where reason is null),
      'opted_out', count(*) filter (where reason = 'opted_out'),
      'team_number', count(*) filter (where reason = 'team_number'),
      'declined_product', count(*) filter (where reason = 'declined_product'),
      'open_order', count(*) filter (where reason = 'open_order'),
      'fr_unavailable', count(*) filter (where reason = 'fr_unavailable'),
      'eligible_fr', count(*) filter (where reason is null and language = 'fr')
    ) into v_result
    from a;
    return v_result;
  end if;

  -- Insert inside the database, newest contact first. A French speaker with no
  -- approved French version is kept as skipped, with the reason.
  with a as (
    select b.phone, b.name, b.language, b.last_at,
           case
             when b.stopped then 'opted_out'
             when b.phone = any(v_team) then 'team_number'
             when p_promo_product is not null and public.marketing_declined_product(b.phone, p_promo_product) then 'declined_product'
             when p_promo_product is not null and public.marketing_has_open_order(b.phone, p_promo_product) then 'open_order'
             when p_promo_product is not null and b.language = 'fr' and not coalesce(p_fr_ok, false) then 'fr_unavailable'
           end as reason
    from public.marketing_contacts_filtered(null, f) b
  ), ins as (
    insert into public.marketing_campaign_recipients (campaign_id, phone, customer_name, status, language, sort_at, error_message)
    select p_campaign, a.phone, a.name,
           case when a.reason is null then 'pending' else 'skipped' end,
           a.language, a.last_at, a.reason
    from a
    where a.reason is null or a.reason = 'fr_unavailable'
    order by a.last_at desc nulls last
    on conflict (campaign_id, phone) do nothing
    returning status
  )
  select count(*) filter (where status = 'pending'), count(*) filter (where status = 'skipped')
    into v_inserted, v_skipped
  from ins;
  if v_skipped > 0 then
    update public.marketing_campaigns set skipped_count = skipped_count + v_skipped where id = p_campaign;
  end if;
  return jsonb_build_object('inserted', v_inserted, 'inserted_skipped', v_skipped);
end;
$function$;

-- 8. Promo buttons -------------------------------------------------------------
-- p_answer 'ordered' | 'declined'. The tap must come from the recipient's own
-- number; the same answer twice changes nothing (changed = false).
create or replace function public.marketing_promo_respond(p_recipient uuid, p_wa_id text, p_answer text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  r record;
  v_key text := public.marketing_phone_key(p_wa_id);
  v_conv record;
  v_available boolean;
  v_product jsonb;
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

  if r.response is not distinct from p_answer then
    return jsonb_build_object('ok', true, 'changed', false, 'answer', p_answer, 'previous', r.response,
      'campaign_id', r.campaign_id, 'product_id', r.promo_product_id, 'available', v_available,
      'conversation_id', v_conv.id, 'mode', v_conv.mode, 'human_until', v_conv.human_until, 'language', v_conv.language);
  end if;

  update public.marketing_campaign_recipients set response = p_answer, responded_at = now() where id = r.id;
  if p_answer = 'ordered' and v_conv.id is not null then
    update public.wa_conversations set product_id = r.promo_product_id, updated_at = now() where id = v_conv.id;
  end if;

  return jsonb_build_object('ok', true, 'changed', true, 'answer', p_answer, 'previous', r.response,
    'campaign_id', r.campaign_id, 'product_id', r.promo_product_id, 'available', v_available,
    'product_name_ar', coalesce(v_product->>'name_ar', r.promo_name_ar),
    'product_name_fr', coalesce(public.product_name_fr(r.promo_product_id), r.promo_name_fr),
    'conversation_id', v_conv.id, 'mode', v_conv.mode, 'human_until', v_conv.human_until, 'language', v_conv.language,
    'customer_name', v_conv.customer_name);
end;
$function$;

-- Grants: service role only ----------------------------------------------------
do $grants$
declare
  fn text;
begin
  foreach fn in array array[
    'public.marketing_team_phones()',
    'public.marketing_has_open_order(text, uuid)',
    'public.marketing_declined_product(text, uuid)',
    'public.marketing_claim_recipients_v2(integer, integer)',
    'public.marketing_record_number_status(text, text, text)',
    'public.marketing_contacts_base()',
    'public.marketing_contacts_filtered(text, jsonb)',
    'public.whatsapp_contacts_list(text, jsonb, integer, integer)',
    'public.whatsapp_contacts_summary()',
    'public.marketing_contacts_audience(jsonb, uuid, boolean, uuid)',
    'public.marketing_promo_respond(uuid, text, text)',
    'public.marketing_campaign_recipients_sync_counters()',
    'public.marketing_finish_recipient(uuid, text, text, text, text)'
  ] loop
    execute format('revoke execute on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end
$grants$;
-- Used in a generated column and an index: immutable, harmless, executable by everyone.
grant execute on function public.marketing_phone_key(text) to public;
grant execute on function public.marketing_recipient_level_error(text) to public;
