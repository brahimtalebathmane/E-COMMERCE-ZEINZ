import type { AdminOrderRow } from "./types";

/** Shared Supabase select for admin order rows (includes product join). */
export const ADMIN_ORDER_SELECT = `
  id,
  short_code,
  product_id,
  customer_name,
  phone,
  total_price,
  currency,
  status,
  completion_token,
  created_at,
  ordered_at,
  shipped_at,
  updated_at,
  delivery_cost,
  note,
  quantity,
  source,
  manual_sale_group_id,
  meta_lead_sent,
  meta_purchase_sent,
  meta_cancel_sent,
  affiliate_address,
  affiliate_country,
  affiliate_city,
  affiliate_other_costs,
  affiliate_costs_finalized,
  unit_price,
  unit_cost_price,
  upsell_items,
  affiliate_commission_type_at_order,
  affiliate_fixed_commission_at_order,
  affiliate_sell_price_at_order,
  delivery_state,
  delivery_agent_id,
  postponed_until,
  call_outcome,
  call_attempts,
  auto_cancel_at,
  customer_language,
  feedback_status,
  location_url,
  location_name,
  treasury_parties!orders_delivery_agent_id_fkey ( name ),
  wa_conversations!orders_wa_conversation_id_fkey ( wa_id ),
  products (
    name_ar,
    slug,
    price,
    discount_price,
    media_type,
    media_url,
    fulfillment_type,
    affiliate_commission_type,
    affiliate_sku,
    affiliate_sheet_url,
    country_id
  )
` as const;

/**
 * Same shape as ADMIN_ORDER_SELECT but with an inner join on products so
 * `.eq("products.country_id", id)` can filter the order list by the admin's
 * currently-selected country (PostgREST requires !inner to filter on an
 * embedded resource's columns).
 */
export const ADMIN_ORDER_SELECT_SCOPED = ADMIN_ORDER_SELECT.replace(
  "products (",
  "products!inner (",
) as string;

export type RealtimeOrderPayload = {
  id: string;
  product_id: string;
  customer_name: string | null;
  phone: string | null;
  total_price: number;
  currency: string;
  status: AdminOrderRow["status"];
  completion_token: string;
  created_at: string;
  ordered_at: string;
  delivery_cost?: number | null;
  note?: string | null;
  quantity?: number;
  unit_price?: number | null;
  upsell_items?: unknown;
  deleted_at?: string | null;
  feedback_status?: string | null;
  location_url?: string | null;
  location_name?: string | null;
};

/** Merge scalar fields from a Realtime payload into an existing admin row. */
export function mergeOrderPayload(
  existing: AdminOrderRow,
  payload: RealtimeOrderPayload,
): AdminOrderRow {
  return {
    ...existing,
    product_id: payload.product_id,
    customer_name: payload.customer_name,
    phone: payload.phone,
    total_price: payload.total_price,
    currency: payload.currency,
    status: payload.status,
    completion_token: payload.completion_token,
    created_at: payload.created_at,
    ordered_at: payload.ordered_at ?? existing.ordered_at,
    delivery_cost: payload.delivery_cost ?? existing.delivery_cost,
    note: payload.note ?? existing.note,
    quantity: payload.quantity ?? existing.quantity,
    unit_price: payload.unit_price !== undefined ? payload.unit_price : existing.unit_price,
    upsell_items: payload.upsell_items !== undefined ? payload.upsell_items : existing.upsell_items,
    feedback_status: payload.feedback_status ?? existing.feedback_status,
    location_url: payload.location_url !== undefined ? payload.location_url : existing.location_url,
    location_name: payload.location_name !== undefined ? payload.location_name : existing.location_name,
  };
}

/** Sort rows newest-first by business date (ordered_at). */
export function sortOrdersNewestFirst(rows: AdminOrderRow[]): AdminOrderRow[] {
  return [...rows].sort(
    (a, b) => new Date(b.ordered_at).getTime() - new Date(a.ordered_at).getTime(),
  );
}
