import { createClient } from "@/lib/supabase/server";
import { adminAr as a } from "@/locales/admin-ar";
import { getAdminSession } from "@/lib/auth/admin";
import { hasPermission, PERMISSIONS } from "@/lib/auth/permissions";
import { getCountryScope } from "@/lib/auth/country-scope";
import { hasLocalOperations } from "@/lib/local-operations";
import { createServiceClient } from "@/lib/supabase/service";
import { fetchAllRows } from "@/lib/supabase/fetch-all";
import { ADMIN_ORDER_SELECT_SCOPED, sortOrdersNewestFirst } from "./queries";
import { OrdersAdminView } from "./OrdersAdminView";
import { AffiliateAdminPanels, type SheetFailureRow } from "./AffiliateAdminPanels";
import type { AdminOrderRow } from "./types";
import { loadDeliveryQueues } from "@/lib/orders/delivery-queues";
import {
  hasServerFilters,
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
  const filtered = hasServerFilters(filters);
  const canViewDeleted = session?.access ? hasPermission(session.access, PERMISSIONS.cancel_orders) : false;

  // Deleted rows are invisible to the cookie/RLS client — a head-only, exact
  // count via the service role costs one round trip and no rows, gated on the
  // same permission that can delete/restore (B3).
  const deletedCount = canViewDeleted
    ? ((
        await createServiceClient()
          .from("orders")
          .select("id, products!inner(country_id)", { count: "exact", head: true })
          .not("deleted_at", "is", null)
          .eq("products.country_id", selectedCountryId)
      ).count ?? 0)
    : 0;

  // Every order of the country, read in pages: a single select is silently
  // cut at PostgREST's 1000-row cap (Mauritania is past it), which hid the
  // oldest orders and made the status tab counts — computed client-side from
  // these rows — wrong. Paged by the unique id, then sorted by business date.
  // Explicit deleted_at filter: the orders_select_admin policy (042) does not
  // hide soft-deleted rows, and it deliberately stays that way so Realtime
  // still delivers the UPDATE that removes a deleted order from open tabs.
  const [{ rows: fetched, error }, productsRes, queues, problems] = await Promise.all([
    fetchAllRows<AdminOrderRow>(() => {
      let query = supabase
        .from("orders")
        .select(ADMIN_ORDER_SELECT_SCOPED)
        .eq("products.country_id", selectedCountryId)
        .is("deleted_at", null);
      if (filters.statuses.length > 0) query = query.in("status", filters.statuses);
      if (filters.productId) query = query.eq("product_id", filters.productId);
      if (filters.source) query = query.eq("source", filters.source);
      if (filters.delivery === "unaccepted") query = query.eq("delivery_state", "offered").is("delivery_agent_id", null);
      else if (filters.delivery) query = query.eq("delivery_state", filters.delivery);
      if (filters.feedback) query = query.eq("feedback_status", filters.feedback);
      if (bounds.gte) query = query.gte("ordered_at", bounds.gte);
      if (bounds.lt) query = query.lt("ordered_at", bounds.lt);
      return query as never;
    }, "id"),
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
  ]);

  if (error) {
    return (
      <p className="admin-alert-error">
        {a.orders.loadError} {error}
      </p>
    );
  }

  const uncollected = hasLocalOperations(selectedCountry) ? await loadUncollectedIds(selectedCountryId) : null;
  const rows = sortOrdersNewestFirst(fetched).map((r) => (uncollected?.has(r.id) ? { ...r, uncollected: true } : r));

  // The affiliate panels always describe the whole country, never the filtered
  // list: with filters on, their orders are read separately.
  const affiliateRows = filtered ? await loadAffiliateRows(supabase, selectedCountryId) : rows;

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
        orders={rows}
        filters={filters}
        dateBounds={bounds}
        products={(productsRes.data ?? []).map((p) => ({ id: String(p.id), name: String(p.name_ar ?? "—") }))}
        selectedCountryId={selectedCountryId}
        deletedCount={canViewDeleted ? deletedCount : 0}
        canRecordWhatsAppSale={hasLocalOperations(selectedCountry)}
        queues={queues}
        problemCount={problems.count ?? 0}
        openOrderId={typeof params.open === "string" && /^[0-9a-f-]{36}$/i.test(params.open) ? params.open : null}
      />
    </>
  );
}

/**
 * Delivered orders whose money is not in the treasury (116): cash still with
 * the agent, or an interior wallet payment nobody confirmed. Read with the
 * service role (the page is behind view_orders; only ids leave this function).
 */
async function loadUncollectedIds(countryId: string): Promise<Set<string>> {
  const supabase = createServiceClient();
  const [cash, wallet] = await Promise.all([
    fetchAllRows<{ order_id: string }>(
      () => supabase.from("treasury_unsettled_orders").select("order_id").eq("country_id", countryId).eq("kind", "sale") as never,
      "order_id",
    ),
    fetchAllRows<{ id: string }>(
      () =>
        supabase
          .from("orders")
          .select("id")
          .eq("country_id", countryId)
          .eq("status", "shipped")
          .eq("payment_state", "awaiting_payment")
          .is("deleted_at", null) as never,
      "id",
    ),
  ]);
  if (cash.error || wallet.error) console.error("[orders] uncollected orders failed", { error: cash.error ?? wallet.error });
  return new Set([...cash.rows.map((r) => r.order_id), ...wallet.rows.map((r) => r.id)]);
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
