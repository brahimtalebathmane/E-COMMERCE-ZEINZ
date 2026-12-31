import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadEngineData } from "./data";
import { runEngine, type RecDraft } from "./engine";
import { accountTz, addDays, loadEngineConfig, saveSetting, type EngineConfig } from "./settings";
import { hashSeed } from "./stats";
import { metaTokenKind } from "./meta-read";
import { evaluateOutcomesPublic } from "./outcomes";

/** Rules that are never withheld by the holdout (brief 2.9). */
const NEVER_WITHHELD = new Set(["stop_loss", "health_red", "health_red_product", "product_stop"]);

type EpisodeRow = { id: number; entity_type: string; entity_id: string; rule_family: string; holdout: boolean; first_date: string; last_fired_date: string };

export type AnalyzeResult = { runId: number; recs: number; health: Record<string, string>; stats: Record<string, unknown> };

export async function analyze(
  db: SupabaseClient,
  cfgIn: EngineConfig | null,
  params: { asOf: string; runKind: "live" | "backtest"; runId?: number | null },
): Promise<AnalyzeResult> {
  const cfg = cfgIn ?? (await loadEngineConfig(db));
  const tz = accountTz(cfg);
  const t = cfg.thresholds;
  let runId = params.runId ?? null;
  if (!runId) {
    const { data, error } = await db
      .from("engine_runs")
      .insert({ kind: params.runKind === "live" ? "daily" : "backtest", run_date: params.asOf, token_kind: metaTokenKind(), account_tz: tz, status: "running" })
      .select("id")
      .single();
    if (error) throw new Error(`engine_runs: ${error.message}`);
    runId = Number(data.id);
  }

  const data = await loadEngineData(db, { asOf: params.asOf, days: 90, tz });
  const out = runEngine(data, t, { runKind: params.runKind });

  // Live runs keep the derived product mapping and concepts on meta_ads.
  if (params.runKind === "live") {
    const updates = [];
    for (const [ad, meta] of data.ads) {
      const map = out.adProducts.get(ad);
      const concept = out.concepts.get(ad) ?? null;
      const pid = map?.productId ?? meta.product_id;
      const src = map?.source ?? meta.product_source;
      if (pid !== meta.product_id || src !== meta.product_source || concept !== meta.concept_key) {
        updates.push({ ad_id: ad, product_id: pid, product_source: src, concept_key: concept });
      }
    }
    for (let i = 0; i < updates.length; i += 200) {
      for (const u of updates.slice(i, i + 200)) {
        await db.from("meta_ads").update({ product_id: u.product_id, product_source: u.product_source, concept_key: u.concept_key }).eq("ad_id", u.ad_id);
      }
    }
  }

  // Health checks.
  if (out.health.length) {
    await db.from("engine_health_checks").insert(
      out.health.map((h) => ({ run_id: runId, check_key: h.key, scope: h.scope, product_id: h.productId ?? null, status: h.status, value: h.value, detail: h.detail })),
    );
  }

  // Episodes, holdout and the log.
  const { data: openEp } = await db
    .from("engine_episodes")
    .select("id, entity_type, entity_id, rule_family, holdout, first_date, last_fired_date")
    .eq("run_kind", params.runKind)
    .is("closed_on", null);
  const episodes = new Map<string, EpisodeRow>(((openEp ?? []) as EpisodeRow[]).map((e) => [`${e.entity_type}|${e.entity_id}|${e.rule_family}`, e]));
  const fired = new Set<number>();
  const rows = [];
  // Episodes whose earlier recommendation was already decided: new days are information only.
  const decided = new Set<number>();
  if (episodes.size) {
    const ids = [...episodes.values()].map((e) => e.id);
    for (let i = 0; i < ids.length; i += 300) {
      const { data: d } = await db.from("engine_recommendations").select("episode_id").in("episode_id", ids.slice(i, i + 300)).in("status", ["approved", "rejected"]);
      for (const r of d ?? []) decided.add(Number(r.episode_id));
    }
  }
  for (const rec of out.recs) {
    let ep: EpisodeRow | undefined;
    if (rec.status === "open") {
      const key = `${rec.entityType}|${rec.entityId}|${rec.family}`;
      ep = episodes.get(key);
      if (!ep) {
        const eligible = !NEVER_WITHHELD.has(rec.rule);
        const holdout = params.runKind === "live" && cfg.switches.holdout && eligible && hashSeed(`${key}|${params.asOf}`) % 1000 < t.holdout_share * 1000;
        const { data: e, error } = await db
          .from("engine_episodes")
          .insert({ entity_type: rec.entityType, entity_id: rec.entityId, rule_family: rec.family, product_id: rec.productId, run_kind: params.runKind, first_date: params.asOf, last_fired_date: params.asOf, holdout_eligible: eligible, holdout })
          .select("id, entity_type, entity_id, rule_family, holdout, first_date, last_fired_date")
          .single();
        if (error) throw new Error(`engine_episodes: ${error.message}`);
        ep = e as EpisodeRow;
        episodes.set(key, ep);
      }
      fired.add(ep.id);
    }
    rows.push(toRow(rec, { runId, runKind: params.runKind, asOf: params.asOf, episode: ep ?? null, decided: ep ? decided.has(ep.id) : false, data }));
  }
  if (fired.size) {
    const ids = [...fired];
    for (let i = 0; i < ids.length; i += 300) await db.from("engine_episodes").update({ last_fired_date: params.asOf }).in("id", ids.slice(i, i + 300));
  }
  // An episode closes when its rule has not fired for 3 days.
  await db.from("engine_episodes").update({ closed_on: params.asOf }).eq("run_kind", params.runKind).is("closed_on", null).lt("last_fired_date", addDays(params.asOf, -3));

  if (params.runKind === "live") {
    // Yesterday's open recommendations of an episode that fired again are replaced by today's.
    const ids = [...fired];
    for (let i = 0; i < ids.length; i += 300)
      await db.from("engine_recommendations").update({ status: "superseded" }).eq("run_kind", "live").eq("status", "open").lt("rec_date", params.asOf).in("episode_id", ids.slice(i, i + 300));
    await db.from("engine_recommendations").update({ status: "superseded" }).eq("run_kind", "live").in("status", ["open", "info"]).lt("rec_date", params.asOf).is("episode_id", null);
  }
  if (params.runKind === "live") {
    // A second analysis of the same day replaces that day's earlier open recommendations.
    await db.from("engine_recommendations").update({ status: "superseded" }).eq("run_kind", "live").eq("rec_date", params.asOf).in("status", ["open", "info", "withheld"]).neq("run_id", runId);
  }
  for (let i = 0; i < rows.length; i += 200) {
    const { error } = await db.from("engine_recommendations").insert(rows.slice(i, i + 200));
    if (error) throw new Error(`engine_recommendations: ${error.message}`);
  }

  // Outcomes at 3, 7 and 14 days (live runs: live and backtest recommendations alike).
  let outcomes = 0;
  if (params.runKind === "live") outcomes = await evaluateOutcomesPublic(db, out.measure, params.asOf, data.since, "live");

  const health: Record<string, string> = {};
  for (const h of out.health) health[h.productId ? `${h.key}:${h.productId}` : h.key] = h.status;
  const stats = { ...out.stats, outcomes_updated: outcomes, health, products: out.productSummaries, priors: out.priors };
  await db
    .from("engine_runs")
    .update({ status: "done", finished_at: new Date().toISOString(), stats, token_kind: metaTokenKind(), account_tz: tz })
    .eq("id", runId);

  if (params.runKind === "live") {
    // Initial priors and baselines (go-live): stored once, kept for the record.
    if (!cfg.priors) await saveSetting(db, "priors", { ...out.priors, saved_at: new Date().toISOString(), note: "go-live priors and baselines (last 60 days)" });
    await saveSetting(db, "latest_products", { as_of: params.asOf, run_id: runId, products: out.productSummaries });
  }
  return { runId, recs: rows.length, health, stats: out.stats };
}

function toRow(
  rec: RecDraft,
  x: { runId: number; runKind: string; asOf: string; episode: EpisodeRow | null; decided: boolean; data: { insights: { asOf: string }[] } },
) {
  const insightsAsOf = x.data.insights.reduce<string | null>((m, i) => (!m || i.asOf > m ? i.asOf : m), null);
  let status: string = rec.status;
  if (x.episode?.holdout) status = "withheld";
  else if (x.decided && status === "open") status = "info";
  return {
    run_id: x.runId,
    run_kind: x.runKind,
    rec_date: x.asOf,
    episode_id: x.episode?.id ?? null,
    product_id: rec.productId,
    ad_id: rec.adId,
    adset_id: rec.adsetId,
    campaign_id: rec.campaignId,
    scope: rec.scope,
    stage: rec.stage,
    rule: rec.rule,
    rule_family: rec.family,
    action: rec.action,
    reason: rec.reason,
    input_snapshot: { ...rec.reason, insights_as_of: insightsAsOf, data_label: x.runKind === "backtest" ? "Meta settled numbers (backtest)" : "live" },
    insights_as_of: insightsAsOf,
    confidence: rec.confidence != null ? Math.round(rec.confidence * 1000) / 1000 : null,
    forecast_prob: rec.forecastProb != null ? Math.round(rec.forecastProb * 1000) / 1000 : null,
    impact_mru_day: rec.impact,
    would_change: rec.wouldChange,
    review_date: addDays(x.asOf, rec.reviewDays),
    text_ar: rec.text,
    text_source: "template",
    holdout: x.episode?.holdout ?? false,
    status,
    status_transition: rec.transition,
  };
}

