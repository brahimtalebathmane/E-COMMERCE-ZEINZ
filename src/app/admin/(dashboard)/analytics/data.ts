import type { SupabaseClient } from "@supabase/supabase-js";
import type { OrderStatus } from "@/types";
import { createServiceClient } from "@/lib/supabase/service";
import { ensureFreshAdSpend, GAP_BACKFILL_WINDOW_DAYS } from "@/lib/analytics/ad-spend-sync";
import { computeUnattributedDaily, type UnattributedDay } from "@/lib/analytics/unattributed-spend";
import { fetchAllRows } from "@/lib/supabase/fetch-all";
import { toProfitExtraLines } from "@/lib/analytics/order-profit-lines";
import {
  buildProductProfitRows,
  sumProfitTotals,
  type ProductProfitRow,
  type ProfitOrderInput,
  type ProfitTotals,
} from "@/lib/analytics/profit";
import {
  buildDailyProfitSeries,
  combineAcrossProducts,
  computeSummary,
  dayKey,
  shiftDateKey,
  type AdSpendDailyInput,
  type CombinedDailyProfit,
  type DailyProductProfit,
  type DashboardSummary,
} from "@/lib/analytics/daily-profit";

export type ProductMetaInput = {
  productId: string;
  name: string;
  costPrice: number | null;
  calculationStartDate: string | null;
  createdAt: string;
};

/** A product's link to Meta: a whole campaign, or one ad set (078). */
export type LinkedCampaign = {
  /** Row id in product_ad_campaigns or product_ad_sets. */
  id: string;
  kind: "campaign" | "adset";
  metaCampaignId: string;
  /** Set when kind = "adset". */
  metaAdSetId: string | null;
  /** Campaign label, or the ad set name as Meta reported it. */
  label: string | null;
};

export type AnalyticsData = {
  rows: ProductProfitRow[];
  totals: ProfitTotals;
  /** Raw shipped-order-relevant orders, so the client can instantly recompute
   * `rows` when a product's calculation-start-date changes, without waiting
   * on a full page reload. */
  orders: ProfitOrderInput[];
  daily: DailyProductProfit[];
  combined: CombinedDailyProfit[];
  /** Raw per-day, per-product ad spend (the same rows `daily` was built from),
   * exposed so the client can rebuild a period-scoped ad-spend map instead of
   * the life-to-date one baked into `rows`/`daily`. */
  adSpendDaily: AdSpendDailyInput[];
  summary: DashboardSummary;
  products: ProductMetaInput[];
  /** Linked campaigns AND ad sets per product. */
  campaignsByProduct: Map<string, LinkedCampaign[]>;
  /** Per day (last GAP_BACKFILL_WINDOW_DAYS): ad account total vs what products
   *  account for. Empty until the account total has been fetched once. */
  unattributedDaily: UnattributedDay[];
  /** Most recent `fetched_at` per product with any cached ad-spend row (for the "as of" note). */
  adSpendFetchedAtByProduct: Map<string, string>;
  adSpendFreshness: { refreshed: boolean; lastError?: string };
  todayKey: string;
  /** True when either the orders or the ad-spend read hit the pagination cap
   *  and may be incomplete — see `fetchAllRows`. Must be surfaced loudly: a
   *  totals figure built from a truncated read cannot be trusted. */
  truncated: boolean;
};

export type LoadAnalyticsResult = { ok: true; data: AnalyticsData } | { ok: false; error: string };

/**
 * Shared data loader for `/admin/analytics` and `/admin/analytics/[productId]`.
 * Reads go through the caller's (cookie/RLS-scoped) client; the live ad-spend
 * refresh (`ensureFreshAdSpend`) runs on its own service-role client since it
 * writes to `product_ad_spend_daily`, which has no client-writable RLS policy.
 */
export async function loadAnalyticsData(
  cookieClient: SupabaseClient,
  countryId?: string,
): Promise<LoadAnalyticsResult> {
  let ownedProductsQuery = cookieClient
    .from("products")
    // Owned-only: affiliate products/orders are excluded from this whole
    // pipeline (including the combined daily chart) so their non-MRU
    // amounts are never summed alongside MRU. See loadAffiliateAnalyticsData.
    .select("id, name_ar, cost_price, profit_calculation_start_date, created_at")
    .eq("fulfillment_type", "owned");
  if (countryId) ownedProductsQuery = ownedProductsQuery.eq("country_id", countryId);

  const [productsRes, campaignsRes, adSetsRes] = await Promise.all([
    ownedProductsQuery,
    cookieClient.from("product_ad_campaigns").select("id, product_id, meta_campaign_id, label"),
    cookieClient.from("product_ad_sets").select("id, product_id, meta_adset_id, meta_campaign_id, label"),
  ]);

  if (productsRes.error) return { ok: false, error: productsRes.error.message };
  if (campaignsRes.error) return { ok: false, error: campaignsRes.error.message };
  if (adSetsRes.error) return { ok: false, error: adSetsRes.error.message };

  const productRows = productsRes.data ?? [];
  const campaignRows = campaignsRes.data ?? [];
  const adSetRows = adSetsRes.data ?? [];
  const ownedProductIds = new Set(productRows.map((p) => String(p.id)));

  const ownedProductIdList = Array.from(ownedProductIds);

  // ensureFreshAdSpend WRITES to product_ad_spend_daily, so the read of that
  // same table below must wait for it to finish (otherwise the read can race
  // ahead and return stale data) — but it doesn't touch `orders` at all, so
  // that fetch is genuinely independent and can run alongside it. Both reads
  // are paginated (fetchAllRows): a plain `.select()` truncates silently past
  // PostgREST's default 1000-row cap, and this store is already over it.
  const [ordersRes, freshness] = await Promise.all([
    fetchAllRows<{
      product_id: string;
      total_price: number;
      status: string;
      ordered_at: string;
      delivery_cost: number | null;
      quantity: number | null;
      unit_cost_price: number | null;
      upsell_items: unknown;
      id: string;
    }>(
      () =>
        cookieClient
          .from("orders")
          .select(
            "id, product_id, total_price, status, ordered_at, delivery_cost, quantity, unit_cost_price, upsell_items",
          )
          .in("product_id", ownedProductIdList)
          // Explicit, not left to RLS: orders_select_admin (042) doesn't hide
          // soft-deleted rows, and money totals must never include them.
          .is("deleted_at", null) as never,
      "id",
    ),
    ensureFreshAdSpend(
      createServiceClient(),
      productRows.map((p) => ({ id: String(p.id), createdAt: String(p.created_at ?? "") })),
    ),
  ]);

  if (ordersRes.error) return { ok: false, error: ordersRes.error };

  const adSpendDailyRes = await fetchAllRows<{
    product_id: string;
    date: string;
    amount: number;
    fetched_at: string | null;
  }>(
    () =>
      cookieClient
        .from("product_ad_spend_daily")
        .select("product_id, date, amount, fetched_at")
        .in("product_id", ownedProductIdList) as never,
    ["date", "product_id"],
  );

  if (adSpendDailyRes.error) return { ok: false, error: adSpendDailyRes.error };

  const products: ProductMetaInput[] = productRows.map((p) => ({
    productId: String(p.id),
    name: String(p.name_ar ?? "—"),
    costPrice: p.cost_price == null ? null : Number(p.cost_price),
    calculationStartDate: p.profit_calculation_start_date
      ? String(p.profit_calculation_start_date).slice(0, 10)
      : null,
    createdAt: String(p.created_at ?? ""),
  }));

  const productMetaMap = new Map(
    products.map((p) => [
      p.productId,
      { name: p.name, costPrice: p.costPrice, calculationStartDate: p.calculationStartDate },
    ]),
  );

  const adSpendDaily = adSpendDailyRes.rows.map((r) => ({
    product_id: String(r.product_id),
    date: String(r.date),
    amount: Number(r.amount) || 0,
  }));

  const adSpendFetchedAtByProduct = new Map<string, string>();
  for (const r of adSpendDailyRes.rows) {
    const productId = String(r.product_id);
    const fetchedAt = String(r.fetched_at ?? "");
    const current = adSpendFetchedAtByProduct.get(productId);
    if (fetchedAt && (!current || fetchedAt > current)) {
      adSpendFetchedAtByProduct.set(productId, fetchedAt);
    }
  }

  const orders: ProfitOrderInput[] = ordersRes.rows.map((o) => ({
    product_id: String(o.product_id),
    total_price: Number(o.total_price) || 0,
    status: o.status as OrderStatus,
    ordered_at: String(o.ordered_at ?? ""),
    delivery_cost: o.delivery_cost == null ? null : Number(o.delivery_cost),
    quantity: o.quantity == null ? 1 : Number(o.quantity),
    unit_cost_price: o.unit_cost_price == null ? null : Number(o.unit_cost_price),
    // 140: the other products of the order (each counted for its own product).
    upsell_items: toProfitExtraLines(o.upsell_items),
  }));

  const rows = buildProductProfitRows({ orders, products: productMetaMap, adSpendDaily });
  const totals = sumProfitTotals(rows);
  const truncated = ordersRes.truncated || adSpendDailyRes.truncated;

  const daily = buildDailyProfitSeries({ orders, products: productMetaMap, adSpendDaily });
  const combined = combineAcrossProducts(daily);
  const todayKey = dayKey(new Date());

  const summary = computeSummary({
    daily,
    combined,
    products: new Map(products.map((p) => [p.productId, { name: p.name, createdAt: p.createdAt }])),
    todayKey,
  });

  const campaignsByProduct = new Map<string, LinkedCampaign[]>();
  for (const c of campaignRows) {
    const pid = String(c.product_id);
    const list = campaignsByProduct.get(pid) ?? [];
    list.push({
      id: String(c.id),
      kind: "campaign",
      metaCampaignId: String(c.meta_campaign_id),
      metaAdSetId: null,
      label: c.label ?? null,
    });
    campaignsByProduct.set(pid, list);
  }
  for (const s of adSetRows) {
    const pid = String(s.product_id);
    const list = campaignsByProduct.get(pid) ?? [];
    list.push({
      id: String(s.id),
      kind: "adset",
      metaCampaignId: String(s.meta_campaign_id),
      metaAdSetId: String(s.meta_adset_id),
      label: s.label ?? null,
    });
    campaignsByProduct.set(pid, list);
  }

  const unattributedRes = await loadUnattributedDaily(cookieClient, todayKey);
  if (!unattributedRes.ok) return { ok: false, error: unattributedRes.error };

  return {
    ok: true,
    data: {
      rows,
      totals,
      orders,
      daily,
      combined,
      adSpendDaily,
      summary,
      products,
      campaignsByProduct,
      unattributedDaily: unattributedRes.days,
      adSpendFetchedAtByProduct,
      adSpendFreshness: freshness,
      todayKey,
      truncated,
    },
  };
}

/**
 * Account total vs attributed spend per day. Attributed = product_ad_spend_daily
 * for EVERY product (all countries, owned and affiliate): the ad account is
 * one, so a product of another market linked to it is not "unattributed".
 * Runs after ensureFreshAdSpend, which also refreshes the account total.
 */
async function loadUnattributedDaily(
  client: SupabaseClient,
  todayKey: string,
): Promise<{ ok: true; days: UnattributedDay[] } | { ok: false; error: string }> {
  const since = shiftDateKey(todayKey, -(GAP_BACKFILL_WINDOW_DAYS - 1));
  const [accountRes, productRes] = await Promise.all([
    fetchAllRows<{ ad_account_id: string; date: string; amount: number; source_amount: number; source_currency: string | null }>(
      () =>
        client
          .from("ad_account_spend_daily")
          .select("ad_account_id, date, amount, source_amount, source_currency")
          .gte("date", since)
          .lte("date", todayKey) as never,
      ["date", "ad_account_id"],
    ),
    fetchAllRows<{ product_id: string; date: string; source_amount: number | null; source_currency: string | null }>(
      () =>
        client
          .from("product_ad_spend_daily")
          .select("product_id, date, source_amount, source_currency")
          .gte("date", since)
          .lte("date", todayKey) as never,
      ["date", "product_id"],
    ),
  ]);
  if (accountRes.error) return { ok: false, error: accountRes.error };
  if (productRes.error) return { ok: false, error: productRes.error };
  return {
    ok: true,
    days: computeUnattributedDaily({
      accountRows: accountRes.rows.map((r) => ({
        date: String(r.date),
        amount: Number(r.amount) || 0,
        source_amount: Number(r.source_amount) || 0,
        source_currency: r.source_currency,
      })),
      productRows: productRes.rows.map((r) => ({
        date: String(r.date),
        source_amount: r.source_amount == null ? null : Number(r.source_amount),
        source_currency: r.source_currency,
      })),
    }),
  };
}

/** Array form of the affiliate product metadata `buildProductProfitRows` needs — ships to the client the same way `ProductMetaInput[]` does for owned products. */
export type AffiliateProductMetaInput = {
  productId: string;
  name: string;
  costPrice: number | null;
  calculationStartDate: string | null;
  affiliateCommissionType: "fixed" | "set_price" | null;
  affiliateFixedCommission: number | null;
  affiliateSellPrice: number | null;
  currency: string | null;
  createdAt: string;
};

export type AffiliateAnalyticsData = {
  orders: ProfitOrderInput[];
  products: AffiliateProductMetaInput[];
  adSpendDaily: AdSpendDailyInput[];
  /** code -> MRU per unit (from `currency_rates`), for converting MRU ad spend
   *  into each affiliate row's own currency. A code absent here cannot be
   *  converted — the row must show "غير متاح", never an invented rate. Plain
   *  object (not Map) so it survives the server->client prop boundary. */
  mruPerUnitByCurrency: Record<string, number>;
  /** True when the orders or ad-spend read hit the pagination cap (see `fetchAllRows`). */
  truncated: boolean;
};

export type LoadAffiliateAnalyticsResult =
  | { ok: true; data: AffiliateAnalyticsData }
  | { ok: false; error: string };

/**
 * Separate loader for affiliate products. Ships raw orders/product-meta/
 * ad-spend — never MRU totals — so the client can run the exact same
 * `buildProductProfitRows` pipeline `AnalyticsView` uses for owned products
 * (currency grouping happens client-side in `AffiliateAnalyticsSection`),
 * which is what lets the period filter recompute instantly there too. Still
 * never combined with the owned/MRU pipeline above and never summed across
 * different affiliate currencies with each other.
 */
export async function loadAffiliateAnalyticsData(
  cookieClient: SupabaseClient,
  countryId?: string,
): Promise<LoadAffiliateAnalyticsResult> {
  let affiliateProductsQuery = cookieClient
    .from("products")
    .select(
      "id, name_ar, cost_price, profit_calculation_start_date, affiliate_commission_type, affiliate_fixed_commission, affiliate_sell_price, country_id, created_at",
    )
    .eq("fulfillment_type", "affiliate");
  if (countryId) {
    affiliateProductsQuery = affiliateProductsQuery.eq("country_id", countryId);
  }
  // A product's money is denominated in its market's ISO currency
  // (countries.currency), never the legacy free-text products.affiliate_currency
  // (which holds values like "ريال"). Read through countries_public because
  // non-owner staff have no SELECT policy on the base countries table.
  const [{ data: productRows, error: productsErr }, countriesRes] = await Promise.all([
    affiliateProductsQuery,
    cookieClient.from("countries_public").select("id, currency"),
  ]);

  if (productsErr) return { ok: false, error: productsErr.message };
  if (countriesRes.error) return { ok: false, error: countriesRes.error.message };
  const currencyByCountry = new Map(
    (countriesRes.data ?? []).map((c) => [String(c.id), String(c.currency)]),
  );
  const productRowsData = productRows ?? [];
  if (productRowsData.length === 0) {
    return {
      ok: true,
      data: { orders: [], products: [], adSpendDaily: [], mruPerUnitByCurrency: {}, truncated: false },
    };
  }

  const productIds = productRowsData.map((p) => String(p.id));

  // Same write-then-read constraint as loadAnalyticsData: ensureFreshAdSpend
  // writes product_ad_spend_daily, so its read below must wait for it, but
  // the orders fetch touches neither table and can run concurrently with it.
  // Both reads are paginated (fetchAllRows) — see loadAnalyticsData for why.
  const [ordersRes, ratesRes] = await Promise.all([
    fetchAllRows<{
      id: string;
      product_id: string;
      total_price: number;
      status: string;
      ordered_at: string;
      quantity: number | null;
      affiliate_other_costs: number | null;
      affiliate_costs_finalized: boolean | null;
      unit_cost_price: number | null;
      affiliate_commission_type_at_order: string | null;
      affiliate_fixed_commission_at_order: number | null;
      affiliate_sell_price_at_order: number | null;
    }>(
      () =>
        cookieClient
          .from("orders")
          .select(
            "id, product_id, total_price, status, ordered_at, quantity, affiliate_other_costs, affiliate_costs_finalized, unit_cost_price, affiliate_commission_type_at_order, affiliate_fixed_commission_at_order, affiliate_sell_price_at_order",
          )
          .in("product_id", productIds)
          // Explicit — see the owned loader above.
          .is("deleted_at", null) as never,
      "id",
    ),
    cookieClient.from("currency_rates").select("code, mru_per_unit"),
    ensureFreshAdSpend(
      createServiceClient(),
      productRowsData.map((p) => ({ id: String(p.id), createdAt: String(p.created_at ?? "") })),
    ),
  ]);
  if (ordersRes.error) return { ok: false, error: ordersRes.error };
  if (ratesRes.error) return { ok: false, error: ratesRes.error.message };

  const mruPerUnitByCurrency: Record<string, number> = {};
  for (const r of ratesRes.data ?? []) {
    const code = String(r.code ?? "").trim().toUpperCase();
    const rate = Number(r.mru_per_unit);
    if (code && Number.isFinite(rate) && rate > 0) mruPerUnitByCurrency[code] = rate;
  }

  const adSpendDailyRes = await fetchAllRows<{ product_id: string; date: string; amount: number }>(
    () =>
      cookieClient
        .from("product_ad_spend_daily")
        .select("product_id, date, amount")
        .in("product_id", productIds) as never,
    ["date", "product_id"],
  );
  if (adSpendDailyRes.error) return { ok: false, error: adSpendDailyRes.error };

  const adSpendDaily: AdSpendDailyInput[] = adSpendDailyRes.rows.map((r) => ({
    product_id: String(r.product_id),
    date: String(r.date),
    amount: Number(r.amount) || 0,
  }));

  const truncated = ordersRes.truncated || adSpendDailyRes.truncated;

  const products: AffiliateProductMetaInput[] = productRowsData.map((p) => ({
    productId: String(p.id),
    name: String(p.name_ar ?? "—"),
    costPrice: p.cost_price == null ? null : Number(p.cost_price),
    calculationStartDate: p.profit_calculation_start_date
      ? String(p.profit_calculation_start_date).slice(0, 10)
      : null,
    affiliateCommissionType: p.affiliate_commission_type,
    affiliateFixedCommission:
      p.affiliate_fixed_commission == null ? null : Number(p.affiliate_fixed_commission),
    affiliateSellPrice: p.affiliate_sell_price == null ? null : Number(p.affiliate_sell_price),
    currency: currencyByCountry.get(String(p.country_id)) ?? null,
    createdAt: String(p.created_at ?? ""),
  }));

  const orders: ProfitOrderInput[] = ordersRes.rows.map((o) => ({
    product_id: String(o.product_id),
    total_price: Number(o.total_price) || 0,
    status: o.status as OrderStatus,
    ordered_at: String(o.ordered_at ?? ""),
    quantity: o.quantity == null ? 1 : Number(o.quantity),
    affiliate_other_costs: o.affiliate_other_costs == null ? null : Number(o.affiliate_other_costs),
    affiliate_costs_finalized: Boolean(o.affiliate_costs_finalized),
    unit_cost_price: o.unit_cost_price == null ? null : Number(o.unit_cost_price),
    affiliate_commission_type_at_order:
      o.affiliate_commission_type_at_order as ProfitOrderInput["affiliate_commission_type_at_order"],
    affiliate_fixed_commission_at_order:
      o.affiliate_fixed_commission_at_order == null ? null : Number(o.affiliate_fixed_commission_at_order),
    affiliate_sell_price_at_order:
      o.affiliate_sell_price_at_order == null ? null : Number(o.affiliate_sell_price_at_order),
  }));

  return { ok: true, data: { orders, products, adSpendDaily, mruPerUnitByCurrency, truncated } };
}
