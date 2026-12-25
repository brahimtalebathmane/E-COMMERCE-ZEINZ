/**
 * Meta's Click-to-WhatsApp attribution window.
 *
 * A click id older than this can still be sent — Meta accepts it — but the
 * campaign will not be credited for the conversion. Both the sale form (which
 * warns the admin) and the dispatcher (which decides whether to attach a click
 * id found on the contact) must use the SAME window, or the UI would promise an
 * attribution the event does not deliver.
 *
 * Deliberately its own module: `orders/actions.ts` is a "use server" file, where
 * Next.js allows only async functions as runtime exports, so the constant cannot
 * live there and be shared.
 */
export const CTWA_ATTRIBUTION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** True when an ad click is recent enough for Meta to credit the campaign. */
export function isCtwaClickAttributable(
  clickedAt: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!clickedAt) return false;
  const clickedMs = Date.parse(clickedAt);
  if (!Number.isFinite(clickedMs)) return false;
  const age = now - clickedMs;
  // A click stamped slightly in the future (clock skew on the WhatsApp host) is
  // recent, not invalid.
  return age <= CTWA_ATTRIBUTION_WINDOW_MS;
}

/**
 * A click captured slightly after the order (the WhatsApp worker and the admin
 * race) still belongs to that order's conversation. A click any later than this
 * after the order is a NEW conversation and must not be credited with it.
 */
export const CLICK_AFTER_ORDER_TOLERANCE_MS = 30 * 60 * 1000;

/**
 * True when a click can be credited with an order placed at `orderCreatedMs`:
 * inside Meta's window measured from the ORDER (not from when the event is
 * sent — a Purchase now goes out at delivery, days later), and not a click that
 * happened after the order. Shared by LeadSubmitted and the Purchase backfill.
 */
export function isClickAttributableToOrder(
  clickedAt: string | null | undefined,
  orderCreatedMs: number,
): boolean {
  if (!clickedAt || !Number.isFinite(orderCreatedMs)) return false;
  const clickedMs = Date.parse(clickedAt);
  if (!Number.isFinite(clickedMs)) return false;
  if (clickedMs > orderCreatedMs + CLICK_AFTER_ORDER_TOLERANCE_MS) return false;
  return isCtwaClickAttributable(clickedAt, orderCreatedMs);
}
