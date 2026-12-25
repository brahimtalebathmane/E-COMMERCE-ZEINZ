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
      'Create the order as soon as the customer confirms it: they sent their area (district, city or wilaya) after seeing the price, or said yes to "هل نؤكد طلبك؟". Do not ask for a name, an address or a summary first.',
    input_schema: {
      type: "object",
      properties: {
        product_id: { type: "string", description: "The product id from the catalog." },
        quantity: { type: "integer", minimum: 1, maximum: MAX_ORDER_QUANTITY },
        area: { type: "string", description: "Delivery area as the customer wrote it (district, city or wilaya)." },
        summary_confirmed: { type: "boolean", description: "true when the customer confirmed as described above." },
        customer_name: { type: "string", description: "Only if the customer gave their name themselves." },
        address: { type: "string", description: "Only if the customer described more than the area." },
        note: { type: "string", description: "Anything the delivery person should know: a delivery time the customer asked for, a landmark." },
        phone: { type: "string", description: "Only if the customer gave a number for the call (8 digits)." },
      },
      required: ["product_id", "quantity", "area", "summary_confirmed"],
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
  /** accept_upsell / decline_upsell answered the pending offer (091). */
  upsellAnswer: "accepted" | "declined" | null;
  optedOut: boolean;
  area: string | null;
  /** A tool changed something outside the conversation text (order, handoff). */
  sideEffects: boolean;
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
};

/** Section 5 (customer_cancel_enabled): the customer wants to cancel an order not yet delivered. */
export const CANCEL_TOOL: Anthropic.Tool = {
  name: "request_order_cancellation",
  description:
    "The customer clearly asks to cancel their order (not delivered yet). The shop then sends the customer a question with two buttons «نعم، ألغِ طلبي» / «لا، أريده»; the cancellation happens only on their tap. Do not cancel or promise anything yourself.",
  input_schema: { type: "object", properties: { reason: { type: "string", description: "The customer's reason in a few words, if they gave one." } } },
};

/** Section 12 (usage_video_enabled): the product's usage video, on request. */
export const VIDEO_TOOL: Anthropic.Tool = {
  name: "send_product_video",
  description:
    "The customer asks for a video of the product or how to use it. Sends the product's usage video now (caption «طريقة الاستخدام»). If the product has no video, the result says so: then send the photo.",
  input_schema: { type: "object", properties: { product_id: { type: "string", description: "The product's id from the catalog." } }, required: ["product_id"] },
};

type Outcome = { ok: boolean; result: string };

const ALREADY_ORDERED = "Already ordered in this conversation. Do not create it again. If the customer wants a change, call handoff_to_human.";

export class ToolRunner {
  readonly effects: ToolEffects = {
    images: [],
    handoffReason: null,
    notices: [],
    noReplyReason: null,
    orderId: null,
    orderTotal: null,
    orderProductId: null,
    upsellAnswer: null,
    optedOut: false,
    area: null,
    sideEffects: false,
  };
  readonly calls: ToolCallRecord[] = [];
  /** Work that must finish before the run ends but not before the reply (Meta LeadSubmitted). */
  readonly background: Promise<unknown>[] = [];
  private leadTried = false;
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
    // Meta's answer does not change the reply: it finishes after the reply is sent.
    this.background.push(this.maybeLeadSubmitted());
    return { ok: true, result: "Area recorded." };
  }

  /** LeadSubmitted once per ad click, when the customer gives an area (the Next side dedupes per click id). */
  private async maybeLeadSubmitted(): Promise<void> {
    const c = this.ctx.conversation;
    if (this.leadTried || !c.ctwa_clid || c.lead_submitted_sent) return;
    this.leadTried = true;
    try {
      const r = await this.ctx.app.leadSubmitted(c.id);
      this.ctx.log("bot: LeadSubmitted", { conversationId: c.id, state: r.state, reason: r.reason ?? null });
    } catch (error) {
      this.ctx.log("bot: LeadSubmitted call failed", { conversationId: c.id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private recentlyOrdered(productId: string): boolean {
    const now = this.ctx.now?.() ?? Date.now();
    return (this.ctx.orders ?? []).some(
      (o) => o.product_id === productId && o.status !== "cancelled" && now - Date.parse(o.created_at) < ORDER_DEDUP_MS,
    );
  }

  private async createOrder(input: Record<string, unknown>): Promise<Outcome> {
    if (input.summary_confirmed !== true) {
      return { ok: false, result: "Not created: the customer has not confirmed yet. Follow the shop rules." };
    }
    if (this.effects.orderId) return { ok: false, result: "An order was already created in this reply." };
    const p = this.product(input.product_id);
    if (!p) return { ok: false, result: "No product with this id in the catalog." };
    const quantity = typeof input.quantity === "number" ? input.quantity : Number(input.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_ORDER_QUANTITY) {
      return { ok: false, result: `Quantity must be a whole number from 1 to ${MAX_ORDER_QUANTITY}; more is a wholesale request (hand off).` };
    }
    const area = cleanText(input.area, 200);
    if (!area || area.length < 2) return { ok: false, result: "Give the area as the customer wrote it." };
    if (this.recentlyOrdered(p.id)) return { ok: false, result: ALREADY_ORDERED };

    // The name the customer gave, else the WhatsApp profile name (for the team only), else the placeholder.
    const given = cleanText(input.customer_name, 100);
    const profile = cleanText(this.ctx.conversation.customer_name, 100);
    const customerName =
      given && given.length >= 2 && given !== DEFAULT_CUSTOMER_NAME ? given : profile && profile.length >= 2 ? profile : DEFAULT_CUSTOMER_NAME;
    const note = cleanText(input.note, 200);
    const address = [cleanText(input.address, 300) ?? area, note].filter(Boolean).join(" — ").slice(0, 300);
    const phone =
      normalizeMauritanianPhone(input.phone) ?? normalizeMauritanianPhone(this.ctx.conversation.wa_id ?? null);
    if (!phone) return { ok: false, result: "No valid Mauritanian phone: ask the customer for their phone number (8 digits)." };

    if (this.ctx.dryRun) {
      const total = Math.round(p.price * quantity * 100) / 100;
      this.effects.orderId = "TEST";
      this.effects.orderTotal = total;
      this.effects.orderProductId = p.id;
      this.effects.sideEffects = true;
      return { ok: true, result: JSON.stringify({ created: true, test: true, total, currency: p.currency, delivery: "free" }) };
    }

    const r = await this.ctx.app.createOrder({ conversationId: this.ctx.conversation.id, productId: p.id, quantity, customerName, area, address, phone });
    if (!r.ok) {
      this.ctx.log("bot: create_order refused", { conversationId: this.ctx.conversation.id, error: r.error });
      return { ok: false, result: `The order could not be created (${r.error}). Tell the customer a team member will follow up, and call handoff_to_human.` };
    }
    if (r.duplicate) return { ok: false, result: ALREADY_ORDERED };
    this.effects.orderId = r.orderId;
    this.effects.orderTotal = r.total;
    this.effects.orderProductId = p.id;
    this.effects.sideEffects = true;
    await this.ctx.store.updateConversation(this.ctx.conversation.id, {
      product_id: p.id,
      ...(this.ctx.conversation.area ? {} : { area }),
    });
    return {
      ok: true,
      result: JSON.stringify({
        created: true,
        order_ref: r.orderId.slice(0, 8).toUpperCase(),
        unit_price: r.unitPrice,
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
      fx.images.length > 0 || !!fx.area || !!fx.orderId || !!fx.upsellAnswer || fx.optedOut ||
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
