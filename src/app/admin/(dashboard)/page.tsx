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
import { isOverdue, loadDeliveryQueues } from "@/lib/orders/delivery-queues";
import { getTreasuryGoLive, loadAccounts, loadAgentBalances } from "@/lib/treasury/data";
import { loadOpenTasksCount } from "@/lib/reports/daily-report-cache";

const DAY_MS = 86_400_000;
/** Nouakchott is UTC+0 all year, so a UTC date is the business day. */
const dayKeyOf = (iso: string) => iso.slice(0, 10);

/** The home page's extra read-only figures: last 14 days, queues, treasury. */
async function loadHomeExtras(opts: {
  supabase: Awaited<ReturnType<typeof createClient>>;
  countryId: string;
  orders: boolean;
  treasury: boolean;
  /** Mauritania (local operations): the daily report covers this market only. */
  localOps: boolean;
}): Promise<Pick<DashboardData, "daily" | "queues" | "treasury" | "openTasks">> {
  const now = Date.now();
  const since = new Date(now - 13 * DAY_MS);
  since.setUTCHours(0, 0, 0, 0);
  const [ordersRes, queues, treasury, openTasks] = await Promise.all([
    opts.orders
      ? opts.supabase
          .from("orders")
          .select("ordered_at, status, products!inner(country_id)")
          .eq("products.country_id", opts.countryId)
          .gte("ordered_at", since.toISOString())
          .is("deleted_at", null)
          .limit(5000)
      : Promise.resolve({ data: null, error: null }),
    opts.orders ? loadDeliveryQueues(createServiceClient(), opts.countryId).catch(() => null) : Promise.resolve(null),
    opts.treasury
      ? (async () => {
          const service = createServiceClient();
          const live = await getTreasuryGoLive(service, opts.countryId);
          if (!live) return null;
          const [accounts, balances] = await Promise.all([
            loadAccounts(service, opts.countryId),
            loadAgentBalances(service, opts.countryId),
          ]);
          return {
            total: accounts.reduce((sum, acc) => sum + acc.balance, 0),
            cashHeld: balances.reduce((sum, b) => sum + (b.cashHeld > 0 ? b.cashHeld : 0), 0),
            agentsHolding: balances.filter((b) => b.cashHeld > 0).length,
          };
        })().catch(() => null)
      : Promise.resolve(null),
    // Strategy 2026-12-28: the daily report's open problems (same 5-minute cache as the report page).
    opts.orders && opts.localOps ? loadOpenTasksCount() : Promise.resolve(null),
  ]);

  let daily: DashboardData["daily"] = null;
  if (opts.orders && !ordersRes.error && ordersRes.data) {
    const days = new Map<string, { shipped: number; confirmed: number; pending: number; cancelled: number; other: number }>();
    for (let i = 0; i < 14; i++) {
      days.set(dayKeyOf(new Date(since.getTime() + i * DAY_MS).toISOString()), { shipped: 0, confirmed: 0, pending: 0, cancelled: 0, other: 0 });
    }
    for (const row of ordersRes.data as Array<{ ordered_at: string; status: string }>) {
      const d = days.get(dayKeyOf(String(row.ordered_at)));
      if (!d) continue;
      if (row.status === "shipped") d.shipped += 1;
      else if (row.status === "confirmed") d.confirmed += 1;
      else if (row.status === "pending") d.pending += 1;
      else if (row.status === "cancelled") d.cancelled += 1;
      else d.other += 1;
    }
    daily = [...days.entries()].map(([key, d]) => ({ key, ...d, total: d.shipped + d.confirmed + d.pending + d.cancelled + d.other }));
  }

  return {
    daily,
    queues: queues
      ? {
          confirmed: queues.confirmed.length,
          postponed: queues.postponed.length,
          overdue: queues.postponed.filter((o) => isOverdue(o, now)).length,
        }
      : null,
    treasury,
    openTasks,
  };
}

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
  const canViewTreasury = access
    ? hasPermission(access, PERMISSIONS.view_treasury) || hasPermission(access, PERMISSIONS.manage_treasury)
    : false;
  // Started now, read alongside the summary below.
  const extrasPromise = loadHomeExtras({
    supabase,
    countryId: selectedCountryId,
    orders: canViewOrders,
    treasury: canViewTreasury && hasLocalOperations(selectedCountry),
    localOps: hasLocalOperations(selectedCountry),
  });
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
    recent: {
      id: string;
      productName: string | null;
      phone: string | null;
      status: string;
      total: number;
      orderedAt: string;
      postponedUntil?: string | null;
      deliveryState?: string | null;
      deliveryAgentId?: string | null;
      callOutcome?: string | null;
      autoCancelAt?: string | null;
    }[];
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
          postponed_until: o.postponedUntil ?? null,
          delivery_state: o.deliveryState ?? null,
          delivery_agent_id: o.deliveryAgentId ?? null,
          call_outcome: o.callOutcome ?? null,
          auto_cancel_at: o.autoCancelAt ?? null,
        }))
      : [];

  const extras = await extrasPromise;

  const data: DashboardData = {
    ...extras,
    userName: access?.displayName?.trim() || null,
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

  // Strategy 2026-12-28: the first shortcuts follow what this member does
  // (owner: tasks, report, money; confirmation staff: tasks, calls, chats; …).
  // Each one is a page the member can already open; nothing new is shown.
  const can = (p: (typeof PERMISSIONS)[keyof typeof PERMISSIONS]) => (access ? hasPermission(access, p) : false);
  const localOps = hasLocalOperations(selectedCountry);
  const shortcutPool: Array<{ href: string; label: string; hint: string; show: boolean }> = access?.isOwner
    ? [
        { href: "/admin/tasks", label: "المهام", hint: "ما ينتظر الفريق الآن", show: localOps },
        { href: "/admin/whatsapp/report", label: "تقرير اليوم", hint: "الطلبات والمناديب والإلغاءات", show: localOps },
        { href: "/admin/treasury", label: "الخزينة", hint: "الأرصدة والنقد عند المناديب", show: localOps },
        { href: "/admin/analytics", label: "الأرباح", hint: "ربح كل منتج بعد الإعلانات", show: true },
        { href: "/admin/whatsapp", label: "المحادثات", hint: "صندوق واتساب", show: true },
      ]
    : [
        { href: "/admin/tasks", label: "المهام", hint: "ما ينتظر الفريق الآن", show: localOps && can(PERMISSIONS.view_orders) },
        { href: "/admin/whatsapp/orders", label: "للتأكيد", hint: "طلبات تنتظر المكالمة", show: can(PERMISSIONS.confirm_orders) || can(PERMISSIONS.cancel_orders) },
        { href: "/admin/whatsapp", label: "المحادثات", hint: "صندوق واتساب", show: can(PERMISSIONS.view_whatsapp_conversations) },
        { href: "/admin/treasury/settle", label: "استلام النقد", hint: "تسوية مع مندوب", show: localOps && can(PERMISSIONS.manage_treasury) },
        { href: "/admin/orders", label: "الطلبات", hint: "كل الطلبات", show: can(PERMISSIONS.view_orders) },
        { href: "/admin/inventory", label: "المخزون", hint: "الكميات والحركة", show: localOps && can(PERMISSIONS.manage_inventory) },
        { href: "/admin/marketing", label: "الحملات", hint: "الرسائل التسويقية", show: can(PERMISSIONS.marketing_messages) },
        { href: "/admin/products", label: "المنتجات", hint: "إضافة وتعديل", show: can(PERMISSIONS.manage_products) },
        { href: "/admin/analytics", label: "الأرباح", hint: "ربح كل منتج", show: can(PERMISSIONS.view_analytics) },
      ];
  const shortcuts = shortcutPool.filter((x) => x.show).slice(0, 4).map(({ href, label, hint }) => ({ href, label, hint }));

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
        shortcuts={shortcuts}
      />
    </div>
  );
}
