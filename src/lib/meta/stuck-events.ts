import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  logMetaEventOutcome,
  mapDispatchEventTypeToLog,
  type MetaEventLogType,
} from "@/lib/meta/event-log";
import { resolveLeadEventId } from "@/lib/meta-lead-event-id";
import { META_DELIVERY_TIMING_SINCE } from "@/lib/meta/delivery-timing";

const PURCHASE_STUCK_MINUTES = 30;
const CANCEL_STUCK_MINUTES = 30;
const LEAD_STUCK_MINUTES = 90;

export type StuckMetaEvent = {
  orderId: string;
  productId: string | null;
  eventType: MetaEventLogType;
  dispatchType: "lead" | "purchase" | "cancel";
  eventId: string;
  reason: "stuck_timeout";
};

async function resolveStatusSince(
  supabase: SupabaseClient,
  orderId: string,
  status: string,
  fallbackIso: string,
): Promise<string> {
  const { data } = await supabase
    .from("order_status_history")
    .select("created_at")
    .eq("order_id", orderId)
    .eq("new_status", status)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  return data?.created_at ?? fallbackIso;
}

function minutesAgoIso(minutes: number): string {
  return new Date(Date.now() - minutes * 60 * 1000).toISOString();
}

function purchaseEventId(orderId: string): string {
  return `purchase_${orderId}`;
}

function cancelEventId(orderId: string): string {
  return `cancelledlead_${orderId}`;
}

async function alreadyLoggedStuck(
  supabase: SupabaseClient,
  orderId: string,
  eventType: MetaEventLogType,
): Promise<boolean> {
  const { count } = await supabase
    .from("meta_event_log")
    .select("id", { count: "exact", head: true })
    .eq("order_id", orderId)
    .eq("event_type", eventType)
    .eq("state", "failed")
    .eq("reason", "stuck_timeout");
  return (count ?? 0) > 0;
}

export async function findStuckMetaEvents(
  supabase: SupabaseClient,
): Promise<StuckMetaEvent[]> {
  const stuck: StuckMetaEvent[] = [];
  const purchaseCutoff = minutesAgoIso(PURCHASE_STUCK_MINUTES);
  const cancelCutoff = minutesAgoIso(CANCEL_STUCK_MINUTES);
  const leadCutoff = minutesAgoIso(LEAD_STUCK_MINUTES);

  // Purchase is owed only once an order is DELIVERED (migration 139): late =
  // shipped, not sent, and delivered more than 30 minutes ago. A confirmed
  // order that is not delivered yet owes nothing. Deliveries before the new
  // rule went live are not examined (their Purchase followed the old rule).
  const { data: purchaseCandidates, error: purchaseErr } = await supabase
    .from("orders")
    .select("id, product_id, status, shipped_at, meta_purchase_sent")
    .eq("status", "shipped")
    .eq("meta_purchase_sent", false)
    .is("deleted_at", null)
    .gte("shipped_at", META_DELIVERY_TIMING_SINCE)
    .lte("shipped_at", purchaseCutoff);

  if (purchaseErr) throw new Error(purchaseErr.message);

  for (const order of purchaseCandidates ?? []) {
    const orderId = String(order.id);
    const eventType = mapDispatchEventTypeToLog("purchase");
    if (await alreadyLoggedStuck(supabase, orderId, eventType)) continue;

    stuck.push({
      orderId,
      productId: order.product_id ? String(order.product_id) : null,
      eventType,
      dispatchType: "purchase",
      eventId: purchaseEventId(orderId),
      reason: "stuck_timeout",
    });
  }

  const { data: cancelCandidates, error: cancelErr } = await supabase
    .from("orders")
    .select("id, product_id, status, updated_at, meta_cancel_sent")
    .eq("status", "cancelled")
    .eq("meta_cancel_sent", false)
    .is("deleted_at", null);

  if (cancelErr) throw new Error(cancelErr.message);

  for (const order of cancelCandidates ?? []) {
    const orderId = String(order.id);
    const eventType = mapDispatchEventTypeToLog("cancel");
    if (await alreadyLoggedStuck(supabase, orderId, eventType)) continue;

    const since = await resolveStatusSince(
      supabase,
      orderId,
      "cancelled",
      String(order.updated_at ?? ""),
    );
    if (since > cancelCutoff) continue;

    stuck.push({
      orderId,
      productId: order.product_id ? String(order.product_id) : null,
      eventType,
      dispatchType: "cancel",
      eventId: cancelEventId(orderId),
      reason: "stuck_timeout",
    });
  }

  // A return BEFORE delivery (confirmed → internal_return) owes a CancelledLead
  // too — only for returns made since the new rule went live. shipped_at is
  // null on an order that was never delivered.
  const { data: returnCandidates, error: returnErr } = await supabase
    .from("orders")
    .select("id, product_id, updated_at, meta_cancel_sent")
    .eq("status", "internal_return")
    .eq("meta_cancel_sent", false)
    .is("shipped_at", null)
    .is("deleted_at", null)
    .gte("updated_at", META_DELIVERY_TIMING_SINCE);

  if (returnErr) throw new Error(returnErr.message);

  for (const order of returnCandidates ?? []) {
    const orderId = String(order.id);
    const eventType = mapDispatchEventTypeToLog("cancel");
    if (await alreadyLoggedStuck(supabase, orderId, eventType)) continue;

    const { data: history } = await supabase
      .from("order_status_history")
      .select("new_status, created_at")
      .eq("order_id", orderId)
      .in("new_status", ["shipped", "internal_return"]);
    const rows = (history ?? []) as Array<{ new_status: string; created_at: string }>;
    if (rows.some((r) => r.new_status === "shipped")) continue;
    const returnedAt = rows.find((r) => r.new_status === "internal_return")?.created_at ?? null;
    const returnedMs = returnedAt ? Date.parse(returnedAt) : Number.NaN;
    if (
      !Number.isFinite(returnedMs) ||
      returnedMs < Date.parse(META_DELIVERY_TIMING_SINCE) ||
      returnedMs > Date.parse(cancelCutoff)
    ) {
      continue;
    }

    stuck.push({
      orderId,
      productId: order.product_id ? String(order.product_id) : null,
      eventType,
      dispatchType: "cancel",
      eventId: cancelEventId(orderId),
      reason: "stuck_timeout",
    });
  }

  const { data: leadCandidates, error: leadErr } = await supabase
    .from("orders")
    .select("id, product_id, created_at, meta_event_id, meta_lead_sent")
    .eq("status", "pending")
    .eq("meta_lead_sent", false)
    .not("meta_event_id", "is", null)
    .is("deleted_at", null)
    .lte("created_at", leadCutoff);

  if (leadErr) throw new Error(leadErr.message);

  for (const order of leadCandidates ?? []) {
    const orderId = String(order.id);
    const eventType = mapDispatchEventTypeToLog("lead");
    if (await alreadyLoggedStuck(supabase, orderId, eventType)) continue;

    const eventId = resolveLeadEventId({
      orderId,
      metaEventId: order.meta_event_id as string | null,
    });

    stuck.push({
      orderId,
      productId: order.product_id ? String(order.product_id) : null,
      eventType,
      dispatchType: "lead",
      eventId,
      reason: "stuck_timeout",
    });
  }

  return stuck;
}

export async function processStuckMetaEvents(supabase: SupabaseClient): Promise<{
  found: number;
  logged: number;
}> {
  const events = await findStuckMetaEvents(supabase);
  let logged = 0;

  for (const event of events) {
    await logMetaEventOutcome({
      supabase,
      eventType: event.eventType,
      eventId: event.eventId,
      orderId: event.orderId,
      productId: event.productId,
      state: "failed",
      reason: event.reason,
      detail: `stuck detected by scheduled check (${event.dispatchType})`,
    });
    logged += 1;
  }

  return { found: events.length, logged };
}

export async function countCurrentlyStuck(supabase: SupabaseClient): Promise<number> {
  const events = await findStuckMetaEvents(supabase);
  return events.length;
}

/**
 * Fast stuck-order count for the admin dashboard (3 indexed queries).
 *
 * Purchase uses `shipped_at` (owed from delivery, migration 139). Uses
 * `updated_at` for the cancel cutoffs — the column `findStuckMetaEvents`
 * falls back to via `resolveStatusSince` — since migration 043
 * added it with a trigger that keeps it current on every order update, so it
 * reflects the actual status-change time rather than the order's original
 * creation time (an old order confirmed moments ago shouldn't look "stuck").
 * The pending-lead cutoff still uses `created_at`, matching the lead check in
 * `findStuckMetaEvents`, since a lead's clock starts at order creation.
 */
export async function countStuckEventsFast(
  supabase: SupabaseClient,
): Promise<number> {
  const purchaseCutoff = minutesAgoIso(PURCHASE_STUCK_MINUTES);
  const cancelCutoff = minutesAgoIso(CANCEL_STUCK_MINUTES);
  const leadCutoff = minutesAgoIso(LEAD_STUCK_MINUTES);

  const [purchaseRes, cancelRes, returnRes, leadRes] = await Promise.all([
    // Purchase: delivered (since migration 139 went live) over 30 minutes ago and not sent.
    supabase
      .from("orders")
      .select("id", { count: "exact", head: true })
      .eq("status", "shipped")
      .eq("meta_purchase_sent", false)
      .is("deleted_at", null)
      .gte("shipped_at", META_DELIVERY_TIMING_SINCE)
      .lte("shipped_at", purchaseCutoff),
    supabase
      .from("orders")
      .select("id", { count: "exact", head: true })
      .eq("status", "cancelled")
      .eq("meta_cancel_sent", false)
      .is("deleted_at", null)
      .lte("updated_at", cancelCutoff),
    // Returned before delivery (never shipped) since the new rule, CancelledLead not sent.
    supabase
      .from("orders")
      .select("id", { count: "exact", head: true })
      .eq("status", "internal_return")
      .eq("meta_cancel_sent", false)
      .is("shipped_at", null)
      .is("deleted_at", null)
      .gte("updated_at", META_DELIVERY_TIMING_SINCE)
      .lte("updated_at", cancelCutoff),
    supabase
      .from("orders")
      .select("id", { count: "exact", head: true })
      .eq("status", "pending")
      .eq("meta_lead_sent", false)
      .not("meta_event_id", "is", null)
      .is("deleted_at", null)
      .lte("created_at", leadCutoff),
  ]);

  if (purchaseRes.error) throw new Error(purchaseRes.error.message);
  if (cancelRes.error) throw new Error(cancelRes.error.message);
  if (returnRes.error) throw new Error(returnRes.error.message);
  if (leadRes.error) throw new Error(leadRes.error.message);

  return (
    (purchaseRes.count ?? 0) + (cancelRes.count ?? 0) + (returnRes.count ?? 0) + (leadRes.count ?? 0)
  );
}
