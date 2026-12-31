import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { addDays } from "./settings";

/**
 * Loads everything one analysis needs for the window ending `asOf` (a day in
 * the account timezone) and derives per-order facts, with the binding funnel
 * and cost definitions:
 *
 *  confirmed  status confirmed / shipped / internal_return, or confirm_state
 *             'confirmed', or a 'confirmed' row in order_status_history
 *  dispatched an agent accepted it (accepted_at, or delivery_state accepted /
 *             delivered / postponed / no_answer), or it shipped
 *  delivered  status 'shipped' (the app's delivered state, «تم التسليم»; older
 *             orders delivered before agents existed have no delivery_state)
 *  returned   status 'internal_return'
 *  cancelled  status 'cancelled' or 'closed_incomplete'; pre-dispatch when no
 *             agent accepted it, post-dispatch otherwise
 *  resolved   delivered, returned or cancelled (pending ones are excluded
 *             from rate numerators and denominators)
 *  costs      delivered: the order's delivery-fee treasury lines, else
 *             delivery_cost + station_fee; returned / post-dispatch cancel:
 *             its delivery-fee treasury lines (none recorded so far = 0);
 *             pre-dispatch cancel: 0 (only the ad was spent)
 *  money      revenue = total_price; extra product lines (upsell_items) carry
 *             their own price and cost, the main line gets the rest
 */

export type OrderFact = {
  id: string;
  day: string;
  createdAt: string;
  productId: string | null;
  adId: string | null;
  attribution: string | null;
  createdBeforeClick: boolean;
  confirmed: boolean;
  dispatched: boolean;
  delivered: boolean;
  returned: boolean;
  cancelled: boolean;
  resolved: boolean;
  revenue: number;
  mainRevenue: number;
  cogs: number;
  fee: number;
  lines: { productId: string; revenue: number; cogs: number }[];
  cancelReason: string | null;
};

export type InsightDay = {
  adId: string;
  adsetId: string | null;
  campaignId: string | null;
  day: string;
  spend: number;
  spendUsd: number;
  fxFixed: boolean;
  impressions: number;
  reach: number | null;
  frequency: number | null;
  v3s: number | null;
  thruplays: number | null;
  metaConv: number | null;
  asOf: string;
};

export type MetaAd = {
  ad_id: string;
  adset_id: string | null;
  campaign_id: string | null;
  name: string | null;
  effective_status: string | null;
  format: string | null;
  image_hash: string | null;
  video_id: string | null;
  thumb_phash: string | null;
  thumbnail_url: string | null;
  product_id: string | null;
  product_source: string | null;
  concept_key: string | null;
  created_time: string | null;
};

export type AdSetSnap = {
  adset_id: string;
  campaign_id: string | null;
  name: string | null;
  effective_status: string | null;
  created_time: string | null;
  budget_source: string | null;
  daily_budget_usd: number | null;
  optimization_goal: string | null;
  campaign_objective: string | null;
  bid_strategy: string | null;
  has_cap: boolean;
  learning_stage_info: { status?: string } | null;
  snapshot_date: string;
};

export type Product = {
  id: string;
  name: string;
  test_status: string;
  price: number;
  cost: number;
  country_id: string | null;
};

export type EngineData = {
  asOf: string;
  since: string;
  tz: string;
  orders: OrderFact[];
  conversations: Map<string, Map<string, number>>; // ad → day → n
  convProducts: Map<string, Map<string, number>>; // ad → product → n
  insights: InsightDay[];
  ads: Map<string, MetaAd>;
  adsets: Map<string, AdSetSnap>;
  edits: { adset_id: string; edited_at: string; edit_kind: string; significant: boolean; source: string }[];
  products: Map<string, Product>;
  health: {
    meta_events: Record<string, number>;
    account_spend: Record<string, number>;
    treasury_ads: number;
    insights_latest_date: string | null;
    insights_latest_as_of: string | null;
  };
  seasons: { starts_on: string; ends_on: string; name_ar: string; effect: string }[];
};

const n0 = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const nn = (v: unknown) => (v === null || v === undefined ? null : Number.isFinite(Number(v)) ? Number(v) : null);

async function pageAll<T>(fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; from < 200_000; from += 1000) {
    const { data, error } = await fetchPage(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

function deriveOrder(r: Record<string, unknown>, products: Map<string, Product>): OrderFact {
  const status = String(r.status ?? "");
  const ds = r.delivery_state ? String(r.delivery_state) : null;
  const delivered = status === "shipped";
  const returned = status === "internal_return";
  const cancelled = status === "cancelled" || status === "closed_incomplete";
  const confirmed =
    ["confirmed", "shipped", "internal_return"].includes(status) || r.confirm_state === "confirmed" || r.confirmed_hist === true;
  const dispatched = delivered || r.accepted_at != null || (ds != null && ["accepted", "delivered", "postponed", "no_answer"].includes(ds));
  const total = n0(r.total_price);
  const mainPid = r.product_id ? String(r.product_id) : null;
  const qty = Math.max(1, n0(r.quantity) || 1);
  const mainUnitCost = nn(r.unit_cost) ?? (mainPid ? (products.get(mainPid)?.cost ?? 0) : 0);
  let extrasRevenue = 0;
  let cogs = mainUnitCost * qty;
  const lines: OrderFact["lines"] = [];
  const items = Array.isArray(r.upsell_items) ? (r.upsell_items as Record<string, unknown>[]) : [];
  for (const it of items) {
    const q = Math.max(1, n0(it.quantity) || 1);
    const pid = it.product_id ? String(it.product_id) : null;
    const uc = nn(it.unit_cost) ?? (pid ? (products.get(pid)?.cost ?? 0) : 0);
    if (!pid) {
      cogs += uc * q;
      continue;
    }
    const rev = n0(it.unit_price) * q;
    extrasRevenue += rev;
    cogs += uc * q;
    lines.push({ productId: pid, revenue: rev, cogs: uc * q });
  }
  const mainRevenue = total - extrasRevenue;
  if (mainPid) lines.unshift({ productId: mainPid, revenue: mainRevenue, cogs: mainUnitCost * qty });
  const feeSum = nn(r.fee_sum);
  const fee = delivered ? (feeSum ?? n0(r.delivery_cost) + n0(r.station_fee)) : returned || (cancelled && dispatched) ? (feeSum ?? 0) : 0;
  return {
    id: String(r.id),
    day: String(r.day),
    createdAt: String(r.created_at),
    productId: mainPid,
    adId: r.ad_id ? String(r.ad_id) : null,
    attribution: r.attribution ? String(r.attribution) : null,
    createdBeforeClick: r.created_before_click === true,
    confirmed,
    dispatched,
    delivered,
    returned,
    cancelled,
    resolved: delivered || returned || cancelled,
    revenue: total,
    mainRevenue,
    cogs,
    fee,
    lines,
    cancelReason: r.cancel_reason ? String(r.cancel_reason) : null,
  };
}

export async function loadEngineData(db: SupabaseClient, params: { asOf: string; days: number; tz: string }): Promise<EngineData> {
  const { asOf, tz } = params;
  const since = addDays(asOf, -params.days + 1);

  const prodRes = await db.from("products").select("id, name_ar, name_fr, test_status, price, discount_price, cost_price, country_id, deleted_at");
  if (prodRes.error) throw new Error(`products: ${prodRes.error.message}`);
  const products = new Map<string, Product>();
  for (const p of prodRes.data ?? []) {
    products.set(String(p.id), {
      id: String(p.id),
      name: String(p.name_ar || p.name_fr || "منتج"),
      test_status: String(p.test_status ?? "research"),
      price: n0(p.discount_price) || n0(p.price),
      cost: n0(p.cost_price),
      country_id: p.country_id ? String(p.country_id) : null,
    });
  }

  const [ordRes, convRes, healthRes, adsRes, snapRes, editRes, seasonRes] = await Promise.all([
    db.rpc("ads_engine_orders", { p_since: since, p_until: asOf, p_tz: tz }),
    db.rpc("ads_engine_conversations", { p_since: since, p_until: asOf, p_tz: tz }),
    db.rpc("ads_engine_health_inputs", { p_since: addDays(asOf, -29), p_until: asOf, p_tz: tz }),
    db
      .from("meta_ads")
      .select("ad_id, adset_id, campaign_id, name, effective_status, format, image_hash, video_id, thumb_phash, thumbnail_url, product_id, product_source, concept_key, created_time"),
    db
      .from("meta_adset_snapshots")
      .select("adset_id, campaign_id, name, effective_status, created_time, budget_source, daily_budget_usd, optimization_goal, campaign_objective, bid_strategy, has_cap, learning_stage_info, snapshot_date")
      .order("snapshot_date", { ascending: false })
      .limit(5000),
    db
      .from("meta_adset_edits")
      .select("adset_id, edited_at, edit_kind, significant, source, detail")
      .gte("edited_at", `${addDays(asOf, -45)}T00:00:00Z`)
      .lte("edited_at", `${addDays(asOf, 1)}T00:00:00Z`)
      .limit(10000),
    db.from("seasonal_calendar").select("starts_on, ends_on, name_ar, effect"),
  ]);
  for (const [name, res] of [["orders", ordRes], ["conversations", convRes], ["health", healthRes], ["meta_ads", adsRes], ["snapshots", snapRes], ["edits", editRes]] as const) {
    if (res.error) throw new Error(`${name}: ${res.error.message}`);
  }

  const orders = ((ordRes.data ?? []) as Record<string, unknown>[]).map((r) => deriveOrder(r, products));

  const conversations = new Map<string, Map<string, number>>();
  const convProducts = new Map<string, Map<string, number>>();
  const conv = (convRes.data ?? { daily: [], products: [] }) as { daily: [string, string, number][]; products: [string, string, number][] };
  for (const [ad, day, n] of conv.daily ?? []) {
    const m = conversations.get(ad) ?? new Map<string, number>();
    m.set(day, (m.get(day) ?? 0) + Number(n));
    conversations.set(ad, m);
  }
  for (const [ad, pid, n] of conv.products ?? []) {
    const m = convProducts.get(ad) ?? new Map<string, number>();
    m.set(pid, (m.get(pid) ?? 0) + Number(n));
    convProducts.set(ad, m);
  }

  const insRows = await pageAll<Record<string, unknown>>((from, to) =>
    db
      .from("ad_insights_latest")
      .select("ad_id, adset_id, campaign_id, date, spend_mru, spend_usd, fx_fixed, impressions, reach, frequency, video_3s_views, thruplays, meta_conversations, as_of")
      .gte("date", since)
      .lte("date", asOf)
      .order("date")
      .order("ad_id")
      .range(from, to),
  );
  const insights: InsightDay[] = insRows.map((r) => ({
    adId: String(r.ad_id),
    adsetId: r.adset_id ? String(r.adset_id) : null,
    campaignId: r.campaign_id ? String(r.campaign_id) : null,
    day: String(r.date),
    spend: n0(r.spend_mru),
    spendUsd: n0(r.spend_usd),
    fxFixed: r.fx_fixed === true,
    impressions: n0(r.impressions),
    reach: nn(r.reach),
    frequency: nn(r.frequency),
    v3s: nn(r.video_3s_views),
    thruplays: nn(r.thruplays),
    metaConv: nn(r.meta_conversations),
    asOf: String(r.as_of),
  }));

  const ads = new Map<string, MetaAd>();
  for (const a of (adsRes.data ?? []) as MetaAd[]) ads.set(String(a.ad_id), a);

  // Ad set settings as of asOf: the latest snapshot on or before it, else the earliest one after it.
  const adsets = new Map<string, AdSetSnap>();
  const snaps = (snapRes.data ?? []) as AdSetSnap[];
  for (const s of snaps) if (s.snapshot_date <= asOf && !adsets.has(s.adset_id)) adsets.set(s.adset_id, s);
  for (const s of [...snaps].reverse()) if (!adsets.has(s.adset_id)) adsets.set(s.adset_id, s);

  return {
    asOf,
    since,
    tz,
    orders,
    conversations,
    convProducts,
    insights,
    ads,
    adsets,
    // Activity-log rows from the first read (before levels were mapped right) carry no detail.v and are ignored.
    edits: ((editRes.data ?? []) as (EngineData["edits"][number] & { detail?: { v?: number } | null })[]).filter(
      (e) => e.source !== "activity_log" || e.detail?.v === 2,
    ),
    products,
    health: (healthRes.data ?? {}) as EngineData["health"],
    seasons: (seasonRes.data ?? []) as EngineData["seasons"],
  };
}
