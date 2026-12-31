import "server-only";
import { createServiceClient } from "@/lib/supabase/service";

export type HealthRow = { check_key: string; scope: string; product_id: string | null; status: string; value: number | null; detail: Record<string, unknown> | null };
export type RecRow = {
  id: number;
  rec_date: string;
  product_id: string | null;
  ad_id: string | null;
  adset_id: string | null;
  scope: string;
  stage: string;
  rule: string;
  rule_family: string;
  action: string;
  reason: Record<string, unknown>;
  confidence: number | null;
  impact_mru_day: number | null;
  would_change: string | null;
  review_date: string | null;
  text_ar: string | null;
  text_source: string | null;
  status: string;
  status_transition: { from: string; to: string } | null;
  holdout: boolean;
  forecast_prob: number | null;
  outcome_3d: Record<string, unknown> | null;
  outcome_7d: Record<string, unknown> | null;
  outcome_14d: Record<string, unknown> | null;
  outcome_hit: boolean | null;
  run_kind: string;
};

export const REC_COLUMNS =
  "id, rec_date, product_id, ad_id, adset_id, scope, stage, rule, rule_family, action, reason, confidence, impact_mru_day, would_change, review_date, text_ar, text_source, status, status_transition, holdout, forecast_prob, outcome_3d, outcome_7d, outcome_14d, outcome_hit, run_kind";

export async function loadEngineOverview() {
  const db = createServiceClient();
  const [runRes, hbRes, settingsRes, fxRes] = await Promise.all([
    db.from("engine_runs").select("id, kind, run_date, status, token_kind, account_tz, started_at, finished_at, error, stats").eq("kind", "daily").order("id", { ascending: false }).limit(1).maybeSingle(),
    db.from("system_heartbeats").select("last_ok_at, last_error_at, last_error").eq("job", "ads-engine").maybeSingle(),
    db.from("engine_settings").select("key, value"),
    db.from("ad_fx_purchases").select("id, purchased_on, usd_amount, mru_paid, note").order("purchased_on", { ascending: false }).limit(10),
  ]);
  const settings = new Map((settingsRes.data ?? []).map((r) => [String(r.key), r.value as Record<string, unknown>]));
  const run = runRes.data;
  const { data: lastDone } = await db.from("engine_runs").select("id, run_date, stats").eq("kind", "daily").eq("status", "done").order("id", { ascending: false }).limit(1).maybeSingle();
  const health = lastDone
    ? (((await db.from("engine_health_checks").select("check_key, scope, product_id, status, value, detail").eq("run_id", lastDone.id)).data ?? []) as HealthRow[])
    : [];
  const recs = lastDone
    ? (((await db.from("engine_recommendations").select(REC_COLUMNS).eq("run_kind", "live").eq("rec_date", lastDone.run_date).in("status", ["open", "info", "approved", "rejected"]).order("impact_mru_day", { ascending: false }).limit(300)).data ?? []) as RecRow[])
    : [];
  const { data: prods } = await db.from("products").select("id, name_ar, name_fr, test_status");
  const productNames: Record<string, string> = {};
  for (const p of prods ?? []) productNames[String(p.id)] = String(p.name_ar || p.name_fr || "منتج");
  return {
    run,
    lastDone,
    heartbeat: hbRes.data,
    health,
    recs,
    productNames,
    settings: Object.fromEntries(settings),
    fx: fxRes.data ?? [],
  };
}
