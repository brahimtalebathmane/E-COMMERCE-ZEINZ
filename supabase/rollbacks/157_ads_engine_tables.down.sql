drop view if exists public.ad_insights_latest;
drop table if exists public.engine_objections, public.seasonal_calendar, public.engine_settings,
  public.engine_recommendations, public.engine_episodes, public.engine_health_checks, public.engine_runs,
  public.ad_fx_purchases, public.ad_insights_period, public.ad_insights_daily, public.meta_adset_edits,
  public.meta_adset_snapshots, public.meta_ads;
