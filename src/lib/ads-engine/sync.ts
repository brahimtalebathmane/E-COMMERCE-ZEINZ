import "server-only";
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { metaGet, metaGetPage, type MetaReadConfig } from "./meta-read";
import { fxRate, loadFx } from "./fx";
import { saveSetting, type EngineConfig } from "./settings";
import { thumbnailHash } from "./phash";

/**
 * Meta sync steps. Each step reads ONE page (or one small date range) and
 * returns the follow-up jobs, so every invocation stays far inside the
 * function time limit. GET only, through meta-read.ts.
 */
export type NextJob = { step: string; [k: string]: unknown };
export type StepResult = { next?: NextJob[]; stats?: Record<string, unknown> };

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

type Action = { action_type?: string; value?: string };
const actionValue = (list: unknown, type: string): number | null => {
  if (!Array.isArray(list)) return null;
  const hit = (list as Action[]).find((a) => a.action_type === type);
  return hit ? num(hit.value) : null;
};

export async function syncAccount(db: SupabaseClient, meta: MetaReadConfig): Promise<StepResult> {
  const a = await metaGet<{ timezone_name?: string; currency?: string; name?: string; account_status?: number }>(
    meta,
    `act_${meta.accountId}`,
    { fields: "timezone_name,currency,name,account_status" },
  );
  await saveSetting(db, "account", {
    timezone_name: a.timezone_name || "Africa/Nouakchott",
    currency: a.currency || "USD",
    name: a.name ?? null,
    account_status: a.account_status ?? null,
    read_at: new Date().toISOString(),
  });
  return { stats: { timezone: a.timezone_name, currency: a.currency } };
}

type MetaAdRow = {
  id: string;
  name?: string;
  status?: string;
  effective_status?: string;
  adset_id?: string;
  campaign_id?: string;
  created_time?: string;
  updated_time?: string;
  creative?: { id?: string; thumbnail_url?: string; image_url?: string; image_hash?: string; video_id?: string; object_type?: string; object_story_spec?: { video_data?: { video_id?: string; image_hash?: string }; link_data?: { image_hash?: string } } };
};

/** Product links the analytics page already keeps (ad set first, then campaign). */
async function loadProductLinks(db: SupabaseClient) {
  const [s, c] = await Promise.all([
    db.from("product_ad_sets").select("product_id, meta_adset_id"),
    db.from("product_ad_campaigns").select("product_id, meta_campaign_id"),
  ]);
  return {
    adset: new Map((s.data ?? []).map((r) => [String(r.meta_adset_id), String(r.product_id)])),
    campaign: new Map((c.data ?? []).map((r) => [String(r.meta_campaign_id), String(r.product_id)])),
  };
}

export async function syncAds(db: SupabaseClient, meta: MetaReadConfig, payload: { after?: string; page?: number }): Promise<StepResult> {
  const { rows, after } = await metaGetPage<MetaAdRow>(meta, `act_${meta.accountId}/ads`, {
    fields:
      "id,name,status,effective_status,adset_id,campaign_id,created_time,updated_time,creative{id,thumbnail_url,image_url,image_hash,video_id,object_type,object_story_spec}",
    thumbnail_width: 64,
    thumbnail_height: 64,
    limit: 50,
    after: payload.after,
  });
  const links = await loadProductLinks(db);
  const ids = rows.map((r) => r.id);
  const { data: existing } = ids.length
    ? await db.from("meta_ads").select("ad_id, thumb_phash, thumbnail_url, product_id, product_source").in("ad_id", ids)
    : { data: [] as { ad_id: string; thumb_phash: string | null; thumbnail_url: string | null; product_id: string | null; product_source: string | null }[] };
  const prev = new Map((existing ?? []).map((e) => [String(e.ad_id), e]));
  let hashed = 0;
  const started = Date.now();
  const out = [];
  for (const r of rows) {
    const cr = r.creative ?? {};
    const videoId = cr.video_id ?? cr.object_story_spec?.video_data?.video_id ?? null;
    const imageHash = cr.image_hash ?? cr.object_story_spec?.link_data?.image_hash ?? cr.object_story_spec?.video_data?.image_hash ?? null;
    const format = videoId || cr.object_type === "VIDEO" ? "video" : imageHash || cr.image_url || cr.object_type === "PHOTO" ? "image" : "other";
    const old = prev.get(r.id);
    let phash = old?.thumb_phash ?? null;
    const thumb = cr.thumbnail_url ?? cr.image_url ?? null;
    if (!phash && thumb && Date.now() - started < 12_000) {
      phash = await thumbnailHash(thumb);
      if (phash) hashed++;
    }
    const linked = (r.adset_id && links.adset.get(r.adset_id)) || (r.campaign_id && links.campaign.get(r.campaign_id)) || null;
    const productId = linked ?? (old?.product_source && old.product_source !== "link" ? old.product_id : null);
    out.push({
      ad_id: r.id,
      adset_id: r.adset_id ?? null,
      campaign_id: r.campaign_id ?? null,
      name: r.name ?? null,
      status: r.status ?? null,
      effective_status: r.effective_status ?? null,
      format,
      creative_id: cr.id ?? null,
      image_hash: imageHash,
      video_id: videoId,
      thumbnail_url: thumb,
      thumb_phash: phash,
      product_id: productId,
      product_source: linked ? "link" : (old?.product_source ?? null),
      created_time: r.created_time ?? null,
      updated_time: r.updated_time ?? null,
      synced_at: new Date().toISOString(),
    });
  }
  if (out.length) {
    const { error } = await db.from("meta_ads").upsert(out, { onConflict: "ad_id" });
    if (error) throw new Error(`meta_ads: ${error.message}`);
  }
  const page = (payload.page ?? 1) + 1;
  return { next: after && page <= 60 ? [{ step: "ads", after, page }] : [], stats: { ads: out.length, hashed } };
}

type MetaAdSetRow = {
  id: string;
  name?: string;
  campaign_id?: string;
  status?: string;
  effective_status?: string;
  created_time?: string;
  updated_time?: string;
  daily_budget?: string;
  lifetime_budget?: string;
  optimization_goal?: string;
  bid_strategy?: string;
  bid_amount?: string;
  targeting?: unknown;
  learning_stage_info?: unknown;
  campaign?: { id?: string; objective?: string; daily_budget?: string; lifetime_budget?: string; bid_strategy?: string };
};

const CAP_STRATEGIES = new Set(["COST_CAP", "LOWEST_COST_WITH_BID_CAP", "TARGET_COST", "LOWEST_COST_WITH_MIN_ROAS"]);

export async function syncAdSets(
  db: SupabaseClient,
  meta: MetaReadConfig,
  payload: { after?: string; page?: number; day: string },
): Promise<StepResult> {
  const { rows, after } = await metaGetPage<MetaAdSetRow>(meta, `act_${meta.accountId}/adsets`, {
    fields:
      "id,name,campaign_id,status,effective_status,created_time,updated_time,daily_budget,lifetime_budget,optimization_goal,bid_strategy,bid_amount,targeting,learning_stage_info,campaign{id,objective,daily_budget,lifetime_budget,bid_strategy}",
    limit: 50,
    after: payload.after,
  });
  const snaps = rows.map((r) => {
    const adsetBudget = num(r.daily_budget);
    const campBudget = num(r.campaign?.daily_budget);
    const bid = r.bid_strategy ?? r.campaign?.bid_strategy ?? null;
    const budgetSource = adsetBudget ? "adset" : campBudget ? "campaign" : "none";
    return {
      adset_id: r.id,
      snapshot_date: payload.day,
      campaign_id: r.campaign_id ?? r.campaign?.id ?? null,
      name: r.name ?? null,
      status: r.status ?? null,
      effective_status: r.effective_status ?? null,
      created_time: r.created_time ?? null,
      updated_time: r.updated_time ?? null,
      budget_source: budgetSource,
      daily_budget_usd: adsetBudget != null ? adsetBudget / 100 : campBudget != null ? campBudget / 100 : null,
      lifetime_budget_usd: num(r.lifetime_budget ?? r.campaign?.lifetime_budget) != null ? (num(r.lifetime_budget ?? r.campaign?.lifetime_budget) as number) / 100 : null,
      optimization_goal: r.optimization_goal ?? null,
      campaign_objective: r.campaign?.objective ?? null,
      bid_strategy: bid,
      has_cap: bid ? CAP_STRATEGIES.has(bid) : false,
      bid_amount_usd: num(r.bid_amount) != null ? (num(r.bid_amount) as number) / 100 : null,
      targeting_hash: r.targeting ? createHash("sha1").update(JSON.stringify(r.targeting)).digest("hex").slice(0, 16) : null,
      learning_stage_info: r.learning_stage_info ?? null,
      raw: null,
      synced_at: new Date().toISOString(),
    };
  });
  let diffs = 0;
  if (snaps.length) {
    // Previous snapshot of each ad set → significant edits by diff (used when the activity log cannot be read).
    const { data: prev } = await db
      .from("meta_adset_snapshots")
      .select("adset_id, snapshot_date, daily_budget_usd, optimization_goal, bid_strategy, targeting_hash")
      .in("adset_id", snaps.map((s) => s.adset_id))
      .lt("snapshot_date", payload.day)
      .order("snapshot_date", { ascending: false });
    const last = new Map<string, Record<string, unknown>>();
    for (const p of prev ?? []) if (!last.has(String(p.adset_id))) last.set(String(p.adset_id), p);
    const edits = [];
    for (const s of snaps) {
      const p = last.get(s.adset_id);
      const at = s.updated_time ?? `${payload.day}T00:00:00Z`;
      if (!p) continue;
      const pb = num(p.daily_budget_usd);
      if (pb && s.daily_budget_usd && Math.abs(s.daily_budget_usd - pb) / pb > 0.2)
        edits.push({ adset_id: s.adset_id, campaign_id: s.campaign_id, edited_at: at, edit_kind: "budget", significant: true, source: "snapshot_diff", detail: { from: pb, to: s.daily_budget_usd } });
      if (p.targeting_hash && s.targeting_hash && p.targeting_hash !== s.targeting_hash)
        edits.push({ adset_id: s.adset_id, campaign_id: s.campaign_id, edited_at: at, edit_kind: "targeting", significant: true, source: "snapshot_diff", detail: {} });
      if (p.optimization_goal && s.optimization_goal && p.optimization_goal !== s.optimization_goal)
        edits.push({ adset_id: s.adset_id, campaign_id: s.campaign_id, edited_at: at, edit_kind: "optimization", significant: true, source: "snapshot_diff", detail: { from: p.optimization_goal, to: s.optimization_goal } });
      if (p.bid_strategy && s.bid_strategy && p.bid_strategy !== s.bid_strategy)
        edits.push({ adset_id: s.adset_id, campaign_id: s.campaign_id, edited_at: at, edit_kind: "bid", significant: true, source: "snapshot_diff", detail: { from: p.bid_strategy, to: s.bid_strategy } });
    }
    const created = snaps
      .filter((s) => s.created_time)
      .map((s) => ({ adset_id: s.adset_id, campaign_id: s.campaign_id, edited_at: s.created_time as string, edit_kind: "created", significant: true, source: "snapshot_diff", detail: {} }));
    const { error } = await db.from("meta_adset_snapshots").upsert(snaps, { onConflict: "adset_id,snapshot_date" });
    if (error) throw new Error(`meta_adset_snapshots: ${error.message}`);
    const all = [...edits, ...created];
    if (all.length) {
      await db.from("meta_adset_edits").upsert(all, { onConflict: "adset_id,edited_at,edit_kind,source", ignoreDuplicates: true });
      diffs = edits.length;
    }
  }
  const page = (payload.page ?? 1) + 1;
  return { next: after && page <= 40 ? [{ step: "adsets", after, page, day: payload.day }] : [], stats: { adsets: snaps.length, diff_edits: diffs } };
}

type ActivityRow = { event_time?: string; event_type?: string; object_id?: string; object_type?: string; object_name?: string; extra_data?: string };

/**
 * Activity log event → edit kind. Meta names the levels ADGROUP (ad),
 * CAMPAIGN (ad set) and CAMPAIGN_GROUP (campaign). Run-status changes,
 * renames and budget scheduling toggles are not significant edits.
 */
function classifyActivity(type: string): { kind: string; significant: boolean } | null {
  const t = type.toLowerCase();
  if (t.includes("run_status") || t.endsWith("_status") || t.includes("friendly_name") || t.includes("scheduling_state") || t.includes("flex_toggle")) return { kind: "status", significant: false };
  if (t === "create_ad_set" || t === "create_campaign_group" || t === "create_campaign") return { kind: "created", significant: true };
  if (t.includes("budget")) return { kind: "budget", significant: false };
  if (t.includes("target")) return { kind: "targeting", significant: true };
  if (t.includes("optimization") || t.includes("billing_event")) return { kind: "optimization", significant: true };
  if (t.includes("bid")) return { kind: "bid", significant: true };
  if (t === "create_ad" || t.includes("creative")) return { kind: "creative", significant: true };
  return { kind: "other", significant: false };
}

function budgetChange(extra: string | undefined): { from: number | null; to: number | null } {
  try {
    const x = JSON.parse(extra ?? "{}") as { old_value?: unknown; new_value?: unknown };
    const pick = (v: unknown) => {
      if (v && typeof v === "object") {
        const o = v as Record<string, unknown>;
        return num(o.new_value ?? o.old_value ?? o.value ?? o.daily_budget);
      }
      return num(v);
    };
    return { from: pick(x.old_value), to: pick(x.new_value) };
  } catch {
    return { from: null, to: null };
  }
}

export async function syncActivities(
  db: SupabaseClient,
  meta: MetaReadConfig,
  payload: { since: string; until: string; after?: string; page?: number },
): Promise<StepResult> {
  let page;
  try {
    page = await metaGetPage<ActivityRow>(meta, `act_${meta.accountId}/activities`, {
      fields: "event_time,event_type,object_id,object_type,object_name,extra_data",
      since: payload.since,
      until: payload.until,
      limit: 200,
      after: payload.after,
    });
  } catch (e) {
    await saveSetting(db, "activity_log", { readable: false, error: e instanceof Error ? e.message.slice(0, 300) : String(e), at: new Date().toISOString() });
    return { stats: { activity_log: "unreadable" } };
  }
  await saveSetting(db, "activity_log", { readable: true, at: new Date().toISOString() });
  const adIds = page.rows.filter((r) => (r.object_type === "ADGROUP" || r.object_type === "AD") && r.object_id).map((r) => String(r.object_id));
  const { data: ads } = adIds.length ? await db.from("meta_ads").select("ad_id, adset_id, campaign_id").in("ad_id", adIds) : { data: [] };
  const adMap = new Map((ads ?? []).map((a) => [String(a.ad_id), a]));
  const edits = [];
  for (const r of page.rows) {
    if (!r.event_type || !r.event_time || !r.object_id) continue;
    const c = classifyActivity(r.event_type);
    if (!c) continue;
    let adsetId: string | null = null;
    let campaignId: string | null = null;
    const ot = (r.object_type ?? "").toUpperCase();
    if (ot === "ACCOUNT") continue;
    if (ot === "CAMPAIGN" || ot === "AD_SET" || ot === "ADSET") adsetId = r.object_id;
    else if (ot === "ADGROUP" || ot === "AD") {
      const a = adMap.get(r.object_id);
      adsetId = a?.adset_id ? String(a.adset_id) : null;
      campaignId = a?.campaign_id ? String(a.campaign_id) : null;
      if (!adsetId) continue;
    } else if (ot === "CAMPAIGN_GROUP") campaignId = r.object_id;
    else continue;
    let significant = c.significant;
    let detail: Record<string, unknown> = { event_type: r.event_type, object_type: r.object_type, v: 2 };
    if (c.kind === "budget") {
      const ch = budgetChange(r.extra_data);
      significant = ch.from != null && ch.to != null && ch.from > 0 ? Math.abs(ch.to - ch.from) / ch.from > 0.2 : true;
      detail = { ...detail, ...ch, extra: (r.extra_data ?? "").slice(0, 300) };
    }
    edits.push({
      adset_id: adsetId ?? `campaign:${campaignId ?? r.object_id}`,
      campaign_id: campaignId,
      edited_at: r.event_time,
      edit_kind: c.kind,
      significant,
      source: "activity_log",
      detail,
    });
  }
  if (edits.length) {
    const { error } = await db.from("meta_adset_edits").upsert(edits, { onConflict: "adset_id,edited_at,edit_kind,source", ignoreDuplicates: true });
    if (error) throw new Error(`meta_adset_edits: ${error.message}`);
  }
  const p = (payload.page ?? 1) + 1;
  return {
    next: page.after && p <= 30 ? [{ step: "activities", since: payload.since, until: payload.until, after: page.after, page: p }] : [],
    stats: { activities: page.rows.length, edits: edits.length },
  };
}

type InsightRow = {
  ad_id?: string;
  adset_id?: string;
  campaign_id?: string;
  date_start?: string;
  spend?: string;
  impressions?: string;
  reach?: string;
  frequency?: string;
  actions?: Action[];
  video_thruplay_watched_actions?: Action[];
  account_currency?: string;
};

const CONV_ACTION = "onsite_conversion.messaging_conversation_started_7d";

export async function syncInsights(
  db: SupabaseClient,
  meta: MetaReadConfig,
  payload: { since: string; until: string; after?: string; page?: number },
): Promise<StepResult> {
  const { rows, after } = await metaGetPage<InsightRow>(meta, `act_${meta.accountId}/insights`, {
    level: "ad",
    time_increment: 1,
    time_range: JSON.stringify({ since: payload.since, until: payload.until }),
    fields: "ad_id,adset_id,campaign_id,spend,impressions,reach,frequency,actions,video_thruplay_watched_actions,account_currency",
    limit: 400,
    after: payload.after,
  });
  const asOf = new Date().toISOString();
  const fx = await loadFx(db);
  const parsed = rows
    .filter((r) => r.ad_id && r.date_start)
    .map((r) => {
      const spendUsd = num(r.spend) ?? 0;
      const cur = (r.account_currency ?? "USD").toUpperCase();
      const f = cur === "MRU" ? { rate: 1, fixed: false } : fxRate(fx, r.date_start as string);
      return {
        ad_id: r.ad_id as string,
        adset_id: r.adset_id ?? null,
        campaign_id: r.campaign_id ?? null,
        date: r.date_start as string,
        as_of: asOf,
        account_currency: cur,
        spend_usd: spendUsd,
        spend_mru: f.rate != null ? Math.round(spendUsd * f.rate * 100) / 100 : 0,
        fx_mru_per_usd: f.rate,
        fx_fixed: f.fixed,
        impressions: Math.round(num(r.impressions) ?? 0),
        reach: num(r.reach) != null ? Math.round(num(r.reach) as number) : null,
        frequency: num(r.frequency),
        video_3s_views: actionValue(r.actions, "video_view"),
        thruplays: actionValue(r.video_thruplay_watched_actions, "video_view"),
        meta_conversations: actionValue(r.actions, CONV_ACTION),
        raw: { actions: (r.actions ?? []).filter((a) => /messaging|video_view|link_click|lead|purchase/.test(a.action_type ?? "")) },
      };
    });
  let inserted = 0;
  if (parsed.length) {
    // Keep only pulls that differ from the latest stored version of the same ad-day.
    const { data: latest } = await db
      .from("ad_insights_latest")
      .select("ad_id, date, spend_usd, impressions, meta_conversations, video_3s_views, reach")
      .in("ad_id", [...new Set(parsed.map((p) => p.ad_id))])
      .gte("date", payload.since)
      .lte("date", payload.until);
    const key = (a: string, d: string) => `${a}|${d}`;
    const prev = new Map((latest ?? []).map((l) => [key(String(l.ad_id), String(l.date)), l]));
    const fresh = parsed.filter((p) => {
      const l = prev.get(key(p.ad_id, p.date));
      if (!l) return true;
      return (
        Number(l.spend_usd) !== p.spend_usd ||
        Number(l.impressions) !== p.impressions ||
        Number(l.meta_conversations ?? -1) !== (p.meta_conversations ?? -1) ||
        Number(l.video_3s_views ?? -1) !== (p.video_3s_views ?? -1) ||
        Number(l.reach ?? -1) !== (p.reach ?? -1)
      );
    });
    if (fresh.length) {
      const { error } = await db.from("ad_insights_daily").insert(fresh);
      if (error) throw new Error(`ad_insights_daily: ${error.message}`);
    }
    inserted = fresh.length;
  }
  const p = (payload.page ?? 1) + 1;
  return {
    next: after && p <= 50 ? [{ step: "insights", since: payload.since, until: payload.until, after, page: p }] : [],
    stats: { rows: rows.length, new_versions: inserted },
  };
}

export async function syncPeriodReach(db: SupabaseClient, meta: MetaReadConfig, payload: { since: string; until: string; after?: string; page?: number }): Promise<StepResult> {
  const { rows, after } = await metaGetPage<InsightRow>(meta, `act_${meta.accountId}/insights`, {
    level: "ad",
    time_range: JSON.stringify({ since: payload.since, until: payload.until }),
    fields: "ad_id,reach,impressions,frequency,spend",
    limit: 400,
    after: payload.after,
  });
  const asOf = new Date().toISOString();
  const out = rows
    .filter((r) => r.ad_id)
    .map((r) => ({
      ad_id: r.ad_id as string,
      since: payload.since,
      until: payload.until,
      as_of: asOf,
      reach: num(r.reach) != null ? Math.round(num(r.reach) as number) : null,
      impressions: num(r.impressions) != null ? Math.round(num(r.impressions) as number) : null,
      frequency: num(r.frequency),
      spend_usd: num(r.spend),
    }));
  if (out.length) {
    const { error } = await db.from("ad_insights_period").insert(out);
    if (error) throw new Error(`ad_insights_period: ${error.message}`);
  }
  const p = (payload.page ?? 1) + 1;
  return { next: after && p <= 20 ? [{ step: "period", since: payload.since, until: payload.until, after, page: p }] : [], stats: { rows: out.length } };
}

export type SyncStep = "account" | "ads" | "adsets" | "activities" | "insights" | "period";

export async function runSyncStep(db: SupabaseClient, meta: MetaReadConfig, _cfg: EngineConfig, payload: NextJob): Promise<StepResult> {
  switch (payload.step) {
    case "account":
      return syncAccount(db, meta);
    case "ads":
      return syncAds(db, meta, payload as { after?: string; page?: number });
    case "adsets":
      return syncAdSets(db, meta, payload as unknown as { after?: string; page?: number; day: string });
    case "activities":
      return syncActivities(db, meta, payload as unknown as { since: string; until: string; after?: string; page?: number });
    case "insights":
      return syncInsights(db, meta, payload as unknown as { since: string; until: string; after?: string; page?: number });
    case "period":
      return syncPeriodReach(db, meta, payload as unknown as { since: string; until: string; after?: string; page?: number });
    default:
      throw new Error(`unknown sync step ${payload.step}`);
  }
}
