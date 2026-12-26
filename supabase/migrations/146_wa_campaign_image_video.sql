-- 146: the campaign video fix and the image template with a «شاهد الفيديو» button
-- (owner 2026-12-26).
--
--   * marketing_campaigns.followup_video_url: the video the bot sends when the
--     customer taps «شاهد الفيديو» under the image template; video_button_index:
--     where that button sits in the template (like order / decline / stop);
--     video_views_count / video_viewers_count: shown on the campaign.
--   * marketing_campaign_video_views: one row per tap event (event_key unique),
--     so the same webhook event never sends the video twice.
--   * marketing_promo_video_view(recipient, wa_id, event): records a tap, same
--     number only; it is neither an order nor a decline (response untouched).
--   * marketing_claim_recipients_v3: v2 + video_button_index. v2 is kept as is
--     (the sender moves to v3 in the same deploy; old code still works on v2).
--
-- Purely additive: new columns, a new table and new functions; nothing is
-- replaced or dropped.

alter table public.marketing_campaigns
  add column if not exists followup_video_url text,
  add column if not exists video_button_index integer,
  add column if not exists video_views_count integer not null default 0,
  add column if not exists video_viewers_count integer not null default 0;

comment on column public.marketing_campaigns.followup_video_url is
  '146: video sent by the bot (normal message, with «اطلب الآن») when «شاهد الفيديو» is tapped under the image template.';
comment on column public.marketing_campaigns.video_button_index is
  '146: index of the «شاهد الفيديو» quick reply in the template (payload za:promo:<recipient>:video).';

alter table public.marketing_campaign_recipients
  add column if not exists video_views integer not null default 0,
  add column if not exists video_viewed_at timestamptz;

create table if not exists public.marketing_campaign_video_views (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.marketing_campaigns(id) on delete cascade,
  recipient_id uuid not null references public.marketing_campaign_recipients(id) on delete cascade,
  event_key text not null unique,
  created_at timestamptz not null default now()
);
create index if not exists marketing_campaign_video_views_campaign_idx on public.marketing_campaign_video_views (campaign_id);
alter table public.marketing_campaign_video_views enable row level security;
revoke all on table public.marketing_campaign_video_views from public, anon, authenticated;
grant all on table public.marketing_campaign_video_views to service_role;

create or replace function public.marketing_promo_video_view(p_recipient uuid, p_wa_id text, p_event text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  r record;
  v_key text := public.marketing_phone_key(p_wa_id);
  v_conv record;
  v_event text := nullif(btrim(coalesce(p_event, '')), '');
  v_first_view boolean;
  v_inserted integer;
begin
  select x.id, x.phone_key, x.campaign_id, x.video_views, x.language as recipient_language,
         c.promo_product_id, c.followup_video_url
    into r
  from public.marketing_campaign_recipients x
  join public.marketing_campaigns c on c.id = x.campaign_id
  where x.id = p_recipient
  for update of x;
  if not found or r.followup_video_url is null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if v_key is null or r.phone_key is distinct from v_key then
    return jsonb_build_object('ok', false, 'reason', 'not_owner');
  end if;

  select c.id, c.mode, c.human_until, c.language into v_conv
  from public.wa_conversations c where c.wa_id = v_key;

  -- The same event twice (webhook retry): no second video. Without an event id,
  -- taps of the same recipient in the same minute count once.
  v_event := coalesce(v_event, 'rcp:' || r.id::text || ':' || floor(extract(epoch from now()) / 60)::bigint::text);
  insert into public.marketing_campaign_video_views (campaign_id, recipient_id, event_key)
  values (r.campaign_id, r.id, left(v_event, 200))
  on conflict (event_key) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    return jsonb_build_object('ok', true, 'first', false, 'campaign_id', r.campaign_id);
  end if;

  v_first_view := coalesce(r.video_views, 0) = 0;
  update public.marketing_campaign_recipients
    set video_views = coalesce(video_views, 0) + 1, video_viewed_at = now()
    where id = r.id;
  update public.marketing_campaigns
    set video_views_count = video_views_count + 1,
        video_viewers_count = video_viewers_count + case when v_first_view then 1 else 0 end
    where id = r.campaign_id;

  return jsonb_build_object('ok', true, 'first', true,
    'campaign_id', r.campaign_id, 'product_id', r.promo_product_id,
    'video_url', r.followup_video_url,
    'language', coalesce(r.recipient_language, v_conv.language),
    'conversation_id', v_conv.id, 'mode', v_conv.mode, 'human_until', v_conv.human_until);
end;
$function$;

revoke all on function public.marketing_promo_video_view(uuid, text, text) from public, anon, authenticated;
grant execute on function public.marketing_promo_video_view(uuid, text, text) to service_role;

create or replace function public.marketing_claim_recipients_v3(p_limit integer, p_tier_limit integer)
returns table(
  recipient_id uuid, campaign_id uuid, phone text, customer_name text, language text,
  template_name text, template_language text, template_params jsonb,
  header_image_url text, header_video_url text,
  stop_button_index integer, order_button_index integer, decline_button_index integer,
  promo_product_id uuid, template_text text,
  video_button_index integer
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
         case when x.language = 'fr' and c.template_language_fr is not null then c.template_text_fr else c.template_text_ar end,
         c.video_button_index
  from public.marketing_campaign_recipients x
  join public.marketing_campaigns c on c.id = x.campaign_id
  where x.id = any(v_ids);
end;
$function$;

revoke all on function public.marketing_claim_recipients_v3(integer, integer) from public, anon, authenticated;
grant execute on function public.marketing_claim_recipients_v3(integer, integer) to service_role;
