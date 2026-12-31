import "server-only";
import type { EngineData, OrderFact, InsightDay } from "./data";
import type { EngineThresholds } from "./settings";
import { addDays, daysBetween } from "./settings";
import { beta, centeredPrior, decay, fitBetaPrior, gamma, hashSeed, percentile, rng, type BetaPrior } from "./stats";
import { groupConcepts } from "./phash";
import { recText } from "./text";

/**
 * The engine's analysis, pure computation over EngineData: product mapping,
 * attribution and allocation, Bayesian rates, profit simulation, health gate
 * and the rules with their precedence. analyze.ts does the I/O around it.
 */

export type HealthStatus = "green" | "yellow" | "red" | "unknown";
export type HealthCheck = {
  key: string;
  scope: "account" | "product";
  productId?: string;
  status: HealthStatus;
  value: number | null;
  detail: Record<string, unknown>;
};

export type RecDraft = {
  scope: "ad" | "adset" | "product" | "account";
  productId: string | null;
  adId: string | null;
  adsetId: string | null;
  campaignId: string | null;
  stage: string;
  rule: string;
  family: string;
  action: string;
  reason: Record<string, number | string | null>;
  confidence: number | null;
  forecastProb: number | null;
  impact: number;
  wouldChange: string;
  reviewDays: number;
  transition: { from: string; to: string } | null;
  status: "open" | "info";
  text: string;
  entityType: "ad" | "adset" | "product" | "account";
  entityId: string;
};

type Fact = {
  spend: number;
  impr: number;
  v3s: number;
  hasVideo: boolean;
  freqImpr: number;
  conv: number;
  metaConv: number;
  orders: number;
  activeOrders: number;
  conf: number;
  confN: number;
  deliv: number;
  delivN: number;
  margin: number;
  loss: number;
  lossN: number;
  revenue: number;
  cross: number;
  cancelledPre: number;
  cancelledPost: number;
  returned: number;
  pending: number;
};

const emptyFact = (): Fact => ({
  spend: 0, impr: 0, v3s: 0, hasVideo: false, freqImpr: 0, conv: 0, metaConv: 0, orders: 0, activeOrders: 0, conf: 0, confN: 0,
  deliv: 0, delivN: 0, margin: 0, loss: 0, lossN: 0, revenue: 0, cross: 0, cancelledPre: 0, cancelledPost: 0, returned: 0, pending: 0,
});

function addInto(t: Fact, f: Fact, w = 1) {
  t.spend += f.spend * w; t.impr += f.impr * w; t.v3s += f.v3s * w; t.hasVideo = t.hasVideo || f.hasVideo; t.freqImpr += f.freqImpr * w;
  t.conv += f.conv * w; t.metaConv += f.metaConv * w; t.orders += f.orders * w; t.activeOrders += f.activeOrders * w;
  t.conf += f.conf * w; t.confN += f.confN * w; t.deliv += f.deliv * w; t.delivN += f.delivN * w; t.margin += f.margin * w;
  t.loss += f.loss * w; t.lossN += f.lossN * w; t.revenue += f.revenue * w; t.cross += f.cross * w;
  t.cancelledPre += f.cancelledPre * w; t.cancelledPost += f.cancelledPost * w; t.returned += f.returned * w; t.pending += f.pending * w;
}

/** One order's contribution (weight w: 1 when attributed, its share when allocated). */
function orderFact(o: OrderFact, adProduct: string | null, w: number): Fact {
  const f = emptyFact();
  f.orders = w;
  f.activeOrders = o.cancelled ? 0 : w;
  const confResolved = o.confirmed || o.cancelled;
  if (confResolved) {
    f.confN = w;
    f.conf = o.confirmed ? w : 0;
  }
  if (o.confirmed && o.resolved) {
    f.delivN = w;
    f.deliv = o.delivered ? w : 0;
  }
  if (o.delivered) {
    f.margin = (o.revenue - o.cogs - o.fee) * w;
    f.revenue = o.revenue * w;
    f.cross = o.lines.filter((l) => l.productId !== adProduct).reduce((s, l) => s + l.revenue, 0) * w;
  }
  if (o.confirmed && (o.returned || o.cancelled)) {
    f.loss = o.fee * w;
    f.lossN = w;
  }
  if (o.cancelled) {
    if (o.dispatched) f.cancelledPost = w;
    else f.cancelledPre = w;
  }
  if (o.returned) f.returned = w;
  if (!o.resolved) f.pending = w;
  return f;
}

type Series = Map<string, Fact>; // day → fact

function seriesAdd(s: Series, day: string, f: Fact, w = 1) {
  const t = s.get(day) ?? emptyFact();
  addInto(t, f, w);
  s.set(day, t);
}

/** Discounted (or plain) sum of a series over [from, to]. */
function agg(s: Series | undefined, asOf: string, opts: { halfLife?: number; from?: string; to?: string } = {}): Fact {
  const out = emptyFact();
  if (!s) return out;
  for (const [day, f] of s) {
    if (opts.from && day < opts.from) continue;
    if ((opts.to ?? asOf) < day) continue;
    const w = opts.halfLife ? decay(daysBetween(day, asOf), opts.halfLife) : 1;
    addInto(out, f, w);
  }
  return out;
}

type SimInput = {
  spend: number;
  lam: { shape: number; rate: number };
  pot: BetaPrior;
  pc: BetaPrior;
  pd: BetaPrior;
  margin: number;
  loss: number;
  seed: string;
  draws: number;
};

export type SimResult = {
  pPos: number;
  mean: number;
  lContinue: number;
  lStop: number;
  p05: number;
  p95: number;
  cpaMean: number;
  final: boolean;
};

/**
 * Daily profit by simulation: Profit = Spend × λ × p_order_total × CPA_max − Spend,
 * with CPA_max = p_confirm × (p_deliver × margin − (1 − p_deliver) × loss).
 * Every rate is drawn from its posterior; nothing is divided by a sampled rate.
 */
export function simulate(x: SimInput, t: EngineThresholds): SimResult {
  const u = rng(hashSeed(x.seed));
  const draws = Math.max(1000, x.draws);
  const profits = new Float64Array(draws);
  let sum = 0;
  let pos = 0;
  let lc = 0;
  let ls = 0;
  let cpaSum = 0;
  for (let i = 0; i < draws; i++) {
    const lam = gamma(u, x.lam.shape) / x.lam.rate;
    const pot = beta(u, x.pot.a, x.pot.b);
    const pc = beta(u, x.pc.a, x.pc.b);
    const pd = beta(u, x.pd.a, x.pd.b);
    const cpa = pc * (pd * x.margin - (1 - pd) * x.loss);
    const p = x.spend * lam * pot * cpa - x.spend;
    profits[i] = p;
    sum += p;
    cpaSum += cpa;
    if (p > 0) {
      pos++;
      ls += p;
    } else lc += -p;
  }
  profits.sort();
  const mean = sum / draws;
  const lContinue = lc / draws;
  const lStop = ls / draws;
  const threshold = Math.max(t.verdict_loss_mru, t.verdict_loss_share * Math.abs(mean));
  return {
    pPos: pos / draws,
    mean,
    lContinue,
    lStop,
    p05: profits[Math.floor(draws * 0.05)],
    p95: profits[Math.floor(draws * 0.95)],
    cpaMean: cpaSum / draws,
    final: Math.min(lContinue, lStop) < threshold,
  };
}

const r0 = (x: number) => Math.round(x);
const r1 = (x: number) => Math.round(x * 10) / 10;
const pct = (x: number) => Math.round(x * 1000) / 10;

export type EngineOutput = {
  health: HealthCheck[];
  recs: RecDraft[];
  priors: Record<string, unknown>;
  adProducts: Map<string, { productId: string; source: string }>;
  concepts: Map<string, string>;
  productSummaries: Record<string, unknown>[];
  stats: Record<string, unknown>;
  /** Realized money of an entity over [from, to]: spend, orders, delivered, profit (delivered margin − losses − spend). */
  measure: (entityType: string, entityId: string, from: string, to: string) => { spend: number; orders: number; delivered: number; profit: number; conversations: number };
};

export function runEngine(data: EngineData, t: EngineThresholds, opts: { runKind: "live" | "backtest" }): EngineOutput {
  const { asOf } = data;
  const d14 = addDays(asOf, -13);
  const d7 = addDays(asOf, -6);
  const d3 = addDays(asOf, -2);
  const d60 = addDays(asOf, -59);

  // ── 1. Ad → product ──────────────────────────────────────────────────────
  const adProducts = new Map<string, { productId: string; source: string }>();
  const adIds = new Set<string>([...data.ads.keys(), ...data.insights.map((i) => i.adId), ...data.conversations.keys()]);
  const orderVotes = new Map<string, Map<string, number>>();
  for (const o of data.orders) {
    if (!o.adId || !o.productId) continue;
    const m = orderVotes.get(o.adId) ?? new Map<string, number>();
    m.set(o.productId, (m.get(o.productId) ?? 0) + 1);
    orderVotes.set(o.adId, m);
  }
  const top = (m: Map<string, number> | undefined) => {
    if (!m || m.size === 0) return null;
    return [...m.entries()].sort((a, b) => b[1] - a[1])[0][0];
  };
  for (const ad of adIds) {
    const meta = data.ads.get(ad);
    if (meta?.product_id && meta.product_source === "link" && data.products.has(meta.product_id)) {
      adProducts.set(ad, { productId: meta.product_id, source: "link" });
      continue;
    }
    const c = top(data.convProducts.get(ad));
    if (c && data.products.has(c)) {
      adProducts.set(ad, { productId: c, source: "conversations" });
      continue;
    }
    const o = top(orderVotes.get(ad));
    if (o && data.products.has(o)) adProducts.set(ad, { productId: o, source: "orders" });
    else if (meta?.product_id && data.products.has(meta.product_id)) adProducts.set(ad, { productId: meta.product_id, source: meta.product_source ?? "previous" });
  }
  const productOf = (ad: string) => adProducts.get(ad)?.productId ?? null;

  // ── 2. Per-ad daily series ───────────────────────────────────────────────
  const adSeries = new Map<string, Series>();
  const sOf = (ad: string) => {
    let s = adSeries.get(ad);
    if (!s) adSeries.set(ad, (s = new Map()));
    return s;
  };
  const adMetaIds = new Map<string, { adsetId: string | null; campaignId: string | null }>();
  for (const i of data.insights) {
    const f = emptyFact();
    f.spend = i.spend;
    f.impr = i.impressions;
    f.v3s = i.v3s ?? 0;
    f.hasVideo = i.v3s != null && i.v3s > 0;
    f.freqImpr = (i.frequency ?? 0) * i.impressions;
    f.metaConv = i.metaConv ?? 0;
    seriesAdd(sOf(i.adId), i.day, f);
    if (!adMetaIds.has(i.adId)) adMetaIds.set(i.adId, { adsetId: i.adsetId, campaignId: i.campaignId });
  }
  for (const [ad, days] of data.conversations) {
    for (const [day, n] of days) {
      const f = emptyFact();
      f.conv = n;
      seriesAdd(sOf(ad), day, f);
    }
  }
  // Product → its ads' conversations per day (for allocation).
  const productAds = new Map<string, Set<string>>();
  for (const [ad, p] of adProducts) {
    const set = productAds.get(p.productId) ?? new Set<string>();
    set.add(ad);
    productAds.set(p.productId, set);
  }
  const convOn = (ad: string, from: string, to: string) => {
    let n = 0;
    for (const [day, c] of data.conversations.get(ad) ?? []) if (day >= from && day <= to) n += c;
    return n;
  };
  let attributedN = 0;
  let unattributedN = 0;
  let unallocatedN = 0;
  const productUnallocated = new Map<string, Series>();
  for (const o of data.orders) {
    if (o.adId) {
      attributedN++;
      seriesAdd(sOf(o.adId), o.day, orderFact(o, productOf(o.adId), 1));
      continue;
    }
    unattributedN++;
    if (!o.productId) continue;
    const ads = [...(productAds.get(o.productId) ?? [])];
    // Share of the product's conversations that day, else over the 7 days before.
    let shares = ads.map((a) => convOn(a, o.day, o.day));
    let total = shares.reduce((s, x) => s + x, 0);
    if (total === 0) {
      shares = ads.map((a) => convOn(a, addDays(o.day, -6), o.day));
      total = shares.reduce((s, x) => s + x, 0);
    }
    if (total === 0) {
      unallocatedN++;
      const s = productUnallocated.get(o.productId) ?? new Map();
      seriesAdd(s, o.day, orderFact(o, o.productId, 1));
      productUnallocated.set(o.productId, s);
      continue;
    }
    ads.forEach((a, k) => {
      if (shares[k] > 0) seriesAdd(sOf(a), o.day, orderFact(o, o.productId, shares[k] / total));
    });
  }

  // Product series = its ads' series (allocated orders included).
  const productSeries = new Map<string, Series>();
  for (const [pid, ads] of productAds) {
    const s: Series = new Map();
    for (const a of ads) for (const [day, f] of adSeries.get(a) ?? []) seriesAdd(s, day, f);
    productSeries.set(pid, s);
  }

  // ── 3. Account priors and baselines (last 60 days) ────────────────────────
  const prodAgg60 = new Map<string, Fact>();
  for (const [pid, s] of productSeries) prodAgg60.set(pid, agg(s, asOf, { from: d60 }));
  const groups = [...prodAgg60.values()];
  const pcPrior = fitBetaPrior(groups.map((g) => ({ s: g.conf, n: g.confN })), t.prior_cap_product);
  const pdPrior = fitBetaPrior(groups.map((g) => ({ s: g.deliv, n: g.delivN })), t.prior_cap_product);
  const potPrior = fitBetaPrior(groups.map((g) => ({ s: Math.min(g.orders, g.conv), n: g.conv })), t.prior_cap_product);
  const acc60 = emptyFact();
  for (const g of groups) addInto(acc60, g);
  const accLam = acc60.spend > 0 ? acc60.conv / acc60.spend : 0.01;
  const fees = data.orders.filter((o) => o.delivered && o.day >= d60).map((o) => o.fee);
  const medianFee = percentile(fees, 0.5) ?? 250;

  const adAgg14 = new Map<string, Fact>();
  for (const [ad, s] of adSeries) adAgg14.set(ad, agg(s, asOf, { from: d14 }));
  const hookRates: number[] = [];
  const convRates: number[] = [];
  const cpms: number[] = [];
  for (const f of adAgg14.values()) {
    if (f.impr < t.fair_test_impressions) continue;
    if (f.hasVideo) hookRates.push(f.v3s / f.impr);
    convRates.push(f.conv / f.impr);
    if (f.spend > 0) cpms.push((f.spend / f.impr) * 1000);
  }
  const hookP25 = percentile(hookRates, 0.25);
  const convP25 = percentile(convRates, 0.25);
  const cpmMedian = percentile(cpms, 0.5);
  const prodRates = groups.filter((g) => g.confN >= 10);
  const pcP25 = percentile(prodRates.map((g) => g.conf / g.confN), 0.25);
  const pdP25 = percentile(groups.filter((g) => g.delivN >= 10).map((g) => g.deliv / g.delivN), 0.25);
  const lamP25 = percentile(groups.filter((g) => g.spend > 500).map((g) => g.conv / g.spend), 0.25);
  const usdSum = data.insights.reduce((x, i) => x + i.spendUsd, 0);
  const accountFx = usdSum > 0 ? data.insights.reduce((x, i) => x + i.spend, 0) / usdSum : 43;
  const acc28 = emptyFact();
  for (const s of productSeries.values()) addInto(acc28, agg(s, asOf, { from: addDays(asOf, -27) }));
  const accCostPerOrder = acc28.orders > 0 ? acc28.spend / acc28.orders : null;

  const priors = {
    as_of: asOf,
    window_days: 60,
    p_confirm: pcPrior,
    p_deliver: pdPrior,
    p_order_per_conversation: potPrior,
    conversations_per_mru: accLam,
    median_delivery_fee: medianFee,
    hook_rate_p25: hookP25,
    conversation_rate_p25: convP25,
    cpm_median_mru: cpmMedian,
    confirm_rate_p25: pcP25,
    deliver_rate_p25: pdP25,
    conversations_per_mru_p25: lamP25,
    account_cost_per_order_28d: accCostPerOrder,
  };

  // ── 4. Health gate ───────────────────────────────────────────────────────
  // Baselines start where our own conversation records start (clicks since 2026-09-14).
  let firstConvDay = asOf;
  for (const days of data.conversations.values()) for (const d of days.keys()) if (d < firstConvDay) firstConvDay = d;
  const histFrom = firstConvDay > d60 ? firstConvDay : d60;
  const health: HealthCheck[] = [];
  const h = data.health ?? ({} as EngineData["health"]);
  {
    const latestDate = h.insights_latest_date;
    const latestAsOf = h.insights_latest_as_of;
    let status: HealthStatus = "unknown";
    let ageHours: number | null = null;
    if (latestDate && latestAsOf) {
      ageHours = opts.runKind === "backtest" ? 0 : (Date.now() - Date.parse(latestAsOf)) / 3_600_000;
      const lagDays = daysBetween(latestDate, asOf);
      status = opts.runKind === "backtest" ? "green" : ageHours <= 30 && lagDays <= 1 ? "green" : ageHours <= 54 ? "yellow" : "red";
    } else status = "red";
    health.push({ key: "insights_freshness", scope: "account", status, value: ageHours != null ? r1(ageHours) : null, detail: { latest_date: latestDate, latest_as_of: latestAsOf } });
  }
  {
    let adSpend = 0;
    let accSpend = 0;
    for (const i of data.insights) if (i.day >= d7 && i.day <= addDays(asOf, -1)) adSpend += i.spend;
    for (const [day, amt] of Object.entries(h.account_spend ?? {})) if (day >= d7 && day <= addDays(asOf, -1)) accSpend += Number(amt);
    const gap = accSpend > 0 ? Math.abs(adSpend - accSpend) / accSpend : null;
    health.push({
      key: "spend_reconciliation",
      scope: "account",
      status: gap == null ? (adSpend > 0 ? "yellow" : "unknown") : gap <= 0.05 ? "green" : gap <= 0.15 ? "yellow" : "red",
      value: gap != null ? pct(gap) : null,
      detail: { ad_level_mru: r0(adSpend), account_mru: r0(accSpend), days: "7 (to yesterday)" },
    });
  }
  {
    const sumConv = (from: string, to: string) => {
      let ours = 0;
      let meta = 0;
      for (const s of adSeries.values()) for (const [day, f] of s) if (day >= from && day <= to) { ours += f.conv; meta += f.metaConv; }
      return { ours, meta };
    };
    const now = sumConv(d7, asOf);
    const hist = sumConv(histFrom, addDays(asOf, -7));
    const rNow = now.meta > 0 ? now.ours / now.meta : null;
    const rHist = hist.meta > 0 ? hist.ours / hist.meta : null;
    const rel = rNow != null && rHist ? rNow / rHist : null;
    health.push({
      key: "attribution_coverage",
      scope: "account",
      status: rel == null ? "unknown" : rel >= 0.8 && rel <= 1.25 ? "green" : rel >= 0.6 && rel <= 1.6 ? "yellow" : "red",
      value: rel != null ? r1(rel * 100) : null,
      detail: { ours_7d: now.ours, meta_7d: now.meta, ratio_7d: rNow != null ? r1(rNow * 100) : null, ratio_history: rHist != null ? r1(rHist * 100) : null },
    });
  }
  {
    const share = (from: string, to: string) => {
      const os = data.orders.filter((o) => o.day >= from && o.day <= to);
      return os.length ? os.filter((o) => o.adId).length / os.length : null;
    };
    const now = share(d7, asOf);
    const base = share(histFrom, addDays(asOf, -7));
    const drop = now != null && base != null ? base - now : null;
    health.push({
      key: "order_coverage",
      scope: "account",
      status: drop == null ? "unknown" : drop <= 0.07 ? "green" : drop <= 0.15 ? "yellow" : "red",
      value: now != null ? pct(now) : null,
      detail: { share_7d: now != null ? pct(now) : null, baseline: base != null ? pct(base) : null },
    });
  }
  {
    let spendAll = 0;
    let spendUnmapped = 0;
    let unmappedAds = 0;
    for (const [ad, f] of adAgg14) {
      const f7 = agg(adSeries.get(ad), asOf, { from: d7 });
      if (f7.spend <= 0) continue;
      spendAll += f7.spend;
      if (!productOf(ad)) {
        spendUnmapped += f7.spend;
        unmappedAds++;
      }
      void f;
    }
    const share = spendAll > 0 ? spendUnmapped / spendAll : 0;
    health.push({
      key: "product_mapping",
      scope: "account",
      status: share < t.mapping_red_share ? "green" : "red",
      value: pct(share),
      detail: { unmapped_ads: unmappedAds, unmapped_spend_mru: r0(spendUnmapped), blocks: "unmapped_ads_only" },
    });
  }
  {
    const ev = h.meta_events ?? {};
    const ok = (k: string) => Number(ev[`${k}:success`] ?? 0);
    const failed = Object.entries(ev).filter(([k]) => k.endsWith(":failed")).reduce((s, [, v]) => s + Number(v), 0);
    // Orders resolved in the same 30 days (by their creation day, a proxy).
    const os = data.orders.filter((o) => o.day >= addDays(asOf, -29));
    const delivered = os.filter((o) => o.delivered).length;
    const confirmed = os.filter((o) => o.confirmed).length;
    const cancels = os.filter((o) => o.cancelled || o.returned).length;
    const ratio = (a: number, b: number) => (b > 0 ? a / b : null);
    const rp = ratio(ok("purchase"), delivered);
    const rl = ratio(ok("lead_submitted"), confirmed);
    const rc = ratio(ok("cancelled_lead"), cancels);
    const off = [rp, rl, rc].filter((x) => x != null && (x < 0.5 || x > 1.5)).length;
    health.push({
      key: "capi_health",
      scope: "account",
      status: failed > 0 || off > 0 ? "yellow" : "green",
      value: failed,
      detail: {
        note: "Purchase since 2026-12-25 only; older orders are not expected to match",
        purchase_vs_delivered: rp != null ? pct(rp) : null,
        lead_vs_confirmed: rl != null ? pct(rl) : null,
        cancelled_lead_vs_cancels: rc != null ? pct(rc) : null,
        failures_30d: failed,
      },
    });
  }
  {
    const linked = data.orders.filter((o) => o.day >= addDays(asOf, -29) && (o.adId || o.createdBeforeClick));
    const bad = linked.filter((o) => o.createdBeforeClick).length;
    const share = linked.length ? bad / linked.length : 0;
    health.push({
      key: "temporal_order",
      scope: "account",
      status: share < t.temporal_red_share ? "green" : "red",
      value: pct(share),
      detail: { orders_before_click: bad, linked_orders: linked.length },
    });
  }
  {
    const adSpend30 = data.insights.filter((i) => i.day >= addDays(asOf, -29)).reduce((s, i) => s + i.spend, 0);
    const paid = Number(h.treasury_ads ?? 0);
    const gap = adSpend30 > 0 ? (adSpend30 - paid) / adSpend30 : null;
    health.push({
      key: "treasury_gap",
      scope: "account",
      status: gap == null ? "unknown" : Math.abs(gap) <= 0.3 ? "green" : "yellow",
      value: gap != null ? pct(gap) : null,
      detail: { ad_spend_30d_mru: r0(adSpend30), treasury_ad_payments_30d_mru: r0(paid) },
    });
  }
  // Sudden collapse per product.
  const collapsed = new Set<string>();
  for (const [pid, s] of productSeries) {
    const now = agg(s, asOf, { from: d3 });
    const before = agg(s, addDays(asOf, -3), { from: addDays(asOf, -16) });
    const convAvg3 = (before.conv / 14) * 3;
    const ordAvg3 = (before.orders / 14) * 3;
    if (now.orders === 0 && ordAvg3 >= 3 && now.conv >= Math.max(15, 0.5 * convAvg3)) {
      collapsed.add(pid);
      health.push({ key: "sudden_collapse", scope: "product", productId: pid, status: "red", value: 0, detail: { conversations_3d: now.conv, orders_usual_3d: r1(ordAvg3) } });
    }
  }
  const accountRed = health.filter((c) => c.scope === "account" && c.status === "red" && c.key !== "product_mapping");

  // ── 5. Concepts (perceptual hash) ────────────────────────────────────────
  const concepts = groupConcepts(
    [...adIds].map((ad) => {
      const m = data.ads.get(ad);
      return { ad_id: ad, phash: m?.thumb_phash ?? null, asset: m?.video_id ?? m?.image_hash ?? null };
    }),
  );

  // ── 6. Edits → freeze windows ────────────────────────────────────────────
  const freezeUntil = new Map<string, string>(); // adset → last frozen day
  const adsetOfAd = (ad: string) => data.ads.get(ad)?.adset_id ?? adMetaIds.get(ad)?.adsetId ?? null;
  const campaignOfAdset = new Map<string, string | null>();
  for (const [ad] of adSeries) {
    const as = adsetOfAd(ad);
    if (as) campaignOfAdset.set(as, data.ads.get(ad)?.campaign_id ?? adMetaIds.get(ad)?.campaignId ?? null);
  }
  for (const e of data.edits) {
    if (!e.significant) continue;
    const day = e.edited_at.slice(0, 10);
    if (day > asOf) continue;
    const end = addDays(day, t.freeze_days);
    if (end < asOf) continue;
    const targets = e.adset_id.startsWith("campaign:")
      ? [...campaignOfAdset.entries()].filter(([, c]) => c === e.adset_id.slice(9)).map(([a]) => a)
      : [e.adset_id];
    for (const a of targets) if ((freezeUntil.get(a) ?? "") < end) freezeUntil.set(a, end);
  }
  for (const [as, snap] of data.adsets) {
    if (snap.created_time) {
      const day = snap.created_time.slice(0, 10);
      const end = addDays(day, t.freeze_days);
      if (day <= asOf && end >= asOf && (freezeUntil.get(as) ?? "") < end) freezeUntil.set(as, end);
    }
  }

  // ── 7. Per product: model, rules, precedence ─────────────────────────────
  const recs: RecDraft[] = [];
  const productSummaries: Record<string, unknown>[] = [];
  const seasonal = data.seasons.find((s) => s.starts_on <= asOf && s.ends_on >= asOf) ?? null;

  if (accountRed.length) {
    recs.push(
      mk({
        scope: "account", productId: null, adId: null, adsetId: null, campaignId: null, stage: "health", rule: "health_red", family: "health",
        reason: { checks: accountRed.map((c) => c.key).join(", ") }, confidence: 1, forecastProb: null, impact: 0,
        wouldChange: "عودة فحوص البيانات إلى الأخضر", reviewDays: 1, transition: null, status: "open", entityType: "account", entityId: "account",
      }),
    );
  }

  for (const [pid, s] of productSeries) {
    const product = data.products.get(pid);
    if (!product) continue;
    const ads = [...(productAds.get(pid) ?? [])];
    const p14 = agg(s, asOf, { from: d14 });
    if (p14.spend <= 0 && p14.conv <= 0) continue; // not advertised lately

    // Posteriors (product: half-life 21, prior strength ≤ 100).
    const pw = agg(s, asOf, { halfLife: t.half_life_product });
    const unal = agg(productUnallocated.get(pid), asOf, { halfLife: t.half_life_product });
    const ev = emptyFact();
    addInto(ev, pw);
    addInto(ev, unal);
    const pc: BetaPrior = { a: pcPrior.a + ev.conf, b: pcPrior.b + Math.max(ev.confN - ev.conf, 0), mean: 0, strength: 0 };
    const pd: BetaPrior = { a: pdPrior.a + ev.deliv, b: pdPrior.b + Math.max(ev.delivN - ev.deliv, 0), mean: 0, strength: 0 };
    const potS = Math.min(pw.orders, pw.conv);
    const pot: BetaPrior = { a: potPrior.a + potS, b: potPrior.b + Math.max(pw.conv - potS, 0), mean: 0, strength: 0 };
    const lamShape = 2 + pw.conv;
    const lamRate = 2 / Math.max(accLam, 1e-6) + pw.spend;
    const deliveredMargin = ev.deliv > 0.5 ? ev.margin / ev.deliv : product.price - product.cost - medianFee;
    const loss = ev.lossN > 0.5 ? ev.loss / ev.lossN : 0;
    const pcMean = pc.a / (pc.a + pc.b);
    const pdMean = pd.a / (pd.a + pd.b);
    const potMean = pot.a / (pot.a + pot.b);
    const lamMean = lamShape / lamRate;
    const cpaMax = pcMean * (pdMean * deliveredMargin - (1 - pdMean) * loss);
    const last3 = agg(s, asOf, { from: d3 });
    const dailySpend = last3.spend > 0 ? last3.spend / 3 : p14.spend / 14;
    const sim = simulate(
      { spend: Math.max(dailySpend, 1), lam: { shape: lamShape, rate: lamRate }, pot, pc, pd, margin: deliveredMargin, loss, seed: `${asOf}:product:${pid}`, draws: t.draws },
      t,
    );
    // Break-even margin at the account's current cost per order.
    const breakEven =
      accCostPerOrder != null && pcMean * pdMean > 0
        ? accCostPerOrder / (pcMean * pdMean) + medianFee + ((1 - pdMean) / pdMean) * loss
        : null;

    productSummaries.push({
      product_id: pid,
      name: product.name,
      test_status: product.test_status,
      spend_14d: r0(p14.spend),
      conversations_14d: r0(p14.conv),
      orders_14d: r1(p14.orders),
      confirmed_14d: r1(p14.conf),
      delivered_14d: r1(p14.deliv),
      cross_revenue_14d: r0(p14.cross),
      p_confirm: pct(pcMean),
      p_deliver: pct(pdMean),
      orders_per_conversation: pct(potMean),
      conversations_per_mru: lamMean,
      margin_per_delivered: r0(deliveredMargin),
      cpa_max: r0(cpaMax),
      break_even_margin: breakEven != null ? r0(breakEven) : null,
      daily_spend: r0(dailySpend),
      prob_profit: pct(sim.pPos),
      expected_daily_profit: r0(sim.mean),
      verdict_final: sim.final,
      seasonal: seasonal?.name_ar ?? null,
    });

    const out: RecDraft[] = [];
    const stage = (rs: RecDraft[]) => {
      if (rs.length) out.push(...rs);
      return rs.length > 0;
    };

    // (a) health red for this product
    if (accountRed.length) continue;
    if (collapsed.has(pid)) {
      recs.push(
        mk({
          scope: "product", productId: pid, adId: null, adsetId: null, campaignId: null, stage: "health", rule: "health_red_product", family: "health",
          reason: { product: product.name, conversations_3d: r0(last3.conv), orders_3d: 0 }, confidence: 1, forecastProb: null, impact: 0,
          wouldChange: "عودة الطلبات المسجلة مع المحادثات", reviewDays: 1, transition: null, status: "open", entityType: "product", entityId: pid,
        }),
      );
      continue;
    }

    // Ads of the product with their own model.
    type AdCtx = { ad: string; adset: string | null; campaign: string | null; f14: Fact; f7: Fact; active: boolean; spendSinceOrder: number; dailySpend: number; adSim: SimResult | null };
    const adCtx: AdCtx[] = ads.map((ad) => {
      const sa = adSeries.get(ad);
      const f14 = agg(sa, asOf, { from: d14 });
      const f7 = agg(sa, asOf, { from: d7 });
      const l3 = agg(sa, asOf, { from: d3 });
      // Spend since the ad's last effective order (not cancelled), in the last 30 days.
      let spendSince = 0;
      const days = [...(sa?.entries() ?? [])].filter(([d]) => d >= addDays(asOf, -29)).sort((a, b) => (a[0] < b[0] ? 1 : -1));
      for (const [, f] of days) {
        if (f.activeOrders > 0.25) break;
        spendSince += f.spend;
      }
      const adw = agg(sa, asOf, { halfLife: t.half_life_product });
      const adPotPrior = centeredPrior(potMean, pot.a + pot.b, t.prior_cap_fatigue);
      const s2 = Math.min(adw.orders, adw.conv);
      const adSim =
        l3.spend > 0
          ? simulate(
              {
                spend: l3.spend / 3,
                lam: { shape: 2 + adw.conv, rate: 2 / Math.max(lamMean, 1e-6) + adw.spend },
                pot: { a: adPotPrior.a + s2, b: adPotPrior.b + Math.max(adw.conv - s2, 0), mean: 0, strength: 0 },
                pc, pd, margin: deliveredMargin, loss, seed: `${asOf}:ad:${ad}`, draws: Math.min(t.draws, 4000),
              },
              t,
            )
          : null;
      return { ad, adset: adsetOfAd(ad), campaign: data.ads.get(ad)?.campaign_id ?? adMetaIds.get(ad)?.campaignId ?? null, f14, f7, active: l3.spend > 0, spendSinceOrder: spendSince, dailySpend: l3.spend / 3, adSim };
    });
    const activeAds = adCtx.filter((a) => a.active);
    const activeAdsets = [...new Set(activeAds.map((a) => a.adset).filter((x): x is string => !!x))];
    const frozen = (as: string | null) => (as ? (freezeUntil.get(as) ?? null) : null);
    /** On and spending on each of the last 3 days (a paused or restarted ad set is neither under-delivering nor ready to scale). */
    const deliveringSteadily = (as: string) => {
      const snap0 = data.adsets.get(as);
      if (snap0?.effective_status && snap0.effective_status !== "ACTIVE") return false;
      const list = activeAds.filter((a) => a.adset === as);
      return [0, 1, 2].every((k) => list.some((a) => (adSeries.get(a.ad)?.get(addDays(asOf, -k))?.spend ?? 0) > 0));
    };

    // (b) ad stop-loss
    if (
      stage(
        activeAds
          .filter((a) => cpaMax > 0 && a.spendSinceOrder >= t.stop_loss_cpa_multiple * cpaMax)
          .map((a) =>
            mk({
              scope: "ad", productId: pid, adId: a.ad, adsetId: a.adset, campaignId: a.campaign, stage: "stop_loss", rule: "stop_loss", family: "stop_loss",
              reason: { product: product.name, ad: data.ads.get(a.ad)?.name ?? a.ad, spend_without_order: r0(a.spendSinceOrder), cpa_max: r0(cpaMax), multiple: t.stop_loss_cpa_multiple },
              confidence: 0.9, forecastProb: a.adSim?.pPos ?? null, impact: r0(a.dailySpend),
              wouldChange: `طلب واحد غير ملغى من هذا الإعلان`, reviewDays: 3, transition: null, status: "open", entityType: "ad", entityId: a.ad,
            }),
          ),
      )
    ) {
      recs.push(...out);
      continue;
    }

    // (c) freeze window: every active ad set of the product was created or edited in the last 5 days
    const frozenSets = activeAdsets.filter((as) => frozen(as));
    if (activeAdsets.length > 0 && frozenSets.length === activeAdsets.length) {
      for (const as of frozenSets) {
        out.push(
          mk({
            scope: "adset", productId: pid, adId: null, adsetId: as, campaignId: campaignOfAdset.get(as) ?? null, stage: "freeze", rule: "freeze_wait", family: "freeze",
            reason: { product: product.name, adset: data.adsets.get(as)?.name ?? as, until: frozen(as) as string, freeze_days: t.freeze_days },
            confidence: null, forecastProb: null, impact: 0, wouldChange: "انتهاء نافذة التجميد", reviewDays: Math.max(1, daysBetween(asOf, frozen(as) as string)),
            transition: null, status: "info", entityType: "adset", entityId: as,
          }),
        );
      }
      recs.push(...out);
      continue;
    }

    // Concepts with minimum data (fair test).
    const conceptData = new Map<string, { impr: number; spend: number }>();
    for (const a of adCtx) {
      const all = agg(adSeries.get(a.ad), asOf);
      const key = concepts.get(a.ad) ?? a.ad;
      const c = conceptData.get(key) ?? { impr: 0, spend: 0 };
      c.impr += all.impr;
      c.spend += all.spend;
      conceptData.set(key, c);
    }
    const fairConcepts = [...conceptData.values()].filter((c) => c.impr >= t.fair_test_impressions || (cpaMax > 0 && c.spend >= t.fair_test_cpa_multiple * cpaMax)).length;
    const fairTest = fairConcepts >= t.fair_test_concepts;

    // Fatigue signals per ad (half-life 7, prior ≤ 20).
    const fatigue = new Map<string, number>();
    const declining: string[] = [];
    for (const a of activeAds) {
      const sa = adSeries.get(a.ad);
      if (!sa) continue;
      const days = [...sa.keys()].sort();
      const firstDay = days.find((d) => (sa.get(d)?.impr ?? 0) > 0);
      if (!firstDay || daysBetween(firstDay, asOf) < 14) continue;
      const base = agg(sa, asOf, { from: firstDay, to: addDays(firstDay, 13) });
      if (base.impr < 1000 || base.conv < 5) continue;
      const baseRate = base.conv / base.impr;
      const cur = agg(sa, asOf, { from: d14, halfLife: t.half_life_fatigue });
      const prior = centeredPrior(baseRate, t.prior_cap_fatigue, t.prior_cap_fatigue);
      const u = rng(hashSeed(`${asOf}:fatigue:${a.ad}`));
      let below = 0;
      const nd = 4000;
      for (let i = 0; i < nd; i++) if (beta(u, prior.a + cur.conv, prior.b + Math.max(cur.impr - cur.conv, 0)) < t.fatigue_ratio * baseRate) below++;
      const prob = below / nd;
      const fr7 = a.f7.impr > 0 ? a.f7.freqImpr / a.f7.impr : 0;
      const prev7 = agg(sa, asOf, { from: addDays(asOf, -13), to: addDays(asOf, -7) });
      const frPrev = prev7.impr > 0 ? prev7.freqImpr / prev7.impr : 0;
      if (prob > 0.5) declining.push(a.ad);
      if (prob > t.fatigue_prob && fr7 > frPrev) fatigue.set(a.ad, prob);
    }
    const downstreamStable = (() => {
      const recent = agg(s, asOf, { from: d14 });
      const before = agg(s, addDays(asOf, -14), { from: addDays(asOf, -44) });
      if (recent.confN < 5 || before.confN < 5) return true;
      return recent.conf / recent.confN >= 0.8 * (before.conf / before.confN);
    })();
    const allDeclining = activeAds.length >= 2 && declining.length >= Math.ceil(activeAds.length * 0.7);
    const p7 = agg(s, asOf, { from: d7 });
    const pPrev7 = agg(s, asOf, { from: addDays(asOf, -13), to: addDays(asOf, -7) });
    const freqRising = p7.impr > 0 && pPrev7.impr > 0 && p7.freqImpr / p7.impr > pPrev7.freqImpr / pPrev7.impr;
    const saturated = allDeclining && freqRising && downstreamStable;

    // (d) product verdict
    const verdictRecs: RecDraft[] = [];
    const base = {
      product: product.name,
      prob_profit: pct(sim.pPos),
      expected_daily_profit: r0(sim.mean),
      cpa_max: r0(cpaMax),
      confirm_rate: pct(pcMean),
      deliver_rate: pct(pdMean),
      concepts_tested: fairConcepts,
    };
    const costPerConvBreakEven = potMean * cpaMax;
    if (sim.final && sim.pPos < t.stop_prob && !saturated) {
      if (!fairTest) {
        verdictRecs.push(
          mk({
            scope: "product", productId: pid, adId: null, adsetId: null, campaignId: null, stage: "product", rule: "product_fair_test_needed", family: "product_verdict",
            reason: { ...base, concepts_needed: t.fair_test_concepts - fairConcepts },
            confidence: 1 - sim.pPos, forecastProb: sim.pPos, impact: r0(sim.lContinue),
            wouldChange: `اختبار ${t.fair_test_concepts} مفاهيم مختلفة ببيانات كافية`, reviewDays: 7, transition: null, status: "open", entityType: "product", entityId: pid,
          }),
        );
      } else {
        const noInterest = lamP25 != null && lamMean < lamP25;
        const lowConfirm = pcP25 != null && pcMean < pcP25;
        const lowDeliver = pdP25 != null && pdMean < pdP25;
        // Impossible economics: unprofitable even at the 75th percentile of the account's rates.
        const pc75 = percentile(prodRates.map((g) => g.conf / g.confN), 0.75) ?? pcMean;
        const pd75 = percentile(groups.filter((g) => g.delivN >= 10).map((g) => g.deliv / g.delivN), 0.75) ?? pdMean;
        const impossible = pc75 * (pd75 * deliveredMargin - (1 - pd75) * loss) * potMean * lamMean < 1;
        let rule = "product_stop";
        if (lowConfirm && !noInterest) rule = "product_price_test";
        else if (lowDeliver && !noInterest && !lowConfirm) rule = "product_review_promises";
        else if (impossible && !noInterest) rule = "product_reprice";
        const transition = rule === "product_stop" && (product.test_status === "research" || product.test_status === "winner") ? { from: product.test_status, to: "failed" } : null;
        verdictRecs.push(
          mk({
            scope: "product", productId: pid, adId: null, adsetId: null, campaignId: null, stage: "product", rule, family: "product_verdict",
            reason: { ...base, break_even_cost_per_conversation: r1(costPerConvBreakEven) },
            confidence: 1 - sim.pPos, forecastProb: sim.pPos, impact: r0(sim.lContinue),
            wouldChange: `تكلفة محادثة أقل من ${r0(costPerConvBreakEven)} أوقية أو معدل تأكيد أعلى من ${pct(Math.min(pcMean * 1.3, 0.99))}٪`,
            reviewDays: 7, transition, status: "open", entityType: "product", entityId: pid,
          }),
        );
      }
    } else if (sim.final && sim.pPos >= t.scale_prob && product.test_status === "research" && fairTest) {
      verdictRecs.push(
        mk({
          scope: "product", productId: pid, adId: null, adsetId: null, campaignId: null, stage: "product", rule: "product_winner", family: "product_verdict",
          reason: base, confidence: sim.pPos, forecastProb: sim.pPos, impact: r0(Math.max(sim.mean, 0)),
          wouldChange: `انخفاض احتمال الربح تحت ${pct(t.scale_prob)}٪`, reviewDays: 7, transition: { from: "research", to: "winner" }, status: "open", entityType: "product", entityId: pid,
        }),
      );
    }
    if (stage(verdictRecs)) {
      recs.push(...out);
      continue;
    }

    // (e) creative
    const creative: RecDraft[] = [];
    if (!allDeclining) {
      for (const a of activeAds) {
        if (frozen(a.adset)) continue;
        const f = a.f14;
        const name = data.ads.get(a.ad)?.name ?? a.ad;
        const adImpact = r0(a.dailySpend * Math.max(lamMean, 0) * potMean * Math.max(cpaMax, 0) * 0.25);
        const fp = fatigue.get(a.ad);
        if (fp != null && downstreamStable) {
          creative.push(
            mk({
              scope: "ad", productId: pid, adId: a.ad, adsetId: a.adset, campaignId: a.campaign, stage: "creative", rule: "creative_fatigue", family: "creative",
              reason: { product: product.name, ad: name, fatigue_prob: pct(fp), ratio: pct(t.fatigue_ratio) }, confidence: fp, forecastProb: a.adSim?.pPos ?? null,
              impact: adImpact, wouldChange: "عودة معدل المحادثات إلى مستواه الأول", reviewDays: 7, transition: null, status: "open", entityType: "ad", entityId: a.ad,
            }),
          );
          continue;
        }
        if (f.impr < t.fair_test_impressions) continue;
        const cr = f.conv / f.impr;
        const isVideo = (data.ads.get(a.ad)?.format ?? (f.hasVideo ? "video" : "image")) === "video";
        const hook = isVideo && f.impr > 0 ? f.v3s / f.impr : null;
        if (isVideo && hook != null && hookP25 != null && hook < hookP25) {
          creative.push(
            mk({
              scope: "ad", productId: pid, adId: a.ad, adsetId: a.adset, campaignId: a.campaign, stage: "creative", rule: "creative_weak_hook", family: "creative",
              reason: { product: product.name, ad: name, hook_rate: pct(hook), hook_p25: pct(hookP25) }, confidence: 0.75, forecastProb: a.adSim?.pPos ?? null,
              impact: adImpact, wouldChange: `معدل مشاهدة 3 ثوانٍ فوق ${pct(hookP25)}٪`, reviewDays: 7, transition: null, status: "open", entityType: "ad", entityId: a.ad,
            }),
          );
        } else if (!isVideo && convP25 != null && cr < convP25) {
          creative.push(
            mk({
              scope: "ad", productId: pid, adId: a.ad, adsetId: a.adset, campaignId: a.campaign, stage: "creative", rule: "creative_weak_hook", family: "creative",
              reason: { product: product.name, ad: name, conversation_rate: r1(cr * 10000), conversation_rate_p25: r1(convP25 * 10000), per: 10000 },
              confidence: 0.75, forecastProb: a.adSim?.pPos ?? null, impact: adImpact,
              wouldChange: `أكثر من ${r1(convP25 * 10000)} محادثة لكل 10000 ظهور`, reviewDays: 7, transition: null, status: "open", entityType: "ad", entityId: a.ad,
            }),
          );
        } else if (isVideo && convP25 != null && cr < convP25) {
          creative.push(
            mk({
              scope: "ad", productId: pid, adId: a.ad, adsetId: a.adset, campaignId: a.campaign, stage: "creative", rule: "creative_weak_cta", family: "creative",
              reason: { product: product.name, ad: name, hook_rate: hook != null ? pct(hook) : null, conversation_rate: r1(cr * 10000), conversation_rate_p25: r1(convP25 * 10000), per: 10000 },
              confidence: 0.7, forecastProb: a.adSim?.pPos ?? null, impact: adImpact,
              wouldChange: `أكثر من ${r1(convP25 * 10000)} محادثة لكل 10000 ظهور`, reviewDays: 7, transition: null, status: "open", entityType: "ad", entityId: a.ad,
            }),
          );
        }
      }
    }
    if (stage(creative)) {
      recs.push(...out);
      continue;
    }

    // (f) settings
    const settings: RecDraft[] = [];
    if (saturated) {
      settings.push(
        mk({
          scope: "product", productId: pid, adId: null, adsetId: null, campaignId: null, stage: "settings", rule: "settings_saturation", family: "settings",
          reason: { product: product.name, declining_ads: declining.length, active_ads: activeAds.length, confirm_rate: pct(pcMean) },
          confidence: 0.7, forecastProb: sim.pPos, impact: r0(Math.abs(sim.mean) * 0.1), wouldChange: "توقف تراجع الإعلانات أو ثبات التكرار",
          reviewDays: 7, transition: null, status: "open", entityType: "product", entityId: pid,
        }),
      );
    }
    for (const as of activeAdsets) {
      if (frozen(as)) continue;
      const snap = data.adsets.get(as);
      const asAds = activeAds.filter((a) => a.adset === as);
      const f7 = emptyFact();
      const fPrev = emptyFact();
      for (const a of asAds) {
        addInto(f7, a.f7);
        addInto(fPrev, agg(adSeries.get(a.ad), asOf, { from: addDays(asOf, -20), to: addDays(asOf, -7) }));
      }
      const cpm = f7.impr > 0 ? (f7.spend / f7.impr) * 1000 : null;
      const cpc7 = f7.conv > 0 ? f7.spend / f7.conv : null;
      const cpcPrev = fPrev.conv > 0 ? fPrev.spend / fPrev.conv : null;
      const asName = snap?.name ?? as;
      const common = { scope: "adset" as const, productId: pid, adId: null, adsetId: as, campaignId: snap?.campaign_id ?? campaignOfAdset.get(as) ?? null, stage: "settings", family: "settings", transition: null, status: "open" as const, entityType: "adset" as const, entityId: as };
      if (cpm != null && cpmMedian != null && cpc7 != null && cpcPrev != null && cpc7 > cpcPrev * 1.25 && cpm > t.cpm_multiple * cpmMedian) {
        settings.push(mk({ ...common, rule: "settings_broaden_cpm", reason: { product: product.name, adset: asName, cpm: r0(cpm), cpm_median: r0(cpmMedian), cost_per_conversation: r1(cpc7), cost_per_conversation_before: r1(cpcPrev) }, confidence: 0.65, forecastProb: sim.pPos, impact: r0(f7.spend / 7 * 0.15), wouldChange: `تكلفة ألف ظهور تحت ${r0(t.cpm_multiple * cpmMedian)} أوقية`, reviewDays: 7 }));
        continue;
      }
      const budgetMru = snap?.daily_budget_usd != null && snap.budget_source === "adset" ? snap.daily_budget_usd * accountFx : null;
      const spend3 = asAds.reduce((s2, a) => s2 + a.dailySpend, 0);
      // Only an ad set that is on and spent on each of the last 3 days (a paused or restarted one is not under-delivering).
      const spentEveryDay = deliveringSteadily(as);
      const asActive = !snap?.effective_status || snap.effective_status === "ACTIVE";
      const roi14 = p14.spend > 0 ? (p14.margin - p14.loss - p14.spend) / p14.spend : 0;
      if (asActive && spentEveryDay && budgetMru != null && budgetMru > 0 && spend3 < t.underdelivery_share * budgetMru) {
        const capped = snap?.has_cap === true;
        settings.push(mk({ ...common, rule: capped ? "settings_underdelivery_cap" : "settings_underdelivery_broaden", reason: { product: product.name, adset: asName, daily_spend: r0(spend3), daily_budget: r0(budgetMru), share: pct(spend3 / budgetMru), bid_strategy: snap?.bid_strategy ?? null }, confidence: 0.7, forecastProb: sim.pPos, impact: r0(Math.max(roi14, 0) * (budgetMru - spend3) * 0.5), wouldChange: `صرف أكثر من ${pct(t.underdelivery_share)}٪ من الميزانية`, reviewDays: 7 }));
        continue;
      }
      const goal = (snap?.optimization_goal ?? "").toUpperCase();
      if ((goal === "CONVERSATIONS" || goal === "REPLIES") && pcP25 != null && pcMean < pcP25) {
        settings.push(mk({ ...common, rule: "settings_switch_purchase", reason: { product: product.name, adset: asName, optimization_goal: goal, confirm_rate: pct(pcMean), confirm_rate_p25: pct(pcP25) }, confidence: 0.6, forecastProb: sim.pPos, impact: r0(Math.abs(sim.mean) * 0.1), wouldChange: `معدل تأكيد فوق ${pct(pcP25)}٪`, reviewDays: 7 }));
      }
    }
    if (activeAdsets.length >= 3 && settings.length === 0) {
      const small = activeAdsets.filter((as) => activeAds.filter((a) => a.adset === as).reduce((s2, a) => s2 + a.dailySpend, 0) < Math.max(cpaMax, 1));
      if (small.length >= 3) {
        settings.push(mk({ scope: "product", productId: pid, adId: null, adsetId: null, campaignId: null, stage: "settings", rule: "settings_consolidate_test", family: "settings", reason: { product: product.name, small_adsets: small.length, cpa_max: r0(cpaMax) }, confidence: 0.5, forecastProb: sim.pPos, impact: 0, wouldChange: "نتيجة الاختبار المقارن", reviewDays: 14, transition: null, status: "open", entityType: "product", entityId: pid }));
      }
    }
    if (stage(settings)) {
      recs.push(...out);
      continue;
    }

    // (g) scaling
    const scaling: RecDraft[] = [];
    if (sim.pPos >= t.scale_prob && fatigue.size === 0) {
      const best = activeAdsets
        .filter((as) => !frozen(as) && deliveringSteadily(as))
        .map((as) => {
          const list = activeAds.filter((a) => a.adset === as);
          const ev2 = list.reduce((s2, a) => s2 + (a.adSim?.mean ?? 0), 0);
          const pp = list.length ? Math.min(...list.map((a) => a.adSim?.pPos ?? 0)) : 0;
          return { as, ev: ev2, pp, spend: list.reduce((s2, a) => s2 + a.dailySpend, 0) };
        })
        .filter((x) => x.pp >= t.scale_prob)
        .sort((a, b) => b.ev - a.ev)[0];
      if (best) {
        const snap = data.adsets.get(best.as);
        scaling.push(
          mk({
            scope: "adset", productId: pid, adId: null, adsetId: best.as, campaignId: snap?.campaign_id ?? campaignOfAdset.get(best.as) ?? null, stage: "scaling", rule: "scale_up", family: "scaling",
            reason: { product: product.name, adset: snap?.name ?? best.as, prob_profit: pct(best.pp), step: pct(t.scale_step), daily_spend: r0(best.spend), expected_daily_profit: r0(best.ev) },
            confidence: best.pp, forecastProb: best.pp, impact: r0(Math.max(best.ev, 0) * t.scale_step),
            wouldChange: `انخفاض احتمال الربح تحت ${pct(t.scale_prob)}٪ أو ظهور إرهاق`, reviewDays: t.freeze_days, transition: null, status: "open", entityType: "adset", entityId: best.as,
          }),
        );
      }
    }
    if (stage(scaling)) {
      recs.push(...out);
      continue;
    }

    // (h) keep as is
    recs.push(
      mk({
        scope: "product", productId: pid, adId: null, adsetId: null, campaignId: null, stage: "keep", rule: "keep", family: "keep",
        reason: { product: product.name, prob_profit: pct(sim.pPos), expected_daily_profit: r0(sim.mean) }, confidence: null, forecastProb: sim.pPos, impact: 0,
        wouldChange: "تغير احتمال الربح أو ظهور إشارة جديدة", reviewDays: 7, transition: null, status: "info", entityType: "product", entityId: pid,
      }),
    );
  }

  const measure = (entityType: string, entityId: string, from: string, to: string) => {
    const f = emptyFact();
    const addSeries = (sr: Series | undefined) => addInto(f, agg(sr, to, { from, to }));
    if (entityType === "ad") addSeries(adSeries.get(entityId));
    else if (entityType === "adset") {
      for (const [ad, sr] of adSeries) if (adsetOfAd(ad) === entityId) addSeries(sr);
    } else if (entityType === "product") {
      addSeries(productSeries.get(entityId));
      addSeries(productUnallocated.get(entityId));
    } else for (const sr of productSeries.values()) addSeries(sr);
    return { spend: r0(f.spend), orders: r1(f.orders), delivered: r1(f.deliv), profit: r0(f.margin - f.loss - f.spend), conversations: r0(f.conv) };
  };

  return {
    measure,
    health,
    recs,
    priors,
    adProducts,
    concepts,
    productSummaries,
    stats: {
      orders: data.orders.length,
      attributed_orders: attributedN,
      unattributed_orders: unattributedN,
      unallocated_orders: unallocatedN,
      ads: adIds.size,
      products_analyzed: productSummaries.length,
      recommendations: recs.length,
      seasonal: seasonal?.name_ar ?? null,
    },
  };
}

function mk(x: Omit<RecDraft, "action" | "text">): RecDraft {
  const { action, text } = recText(x.rule, x.reason, x.transition);
  return { ...x, action, text };
}

export type { InsightDay };
