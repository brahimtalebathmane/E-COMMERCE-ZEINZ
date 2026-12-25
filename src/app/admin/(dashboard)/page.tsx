import { createClient } from "@/lib/supabase/server";
import { getAdminSession } from "@/lib/auth/admin";
import { getCountryScope } from "@/lib/auth/country-scope";
import { hasPermission, PERMISSIONS } from "@/lib/auth/permissions";
import { adminAr as a } from "@/locales/admin-ar";
import { createServiceClient } from "@/lib/supabase/service";
import { countLateCountryAutofills } from "@/lib/orders/country-autofill";
import { hasLocalOperations } from "@/lib/local-operations";
import { loadOpexForProfit } from "@/lib/treasury/reconciliation-data";
import { clipToTreasury, summarizeOpex } from "@/lib/treasury/reconciliation";
import type { OrderStatus } from "@/types";
import { parseProductTestStatus } from "@/lib/product-test-status";
import { DashboardHome, type DashboardData, type DashboardVisibility } from "./DashboardHome";
import { enforceAdminRoute } from "@/lib/auth/route-guard";
import { SystemHealthCard } from "@/components/admin/SystemHealthCard";

export const dynamic = "force-dynamic";

export default async function AdminHomePage() {
  await enforceAdminRoute();
  const [session, countryScope] = await Promise.all([getAdminSession(), getCountryScope()]);
  const access = session?.access;
  const canViewOrders = access ? hasPermission(access, PERMISSIONS.view_orders) : false;
  const canViewAnalytics = access ? hasPermission(access, PERMISSIONS.view_analytics) : false;
  const canManageProducts = access ? hasPermission(access, PERMISSIONS.manage_products) : false;
  const canLoadOrders = canViewOrders || canViewAnalytics;
  const { selectedCountryId, selectedCountry } = countryScope;
  const currency = selectedCountry?.currency ?? "MRU";

  const supabase = await createClient();
  const loadsProducts = canViewAnalytics || canManageProducts;
  // The old page read every order and every ad-spend row of the country to
  // compute a few figures. admin_home_summary (121, SECURITY INVOKER: same
  // RLS) returns them in one call, with the definitions of
  // src/lib/analytics/profit.ts (owned products, shipped orders, per-product
  // start date, cost snapshot first). Orders were only read when the products
  // query ran (`in("product_id", productIds)` on an empty list returned no
  // rows), so the summary is skipped in exactly that case.
  type HomeSummary = {
    totalOrders: number;
    ordersToday: number;
    pendingOrders: number;
    grossRevenue: number;
    cogs: number;
    deliveryCost: number;
    adSpend: number;
    productsMissingCost: number;
    recent: { id: string; productName: string | null; phone: string | null; status: string; total: number; orderedAt: string }[];
  };
  const [productsRes, summaryRes, opex, countryAutofills] = await Promise.all([
    // Owned-only, matching /admin/analytics: this KPI is deliberately the
    // owned/MRU business, never affiliate orders. Archived products are
    // included on purpose (archiving hides a product, not its sales); the
    // pipeline counts below skip them.
    loadsProducts
      ? supabase
          .from("products")
          .select("id, name_ar, cost_price, test_status, profit_calculation_start_date, deleted_at")
          .eq("country_id", selectedCountryId)
          .eq("fulfillment_type", "owned")
      : Promise.resolve({ data: [], error: null }),
    canLoadOrders && loadsProducts
      ? supabase.rpc("admin_home_summary", { p_country: selectedCountryId })
      : Promise.resolve({ data: null, error: null }),
    // Phase D: operating expenses recorded in the treasury since its go-live
    // (Mauritania only). Sales, delivery fees and ads are already in the order
    // profit and are never subtracted twice.
    canViewAnalytics && hasLocalOperations(selectedCountry)
      ? loadOpexForProfit(createServiceClient(), selectedCountryId).catch(() => null)
      : Promise.resolve(null),
    // Owner-only technical warning: an insert path that forgot country_id
    // (the trigger filled it, so the order itself is fine).
    access?.isOwner ? countLateCountryAutofills(createServiceClient()) : Promise.resolve(0),
  ]);
  if (productsRes.error) {
    return (
      <div>
        <h1 className="text-2xl font-bold">{a.dashboard.title}</h1>
        <p className="mt-4 text-sm text-danger">
          {a.dashboard.loadError} {productsRes.error.message}
        </p>
      </div>
    );
  }
  if (summaryRes.error) {
    return (
      <div>
        <h1 className="text-2xl font-bold">{a.dashboard.title}</h1>
        <p className="mt-4 text-sm text-danger">
          {a.dashboard.loadError} {summaryRes.error.message}
        </p>
      </div>
    );
  }
  const productRows = productsRes.data ?? [];
  const summary = (summaryRes.data as HomeSummary | null) ?? null;
  const hasProducts = productRows.length > 0;
  const num = (v: unknown) => Number(v) || 0;

  let grossRevenue = 0;
  let netProfit = 0;
  let productsMissingCost = 0;
  if (canViewAnalytics && summary && hasProducts) {
    grossRevenue = num(summary.grossRevenue);
    netProfit = grossRevenue - (num(summary.cogs) + num(summary.deliveryCost) + num(summary.adSpend));
    productsMissingCost = num(summary.productsMissingCost);
  }

  let opexSince: DashboardData["opexSince"] = null;
  if (opex) {
    const total = summarizeOpex(
      opex.txns,
      opex.categories,
      clipToTreasury({ kind: "all" }, opex.goLiveOn, opex.todayKey),
    ).total;
    netProfit -= total;
    opexSince = { amount: total, date: opex.goLiveOn };
  }

  const counts = summary && hasProducts ? summary : null;
  const ordersToday = counts ? num(counts.ordersToday) : 0;
  const pendingOrders = counts ? num(counts.pendingOrders) : 0;

  const pipeline = { research: 0, winner: 0, failed: 0 };
  if (canManageProducts) {
    for (const p of productRows) {
      if (p.deleted_at != null) continue;
      pipeline[parseProductTestStatus(p.test_status)] += 1;
    }
  }

  const recentOrders: DashboardData["recentOrders"] =
    canViewOrders && counts
      ? (counts.recent ?? []).map((o) => ({
          id: String(o.id),
          productName: String(o.productName ?? a.orders.productUnknown),
          phone: o.phone ?? null,
          status: o.status as OrderStatus,
          total: num(o.total),
          orderedAt: String(o.orderedAt),
        }))
      : [];

  const data: DashboardData = {
    grossRevenue,
    netProfit,
    totalOrders: canViewOrders && counts ? num(counts.totalOrders) : 0,
    ordersToday: canViewOrders ? ordersToday : 0,
    pendingOrders: canViewOrders ? pendingOrders : 0,
    activeProducts: pipeline.winner,
    pipeline,
    recentOrders,
    productsMissingCost,
    opexSince,
  };

  const visibility: DashboardVisibility = {
    analytics: canViewAnalytics,
    orders: canViewOrders,
    products: canManageProducts,
  };

  return (
    <div>
      <DashboardHome
        health={access?.isOwner ? <SystemHealthCard /> : null}
        data={data}
        visibility={visibility}
        currency={currency}
        countryAutofills={countryAutofills}
      />
    </div>
  );
}
