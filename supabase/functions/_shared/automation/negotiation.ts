/**
 * Automation C — the bot's price negotiation. The decision is made here, from
 * the database (wa_negotiation_quote), by negotiate() — never by the model.
 * The tool saves the agreed price; create_order (Next.js) uses it, never below
 * products.bot_last_price. Only offered to the model while the switch is on.
 */
import type Anthropic from "npm:@anthropic-ai/sdk@1.14.0";
import type { NegotiationHooks } from "../bot/engine.ts";
import type { BotRule } from "../bot/types.ts";
import { interiorPlaces, interiorWilaya, negotiate, type AutomationSettings } from "./logic.ts";
import type { AutomationDb } from "./store.ts";

export const NEGOTIATION_TOOL: Anthropic.Tool = {
  name: "check_price_offer",
  description:
    "Call it whenever the customer objects to the price (غالي، واعر، انكص…) or proposes a price. It decides what you may say (the shop's negotiation rule); say exactly the price it returns, never a lower one.",
  input_schema: {
    type: "object",
    properties: {
      product_id: { type: "string", description: "The product id from the catalog." },
      offered_price: {
        type: "number",
        description: "The price per piece the customer proposed, in new ouguiya (convert old ouguiya by dividing by 10). Omit when the customer objects without a number.",
      },
    },
    required: ["product_id"],
    additionalProperties: false,
  },
};

type Quote = {
  product_id: string;
  name_ar: string;
  currency: string;
  price: number | string;
  last_price: number | string | null;
  objections: number;
  last_price_said: boolean;
  agreed_price: number | string | null;
  area: string | null;
};

async function rpc<T>(db: AutomationDb, fn: string, args: Record<string, unknown>): Promise<T | null> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return (data ?? null) as T | null;
}

/** The rules the model sees while negotiation is on: replacements applied, the negotiation rule added. */
export function patchRules(rules: BotRule[], settings: Pick<AutomationSettings, "negotiation_rule_text" | "negotiation_rule_patches">): BotRule[] {
  const patched = rules.map((r) => {
    let content = r.content;
    for (const p of settings.negotiation_rule_patches) if (p.find) content = content.split(p.find).join(p.replace);
    return content === r.content ? r : { ...r, content };
  });
  if (settings.negotiation_rule_text?.trim()) {
    patched.push({ id: "automation-negotiation", title: "التفاوض على السعر", content: settings.negotiation_rule_text.trim(), category: "أتمتة" });
  }
  return patched;
}

export function createNegotiation(db: AutomationDb, settings: () => Promise<AutomationSettings>, log: (m: string, f?: Record<string, unknown>) => void): NegotiationHooks {
  return {
    tool: NEGOTIATION_TOOL,
    rulesPatch: (rules, s) => patchRules(rules, s),
    async run(conversationId, area, input) {
      const productId = typeof input.product_id === "string" ? input.product_id.trim() : "";
      const offeredRaw = input.offered_price === undefined || input.offered_price === null ? null : Number(input.offered_price);
      if (offeredRaw !== null && (!Number.isFinite(offeredRaw) || offeredRaw <= 0)) return { ok: false, result: "offered_price must be a positive number (or omit it)." };
      const q = await rpc<Quote>(db, "wa_negotiation_quote", { p_conversation: conversationId, p_product: productId });
      if (!q?.product_id) return { ok: false, result: "No product with this id in the catalog." };
      const s = await settings();
      const fee = s.interior_fee_enabled && interiorWilaya(area ?? q.area, interiorPlaces([])) ? s.interior_station_fee : 0;
      const decision = negotiate({
        price: Number(q.price),
        lastPrice: q.last_price === null ? null : Number(q.last_price),
        fee,
        offered: offeredRaw,
        objections: Number(q.objections) || 0,
        lastPriceSaid: q.last_price_said === true,
      });
      const objections = offeredRaw === null ? (Number(q.objections) || 0) + 1 : Number(q.objections) || 0;
      const lastSaid = q.last_price_said === true || decision.action === "say_last_price" || decision.action === "offer_last_price";
      const agreed = decision.action === "accept" && decision.agreed_price < Number(q.price) ? decision.agreed_price : null;
      if (decision.action !== "no_negotiation") {
        await rpc(db, "wa_negotiation_save", {
          p_conversation: conversationId,
          p_product: productId,
          p_objections: objections,
          p_last_price_said: lastSaid,
          p_agreed_price: agreed,
        });
      }
      log("bot: negotiation", { conversationId, productId, offered: offeredRaw, action: decision.action });
      const fmt = (n: number) => `${n} ${q.currency === "MRU" ? "أوقية" : q.currency}`;
      const say: Record<string, string> = {
        no_negotiation: `No negotiation on this product: the price stays ${fmt(Number(q.price) + fee)}. Persuade with the value.`,
        accept: decision.action === "accept" ? `Accept: the price is ${fmt(decision.total_shown)}${fee ? " (station fee included)" : ""}. Confirm it and ask for the district to record the order.` : "",
        say_last_price: decision.action === "say_last_price" ? `Say once: «آخر سعر لدينا ${decision.last_price}» (${fmt(decision.last_price)}).` : "",
        hold_price: decision.action === "hold_price" ? `Hold the price ${fmt(decision.price)} and persuade with the value. Do not offer anything lower.` : "",
        persuade: `Persuade with the value (original, guarantee, pay on delivery) at ${fmt(Number(q.price) + fee)}. Do not mention a lower price yet.`,
        offer_last_price: decision.action === "offer_last_price" ? `Offer: «آخر سعر لدينا ${decision.last_price}» (${fmt(decision.last_price)}).` : "",
      };
      return { ok: true, result: JSON.stringify({ decision: decision.action, ...decision, instruction: say[decision.action] }) };
    },
  };
}
