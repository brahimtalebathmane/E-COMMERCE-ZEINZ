/**
 * The bot's tools: definitions the model sees and what each one does. Every
 * input is validated here (the model's JSON is not trusted). In a test run
 * (dryRun) nothing leaves the function: no order, no Meta event, no push.
 */
import type Anthropic from "npm:@anthropic-ai/sdk@1.14.0";
import type { AppClient, BotConversation, BotProduct, BotStore, ToolCallRecord } from "./types.ts";

export const MAX_IMAGES_PER_RUN = 3;
export const MAX_ORDER_QUANTITY = 20;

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
      "Create the order once the customer has explicitly said yes to your full summary. Creates one order line (one product). The team then calls the customer to confirm it.",
    input_schema: {
      type: "object",
      properties: {
        product_id: { type: "string", description: "The product id from the catalog." },
        quantity: { type: "integer", minimum: 1, maximum: MAX_ORDER_QUANTITY },
        customer_name: { type: "string" },
        area: { type: "string", description: "Delivery area (city or neighbourhood)." },
        address: { type: "string", description: "Short address description (landmark, street)." },
        phone: { type: "string", description: "Mauritanian phone number for the confirmation call (8 digits)." },
        summary_confirmed: { type: "boolean", description: "true only if the customer explicitly approved your summary." },
      },
      required: ["product_id", "quantity", "customer_name", "area", "address", "phone", "summary_confirmed"],
      additionalProperties: false,
    },
  },
  {
    name: "handoff_to_human",
    description:
      "Hand the conversation to a human team member (complaint, return, angry customer, wholesale, order status, request for a person, or a question you cannot answer). The customer gets a standard message; write nothing after calling this.",
    input_schema: {
      type: "object",
      properties: { reason: { type: "string", description: "One short line for the team, in Arabic." } },
      required: ["reason"],
      additionalProperties: false,
    },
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
  orderId: string | null;
  orderTotal: number | null;
  optedOut: boolean;
  area: string | null;
  /** A tool changed something outside the conversation text (order, handoff). */
  sideEffects: boolean;
};

export type ToolContext = {
  dryRun: boolean;
  conversation: Pick<BotConversation, "id" | "ctwa_clid" | "lead_submitted_sent" | "area">;
  products: BotProduct[];
  store: Pick<BotStore, "updateConversation">;
  app: AppClient;
  log: (message: string, fields?: Record<string, unknown>) => void;
};

type Outcome = { ok: boolean; result: string };

export class ToolRunner {
  readonly effects: ToolEffects = {
    images: [],
    handoffReason: null,
    orderId: null,
    orderTotal: null,
    optedOut: false,
    area: null,
    sideEffects: false,
  };
  readonly calls: ToolCallRecord[] = [];
  private leadTried = false;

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
      case "opt_out":
        return this.optOut();
      default:
        return { ok: false, result: `Unknown tool ${name}.` };
    }
  }

  private sendImage(input: Record<string, unknown>): Outcome {
    const p = this.product(input.product_id);
    if (!p) return { ok: false, result: "No product with this id in the catalog." };
    if (!p.image_url) return { ok: false, result: "This product has no photo. Describe it instead." };
    if (this.effects.images.some((i) => i.productId === p.id)) return { ok: true, result: "Already queued." };
    if (this.effects.images.length >= MAX_IMAGES_PER_RUN) return { ok: false, result: "Enough photos for this reply." };
    this.effects.images.push({ url: p.image_url, caption: p.name_ar, productId: p.id });
    return { ok: true, result: "The photo will be sent just before your reply." };
  }

  private async recordArea(input: Record<string, unknown>): Promise<Outcome> {
    const area = cleanText(input.area, 200);
    if (!area || area.length < 2) return { ok: false, result: "Give the area as the customer wrote it." };
    this.effects.area = area;
    if (this.ctx.dryRun) return { ok: true, result: "Area recorded (test)." };
    await this.ctx.store.updateConversation(this.ctx.conversation.id, { area });
    await this.maybeLeadSubmitted();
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

  private async createOrder(input: Record<string, unknown>): Promise<Outcome> {
    if (input.summary_confirmed !== true) {
      return { ok: false, result: "Not created: first send the full summary and wait for the customer's explicit yes." };
    }
    if (this.effects.orderId) return { ok: false, result: "An order was already created in this reply." };
    const p = this.product(input.product_id);
    if (!p) return { ok: false, result: "No product with this id in the catalog." };
    const quantity = typeof input.quantity === "number" ? input.quantity : Number(input.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_ORDER_QUANTITY) {
      return { ok: false, result: `Quantity must be a whole number from 1 to ${MAX_ORDER_QUANTITY}; more is a wholesale request (hand off).` };
    }
    const customerName = cleanText(input.customer_name, 100);
    const area = cleanText(input.area, 200);
    const address = cleanText(input.address, 300);
    if (!customerName || customerName.length < 2) return { ok: false, result: "Ask the customer for their name." };
    if (!area) return { ok: false, result: "Ask the customer for their delivery area." };
    if (!address) return { ok: false, result: "Ask the customer for a short address description." };
    const phone = normalizeMauritanianPhone(input.phone);
    if (!phone) {
      return { ok: false, result: "The phone number is not valid: it must be a Mauritanian number of 8 digits starting with 2, 3 or 4. Ask the customer again." };
    }

    if (this.ctx.dryRun) {
      const total = Math.round(p.price * quantity * 100) / 100;
      this.effects.orderId = "TEST";
      this.effects.orderTotal = total;
      this.effects.sideEffects = true;
      return { ok: true, result: JSON.stringify({ created: true, test: true, total, currency: p.currency, delivery: "free" }) };
    }

    const r = await this.ctx.app.createOrder({ conversationId: this.ctx.conversation.id, productId: p.id, quantity, customerName, area, address, phone });
    if (!r.ok) {
      this.ctx.log("bot: create_order refused", { conversationId: this.ctx.conversation.id, error: r.error });
      return { ok: false, result: `The order could not be created (${r.error}). Tell the customer a team member will follow up, and call handoff_to_human.` };
    }
    this.effects.orderId = r.orderId;
    this.effects.orderTotal = r.total;
    this.effects.sideEffects = true;
    if (!this.ctx.conversation.area) await this.ctx.store.updateConversation(this.ctx.conversation.id, { area });
    return {
      ok: true,
      result: JSON.stringify({ created: true, order_ref: r.orderId.slice(0, 8).toUpperCase(), unit_price: r.unitPrice, total: r.total, currency: r.currency, delivery: "free" }),
    };
  }

  private async handoff(input: Record<string, unknown>): Promise<Outcome> {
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

  private async optOut(): Promise<Outcome> {
    this.effects.optedOut = true;
    if (this.ctx.dryRun) return { ok: true, result: "Opted out (test)." };
    await this.ctx.store.updateConversation(this.ctx.conversation.id, { opted_out: true });
    return { ok: true, result: "Done: the customer will not receive messages from the shop anymore." };
  }
}
