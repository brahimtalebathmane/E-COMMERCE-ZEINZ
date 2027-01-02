/**
 * The bot's tools: definitions the model sees and what each one does. Every
 * input is validated here (the model's JSON is not trusted). In a test run
 * (dryRun) nothing leaves the function: no order, no Meta event, no push.
 */
import type Anthropic from "npm:@anthropic-ai/sdk@1.14.0";
import { TEXTS as AUTO_TEXTS } from "../automation/texts.ts";
import type { AppClient, BotConversation, BotOrderRef, BotPendingUpsell, BotProduct, BotStore, ToolCallRecord } from "./types.ts";

export const MAX_IMAGES_PER_RUN = 3;
export const MAX_ORDER_QUANTITY = 20;
/** Products in one order (140). */
export const MAX_ORDER_LINES = 10;
/** One order per product and conversation within this window (v6: a second area message is not a second order). */
export const ORDER_DEDUP_MS = 48 * 60 * 60 * 1000;
/** customer_name when the customer did not give one (the shop rules use it as a placeholder too). */
export const DEFAULT_CUSTOMER_NAME = "عميل واتساب";

export const TOOLS: Anthropic.Tool[] = [
  {
    name: "send_product_image",
    description: "Send the photo of one catalog product to the customer, just before your text reply. Only for products whose catalog entry says photo: yes.",
    input_schema: {
      type: "object",
      properties: { product_id: { type: "string", description: "The product id from the catalog." } },
      required: ["product_id"],
      additionalProperties: false,
    },
  },
  {
    name: "record_area",
    description: "Record the customer's delivery area (city or neighbourhood) as soon as they say it. Call once per conversation unless the customer changes it.",
    input_schema: {
      type: "object",
      properties: { area: { type: "string", description: "The area as the customer wrote it, e.g. تفرغ زينة, Ksar, Arafat." } },
      required: ["area"],
      additionalProperties: false,
    },
  },
  {
    name: "create_order",
    description:
      'Create the order as soon as the customer confirms it: they sent their area (district, city or wilaya) after seeing the price, or said yes to "هل نؤكد طلبك؟". Do not ask for a name, an address or a summary first. Put EVERY product the customer clearly asked for in this one order (items: one entry per product with its quantity), never one order per product. Asking about a product or its price is not asking for it. If the customer already has a pending or confirmed order in this conversation, do not call this: use add_to_order. A customer who is only undecided or wants to see the shop first gets NO order (answer, and record_area if they said where they are); one who says they will take it at a known later time (tomorrow, end of the month…) gets the order, then postpone_order with that time.',
    input_schema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          minItems: 1,
          maxItems: MAX_ORDER_LINES,
          description: "Every product of the order with its quantity (one entry per product).",
          items: {
            type: "object",
            properties: {
              product_id: { type: "string", description: "The product id from the catalog." },
              quantity: { type: "integer", minimum: 1, maximum: MAX_ORDER_QUANTITY },
            },
            required: ["product_id", "quantity"],
            additionalProperties: false,
          },
        },
        product_id: { type: "string", description: "Only for a one-product order sent without items: the product id from the catalog." },
        quantity: { type: "integer", minimum: 1, maximum: MAX_ORDER_QUANTITY },
        area: { type: "string", description: "Delivery area as the customer wrote it (district, city or wilaya)." },
        summary_confirmed: { type: "boolean", description: "true when the customer confirmed as described above." },
        customer_name: { type: "string", description: "Only if the customer gave their name themselves." },
        address: { type: "string", description: "Only if the customer described more than the area." },
        note: { type: "string", description: "Anything the delivery person should know: a delivery time the customer asked for, a landmark." },
        phone: { type: "string", description: "Only if the customer gave a number for the call (8 digits)." },
      },
      required: ["area", "summary_confirmed"],
      additionalProperties: false,
    },
  },
  {
    name: "add_to_order",
    description:
      "The customer CLEARLY asks to add another product, or more pieces of a product, while they have a pending or confirmed order in this conversation: adds it to that same order (never a second order). Asking about a product, its price or a photo is NOT a request: then just answer. Never add a product the customer did not clearly ask for. If their latest order was delivered or cancelled, this tool refuses: use create_order once they confirm.",
    input_schema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          minItems: 1,
          maxItems: MAX_ORDER_LINES,
          description: "The products to add with the number of pieces to add (one entry per product).",
          items: {
            type: "object",
            properties: {
              product_id: { type: "string", description: "The product id from the catalog." },
              quantity: { type: "integer", minimum: 1, maximum: MAX_ORDER_QUANTITY },
            },
            required: ["product_id", "quantity"],
            additionalProperties: false,
          },
        },
      },
      required: ["items"],
      additionalProperties: false,
    },
  },
  {
    name: "handoff_to_human",
    description:
      "Hand the conversation to a human team member, ONLY in the cases the shop rules list for it. A question the catalog does not answer is not one of them (follow the shop rules instead). The customer gets a standard message; write nothing after calling this.",
    input_schema: {
      type: "object",
      properties: { reason: { type: "string", description: "One short line for the team, in Arabic." } },
      required: ["reason"],
      additionalProperties: false,
    },
  },
  {
    name: "notify_team",
    description:
      "Tell the team something they must know (a cancellation, another phone number, another area, quantity or time after the order) while you keep the conversation: write your reply as usual.",
    input_schema: {
      type: "object",
      properties: { reason: { type: "string", description: "One short line for the team, in Arabic." } },
      required: ["reason"],
      additionalProperties: false,
    },
  },
  {
    name: "no_reply",
    description:
      'Rare. Send NOTHING to the customer this time: only when their new message is just a reaction, an emoji, "ok" or a second thanks after the order was confirmed. Never on the first reply, never with another tool, never to mean "no tool needed": if you will write any reply, do not call this tool (just write the reply). The system refuses it when the message needs an answer.',
    input_schema: {
      type: "object",
      properties: { reason: { type: "string", description: "Why no answer is needed, one short line." } },
      required: ["reason"],
      additionalProperties: false,
    },
  },
  {
    name: "accept_upsell",
    description:
      "The customer accepted the add-on offer sent after their order (the facts say which one). Adds it to the SAME order; then confirm the new total.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "decline_upsell",
    description: "The customer refused the add-on offer sent after their order. Reply briefly and do not offer it again.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "opt_out",
    description: "The customer asked to stop receiving messages from the shop.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
];

/** "+222 36 12 34 56", "0022236123456", "36123456" → "+22236123456". Null when not a Mauritanian mobile/landline number. */
export function normalizeMauritanianPhone(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let d = raw.replace(/\D/g, "");
  if (d.startsWith("00222")) d = d.slice(5);
  else if (d.startsWith("222") && d.length === 11) d = d.slice(3);
  return /^[234][0-9]{7}$/.test(d) ? `+222${d}` : null;
}

function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.replace(/\s+/g, " ").trim();
  return t ? t.slice(0, max) : null;
}

export type QueuedImage = { url: string; caption: string; productId: string };

export type ToolEffects = {
  images: QueuedImage[];
  handoffReason: string | null;
  /** notify_team: lines for the team; the bot keeps the chat. */
  notices: string[];
  /** no_reply: the bot chose to send nothing. */
  noReplyReason: string | null;
  orderId: string | null;
  orderTotal: number | null;
  /** The product of the order created in this run (upsell trigger, 091). */
  orderProductId: string | null;
  /** 140: add_to_order added products to this chat's open order (the shop then sends the updated summary). */
  itemsAdded: { orderId: string; status: string; total: number } | null;
  /** accept_upsell / decline_upsell answered the pending offer (091). */
  upsellAnswer: "accepted" | "declined" | null;
  optedOut: boolean;
  area: string | null;
  /** A tool changed something outside the conversation text (order, handoff). */
  sideEffects: boolean;
  /** 153b: create_order brought back this chat's closed / postponed order (its summary goes again). */
  reopenedOrderId: string | null;
};

export type ToolContext = {
  dryRun: boolean;
  conversation: Pick<BotConversation, "id" | "ctwa_clid" | "lead_submitted_sent" | "area"> &
    Partial<Pick<BotConversation, "wa_id" | "customer_name">>;
  products: BotProduct[];
  /** The conversation's recent orders (wa_bot_context), for the duplicate check. */
  orders?: BotOrderRef[];
  /** The offer waiting for the customer's answer (091). */
  upsell?: BotPendingUpsell | null;
  now?: () => number;
  store: Pick<BotStore, "updateConversation" | "upsellRespond">;
  /**
   * May the bot stay silent on this turn? Null = yes; otherwise why not (the
   * engine checks the customer's pending messages). Absent = always allowed.
   */
  noReplyRefusal?: () => string | null;
  /** Why this turn may NOT be handed to the team (null = it may). Asked at most twice per run. */
  handoffRefusal?: () => string | null;
  app: AppClient;
  log: (message: string, fields?: Record<string, unknown>) => void;
  /** An extra tool of the automation (check_price_offer while negotiation is on). */
  extraTool?: { name: string; run: (input: Record<string, unknown>) => Promise<{ ok: boolean; result: string }> } | null;
  /** More automation tools (request_order_cancellation while customer cancel is on, 103). */
  extraTools?: Array<{ name: string; run: (input: Record<string, unknown>) => Promise<{ ok: boolean; result: string }> }>;
  /** 117: after an accepted add-on, tell the agent holding the order (new quantity / total). */
  addOnAccepted?: (orderId: string) => Promise<string>;
  /** add_to_order's idempotency: the same run (or its retry) adds a product once. The newest customer message id. */
  requestKeyBase?: string;
  /** 153b: a closed («مغلق: لم يكتمل») or postponed order of this chat with one of these products, reopened; null = none. */
  reopenOrder?: (productIds: string[]) => Promise<string | null>;
};

/** Section 5 (customer_cancel_enabled): the customer wants to cancel an order not yet delivered. */
export const CANCEL_TOOL: Anthropic.Tool = {
  name: "request_order_cancellation",
  description:
    "The customer clearly asks to cancel their order (not delivered yet). The shop then sends the customer a question with two buttons «نعم، ألغِ طلبي» / «لا، أريده»; the cancellation happens only on their tap. Do not cancel or promise anything yourself.",
  input_schema: { type: "object", properties: { reason: { type: "string", description: "The customer's reason in a few words, if they gave one." } } },
};

/**
 * 153b: the customer postpones an order not confirmed yet («سأتصل لاحقًا»,
 * «المال غير جاهز»…). The shop sends ONE reminder later, nothing more.
 */
export const POSTPONE_TOOL: Anthropic.Tool = {
  name: "postpone_order",
  description:
    "The customer clearly postpones their order that is NOT confirmed yet: they will call or write later, the money is not ready, they are travelling, they want to ask someone first, or they want it delivered at a later day/time. Also right after create_order when a new customer said they will take it at a known later time. Records «مؤجل»; the shop sends them ONE reminder at that time (or about a day later). For a confirmed order use update_order with deliver_at. Never insist, never promise a phone call.",
  input_schema: {
    type: "object",
    properties: {
      reason: {
        type: "string",
        enum: ["call_later", "money_not_ready", "traveling", "consulting", "other"],
        description: "call_later = will call / write later; money_not_ready; traveling; consulting = asks someone first; other.",
      },
      when: {
        type: "string",
        enum: ["tonight", "tomorrow", "in_3_days", "in_week", "exact", "unset"],
        description: "When the customer said they will be ready. unset when they gave no time.",
      },
      at: { type: "string", description: "Only with when=exact: the day and time in Nouakchott, YYYY-MM-DD HH:MM (no time said: 10:00)." },
      note: { type: "string", description: "The customer's words about it, in a few words." },
    },
    required: ["reason", "when"],
  },
};

/** 153b: the customer no longer wants the order they had postponed. */
export const CLOSE_POSTPONED_TOOL: Anthropic.Tool = {
  name: "close_postponed_order",
  description:
    "The customer clearly says they no longer want their order that is not confirmed yet (postponed, or we could not reach them). Cancels it (reason: changed their mind). Reply with one short polite line.",
  input_schema: { type: "object", properties: { reason: { type: "string", description: "Their reason in a few words, if they gave one." } } },
};

/** 153b: the order postponed earlier is wanted now: the shop sends its summary with the confirm button. */
export const SUMMARY_TOOL: Anthropic.Tool = {
  name: "send_order_summary",
  description:
    "The customer of an order that was postponed (now pending again) wants it delivered now: the shop sends the order summary with the «تأكيد الطلب» button right after your reply. Keep your reply to one short line. Never create a new order for it.",
  input_schema: { type: "object", properties: {} },
};

/**
 * 160: «تعديل الطلب»: the place and the main product's quantity, changed by the
 * bot itself; the order keeps its status (a confirmed order stays confirmed).
 */
export const UPDATE_ORDER_TOOL: Anthropic.Tool = {
  name: "update_order",
  description:
    "The customer clearly asks to change their open order (pending or confirmed): the delivery place (area / address), the number of pieces of the main product, or, for a CONFIRMED order, the delivery day/time. Applies it now: the order keeps its status and needs no new confirmation; the shop sends the new summary and tells the delivery agent. For another product use add_to_order; for the time of an order not confirmed yet use postpone_order; for the price follow the shop's negotiation rules. Give only what changes.",
  input_schema: {
    type: "object",
    properties: {
      area: { type: "string", description: "The new delivery area as the customer wrote it (district, city or wilaya)." },
      address: { type: "string", description: "The new address or landmark, if they gave more than the area." },
      quantity: { type: "integer", minimum: 1, maximum: MAX_ORDER_QUANTITY, description: "The new total number of pieces of the main product." },
      deliver_at: { type: "string", description: "Only for a confirmed order: the new delivery day and time in Nouakchott, YYYY-MM-DD HH:MM (no time said: 10:00)." },
    },
  },
};

/** Section 12 (usage_video_enabled): the product's usage video, on request. */
export const VIDEO_TOOL: Anthropic.Tool = {
  name: "send_product_video",
  description:
    "The customer asks for a video of the product or how to use it. Sends the product's usage video now (caption «طريقة الاستخدام»). If the product has no video, the result says so: then send the photo.",
  input_schema: { type: "object", properties: { product_id: { type: "string", description: "The product's id from the catalog." } }, required: ["product_id"] },
};

type Outcome = { ok: boolean; result: string };

/** «transport company:», «compagnie (de transport):», «transporteur:» written for «شركة النقل:» in a French chat. */
const INTERIOR_LABEL_OTHER_LANG = /\b(?:transport\s+company|compagnie(?:\s+de\s+transport)?|transporteur)\s*:/i;
const ALREADY_ORDERED =
  "Already ordered in this conversation. Do not create it again. If the customer wants a change: update_order (place, quantity, or the delivery time of a confirmed order), postpone_order (the delivery time of an order not confirmed yet), add_to_order (another product).";
const NO_OPEN_ORDER =
  "No open order in this conversation (the latest one is delivered or cancelled): this is a new order. Once the customer confirms (area or yes), call create_order with every product they asked for.";

function openOrderHint(o: BotOrderRef): string {
  return `The customer already has an open order (${o.id.slice(0, 8).toUpperCase()}, ${o.status}): do not create a second one. If they clearly asked for another product or more pieces, call add_to_order; otherwise answer them.`;
}

/** True when the product is on any line of the order (main product or upsell_items). */
export function orderHasProduct(o: Pick<BotOrderRef, "product_id" | "upsell_items">, productId: string): boolean {
  return o.product_id === productId || (o.upsell_items ?? []).some((i) => !!i && i.product_id === productId);
}

export class ToolRunner {
  readonly effects: ToolEffects = {
    images: [],
    handoffReason: null,
    notices: [],
    noReplyReason: null,
    orderId: null,
    orderTotal: null,
    orderProductId: null,
    itemsAdded: null,
    upsellAnswer: null,
    optedOut: false,
    area: null,
    sideEffects: false,
    reopenedOrderId: null,
  };
  readonly calls: ToolCallRecord[] = [];
  /** Work that must finish before the run ends but not before the reply. */
  readonly background: Promise<unknown>[] = [];
  private handoffRefusals = 0;

  constructor(private readonly ctx: ToolContext) {}

  private product(id: unknown): BotProduct | undefined {
    return typeof id === "string" ? this.ctx.products.find((p) => p.id === id.trim()) : undefined;
  }

  async run(block: Anthropic.ToolUseBlock): Promise<Anthropic.ToolResultBlockParam> {
    let out: Outcome;
    try {
      out = await this.dispatch(block.name, (block.input ?? {}) as Record<string, unknown>);
    } catch (error) {
      this.ctx.log("bot: tool failed", { tool: block.name, error: error instanceof Error ? error.message : String(error) });
      out = { ok: false, result: "The tool failed. Tell the customer a team member will follow up, and call handoff_to_human." };
    }
    this.calls.push({ name: block.name, input: block.input, ok: out.ok, result: out.result.slice(0, 500) });
    return { type: "tool_result", tool_use_id: block.id, content: out.result, ...(out.ok ? {} : { is_error: true }) };
  }

  /** A photo the engine added itself (the model forgot it): queued and logged like a tool call. */
  async autoImage(productId: string): Promise<boolean> {
    const p = this.product(productId);
    if (!p?.image_url || this.effects.images.length) return false;
    this.effects.images.push({ url: p.image_url, caption: p.name_ar, productId: p.id });
    this.calls.push({ name: "auto_product_image", input: { product_id: p.id }, ok: true, result: "added by the engine" });
    if (!this.ctx.dryRun) await this.ctx.store.updateConversation(this.ctx.conversation.id, { product_id: p.id });
    return true;
  }

  private async dispatch(name: string, input: Record<string, unknown>): Promise<Outcome> {
    switch (name) {
      case "send_product_image":
        return this.sendImage(input);
      case "record_area":
        return this.recordArea(input);
      case "create_order":
        return this.createOrder(input);
      case "add_to_order":
        return this.addToOrder(input);
      case "handoff_to_human":
        return this.handoff(input);
      case "notify_team":
        return this.notifyTeam(input);
      case "no_reply":
        return this.noReply(input);
      case "accept_upsell":
        return this.answerUpsell(true);
      case "decline_upsell":
        return this.answerUpsell(false);
      case "opt_out":
        return this.optOut();
      default:
        if (this.ctx.extraTool && name === this.ctx.extraTool.name) {
          if (this.ctx.dryRun) return { ok: true, result: "Test run: no price decision. Hold the catalog price." };
          return this.ctx.extraTool.run(input);
        }
        for (const extra of this.ctx.extraTools ?? []) {
          if (extra.name !== name) continue;
          if (this.ctx.dryRun) return { ok: true, result: "Test run: nothing done." };
          return extra.run(input);
        }
        return { ok: false, result: `Unknown tool ${name}.` };
    }
  }

  private async sendImage(input: Record<string, unknown>): Promise<Outcome> {
    const p = this.product(input.product_id);
    if (!p) return { ok: false, result: "No product with this id in the catalog." };
    if (!p.image_url) return { ok: false, result: "This product has no photo. Describe it instead." };
    if (this.effects.images.some((i) => i.productId === p.id)) return { ok: true, result: "Already queued." };
    if (this.effects.images.length >= MAX_IMAGES_PER_RUN) return { ok: false, result: "Enough photos for this reply." };
    this.effects.images.push({ url: p.image_url, caption: p.name_ar, productId: p.id });
    if (!this.ctx.dryRun) await this.ctx.store.updateConversation(this.ctx.conversation.id, { product_id: p.id });
    return { ok: true, result: "The photo will be sent just before your reply." };
  }

  private async recordArea(input: Record<string, unknown>): Promise<Outcome> {
    const area = cleanText(input.area, 200);
    if (!area || area.length < 2) return { ok: false, result: "Give the area as the customer wrote it." };
    this.effects.area = area;
    if (this.ctx.dryRun) return { ok: true, result: "Area recorded (test)." };
    await this.ctx.store.updateConversation(this.ctx.conversation.id, { area });
    // No Meta event here: LeadSubmitted is sent when the order is confirmed
    // (migration 139), never when the customer gives an area.
    return { ok: true, result: "Area recorded." };
  }

  private recentlyOrdered(productId: string): boolean {
    const now = this.ctx.now?.() ?? Date.now();
    return (this.ctx.orders ?? []).some(
      (o) => o.status !== "cancelled" && now - Date.parse(o.created_at) < ORDER_DEDUP_MS && orderHasProduct(o, productId),
    );
  }

  /** The chat's latest order when it is still open (pending / confirmed); a delivered or cancelled one means a new order. */
  private openOrder(): BotOrderRef | null {
    const latest = [...(this.ctx.orders ?? [])].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
    return latest && ["pending", "no_answer", "customer_postponed", "confirmed"].includes(latest.status) ? latest : null;
  }

  /** items [{product_id, quantity}] (or the older product_id + quantity): catalog products, one line each, quantities summed. */
  private orderItems(input: Record<string, unknown>): Array<{ product: BotProduct; quantity: number }> | string {
    const raw: Array<Record<string, unknown>> = Array.isArray(input.items)
      ? (input.items as unknown[]).filter((i): i is Record<string, unknown> => !!i && typeof i === "object")
      : input.product_id !== undefined
        ? [{ product_id: input.product_id, quantity: input.quantity }]
        : [];
    if (!raw.length) return "Give items: every product the customer asked for with its quantity.";
    if (raw.length > MAX_ORDER_LINES) return `At most ${MAX_ORDER_LINES} products in one order; more is a wholesale request (hand off).`;
    const out: Array<{ product: BotProduct; quantity: number }> = [];
    for (const i of raw) {
      const p = this.product(i.product_id);
      if (!p) return "No product with this id in the catalog.";
      const quantity = typeof i.quantity === "number" ? i.quantity : Number(i.quantity ?? 1);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_ORDER_QUANTITY) {
        return `Quantity must be a whole number from 1 to ${MAX_ORDER_QUANTITY}; more is a wholesale request (hand off).`;
      }
      const same = out.find((x) => x.product.id === p.id);
      if (same) same.quantity += quantity;
      else out.push({ product: p, quantity });
    }
    if (out.some((x) => x.quantity > MAX_ORDER_QUANTITY)) {
      return `Quantity must be a whole number from 1 to ${MAX_ORDER_QUANTITY}; more is a wholesale request (hand off).`;
    }
    return out;
  }

  private async createOrder(input: Record<string, unknown>): Promise<Outcome> {
    if (input.summary_confirmed !== true) {
      return { ok: false, result: "Not created: the customer has not confirmed yet. Follow the shop rules." };
    }
    if (this.effects.orderId) return { ok: false, result: "An order was already created in this reply. To add a product to it, call add_to_order." };
    const items = this.orderItems(input);
    if (typeof items === "string") return { ok: false, result: items };
    const area = cleanText(input.area, 200);
    if (!area || area.length < 2) return { ok: false, result: "Give the area as the customer wrote it." };
    // 153b: the same order comes back (closed «مغلق: لم يكتمل», or still postponed), never a duplicate.
    if (!this.ctx.dryRun && this.ctx.reopenOrder) {
      const reopened = await this.ctx.reopenOrder(items.map((i) => i.product.id)).catch(() => null);
      if (reopened) {
        this.effects.reopenedOrderId = reopened;
        this.effects.sideEffects = true;
        for (const o of this.ctx.orders ?? []) if (o.id === reopened) o.status = "pending";
        return {
          ok: true,
          result: JSON.stringify({
            reopened: true,
            order_ref: reopened.slice(0, 8).toUpperCase(),
            instruction:
              "This customer's earlier order (postponed or closed as not completed) is open again: no new order was created. The shop sends its summary with the confirmation button right after your reply. Keep your reply to one short line. If they asked for other products too, call add_to_order for them.",
          }),
        };
      }
    }
    if (items.every((i) => this.recentlyOrdered(i.product.id))) return { ok: false, result: ALREADY_ORDERED };
    const open = this.openOrder();
    if (open) return { ok: false, result: openOrderHint(open) };

    // The name the customer gave, else the WhatsApp profile name (for the team only), else the placeholder.
    const given = cleanText(input.customer_name, 100);
    const profile = cleanText(this.ctx.conversation.customer_name, 100);
    const customerName =
      given && given.length >= 2 && given !== DEFAULT_CUSTOMER_NAME ? given : profile && profile.length >= 2 ? profile : DEFAULT_CUSTOMER_NAME;
    const note = cleanText(input.note, 200);
    // The interior marker «شركة النقل:» must stay in Arabic (the orders triggers parse it); a French
    // chat may translate it («transport company: Sonef», A652, 2026-12-26).
    const givenAddress = cleanText(input.address, 300)?.replace(INTERIOR_LABEL_OTHER_LANG, "شركة النقل:");
    const address = [givenAddress ?? area, note].filter(Boolean).join(" — ").slice(0, 300);
    const phone =
      normalizeMauritanianPhone(input.phone) ?? normalizeMauritanianPhone(this.ctx.conversation.wa_id ?? null);
    if (!phone) return { ok: false, result: "No valid Mauritanian phone: ask the customer for their phone number (8 digits)." };
    const main = items[0].product;

    if (this.ctx.dryRun) {
      const total = Math.round(items.reduce((s, i) => s + i.product.price * i.quantity, 0) * 100) / 100;
      this.effects.orderId = "TEST";
      this.effects.orderTotal = total;
      this.effects.orderProductId = main.id;
      this.effects.sideEffects = true;
      return {
        ok: true,
        result: JSON.stringify({
          created: true,
          test: true,
          ...(items.length > 1 ? { lines: items.map((i) => ({ product: i.product.name_ar, quantity: i.quantity, unit_price: i.product.price })) } : {}),
          total,
          currency: main.currency,
          delivery: "free",
        }),
      };
    }

    const r = await this.ctx.app.createOrder({
      conversationId: this.ctx.conversation.id,
      // One product: the same body as before (an older app reads productId / quantity only).
      productId: main.id,
      quantity: items[0].quantity,
      ...(items.length > 1 ? { items: items.map((i) => ({ productId: i.product.id, quantity: i.quantity })) } : {}),
      customerName,
      area,
      address,
      phone,
    });
    if (!r.ok) {
      this.ctx.log("bot: create_order refused", { conversationId: this.ctx.conversation.id, error: r.error });
      if (r.error === "open_order") {
        return { ok: false, result: "The customer already has an open order in this conversation: call add_to_order for the new products (not create_order)." };
      }
      return { ok: false, result: `The order could not be created (${r.error}). Tell the customer a team member will follow up, and call handoff_to_human.` };
    }
    if (r.duplicate) return { ok: false, result: ALREADY_ORDERED };
    if (items.length > 1 && !r.lines) {
      // An app without several products per order kept only the first one: the team adds the others.
      const rest = items.slice(1).map((i) => `${i.product.name_ar} × ${i.quantity}`).join("، ");
      this.effects.notices.push(`أضف إلى الطلب ${r.orderId.slice(0, 8).toUpperCase()}: ${rest}`);
    }
    this.effects.orderId = r.orderId;
    this.effects.orderTotal = r.total;
    this.effects.orderProductId = main.id;
    this.effects.sideEffects = true;
    await this.ctx.store.updateConversation(this.ctx.conversation.id, {
      product_id: main.id,
      ...(this.ctx.conversation.area ? {} : { area }),
    });
    return {
      ok: true,
      result: JSON.stringify({
        created: true,
        order_ref: r.orderId.slice(0, 8).toUpperCase(),
        unit_price: r.unitPrice,
        ...(r.lines && r.lines.length > 1
          ? { lines: r.lines.map((l) => ({ product: l.name, quantity: l.quantity, unit_price: l.unitPrice, line_total: l.lineTotal })) }
          : {}),
        total: r.total,
        currency: r.currency,
        delivery: "free",
        // Interior: the total is the product price only (the station fee is the shop's cost, not the customer's).
        ...(r.interior || r.stationFee
          ? {
              interior: true,
              wilaya: r.wilaya ?? undefined,
              // Interior orders are NOT paid on delivery: this notice goes in every message about the order.
              payment_notice: { ar: AUTO_TEXTS.ar.interiorNotice, fr: AUTO_TEXTS.fr.interiorNotice },
              instruction:
                "Interior order: not paid on delivery. End your reply with payment_notice word for word, in the chat language (ar or fr), and repeat it in every later message about this order. Never say «الدفع عند الاستلام» for it.",
            }
          : {}),
      }),
    };
  }

  /**
   * 140: products the customer clearly asked for, added to the chat's open
   * order (the one created in this reply, else the latest pending / confirmed
   * one). One request key per run and product: a retried run never adds twice.
   */
  private async addToOrder(input: Record<string, unknown>): Promise<Outcome> {
    const items = this.orderItems(input);
    if (typeof items === "string") return { ok: false, result: items };
    const created = this.effects.orderId;
    const open = created ? null : this.openOrder();
    const orderId = created ?? open?.id ?? null;
    if (!orderId) return { ok: false, result: NO_OPEN_ORDER };

    if (this.ctx.dryRun) {
      const added = Math.round(items.reduce((s, i) => s + i.product.price * i.quantity, 0) * 100) / 100;
      this.effects.orderTotal = (this.effects.orderTotal ?? 0) + added;
      this.effects.itemsAdded = { orderId, status: created ? "pending" : (open?.status ?? "pending"), total: this.effects.orderTotal };
      this.effects.sideEffects = true;
      return { ok: true, result: JSON.stringify({ added: items.map((i) => ({ product: i.product.name_ar, quantity: i.quantity })), test: true, delivery: "free" }) };
    }
    if (!this.ctx.app.addItem) {
      return { ok: false, result: "Adding to an order is not available. Tell the customer a team member will add it, and call notify_team." };
    }
    const base = this.ctx.requestKeyBase ?? `${this.ctx.conversation.id}:${this.ctx.now?.() ?? Date.now()}`;
    let last: Extract<Awaited<ReturnType<NonNullable<AppClient["addItem"]>>>, { ok: true }> | null = null;
    const added: Array<{ product: string; quantity: number; unit_price: number; now_on_the_order: number }> = [];
    for (const i of items) {
      const r = await this.ctx.app.addItem({
        orderId,
        conversationId: this.ctx.conversation.id,
        productId: i.product.id,
        quantity: i.quantity,
        requestKey: `bot:${base}:${i.product.id}`,
      });
      if (!r.ok) {
        this.ctx.log("bot: add_to_order refused", { conversationId: this.ctx.conversation.id, orderId, error: r.error });
        if (!last) {
          if (r.error === "order_not_open" || r.error === "order_not_found") return { ok: false, result: NO_OPEN_ORDER };
          return { ok: false, result: `It could not be added (${r.error}). Tell the customer a team member will add it, and call notify_team.` };
        }
        // Some products went in: say which; the team adds the rest.
        this.effects.notices.push(`تعذرت إضافة ${i.product.name_ar} × ${i.quantity} إلى الطلب (${r.error})`);
        continue;
      }
      last = r;
      added.push({ product: r.added.name, quantity: r.added.quantity, unit_price: r.added.unitPrice, now_on_the_order: r.added.lineQuantity });
    }
    if (!last) return { ok: false, result: NO_OPEN_ORDER };
    this.effects.itemsAdded = { orderId: last.orderId, status: last.status, total: last.total };
    if (!created) this.effects.orderTotal = last.total;
    this.effects.sideEffects = true;
    return {
      ok: true,
      result: JSON.stringify({
        added,
        order_ref: last.orderId.slice(0, 8).toUpperCase(),
        order_status: last.status,
        lines: last.lines.map((l) => ({ product: l.name, quantity: l.quantity, unit_price: l.unitPrice, line_total: l.lineTotal })),
        new_total: last.total,
        currency: last.currency,
        delivery: "free",
        instruction:
          last.status === "confirmed"
            ? "Added to the same confirmed order (it stays confirmed). Confirm in one short message with the new total; the shop sends the updated summary."
            : "Added to the same order. Confirm in one short message with the new total; the shop sends the updated summary with the confirmation button.",
      }),
    };
  }

  private async handoff(input: Record<string, unknown>): Promise<Outcome> {
    const refusal = this.handoffRefusals < 2 ? (this.ctx.handoffRefusal?.() ?? null) : null;
    if (refusal) {
      this.handoffRefusals += 1;
      return { ok: false, result: `Refused: ${refusal}` };
    }
    const reason = cleanText(input.reason, 300) ?? "طلب التحويل إلى موظف";
    this.effects.handoffReason = reason;
    this.effects.sideEffects = true;
    if (this.ctx.dryRun) return { ok: true, result: "Handed off (test). Write nothing else." };
    await this.ctx.store.updateConversation(this.ctx.conversation.id, {
      mode: "human",
      human_until: null,
      needs_attention: true,
      attention_reason: `البوت: ${reason}`,
    });
    return { ok: true, result: "Handed off. The customer gets the standard message; write nothing else." };
  }

  private async notifyTeam(input: Record<string, unknown>): Promise<Outcome> {
    const reason = cleanText(input.reason, 300);
    if (!reason) return { ok: false, result: "Give the reason in one short line." };
    this.effects.notices.push(reason);
    this.effects.sideEffects = true;
    if (this.ctx.dryRun) return { ok: true, result: "The team was told (test). Now write your reply." };
    await this.ctx.store.updateConversation(this.ctx.conversation.id, { needs_attention: true, attention_reason: `البوت: ${reason}` });
    return { ok: true, result: "The team was told. Now write your reply to the customer." };
  }

  /**
   * no_reply is honoured only when nothing else in this run needs a message
   * (a photo, an area, an order, an add-on answer) and the engine agrees the
   * customer's messages need no answer. The model used it to mean "no tool
   * needed" and customers got nothing (20 runs on 2026-11-28/29).
   */
  private noReply(input: Record<string, unknown>): Outcome {
    const fx = this.effects;
    const busy =
      fx.images.length > 0 || !!fx.area || !!fx.orderId || !!fx.itemsAdded || !!fx.upsellAnswer || fx.optedOut ||
      this.calls.some((c) => !["no_reply", "no_reply_refused", "notify_team"].includes(c.name));
    const refusal = busy
      ? "you already used another tool in this reply, so the customer must get a message"
      : (this.ctx.noReplyRefusal?.() ?? null);
    if (refusal) {
      return { ok: false, result: `Refused: ${refusal}. Write your full reply to the customer now, following the shop rules.` };
    }
    fx.noReplyReason = cleanText(input.reason, 200) ?? "no answer needed";
    return { ok: true, result: "Nothing will be sent. Write nothing." };
  }

  /** Runs the tool blocks of one model response; no_reply last, so it sees what the other tools did. */
  async runAll(blocks: Anthropic.ToolUseBlock[]): Promise<Anthropic.ToolResultBlockParam[]> {
    const order = [...blocks.filter((b) => b.name !== "no_reply"), ...blocks.filter((b) => b.name === "no_reply")];
    const byId = new Map<string, Anthropic.ToolResultBlockParam>();
    for (const b of order) byId.set(b.id, await this.run(b));
    return blocks.map((b) => byId.get(b.id) as Anthropic.ToolResultBlockParam);
  }

  private async answerUpsell(accept: boolean): Promise<Outcome> {
    const u = this.ctx.upsell;
    if (!u) return { ok: false, result: "No add-on offer is waiting for an answer. Answer the customer normally." };
    if (this.effects.upsellAnswer) return { ok: false, result: "Already answered in this reply." };
    if (this.ctx.dryRun) {
      this.effects.upsellAnswer = accept ? "accepted" : "declined";
      return { ok: true, result: accept ? JSON.stringify({ added: true, test: true }) : "Declined (test)." };
    }
    if (!this.ctx.store.upsellRespond) return { ok: false, result: "Not available. Tell the customer a team member will confirm." };
    const r = await this.ctx.store.upsellRespond(u.id, accept);
    if (!r.ok) {
      this.ctx.log("bot: upsell answer refused", { conversationId: this.ctx.conversation.id, error: r.error });
      return {
        ok: false,
        result: accept
          ? `It could not be added (${r.error}). Tell the customer a team member will confirm by phone, and call notify_team.`
          : "Nothing to decline. Answer the customer normally.",
      };
    }
    this.effects.upsellAnswer = accept ? "accepted" : "declined";
    this.effects.sideEffects = true;
    if (!accept) return { ok: true, result: "Recorded. Reply briefly and politely; do not offer it again." };
    this.effects.orderTotal = r.total ?? null;
    if (r.order_id && this.ctx.addOnAccepted) {
      const orderId = r.order_id;
      await this.ctx.addOnAccepted(orderId).catch((e) =>
        this.ctx.log("bot: agent add-on notice failed", { orderId, error: e instanceof Error ? e.message : String(e) }),
      );
    }
    return {
      ok: true,
      result: JSON.stringify({
        added: true,
        product: r.product_name ?? u.product_name,
        unit_price: r.unit_price ?? u.unit_price,
        ...(r.same_product ? { one_more_piece_of_the_ordered_product: true, new_quantity: r.quantity } : {}),
        new_order_total: r.total,
        currency: r.currency ?? u.currency,
        delivery: "free",
        instruction: r.same_product
          ? `Confirm in one short message that a second piece was added to the same order (now × ${r.quantity ?? 2}), with the new total and free delivery. The team will call to confirm.`
          : "Confirm in one short message that it was added to the same order, with the new total and free delivery. The team will call to confirm.",
      }),
    };
  }

  private async optOut(): Promise<Outcome> {
    this.effects.optedOut = true;
    if (this.ctx.dryRun) return { ok: true, result: "Opted out (test)." };
    await this.ctx.store.updateConversation(this.ctx.conversation.id, { opted_out: true });
    return { ok: true, result: "Done: the customer will not receive messages from the shop anymore." };
  }
}
