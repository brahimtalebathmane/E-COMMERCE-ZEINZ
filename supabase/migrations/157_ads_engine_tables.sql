-- 157: Meta Ads analysis & recommendation engine — storage (brief 2026-12-31).
-- Read-only mirror of the ad account (ads, ad set snapshots and edits,
-- versioned Insights), the engine's runs, health checks, recommendations,
-- episodes, settings and a seasonal calendar. Every table: RLS on, written by
-- the service role only, readable by panel users with view_analytics.
-- The engine never writes to Meta. Additive only.
-- Rollback: rollbacks/157_ads_engine_tables.down.sql

create table if not exists public.meta_ads (
  ad_id text primary key,
  adset_id text,
  campaign_id text,
  name text,
  status text,
  effective_status text,
  format text check (format in ('video', 'image', 'other')),
  creative_id text,
  image_hash text,
  video_id text,
  thumbnail_url text,
  thumb_phash text,
  concept_key text,
  product_id uuid references public.products(id) on delete set null,
  product_source text,
  created_time timestamptz,
  updated_time timestamptz,
  synced_at timestamptz not null default now()
);
create index if not exists meta_ads_product_idx on public.meta_ads (product_id);
create index if not exists meta_ads_adset_idx on public.meta_ads (adset_id);

create table if not exists public.meta_adset_snapshots (
  adset_id text not null,
  snapshot_date date not null,
  campaign_id text,
  name text,
  status text,
  effective_status text,
  created_time timestamptz,
  updated_time timestamptz,
  budget_source text check (budget_source in ('adset', 'campaign', 'none')),
  daily_budget_usd numeric,
  lifetime_budget_usd numeric,
  optimization_goal text,
  campaign_objective text,
  bid_strategy text,
  has_cap boolean not null default false,
  bid_amount_usd numeric,
  targeting_hash text,
  learning_stage_info jsonb,
  raw jsonb,
  synced_at timestamptz not null default now(),
  primary key (adset_id, snapshot_date)
);

create table if not exists public.meta_adset_edits (
  id bigserial primary key,
  adset_id text not null,
  campaign_id text,
  edited_at timestamptz not null,
  edit_kind text not null check (edit_kind in ('created', 'budget', 'targeting', 'optimization', 'bid', 'creative', 'status', 'other')),
  significant boolean not null default false,
  source text not null check (source in ('activity_log', 'snapshot_diff')),
  detail jsonb,
  created_at timestamptz not null default now(),
  unique (adset_id, edited_at, edit_kind, source)
);
create index if not exists meta_adset_edits_adset_idx on public.meta_adset_edits (adset_id, edited_at desc);

-- One row per ad, day and pull. A pull whose numbers equal the latest stored
-- version of that day adds nothing (the run still records the pull); a pull
-- that differs is a new version. Never updated, never overwritten.
create table if not exists public.ad_insights_daily (
  id bigserial primary key,
  ad_id text not null,
  adset_id text,
  campaign_id text,
  date date not null,
  as_of timestamptz not null,
  account_currency text,
  spend_usd numeric not null default 0,
  spend_mru numeric not null default 0,
  fx_mru_per_usd numeric,
  fx_fixed boolean not null default true,
  impressions bigint not null default 0,
  reach bigint,
  frequency numeric,
  video_3s_views bigint,
  thruplays bigint,
  meta_conversations bigint,
  raw jsonb,
  unique (ad_id, date, as_of)
);
create index if not exists ad_insights_daily_date_idx on public.ad_insights_daily (date, ad_id, as_of desc);

-- Latest version of each ad-day (what the engine reads by default).
create or replace view public.ad_insights_latest
with (security_invoker = true) as
select distinct on (ad_id, date) *
from public.ad_insights_daily
order by ad_id, date, as_of desc;

create table if not exists public.ad_insights_period (
  id bigserial primary key,
  ad_id text not null,
  since date not null,
  until date not null,
  as_of timestamptz not null,
  reach bigint,
  impressions bigint,
  frequency numeric,
  spend_usd numeric,
  unique (ad_id, since, until, as_of)
);

create table if not exists public.ad_fx_purchases (
  id bigserial primary key,
  purchased_on date not null,
  usd_amount numeric not null check (usd_amount > 0),
  mru_paid numeric not null check (mru_paid > 0),
  note text,
  created_by uuid,
  created_at timestamptz not null default now()
);
create index if not exists ad_fx_purchases_date_idx on public.ad_fx_purchases (purchased_on);

create table if not exists public.engine_runs (
  id bigserial primary key,
  kind text not null check (kind in ('daily', 'backtest', 'sync', 'manual')),
  run_date date not null,
  as_of timestamptz not null default now(),
  status text not null default 'running' check (status in ('running', 'done', 'failed', 'partial')),
  token_kind text,
  account_tz text,
  stats jsonb not null default '{}'::jsonb,
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists engine_runs_kind_date_idx on public.engine_runs (kind, run_date desc);

create table if not exists public.engine_health_checks (
  id bigserial primary key,
  run_id bigint not null references public.engine_runs(id) on delete cascade,
  check_key text not null,
  scope text not null check (scope in ('account', 'product')),
  product_id uuid,
  status text not null check (status in ('green', 'yellow', 'red', 'unknown')),
  value numeric,
  detail jsonb,
  created_at timestamptz not null default now()
);
create index if not exists engine_health_checks_run_idx on public.engine_health_checks (run_id);

create table if not exists public.engine_episodes (
  id bigserial primary key,
  entity_type text not null check (entity_type in ('ad', 'adset', 'product', 'account')),
  entity_id text not null,
  rule_family text not null,
  product_id uuid,
  run_kind text not null default 'live' check (run_kind in ('live', 'backtest')),
  first_date date not null,
  last_fired_date date not null,
  closed_on date,
  holdout_eligible boolean not null default true,
  holdout boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index if not exists engine_episodes_open_uidx
  on public.engine_episodes (run_kind, entity_type, entity_id, rule_family) where closed_on is null;

create table if not exists public.engine_recommendations (
  id bigserial primary key,
  run_id bigint references public.engine_runs(id) on delete set null,
  run_kind text not null default 'live' check (run_kind in ('live', 'backtest')),
  rec_date date not null,
  episode_id bigint references public.engine_episodes(id) on delete set null,
  product_id uuid,
  ad_id text,
  adset_id text,
  campaign_id text,
  scope text not null check (scope in ('ad', 'adset', 'product', 'account')),
  stage text not null,
  rule text not null,
  rule_family text not null,
  action text not null,
  reason jsonb not null default '{}'::jsonb,
  input_snapshot jsonb not null default '{}'::jsonb,
  insights_as_of timestamptz,
  confidence numeric,
  forecast_prob numeric,
  impact_mru_day numeric,
  would_change text,
  review_date date,
  text_ar text,
  text_source text check (text_source in ('claude', 'template')),
  holdout boolean not null default false,
  status text not null default 'open' check (status in ('open', 'approved', 'rejected', 'superseded', 'withheld', 'info')),
  status_transition jsonb,
  decided_at timestamptz,
  decided_by uuid,
  decision_note text,
  applied_at timestamptz,
  outcome_3d jsonb,
  outcome_7d jsonb,
  outcome_14d jsonb,
  outcome_hit boolean,
  created_at timestamptz not null default now()
);
create index if not exists engine_recommendations_date_idx on public.engine_recommendations (run_kind, rec_date desc);
create index if not exists engine_recommendations_product_idx on public.engine_recommendations (product_id, rec_date desc);
create index if not exists engine_recommendations_review_idx on public.engine_recommendations (review_date) where outcome_14d is null;

create table if not exists public.engine_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

create table if not exists public.seasonal_calendar (
  id bigserial primary key,
  starts_on date not null,
  ends_on date not null,
  name_ar text not null,
  country_iso text not null default 'MR',
  effect text not null check (effect in ('high', 'low')),
  note text,
  check (ends_on >= starts_on)
);

create table if not exists public.engine_objections (
  id bigserial primary key,
  product_id uuid not null,
  period_start date not null,
  period_end date not null,
  sample_size integer not null default 0,
  counts jsonb not null default '{}'::jsonb,
  main_objection text,
  source text not null check (source in ('claude', 'cancel_reason')),
  created_at timestamptz not null default now()
);
create index if not exists engine_objections_product_idx on public.engine_objections (product_id, created_at desc);

-- RLS: service role writes (bypasses RLS); panel users with analytics read.
do $$
declare t text;
begin
  foreach t in array array['meta_ads','meta_adset_snapshots','meta_adset_edits','ad_insights_daily','ad_insights_period',
                           'ad_fx_purchases','engine_runs','engine_health_checks','engine_episodes','engine_recommendations',
                           'engine_settings','seasonal_calendar','engine_objections']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from anon', t);
    execute format('revoke insert, update, delete, truncate on table public.%I from authenticated', t);
    execute format('grant select on table public.%I to authenticated', t);
    execute format('drop policy if exists %I on public.%I', t || '_analytics_read', t);
    execute format('create policy %I on public.%I for select to authenticated using (public.has_panel_permission(''view_analytics''))', t || '_analytics_read', t);
  end loop;
end $$;
revoke all on public.ad_insights_latest from anon;
grant select on public.ad_insights_latest to authenticated;

-- Defaults. Analysis switches stay off until go-live turns them on; nothing
-- that would act on Meta exists.
insert into public.engine_settings (key, value) values
  ('switches', '{"sync": false, "analysis": false, "holdout": false, "digest": false, "phrasing": true, "objections": true}'::jsonb),
  ('schedule', '{"cycle_hour": 5, "digest_hour": 8}'::jsonb),
  ('thresholds', '{"verdict_loss_mru": 40, "verdict_loss_share": 0.10, "freeze_days": 5, "budget_change_significant": 0.20,
                   "stop_loss_cpa_multiple": 3, "fair_test_concepts": 3, "fair_test_impressions": 3000, "fair_test_cpa_multiple": 2,
                   "stop_prob": 0.10, "scale_prob": 0.90, "scale_step": 0.20, "fatigue_prob": 0.90, "fatigue_ratio": 0.75,
                   "prior_cap_product": 100, "prior_cap_fatigue": 20, "half_life_fatigue": 7, "half_life_product": 21,
                   "draws": 10000, "holdout_share": 0.10, "cpm_multiple": 1.5, "underdelivery_share": 0.80,
                   "mapping_red_share": 0.05, "temporal_red_share": 0.02, "attribution_window_days": 7}'::jsonb)
on conflict (key) do nothing;

-- Seasons the engine marks in its snapshots (dates of the Islamic holidays are approximate).
insert into public.seasonal_calendar (starts_on, ends_on, name_ar, country_iso, effect, note) values
  ('2026-11-26', '2026-11-29', 'عيد الاستقلال الوطني', 'MR', 'high', 'Nov 28'),
  ('2027-02-08', '2027-03-09', 'رمضان', 'MR', 'low', 'approximate'),
  ('2027-03-01', '2027-03-11', 'تحضيرات عيد الفطر', 'MR', 'high', 'approximate'),
  ('2027-05-08', '2027-05-18', 'تحضيرات عيد الأضحى', 'MR', 'high', 'approximate'),
  ('2027-09-20', '2027-10-10', 'الدخول المدرسي', 'MR', 'high', null)
on conflict do nothing;
