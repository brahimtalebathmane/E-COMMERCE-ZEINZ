import { createClient } from "@/lib/supabase/server";
import { adminAr as a } from "@/locales/admin-ar";
import { getAdminSession } from "@/lib/auth/admin";
import { hasPermission, PERMISSIONS } from "@/lib/auth/permissions";
import { getCountryScope } from "@/lib/auth/country-scope";
import { hasLocalOperations } from "@/lib/local-operations";
import { createServiceClient } from "@/lib/supabase/service";
import { fetchAllRows } from "@/lib/supabase/fetch-all";
import { ADMIN_ORDER_SELECT_SCOPED } from "./queries";
import { attachAgentNames, loadOrdersPage, loadOrdersSummary, type OrdersListQuery } from "./list-data";
import { OrdersAdminView } from "./OrdersAdminView";
import { AffiliateAdminPanels, type SheetFailureRow } from "./AffiliateAdminPanels";
import type { AdminOrderRow } from "./types";
import { loadDeliveryQueues } from "@/lib/orders/delivery-queues";
import {
  orderDateBounds,
  parseOrderListFilters,
  serializeOrderListFilters,
} from "@/lib/orders/list-filters";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

export default async function AdminOrdersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await enforceAdminRoute();
  const [supabase, session, { selectedCountryId, selectedCountry }, params] = await Promise.all([
    createClient(),
    getAdminSession(),
    getCountryScope(),
    searchParams,
  ]);
  // Filters from the URL, applied to the server query below so they cover
  // every order of the country. "Older than N days" is fixed to this request
  // time and handed to the client with the rows.
  const filters = parseOrderListFilters(params);
  const bounds = orderDateBounds(filters, new Date());
  const canViewDeleted = session?.access ? hasPermission(session.access, PERMISSIONS.cancel_orders) : false;

  // Deleted rows are invisible to the cookie/RLS client — a head-only, exact
  // count via the service role costs one round trip and no rows, gated on the
  // same permission that can delete/restore (B3).
  const deletedCountPromise = canViewDeleted
    ? createServiceClient()
        .from("orders")
        .select("id, products!inner(country_id)", { count: "exact", head: true })
        .not("deleted_at", "is", null)
        .eq("products.country_id", selectedCountryId)
        .then((r) => r.count ?? 0)
    : Promise.resolve(0);

  // First page only (50, newest first) + every count in one call (121):
  // the old page read every order of the country and filtered in the browser.
  // Filters, product tab and search run in SQL (admin_orders_filtered); more
  // rows load on scroll (list-actions.ts).
  const listQuery: OrdersListQuery = { filters, bounds, tab: null, q: filters.q };
  const openId = typeof params.open === "string" && /^[0-9a-f-]{36}$/i.test(params.open) ? params.open : null;
  const [page, summaryRes, productsRes, queues, problems, affiliateRows, openRes, deletedCount] = await Promise.all([
    loadOrdersPage(supabase, selectedCountryId, listQuery, null, hasLocalOperations(selectedCountry)),
    loadOrdersSummary(supabase, selectedCountryId, listQuery),
    supabase.from("products").select("id, name_ar").eq("country_id", selectedCountryId).order("name_ar"),
    // Section 7b: always on, read with the service role (the page itself is behind view_orders).
    loadDeliveryQueues(createServiceClient(), selectedCountryId),
    // 118: the «شكاوى الزبائن» counter, whatever the filters.
    supabase
      .from("orders")
      .select("id, products!inner(country_id)", { count: "exact", head: true })
      .eq("products.country_id", selectedCountryId)
      .eq("feedback_status", "problem")
      .is("deleted_at", null),
    // The affiliate panels always describe the whole country, never the filtered list.
    loadAffiliateRows(supabase, selectedCountryId),
    // ?open=<id> (a push): the order opens on arrival even when it is not on the first page.
    openId
      ? supabase
          .from("orders")
          .select(ADMIN_ORDER_SELECT_SCOPED)
          .eq("id", openId)
          .eq("products.country_id", selectedCountryId)
          .is("deleted_at", null)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    deletedCountPromise,
  ]);

  const error = page.error ?? summaryRes.error;
  const openOrder = openRes.data
    ? ((await attachAgentNames(supabase, [openRes.data as unknown as AdminOrderRow]))[0] ?? null)
    : null;
  if (error) {
    return (
      <p className="admin-alert-error">
        {a.orders.loadError} {error}
      </p>
    );
  }

  const awaitingCosts = affiliateRows.filter(
    (r) =>
      r.products?.fulfillment_type === "affiliate" &&
      r.products?.affiliate_commission_type === "set_price" &&
      r.status === "shipped" &&
      !r.affiliate_costs_finalized,
  );

  const sheetFailures = await loadAffiliateSheetFailures(affiliateRows);

  return (
    <>
      <AffiliateAdminPanels awaitingCosts={awaitingCosts} sheetFailures={sheetFailures} />
      <OrdersAdminView
        // Remount on a filter change: the view keeps its own copy of the rows.
        key={serializeOrderListFilters({ ...filters, q: "" })}
        orders={page.rows}
        nextCursor={page.next}
        summary={summaryRes.summary}
        openOrder={openOrder}
        filters={filters}
        dateBounds={bounds}
        products={(productsRes.data ?? []).map((p) => ({ id: String(p.id), name: String(p.name_ar ?? "—") }))}
        selectedCountryId={selectedCountryId}
        deletedCount={canViewDeleted ? deletedCount : 0}
        canRecordWhatsAppSale={hasLocalOperations(selectedCountry)}
        queues={queues}
        problemCount={problems.count ?? 0}
        openOrderId={openId}
      />
    </>
  );
}

/** Every live affiliate order of the country (for the panels above the list). */
async function loadAffiliateRows(
  supabase: Awaited<ReturnType<typeof createClient>>,
  countryId: string,
): Promise<AdminOrderRow[]> {
  const { rows } = await fetchAllRows<AdminOrderRow>(
    () =>
      supabase
        .from("orders")
        .select(ADMIN_ORDER_SELECT_SCOPED)
        .eq("products.country_id", countryId)
        .eq("products.fulfillment_type", "affiliate")
        .is("deleted_at", null) as never,
    "id",
  );
  return rows;
}

/**
 * Affiliate orders whose most recent Google Sheet write log is a failure.
 * Bounded to affiliate orders only, and to the last 200 relevant log rows,
 * so this stays cheap regardless of overall order_communication_logs volume.
 */
async function loadAffiliateSheetFailures(rows: AdminOrderRow[]): Promise<SheetFailureRow[]> {
  const affiliateOrderIds = new Set(
    rows.filter((r) => r.products?.fulfillment_type === "affiliate").map((r) => r.id),
  );
  if (affiliateOrderIds.size === 0) return [];

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("order_communication_logs")
    .select("order_id, event, detail, created_at")
    .in("event", ["affiliate_sheet_write_failed", "affiliate_sheet_write_succeeded"])
    .order("created_at", { ascending: false })
    .limit(200);

  if (error || !data) return [];

  const latestByOrder = new Map<string, { event: string; detail: string | null }>();
  for (const log of data) {
    if (!affiliateOrderIds.has(log.order_id)) continue;
    if (!latestByOrder.has(log.order_id)) {
      latestByOrder.set(log.order_id, { event: log.event, detail: log.detail });
    }
  }

  const byId = new Map(rows.map((r) => [r.id, r]));
  const failures: SheetFailureRow[] = [];
  for (const [orderId, latest] of latestByOrder) {
    if (latest.event !== "affiliate_sheet_write_failed") continue;
    const order = byId.get(orderId);
    failures.push({
      orderId,
      customerName: order?.customer_name ?? null,
      productName: order?.products?.name_ar ?? "—",
      detail: latest.detail,
    });
  }
  return failures;
}
