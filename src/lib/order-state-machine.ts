import type { OrderStatus } from "@/types";

/**
 * Allowed order status transitions (mirror of order_status_transitions, 135 / 160).
 *
 * The seven statuses the team sees: قيد الانتظار، لا يرد، مؤجل، مؤكد، تم التسليم،
 * مرتجع، ملغى. After confirmation «لا يرد» / «مؤجل» are marks on a confirmed
 * order (the status stays confirmed: reports, treasury, commission, Meta).
 *
 * `internal_return` («مرتجع») is a bookkeeping-only terminal state reachable from realized
 * sales (`confirmed` / `shipped`). It removes the order from profit metrics
 * WITHOUT firing any Meta CAPI event (see `update-status.ts`), so Meta pixel
 * optimization models are never polluted with cancellation/refund signals.
 */
export const ORDER_STATUS_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  pending: ["confirmed", "cancelled", "customer_postponed", "no_answer"],
  no_answer: ["pending", "confirmed", "customer_postponed", "cancelled"],
  customer_postponed: ["pending", "confirmed", "no_answer", "cancelled"],
  confirmed: ["shipped", "cancelled", "internal_return"],
  shipped: ["internal_return"],
  cancelled: [],
  internal_return: [],
};

/** Open and not confirmed yet (the confirmation flow, the call list, duplicate guards). */
export const OPEN_UNCONFIRMED_STATUSES: readonly OrderStatus[] = ["pending", "no_answer", "customer_postponed"];

export function assertValidOrderTransition(
  from: OrderStatus,
  to: OrderStatus,
): { ok: true } | { ok: false; error: string } {
  if (from === to) {
    return { ok: true };
  }
  const allowed = ORDER_STATUS_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    return {
      ok: false,
      error: `Invalid status transition: ${from} -> ${to}`,
    };
  }
  return { ok: true };
}
