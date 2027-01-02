import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { updateOrderStatusWithEffects } from "@/lib/orders/update-status";
import { notifyAdminsPush } from "@/lib/onesignal/post-order-notify";
import { conversationWaId, notifyAllowed, notifyLink, wantsWaMe } from "./notify";
import { getPublicSiteUrl } from "@/lib/site-url";
import { callWaBot } from "@/lib/whatsapp/wa-bot-client";

/**
 * Automation track 1 — the app side of what WhatsApp automation does to an
 * order. Status changes go through updateOrderStatusWithEffects (the admin
 * panel's own path: compare-and-set, order_status_history, stock, treasury
 * triggers, Meta Purchase / CancelledLead). No parallel logic.
 */

export type AutomationOrderAction = "confirm" | "ship" | "cancel";

const TARGET: Record<AutomationOrderAction, "confirmed" | "shipped" | "cancelled"> = {
  confirm: "confirmed",
  ship: "shipped",
  cancel: "cancelled",
};

export type AutomationActionResult =
  | { ok: true; status: string; unchanged: boolean }
  | { ok: false; code: string; error: string };

/**
 * Applies a status change asked by a customer button or a delivery agent.
 * The agent (when there is one) is written on the order_status_history row
 * this change created, and on the order's delivery fields (099).
 *
 * 160: a cancel carries its reason and who asked (customer / agent / auto).
 * autoCancel = the 48 h automatic cancellation («لا يرد» / «مؤجل»): the order
 * is re-checked just before (the customer may have written, the timer may
 * have been cleared), and a never-confirmed order sends no CancelledLead.
 */
export async function applyAutomationOrderAction(
  supabase: SupabaseClient,
  input: {
    action: AutomationOrderAction;
    orderId: string;
    agentId?: string | null;
    cancelReason?: string | null;
    cancelSource?: "customer" | "agent" | "auto" | null;
    cancelNote?: string | null;
    autoCancel?: boolean;
  },
): Promise<AutomationActionResult> {
  const to = TARGET[input.action];
  let autoKind: string | null = null;
  let skipMetaCancel = false;
  if (input.autoCancel) {
    if (to !== "cancelled") return { ok: false, code: "bad_request", error: "autoCancel is a cancel" };
    const { data, error } = await supabase.rpc("order_auto_cancel_check", { p_order: input.orderId });
    if (error) return { ok: false, code: "check_failed", error: error.message };
    const c = (data ?? {}) as { ok?: boolean; kind?: string | null; confirmed_ever?: boolean };
    if (c.ok !== true) return { ok: false, code: "auto_cancel_stale", error: "the order no longer qualifies" };
    autoKind = c.kind ?? null;
    skipMetaCancel = c.confirmed_ever !== true;
  }
  const result = await updateOrderStatusWithEffects(supabase, input.orderId, to, {
    changedBy: null,
    cancelReason: to === "cancelled" ? input.cancelReason ?? null : null,
    cancelSource: to === "cancelled" ? input.cancelSource ?? (input.agentId ? "agent" : null) : null,
    cancelNote: to === "cancelled" ? input.cancelNote ?? null : null,
    skipMetaCancel,
  });
  if (input.autoCancel) {
    const { error } = await supabase.rpc("order_auto_cancel_done", {
      p_order: input.orderId,
      p_ok: result.ok && !result.unchanged,
      p_kind: autoKind,
      p_error: result.ok ? (result.unchanged ? "unchanged" : null) : result.error,
    });
    if (error) console.warn("[automation] auto cancel bookkeeping failed", { orderId: input.orderId, error: error.message });
  }
  if (!result.ok) return { ok: false, code: result.code, error: result.error };
  if (!result.unchanged && input.agentId) {
    const { error } = await supabase.rpc("automation_after_agent_transition", {
      p_order: input.orderId,
      p_agent: input.agentId,
      p_status: to,
      p_cancel_reason: input.cancelReason ?? null,
    });
    if (error) console.warn("[automation] agent transition bookkeeping failed", { orderId: input.orderId, error: error.message });
  }
  return { ok: true, status: result.toStatus, unchanged: result.unchanged };
}

export type SetPriceResult =
  | {
      ok: true;
      unchanged: boolean;
      oldTotal: number;
      newTotal: number;
      purchaseAlreadySent: boolean;
      settled: boolean;
    }
  | { ok: false; error: string };

/**
 * B — the final sale price of any order, any amount, no conditions. One SQL
 * call (order_set_price): total_price + unit_price + the silent log
 * (order_price_changes), and when the Purchase was already sent, the
 * difference in meta_event_log (never re-sent). The treasury due and the
 * profit pages read total_price, so they follow. When a delivery agent has
 * the order, wa-bot tells him the new amount (only while agent dispatch is on).
 */
export async function setOrderPrice(
  supabase: SupabaseClient,
  input: { orderId: string; total: number; userId?: string | null; agentId?: string | null; source: "admin" | "agent" | "bot" },
): Promise<SetPriceResult> {
  if (!Number.isFinite(input.total) || input.total <= 0) return { ok: false, error: "المبلغ يجب أن يكون أكبر من صفر." };
  const { data, error } = await supabase.rpc("order_set_price", {
    p_order: input.orderId,
    p_new_total: Math.round(input.total * 100) / 100,
    p_user: input.userId ?? null,
    p_agent: input.agentId ?? null,
    p_source: input.source,
  });
  if (error) return { ok: false, error: error.message };
  const r = (data ?? {}) as Record<string, unknown>;
  if (r.ok !== true) return { ok: false, error: String(r.error ?? "failed") };
  const out: SetPriceResult = {
    ok: true,
    unchanged: r.unchanged === true,
    oldTotal: Number(r.old_total),
    newTotal: Number(r.new_total),
    purchaseAlreadySent: r.purchase_already_sent === true,
    settled: r.settled === true,
  };
  // The agent's own correction is answered in the chat; a staff change is pushed to him.
  if (!out.unchanged && input.source === "admin" && typeof r.delivery_agent_id === "string") {
    await callWaBot({ action: "agent_price_update", order_id: input.orderId }, 10_000).catch((e) =>
      console.warn("[automation] agent price message failed", { orderId: input.orderId, error: e instanceof Error ? e.message : String(e) }),
    );
  }
  return out;
}

/** A push to the team for something automation could not do (OneSignal, like every admin push). */
export async function sendAutomationAlert(input: {
  title: string;
  body: string;
  orderId?: string | null;
  conversationId?: string | null;
  kind?: string | null;
}) {
  // Section 9: each kind can be turned off in the automation page.
  if (!(await notifyAllowed(input.kind ?? "automation_error"))) return { sent: false as const, skipped: true as const, reason: "notify_kind_off" };
  const site = getPublicSiteUrl();
  const waId = wantsWaMe(input.kind) ? await conversationWaId(input.conversationId) : null;
  const url = notifyLink(site, { ...input, waId });
  return notifyAdminsPush({
    headings: { en: "Automation", ar: `أتمتة: ${input.title}`.slice(0, 80) },
    contents: { en: input.body.slice(0, 160), ar: input.body.slice(0, 160) },
    data: {
      ...(input.orderId ? { order_id: input.orderId } : {}),
      ...(input.conversationId ? { wa_conversation_id: input.conversationId } : {}),
    },
    url: site ? url : undefined,
    logContext: `automation:${input.orderId ?? input.conversationId ?? "general"}`,
  });
}
