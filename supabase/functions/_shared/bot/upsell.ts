/**
 * The add-on offer ("العروض التكميلية"), sent only after the team changes the
 * order to confirmed (097). The bot never offers it during the chat.
 *
 * orders trigger (status -> 'confirmed', wa_conversation_id set) -> pg_net ->
 * wa-bot { action: "upsell_confirmed", order_id } -> sendConfirmedUpsell().
 *
 * At most one offer per order (unique index on wa_upsell_events for sent /
 * accepted / declined), even if the order is confirmed again. Every send or
 * skip is a row in wa_upsell_events:
 *   skipped_cancelled  the order was cancelled / deleted / is no longer confirmed
 *   skipped_opted_out  the customer stopped messages (opted_out or marketing_opt_out)
 *   skipped_window     more than 24 h since the customer's last message
 *   skipped_no_offer   no active offer for the ordered product
 * The customer's answer is handled by the bot as before (accept_upsell / decline_upsell).
 */
import { pickUpsell, sendUpsell, type BotDeps } from "./engine.ts";
import type { BotConversation, BotProduct, BotUpsellOffer } from "./types.ts";
import type { AutomationSettings } from "../automation/logic.ts";

/** WhatsApp's customer service window, with the same 10-minute margin as outbound.ts. */
export const UPSELL_WINDOW_MS = 24 * 60 * 60 * 1000 - 10 * 60 * 1000;

export type UpsellSkip = "skipped_cancelled" | "skipped_opted_out" | "skipped_window" | "skipped_no_offer";

export type ConfirmedUpsellContext = {
  order: { id: string; status: string; product_id: string; deleted_at: string | null; wa_conversation_id: string | null };
  conversation: (BotConversation & { marketing_opt_out?: boolean; last_customer_message_at: string | null }) | null;
  /** An offer was already sent for this order (sent / accepted / declined). */
  already_offered: boolean;
  offers: BotUpsellOffer[];
  products: BotProduct[];
};

export type ConfirmedUpsellResult =
  | { outcome: "sent"; eventId: string; offerId: string; error: string | null }
  | { outcome: UpsellSkip; offerId: string | null }
  | { outcome: "already_offered" | "not_found" | "not_recorded" };

type Db = { rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string } | null }> };

async function call<T>(db: Db, fn: string, args: Record<string, unknown>): Promise<T | null> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return (data ?? null) as T | null;
}

/** Why this order gets no offer now (null = send it). Pure. */
export function upsellSkipReason(
  ctx: ConfirmedUpsellContext,
  offer: BotUpsellOffer | null,
  nowMs: number,
): UpsellSkip | null {
  const o = ctx.order;
  if (o.deleted_at || o.status !== "confirmed") return "skipped_cancelled";
  const c = ctx.conversation;
  if (!c || c.opted_out || c.marketing_opt_out) return "skipped_opted_out";
  const last = c.last_customer_message_at ? Date.parse(c.last_customer_message_at) : NaN;
  if (!Number.isFinite(last) || nowMs - last > UPSELL_WINDOW_MS) return "skipped_window";
  if (!offer) return "skipped_no_offer";
  return null;
}

export async function sendConfirmedUpsell(
  orderId: string,
  db: Db,
  deps: Pick<BotDeps, "store" | "provider" | "sleep" | "now" | "log" | "imageOk" | "newId">,
  auto?: AutomationSettings,
): Promise<ConfirmedUpsellResult> {
  const ctx = await call<ConfirmedUpsellContext>(db, "wa_upsell_confirmed_context", { p_order: orderId });
  if (!ctx?.order) return { outcome: "not_found" };
  if (ctx.already_offered) return { outcome: "already_offered" };
  const offer = pickUpsell(ctx.offers ?? [], ctx.order.product_id, ctx.products ?? []);
  const skip = upsellSkipReason(ctx, offer, deps.now());
  const conversationId = ctx.order.wa_conversation_id;
  if (skip) {
    await call(db, "wa_upsell_record_skip", { p_order: orderId, p_conversation: conversationId, p_status: skip, p_offer: offer?.id ?? null });
    deps.log("upsell: skipped", { orderId, conversationId, reason: skip });
    return { outcome: skip, offerId: offer?.id ?? null };
  }
  const product = (ctx.products ?? []).find((p) => p.id === offer!.offer_product_id)!;
  const conv = ctx.conversation!;
  const language = conv.language === "fr" ? "fr" : "ar";
  const sent = await sendUpsell(conv, offer!, product, orderId, language, deps.newId(), deps, auto);
  if (!sent) return { outcome: "not_recorded" };
  deps.log("upsell: sent", { orderId, conversationId, offerId: sent.offerId, error: sent.error });
  return { outcome: "sent", eventId: sent.eventId, offerId: sent.offerId, error: sent.error };
}
