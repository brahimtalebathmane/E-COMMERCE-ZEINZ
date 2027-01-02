import type { SupabaseClient } from "@supabase/supabase-js";
import type { OrderStatus } from "@/types";
import { assertValidOrderTransition } from "@/lib/order-state-machine";
import { dispatchMetaEvent } from "@/lib/meta/dispatch";
import { sendLeadSubmittedSafely } from "@/lib/meta/lead-submitted";
import { cleanCancelNote, isStaffCancelReason } from "@/lib/orders/cancel-reasons";

/** Confirmation payload describing the Meta CAPI side effect for an order status change. */
export type MetaSideEffect =
  | { state: "sent" }
  | { state: "skipped"; reason: string }
  | { state: "failed"; reason: string };

/** What happened to the item when a shipped order comes back (internal_return). */
export type ReturnDisposition = "resellable" | "damaged";

export type OrderStatusChangeResult =
  | {
      ok: true;
      orderId: string;
      fromStatus: OrderStatus;
      toStatus: OrderStatus;
      unchanged: boolean;
      /** No longer set: Purchase is sent after delivery by the job queue (migration 139). */
      metaPurchase?: MetaSideEffect;
      metaCancel?: MetaSideEffect;
    }
  | {
      ok: false;
      code: "not_found" | "invalid_transition" | "conflict" | "db_error" | "cancel_reason_required";
      error: string;
    };

function mapDispatch(
  result: Awaited<ReturnType<typeof dispatchMetaEvent>>,
): MetaSideEffect {
  if (result.sent) return { state: "sent" };
  if ("skipped" in result && result.skipped) {
    return { state: "skipped", reason: result.reason };
  }
  return { state: "failed", reason: "reason" in result ? result.reason : "capi_failed" };
}

/**
 * Single source of truth for admin-initiated order status changes.
 *
 * Validates the transition against the order state machine, then applies it
 * through the `change_order_status` database function (migration 072): a
 * compare-and-set on the previous status that also writes
 * `order_status_history` and — through `trg_orders_sync_stock` — the stock
 * movement, all in one transaction. Two concurrent changes of the same order
 * can't both apply. Only after that succeeds does it trigger the Meta CAPI
 * workflow: LeadSubmitted on `confirmed`, CancelledLead on `cancelled` and on a
 * return before delivery. Purchase is sent on delivery by the job queue
 * (migration 139), never from here. Used by the `/api/orders/[id]` PATCH route, the bulk action, the
 * WhatsApp sale and the Admin Command Assistant.
 *
 * Callers must enforce authentication before invoking.
 */
export async function updateOrderStatusWithEffects(
  supabase: SupabaseClient,
  orderId: string,
  nextStatus: OrderStatus,
  options: {
    requestHeaders?: Headers;
    changedBy?: string | null;
    /** Only used for shipped → internal_return; defaults to resellable. */
    returnDisposition?: ReturnDisposition | null;
    /**
     * 160: → cancelled. A staff member (changedBy set) must give a reason: the
     * change is refused without one. Written with the source after the change.
     */
    cancelReason?: string | null;
    cancelNote?: string | null;
    cancelSource?: "staff" | "customer" | "agent" | "auto" | null;
    /** 160: an automatic cancel of an order never confirmed sends no CancelledLead. */
    skipMetaCancel?: boolean;
  } = {},
): Promise<OrderStatusChangeResult> {
  const { data: existing, error: fetchErr } = await supabase
    .from("orders")
    .select("id, status, deleted_at, source, manual_sale_channel")
    .eq("id", orderId)
    .maybeSingle();

  if (fetchErr) {
    return { ok: false, code: "db_error", error: fetchErr.message };
  }
  if (!existing || existing.deleted_at != null) {
    return { ok: false, code: "not_found", error: "Order not found" };
  }

  const fromStatus = existing.status as OrderStatus;

  if (fromStatus === nextStatus) {
    return {
      ok: true,
      orderId,
      fromStatus,
      toStatus: nextStatus,
      unchanged: true,
    };
  }

  const transition = assertValidOrderTransition(fromStatus, nextStatus);
  if (!transition.ok) {
    return { ok: false, code: "invalid_transition", error: transition.error };
  }
  // 160: a staff cancellation always carries its reason (enforced here, not only in the forms).
  if (nextStatus === "cancelled" && options.changedBy && !isStaffCancelReason(options.cancelReason)) {
    return { ok: false, code: "cancel_reason_required", error: "اختر سبب الإلغاء." };
  }

  const { data: newStatus, error: changeErr } = await supabase.rpc("change_order_status", {
    p_order_id: orderId,
    p_from: fromStatus,
    p_to: nextStatus,
    p_changed_by: options.changedBy?.trim() || null,
    p_return_disposition: nextStatus === "internal_return" ? options.returnDisposition ?? null : null,
  });

  if (changeErr) {
    const message = changeErr.message ?? "";
    if (message.includes("status_conflict")) {
      return {
        ok: false,
        code: "conflict",
        error: "This order's status was changed by someone else — reload and try again.",
      };
    }
    if (message.includes("order_not_found")) {
      return { ok: false, code: "not_found", error: "Order not found" };
    }
    return { ok: false, code: "db_error", error: message };
  }

  const toStatus = ((newStatus as string | null) ?? nextStatus) as OrderStatus;
  if (toStatus === "cancelled" && (options.cancelReason || options.cancelSource)) {
    const source = options.cancelSource ?? (options.changedBy ? "staff" : null);
    const patch: Record<string, string> = {};
    if (options.cancelReason) patch.cancel_reason = options.cancelReason;
    if (source) patch.cancel_source = source;
    const note = cleanCancelNote(options.cancelNote);
    if (note) patch.cancel_note = note;
    const { error: reasonErr } = await supabase.from("orders").update(patch).eq("id", orderId).eq("status", "cancelled");
    if (reasonErr) console.warn("[updateOrderStatusWithEffects] cancel reason not saved", { orderId, error: reasonErr.message });
  }
  const result: OrderStatusChangeResult = {
    ok: true,
    orderId,
    fromStatus,
    toStatus,
    unchanged: false,
  };

  // Meta events follow the order's real life (migration 139, src/lib/meta/delivery-timing.ts):
  //   confirmed                    → LeadSubmitted (WhatsApp sales, once per click id)
  //   shipped                      → Purchase — NOT sent here: the status trigger queues
  //                                  it and /api/cron/meta-purchase sends it, because most
  //                                  deliveries are recorded in SQL (record_delivery_collection)
  //   cancelled                    → CancelledLead
  //   confirmed → internal_return  → CancelledLead (returned before delivery)
  //   shipped → internal_return    → nothing: the Purchase stays, no CancelledLead
  // Never throws: a Meta problem can never fail or undo the status change.
  const isWhatsAppSale =
    existing.source === "manual" && existing.manual_sale_channel === "whatsapp";
  if (isWhatsAppSale && toStatus === "confirmed") {
    await sendLeadSubmittedSafely(supabase, orderId);
  }

  const sendsCancel =
    !options.skipMetaCancel && (toStatus === "cancelled" || (toStatus === "internal_return" && fromStatus === "confirmed"));
  if (sendsCancel) {
    try {
      const cancel = await dispatchMetaEvent(supabase, orderId, "cancel", {
        requestHeaders: options.requestHeaders,
      });
      result.metaCancel = mapDispatch(cancel);
    } catch (error) {
      console.error("[updateOrderStatusWithEffects] Meta processing failed", {
        orderId,
        error: error instanceof Error ? error.message : String(error),
      });
      result.metaCancel = { state: "failed", reason: "capi_exception" };
    }
  }

  return result;
}
