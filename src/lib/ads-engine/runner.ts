import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { notifyAdminsPush } from "@/lib/onesignal/post-order-notify";
import { getPublicSiteUrl } from "@/lib/site-url";
import { analyze } from "./analyze";
import { metaReadConfig, metaTokenKind } from "./meta-read";
import { phraseRun } from "./phrase";
import { classifyObjections } from "./objections";
import { accountTz, addDays, loadEngineConfig, localNow, patchState, type EngineConfig } from "./settings";
import { runSyncStep, type NextJob } from "./sync";
import { loadEngineData } from "./data";
import { runEngine } from "./engine";
import { evaluateOutcomesPublic } from "./outcomes";

/**
 * The engine's scheduler and worker, called every 2 minutes by
 * netlify/functions/ads-engine-tick-scheduled.mjs through /api/cron/ads-engine.
 *
 * - Daily cycle at schedule.cycle_hour (account time): one engine_runs row and
 *   small 'ads_engine' jobs in the queue (134): account, ads, ad sets, activity
 *   log, Insights in 7-day ranges, multi-day reach; then 'analyze' once the
 *   sync jobs of the cycle are done; then phrasing and objections.
 * - Digest at schedule.digest_hour: the top 3 recommendations by push.
 * - Every call processes due jobs one at a time until its time budget is spent.
 * Heartbeat 'ads-engine' = the daily analysis (system_health: late after 26 h).
 */

const KIND = "ads_engine";
const SYNC_STEPS = new Set(["account", "ads", "adsets", "activities", "insights", "period"]);
export const BACKFILL_START = "2026-09-01";

type JobRow = { id: number; payload: NextJob & { group?: string; run_id?: number; as_of?: string; created?: string }; attempts: number; created_at: string };

async function enqueue(db: SupabaseClient, jobs: (NextJob & { group?: string })[], baseDelay = 0, spacing = 15, dedupePrefix?: string) {
  let k = 0;
  for (const j of jobs) {
    const dedupe = dedupePrefix ? `${dedupePrefix}:${k}` : null;
    await db.rpc("jobs_enqueue", { p_kind: KIND, p_payload: j, p_dedupe_key: dedupe, p_delay_seconds: baseDelay + k * spacing, p_max_attempts: 6 });
    k++;
  }
}

async function heartbeat(db: SupabaseClient, ok: boolean, status: number | null, error: string | null) {
  await db.rpc("system_heartbeat", { p_job: "ads-engine", p_ok: ok, p_status: status, p_error: error ? error.slice(0, 500) : null });
}

function ranges(from: string, to: string, days: number): { since: string; until: string }[] {
  const out = [];
  for (let s = from; s <= to; s = addDays(s, days)) {
    const u = addDays(s, days - 1);
    out.push({ since: s, until: u > to ? to : u });
  }
  return out;
}

export async function startCycle(db: SupabaseClient, cfg: EngineConfig, day: string, opts: { weekly: boolean }): Promise<number> {
  const { data, error } = await db
    .from("engine_runs")
    .insert({ kind: "daily", run_date: day, token_kind: metaTokenKind(), account_tz: accountTz(cfg), status: "running", stats: { phase: "sync" } })
    .select("id")
    .single();
  if (error) throw new Error(`engine_runs: ${error.message}`);
  const runId = Number(data.id);
  const group = `cycle:${runId}`;
  const jobs: (NextJob & { group: string })[] = [
    { step: "account", group },
    { step: "ads", group },
    { step: "adsets", day, group },
    { step: "activities", since: addDays(day, -8), until: day, group },
    { step: "insights", since: addDays(day, -6), until: day, group },
    { step: "period", since: addDays(day, -6), until: day, group },
  ];
  if (opts.weekly) {
    for (const r of ranges(addDays(day, -27), addDays(day, -7), 7)) jobs.push({ step: "insights", ...r, group });
    jobs.push({ step: "period", since: addDays(day, -27), until: day, group });
  }
  await enqueue(db, jobs, 0, 10);
  await enqueue(db, [{ step: "analyze", run_id: runId, as_of: day, group, created: new Date().toISOString() }], 90);
  return runId;
}

export async function startBackfill(db: SupabaseClient, cfg: EngineConfig, today: string): Promise<{ jobs: number }> {
  const group = `backfill:${today}`;
  const jobs: (NextJob & { group: string })[] = [
    { step: "account", group },
    { step: "ads", group },
    { step: "adsets", day: today, group },
  ];
  for (const r of ranges(BACKFILL_START, today, 30)) jobs.push({ step: "activities", ...r, group });
  for (const r of ranges(BACKFILL_START, today, 7)) jobs.push({ step: "insights", ...r, group });
  await enqueue(db, jobs, 0, 20);
  await enqueue(db, [{ step: "backtest_plan", group, as_of: today, created: new Date().toISOString() }], 120);
  void cfg;
  return { jobs: jobs.length + 1 };
}

/** Sync jobs still queued or running: of one group, or of every group when group is null (the analysis waits for a backfill too). */
async function groupPending(db: SupabaseClient, group: string | null, exceptId: number): Promise<number> {
  let q = db.from("jobs").select("id, payload").eq("kind", KIND).in("status", ["queued", "running"]).neq("id", exceptId).limit(500);
  if (group) q = q.eq("payload->>group", group);
  const { data } = await q;
  return (data ?? []).filter((j) => SYNC_STEPS.has(String((j.payload as { step?: string })?.step))).length;
}

async function sendDigest(db: SupabaseClient, day: string): Promise<{ sent: boolean; reason?: string }> {
  const { data } = await db
    .from("engine_recommendations")
    .select("action, text_ar, impact_mru_day")
    .eq("run_kind", "live")
    .eq("rec_date", day)
    .eq("status", "open")
    .order("impact_mru_day", { ascending: false })
    .limit(3);
  const recs = data ?? [];
  if (!recs.length) return { sent: false, reason: "no recommendations" };
  const lines = recs.map((r, i) => `${i + 1}. ${r.action} (${Math.round(Number(r.impact_mru_day ?? 0))} أوقية/يوم)`);
  const base = getPublicSiteUrl();
  const res = await notifyAdminsPush({
    headings: { ar: "توصيات الإعلانات اليوم", en: "Ads recommendations today" },
    contents: { ar: lines.join("\n"), en: lines.join("\n") },
    url: base ? `${base}/admin/ads-engine` : undefined,
    data: { kind: "ads_engine_digest", day },
    logContext: "ads-engine digest",
  });
  return { sent: Boolean((res as { sent?: boolean }).sent), reason: (res as { reason?: string }).reason };
}

async function runJob(db: SupabaseClient, cfg: EngineConfig, job: JobRow): Promise<Record<string, unknown>> {
  const p = job.payload;
  if (SYNC_STEPS.has(p.step)) {
    if (!cfg.switches.sync && !String(p.group ?? "").startsWith("backfill")) return { skipped: "sync switched off" };
    const meta = metaReadConfig();
    if (!meta) return { skipped: "no Meta token or ad account in the environment" };
    const r = await runSyncStep(db, meta, cfg, p);
    if (r.next?.length) await enqueue(db, r.next.map((n) => ({ ...n, group: p.group })), 5, 10);
    return r.stats ?? {};
  }
  switch (p.step) {
    case "analyze": {
      const pending = await groupPending(db, null, job.id);
      const age = Date.now() - Date.parse(String(p.created ?? job.created_at));
      if (pending > 0 && age < 4 * 3_600_000) {
        await enqueue(db, [{ ...p }], 120);
        return { waiting_for_sync: pending };
      }
      if (!cfg.switches.analysis) {
        if (Number(p.run_id) > 0) await db.from("engine_runs").update({ status: "partial", finished_at: new Date().toISOString(), stats: { phase: "synced", analysis: "switched off" } }).eq("id", Number(p.run_id));
        return { skipped: "analysis switched off" };
      }
      try {
        const r = await analyze(db, cfg, { asOf: String(p.as_of), runKind: "live", runId: Number.isFinite(Number(p.run_id)) && Number(p.run_id) > 0 ? Number(p.run_id) : null });
        await heartbeat(db, true, 200, null);
        const follow: NextJob[] = [];
        if (cfg.switches.phrasing) follow.push({ step: "phrase", run_id: r.runId });
        if (cfg.switches.objections) follow.push({ step: "objections", as_of: String(p.as_of) });
        if (follow.length) await enqueue(db, follow, 5, 30);
        return { recs: r.recs, health: r.health };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await heartbeat(db, false, 500, msg);
        if (Number(p.run_id) > 0) await db.from("engine_runs").update({ status: "failed", error: msg.slice(0, 500), finished_at: new Date().toISOString() }).eq("id", Number(p.run_id));
        throw e;
      }
    }
    case "phrase":
      return phraseRun(db, Number(p.run_id));
    case "objections": {
      const { data } = await db.from("engine_settings").select("value").eq("key", "latest_products").maybeSingle();
      const products = (((data?.value as { products?: { product_id: string; spend_14d: number }[] })?.products) ?? [])
        .filter((x) => x.spend_14d > 0)
        .sort((a, b) => b.spend_14d - a.spend_14d)
        .map((x) => x.product_id);
      return classifyObjections(db, products, String(p.as_of));
    }
    case "backtest_plan": {
      const pending = await groupPending(db, String(p.group), job.id);
      const age = Date.now() - Date.parse(String(p.created ?? job.created_at));
      if (pending > 0 && age < 6 * 3_600_000) {
        await enqueue(db, [{ ...p }], 180);
        return { waiting_for_backfill: pending };
      }
      // One backtest per week end, September to December 2026.
      const ends: string[] = [];
      for (let d = "2026-09-27"; d <= addDays(String(p.as_of), -1); d = addDays(d, 7)) ends.push(d);
      await enqueue(db, ends.map((d) => ({ step: "backtest", as_of: d })), 10, 90);
      await enqueue(db, [{ step: "backtest_outcomes" }], 10 + ends.length * 90 + 300);
      return { backtests: ends.length };
    }
    case "backtest": {
      const r = await analyze(db, cfg, { asOf: String(p.as_of), runKind: "backtest" });
      return { recs: r.recs };
    }
    case "backtest_outcomes": {
      const today = localNow(accountTz(cfg)).day;
      const data = await loadEngineData(db, { asOf: today, days: 130, tz: accountTz(cfg) });
      const out = runEngine(data, cfg.thresholds, { runKind: "backtest" });
      const n = await evaluateOutcomesPublic(db, out.measure, today, data.since, "backtest");
      return { outcomes_updated: n };
    }
    case "digest": {
      const r = await sendDigest(db, String(p.as_of));
      await patchState(db, { last_digest_day: String(p.as_of), last_digest: r });
      return r;
    }
    default:
      return { skipped: `unknown step ${p.step}` };
  }
}

export async function tick(db: SupabaseClient, opts: { budgetMs: number; force?: "cycle" | "backfill" | "digest" | null }): Promise<Record<string, unknown>> {
  const started = Date.now();
  const cfg = await loadEngineConfig(db);
  const tz = accountTz(cfg);
  const now = localNow(tz);
  const log: Record<string, unknown> = { local: now, token: metaTokenKind() };

  if (opts.force === "backfill") log.backfill = await startBackfill(db, cfg, now.day);
  const lastCycle = String(cfg.state.last_cycle_day ?? "");
  if (opts.force === "cycle" || (cfg.switches.sync && now.hour >= cfg.schedule.cycle_hour && lastCycle !== now.day)) {
    const lastWeekly = String(cfg.state.last_weekly_day ?? "");
    const weekly = !lastWeekly || addDays(lastWeekly, 7) <= now.day;
    await patchState(db, { last_cycle_day: now.day, ...(weekly ? { last_weekly_day: now.day } : {}) });
    log.cycle_run = await startCycle(db, cfg, now.day, { weekly });
  }
  const lastDigest = String(cfg.state.last_digest_day ?? "");
  if (opts.force === "digest" || (cfg.switches.digest && now.hour >= cfg.schedule.digest_hour && lastDigest !== now.day)) {
    const { data: run } = await db.from("engine_runs").select("id").eq("kind", "daily").eq("run_date", now.day).eq("status", "done").limit(1).maybeSingle();
    if (run || opts.force === "digest") {
      await patchState(db, { last_digest_day: now.day });
      await enqueue(db, [{ step: "digest", as_of: now.day }], 0, 0, `ae-digest:${now.day}`);
    }
  }

  let processed = 0;
  const results: unknown[] = [];
  while (Date.now() - started < opts.budgetMs) {
    const { data, error } = await db.rpc("jobs_claim", { p_kind: KIND, p_limit: 1, p_lease_seconds: 240 });
    if (error) {
      log.claim_error = error.message;
      break;
    }
    const job = ((data ?? []) as JobRow[])[0];
    if (!job) break;
    try {
      const r = await runJob(db, cfg, job);
      await db.rpc("jobs_complete", { p_id: job.id });
      results.push({ id: job.id, step: job.payload.step, ...r });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await db.rpc("jobs_fail", { p_id: job.id, p_error: msg.slice(0, 500) });
      results.push({ id: job.id, step: job.payload.step, error: msg.slice(0, 300) });
    }
    processed++;
  }
  log.processed = processed;
  log.results = results.slice(0, 20);
  return log;
}
