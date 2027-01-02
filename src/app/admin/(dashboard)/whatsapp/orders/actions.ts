"use server";

import { cancelOrderWithReasonAction, confirmOpenOrderAction, markNoAnswerAction } from "../../orders/call-actions";

export type BotOrderActionResult = { ok: true; notice?: string } | { ok: false; error: string };

/**
 * The call list's results (160): «أكّد», «لا يرد», «رفض» (with its reason).
 * «مؤجل» is postponeCustomerOrderAction (postponed/actions.ts). Each goes
 * through the usual paths: status history, stock, Meta events, permissions.
 */
export async function setBotOrderStatusAction(
  orderId: string,
  status: "confirmed" | "cancelled",
  reason?: string | null,
  note?: string | null,
): Promise<BotOrderActionResult> {
  if (status === "confirmed") return confirmOpenOrderAction(orderId);
  return cancelOrderWithReasonAction(orderId, reason ?? "", note ?? null);
}

export async function markBotOrderNoAnswerAction(orderId: string, notifyCustomer: boolean): Promise<BotOrderActionResult> {
  return markNoAnswerAction(orderId, notifyCustomer);
}
