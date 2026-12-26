/**
 * The add-on offer ("العروض التكميلية"), sent only after the team changes the
 * order to confirmed (097). The bot never offers it during the chat.
 *
 * 117: the orders trigger (status -> 'confirmed', wa_conversation_id set) only
 * stamps orders.upsell_due_at = now() + automation_settings.upsell_delay_minutes
 * (default 5). wa-bot's minute tick (automation_tick) claims the due orders
 * (wa_upsell_claim_due, at most once) -> sendDueUpsells() -> sendConfirmedUpsell().
 * { action: "upsell_confirmed", order_id } still sends one order at once (manual use).
 *
 * At most one offer per order (unique index on wa_upsell_events for sent /
 * accepted / declined), even if the order is confirmed again. Every send or
 * skip is a row in wa_upsell_events:
 *   skipped_cancelled  the order was cancelled / deleted / is no longer confirmed
 *   skipped_delivered  the order is already shipped / delivered (117)
 *   skipped_quantity   the only offer is one more piece of the same product, but the order is not 1 piece (117)
 *   skipped_opted_out  the customer stopped messages (opted_out or marketing_opt_out)
 *   skipped_window     more than 24 h since the customer's last message
 *   skipped_no_offer   no active offer for the ordered product
 * The customer's answer is handled by the bot as before (accept_upsell / decline_upsell).
 */
import { pickUpsell, sendUpsell, upsellBlockedByQuantity, type BotDeps } from "./engine.ts";
import type { BotConversation, BotProduct, BotUpsellOffer } from "./types.ts";
import type { AutomationSettings } from "../automation/logic.ts";

/** WhatsApp's customer service window, with the same 10-minute margin as outbound.ts. */
export const UPSELL_WINDOW_MS = 24 * 60 * 60 * 1000 - 10 * 60 * 1000;

export type UpsellSkip =
  | "skipped_cancelled"
  | "skipped_delivered"
  | "skipped_opted_out"
  | "skipped_window"
  | "skipped_no_offer"
  | "skipped_quantity";

export type ConfirmedUpsellContext = {
  order: {
    id: string;
    status: string;
    product_id: string;
    deleted_at: string | null;
    wa_conversation_id: string | null;
    /** 117 (absent before: treated as 1). */
    quantity?: number;
    /** 099: the agents' delivery state (offered / accepted / … / delivered / cancelled). */
    delivery_state?: string | null;
  };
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
  quantityBlocked = false,
): UpsellSkip | null {
  const o = ctx.order;
  if (o.deleted_at || o.status === "cancelled" || o.delivery_state === "cancelled") return "skipped_cancelled";
  if (o.status === "shipped" || o.status === "delivered" || o.delivery_state === "delivered") return "skipped_delivered";
  if (o.status !== "confirmed") return "skipped_cancelled";
  const c = ctx.conversation;
  if (!c || c.opted_out || c.marketing_opt_out) return "skipped_opted_out";
  const last = c.last_customer_message_at ? Date.parse(c.last_customer_message_at) : NaN;
  if (!Number.isFinite(last) || nowMs - last > UPSELL_WINDOW_MS) return "skipped_window";
  if (!offer) return quantityBlocked ? "skipped_quantity" : "skipped_no_offer";
  return null;
}

/** The products of the order's extra lines (automation_order_brief items); none when unreadable (the database refuses them anyway). */
async function extraProductIds(db: Db, orderId: string, log: BotDeps["log"]): Promise<string[]> {
  try {
    const brief = await call<{ items?: Array<{ line_no?: number; product_id?: string | null }>; upsell_items?: Array<{ product_id?: string | null }> }>(
      db,
      "automation_order_brief",
      { p_order: orderId },
    );
    const lines = Array.isArray(brief?.items)
      ? brief!.items.filter((l) => Number(l?.line_no ?? 0) > 0)
      : Array.isArray(brief?.upsell_items)
        ? brief!.upsell_items
        : [];
    return lines.map((l) => l?.product_id).filter((x): x is string => typeof x === "string" && !!x);
  } catch (e) {
    log("upsell: order lines unreadable", { orderId, error: e instanceof Error ? e.message : String(e) });
    return [];
  }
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
  const quantity = Number(ctx.order.quantity ?? 1) || 1;
  // 140: never a product already on a line of the order; "one more piece" only for a one-line order.
  const extra = await extraProductIds(db, orderId, deps.log);
  const offers = (ctx.offers ?? []).filter(
    (o) => !extra.includes(o.offer_product_id) && !(extra.length && o.offer_product_id === ctx.order.product_id),
  );
  const offer = pickUpsell(offers, ctx.order.product_id, ctx.products ?? [], quantity);
  const blocked = !offer && upsellBlockedByQuantity(offers, ctx.order.product_id, ctx.products ?? [], quantity);
  const skip = upsellSkipReason(ctx, offer, deps.now(), blocked);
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

/**
 * 117: the offers whose delay has passed (wa-bot's minute tick). Claims at most
 * `limit` orders (the stamp is cleared in the same statement, so an order is
 * handled once even if two ticks overlap), then sends or skips each, one after
 * the other. Returns how many were claimed; the sends run in `background`.
 */
export async function sendDueUpsells(
  db: Db,
  deps: Pick<BotDeps, "store" | "provider" | "sleep" | "now" | "log" | "imageOk" | "newId">,
  auto: AutomationSettings | undefined,
  background: (p: Promise<unknown>) => void,
  limit = 20,
): Promise<{ claimed: number }> {
  const ids = (await call<string[]>(db, "wa_upsell_claim_due", { p_limit: limit })) ?? [];
  if (!ids.length) return { claimed: 0 };
  background(
    (async () => {
      for (const orderId of ids) {
        try {
          const r = await sendConfirmedUpsell(orderId, db, deps, auto);
          deps.log("upsell: due handled", { orderId, outcome: r.outcome });
        } catch (e) {
          deps.log("upsell: due failed", { orderId, error: e instanceof Error ? e.message : String(e) });
        }
      }
    })(),
  );
  return { claimed: ids.length };
}
