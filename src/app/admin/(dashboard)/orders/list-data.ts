import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createServiceClient } from "@/lib/supabase/service";
import type { OrderDateBounds, OrderListFilters } from "@/lib/orders/list-filters";
import { ADMIN_ORDER_SELECT } from "./queries";
import type { AdminOrderRow } from "./types";

/**
 * Server side of the paged admin orders list (migration 121).
 *
 * The page used to read every order of the country (2,500+ rows, ~3 MB) and
 * filter in the browser. Now `admin_orders_filtered` applies the same filters
 * in SQL (URL filters + product tab + search) and the list is read 50 rows at
 * a time, newest first, with a keyset cursor on (ordered_at desc, id asc) —
 * the order the old client sort produced (stable sort over rows read by id).
 */
export const ORDERS_PAGE_SIZE = 50;

export type OrdersListQuery = {
  filters: OrderListFilters;
  bounds: OrderDateBounds;
  /** Product isolation tab (client tab, not the product filter). */
  tab: string | null;
  /** Free-text search: customer name, phone digits, short code. */
  q: string;
};

export type OrdersCursor = { at: string; id: string };

export type OrdersSummary = {
  tabs: {
    id: string;
    name: string | null;
    total: number;
    pending: number;
    confirmed: number;
    shipped: number;
    cancelled: number;
    /** 160: «لا يرد» / «مؤجل» as the team sees them (confirmed ones with the mark included). */
    noAnswer: number;
    postponed: number;
    internalReturn: number;
  }[];
  /** Orders matching filters + tab + search. */
  matchingCount: number;
  matchingTotals: { currency: string; amount: number }[];
  /** Matching orders per operational day (YYYY-MM-DD, Africa/Nouakchott). */
  days: Record<string, number>;
};

export const EMPTY_ORDERS_SUMMARY: OrdersSummary = { tabs: [], matchingCount: 0, matchingTotals: [], days: {} };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The jsonb filter object of admin_orders_filtered / admin_orders_summary. */
export function toRpcFilters(query: OrdersListQuery, cursor: OrdersCursor | null = null): Record<string, unknown> {
  const { filters, bounds } = query;
  const term = query.q.trim().slice(0, 100);
  const out: Record<string, unknown> = {
    statuses: filters.statuses,
    product_id: filters.productId,
    tab_product_id: query.tab && UUID_RE.test(query.tab) ? query.tab : null,
    source: filters.source,
    delivery: filters.delivery,
    feedback: filters.feedback,
    gte: bounds.gte,
    lt: bounds.lt,
    q: term || null,
    q_digits: term ? term.replace(/\D/g, "") || null : null,
  };
  if (cursor && UUID_RE.test(cursor.id) && !Number.isNaN(new Date(cursor.at).getTime())) {
    out.before_at = cursor.at;
    out.before_id = cursor.id;
  }
  return out;
}

/**
 * Delivered orders whose money is not in the treasury (116), for the given ids
 * only: cash still with the agent, or an interior wallet payment nobody
 * confirmed. Service role (the page is behind view_orders; only ids leave).
 */
async function loadUncollectedAmong(countryId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const service = createServiceClient();
  const [cash, wallet] = await Promise.all([
    service.from("treasury_unsettled_orders").select("order_id").eq("country_id", countryId).eq("kind", "sale").in("order_id", ids),
    service
      .from("orders")
      .select("id")
      .eq("country_id", countryId)
      .eq("status", "shipped")
      .eq("payment_state", "awaiting_payment")
      .is("deleted_at", null)
      .in("id", ids),
  ]);
  if (cash.error || wallet.error) console.error("[orders] uncollected orders failed", { error: cash.error ?? wallet.error });
  return new Set([
    ...((cash.data ?? []) as { order_id: string }[]).map((r) => r.order_id),
    ...((wallet.data ?? []) as { id: string }[]).map((r) => r.id),
  ]);
}

/**
 * 124: the agent's name for every staff member with view_orders. The embedded
 * treasury_parties row is hidden by its treasury-only read policy, so the name
 * comes from order_delivery_agent_names() (id + name only, nothing financial).
 */
export async function attachAgentNames<T extends { delivery_agent_id?: string | null; treasury_parties?: { name: string } | null }>(
  supabase: SupabaseClient,
  rows: T[],
): Promise<T[]> {
  if (!rows.some((r) => r.delivery_agent_id && !r.treasury_parties?.name)) return rows;
  const { data, error } = await supabase.rpc("order_delivery_agent_names");
  if (error) {
    console.error("[orders] agent names failed", { error: error.message });
    return rows;
  }
  const names = new Map(((data ?? []) as Array<{ id: string; name: string }>).map((a) => [a.id, a.name]));
  return rows.map((r) => {
    if (!r.delivery_agent_id || r.treasury_parties?.name) return r;
    const name = names.get(r.delivery_agent_id);
    return name ? { ...r, treasury_parties: { name } } : r;
  });
}

export async function loadOrdersPage(
  supabase: SupabaseClient,
  countryId: string,
  query: OrdersListQuery,
  cursor: OrdersCursor | null,
  markUncollected: boolean,
): Promise<{ rows: AdminOrderRow[]; next: OrdersCursor | null; error: string | null }> {
  const { data, error } = await supabase
    .rpc("admin_orders_filtered", { p_country: countryId, p_filters: toRpcFilters(query, cursor) })
    .select(ADMIN_ORDER_SELECT)
    .order("ordered_at", { ascending: false })
    .order("id", { ascending: true })
    .limit(ORDERS_PAGE_SIZE);
  if (error) return { rows: [], next: null, error: error.message };
  let rows = await attachAgentNames(supabase, (data ?? []) as unknown as AdminOrderRow[]);
  if (markUncollected && rows.length > 0) {
    const uncollected = await loadUncollectedAmong(countryId, rows.map((r) => r.id));
    rows = rows.map((r) => (uncollected.has(r.id) ? { ...r, uncollected: true } : r));
  }
  const last = rows[rows.length - 1];
  const next = rows.length === ORDERS_PAGE_SIZE && last ? { at: String(last.ordered_at), id: last.id } : null;
  return { rows, next, error: null };
}

export async function loadOrdersSummary(
  supabase: SupabaseClient,
  countryId: string,
  query: OrdersListQuery,
): Promise<{ summary: OrdersSummary; error: string | null }> {
  const { data, error } = await supabase.rpc("admin_orders_summary", {
    p_country: countryId,
    p_filters: toRpcFilters(query),
  });
  if (error) return { summary: EMPTY_ORDERS_SUMMARY, error: error.message };
  const raw = (data ?? {}) as Partial<OrdersSummary>;
  return {
    summary: {
      tabs: (raw.tabs ?? []).map((t) => ({
        ...t,
        id: String(t.id),
        total: Number(t.total) || 0,
        pending: Number(t.pending) || 0,
        confirmed: Number(t.confirmed) || 0,
        shipped: Number(t.shipped) || 0,
        cancelled: Number(t.cancelled) || 0,
        noAnswer: Number(t.noAnswer) || 0,
        postponed: Number(t.postponed) || 0,
        internalReturn: Number(t.internalReturn) || 0,
      })),
      matchingCount: Number(raw.matchingCount) || 0,
      matchingTotals: (raw.matchingTotals ?? []).map((t) => ({ currency: String(t.currency), amount: Number(t.amount) || 0 })),
      days: Object.fromEntries(Object.entries(raw.days ?? {}).map(([k, v]) => [k, Number(v) || 0])),
    },
    error: null,
  };
}

/** Every id matching the list query («تحديد كل المطابقة» for bulk actions), read in pages. */
export async function loadMatchingOrderIds(
  supabase: SupabaseClient,
  countryId: string,
  query: OrdersListQuery,
): Promise<{ ids: string[]; error: string | null }> {
  const ids: string[] = [];
  for (let page = 0; page < 100; page++) {
    const { data, error } = await supabase
      .rpc("admin_orders_filtered", { p_country: countryId, p_filters: toRpcFilters(query) })
      .select("id")
      .order("ordered_at", { ascending: false })
      .order("id", { ascending: true })
      .range(page * 1000, page * 1000 + 999);
    if (error) return { ids, error: error.message };
    const batch = (data ?? []) as { id: string }[];
    ids.push(...batch.map((r) => r.id));
    if (batch.length < 1000) break;
  }
  return { ids, error: null };
}
