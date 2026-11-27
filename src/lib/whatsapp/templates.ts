/**
 * WhatsApp templates the app sends, by name. Their text is approved in
 * YCloud / Meta (drafts in docs/WHATSAPP_BOT.md); here we only fill the
 * variables, in order.
 */

/** {{1}} when the customer has no name. Same value as the Edge Function's campaign sender. */
export const NAME_FALLBACK_AR = "عميلنا العزيز";

/** Utility: «مرحبا {{1}}، … لقد استلمنا طلبك: {{2}} … المبلغ عند الاستلام: {{3}} أوقية …» */
export const ORDER_RECEIVED_TEMPLATE = { name: "zeinz_order_received", language: "ar" } as const;

/** Utility (Phase 3, "لم يرد"): «مرحبا {{1}}، حاولنا الاتصال بك لتأكيد طلبك ({{2}}) …» */
export const ORDER_NO_ANSWER_TEMPLATE = { name: "zeinz_order_no_answer", language: "ar" } as const;

/** Payload of the stop-promotions quick-reply button (matched by migration 086). */
export const STOP_PROMO_PAYLOAD = "ZEINZ_STOP_PROMO";

/** "1500" for whole amounts, "1499.50" otherwise — the template adds the currency. */
export function formatTemplateAmount(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return "-";
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

export function orderReceivedParams(input: {
  customerName: string | null | undefined;
  productName: string | null | undefined;
  quantity: number | null | undefined;
  totalPrice: unknown;
}): string[] {
  const qty = Number.isInteger(input.quantity) && (input.quantity as number) > 0 ? (input.quantity as number) : 1;
  return [
    input.customerName?.trim() || NAME_FALLBACK_AR,
    `${input.productName?.trim() || "طلبك"} × ${qty}`,
    formatTemplateAmount(input.totalPrice),
  ];
}
