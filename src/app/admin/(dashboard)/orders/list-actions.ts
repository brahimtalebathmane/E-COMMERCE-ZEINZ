"use server";

import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { getCountryScope } from "@/lib/auth/country-scope";
import { hasLocalOperations } from "@/lib/local-operations";
import { parseOrderListFilters, serializeOrderListFilters } from "@/lib/orders/list-filters";
import {
  loadMatchingOrderIds,
  loadOrdersPage,
  loadOrdersSummary,
  type OrdersCursor,
  type OrdersListQuery,
  type OrdersSummary,
} from "./list-data";
import type { AdminOrderRow } from "./types";

/**
 * Paged reads of the admin orders list (load more, product tab, search,
 * counts refresh). Same permission as the page; the country is the one the
 * server resolves, never a value sent by the browser. RLS still applies (the
 * user's own session).
 */
async function context(query: OrdersListQuery) {
  const session = await assertPermission(PERMISSIONS.view_orders);
  const { selectedCountryId, selectedCountry } = await getCountryScope();
  // Re-parse the filters as the page does: only valid values reach SQL.
  const filters = parseOrderListFilters(new URLSearchParams(serializeOrderListFilters(query.filters)));
  return {
    supabase: session.supabase,
    countryId: selectedCountryId,
    local: hasLocalOperations(selectedCountry),
    query: { ...query, filters, q: String(query.q ?? "").slice(0, 100) },
  };
}

export async function fetchOrdersPageAction(
  query: OrdersListQuery,
  cursor: OrdersCursor | null,
  withSummary: boolean,
): Promise<{ rows: AdminOrderRow[]; next: OrdersCursor | null; summary: OrdersSummary | null; error: string | null }> {
  const ctx = await context(query);
  const [page, summary] = await Promise.all([
    loadOrdersPage(ctx.supabase, ctx.countryId, ctx.query, cursor, ctx.local),
    withSummary ? loadOrdersSummary(ctx.supabase, ctx.countryId, ctx.query) : Promise.resolve(null),
  ]);
  return { rows: page.rows, next: page.next, summary: summary?.summary ?? null, error: page.error ?? summary?.error ?? null };
}

export async function fetchOrdersSummaryAction(query: OrdersListQuery): Promise<OrdersSummary | null> {
  const ctx = await context(query);
  const { summary, error } = await loadOrdersSummary(ctx.supabase, ctx.countryId, ctx.query);
  return error ? null : summary;
}

export async function fetchMatchingOrderIdsAction(query: OrdersListQuery): Promise<{ ids: string[]; error: string | null }> {
  const ctx = await context(query);
  return loadMatchingOrderIds(ctx.supabase, ctx.countryId, ctx.query);
}
