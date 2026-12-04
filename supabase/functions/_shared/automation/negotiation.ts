/**
 * Automation C — the bot's price negotiation. The decision is made here, from
 * the database (wa_negotiation_quote), by negotiate() — never by the model.
 * The tool saves the agreed price; create_order (Next.js) uses it, never below
 * products.bot_last_price. Only offered to the model while the switch is on.
 */
import type Anthropic from "npm:@anthropic-ai/sdk@1.14.0";
import type { NegotiationHooks } from "../bot/engine.ts";
import type { BotRule } from "../bot/types.ts";
import { langOf, negotiate, negotiationPlace, type AutomationSettings } from "./logic.ts";
import { t } from "./texts.ts";
import type { AutomationDb } from "./store.ts";

export const NEGOTIATION_TOOL: Anthropic.Tool = {
  name: "check_price_offer",
  description:
    "Call it ONLY when the customer explicitly asks for a discount («انكص»، «خفض»، «آخر سعر»، «تخفيض»، réduction), says the price is high («واعر»، «غالي»، cher), or offers a lower price — and again when they answer «where are you?» with their place. NEVER for a price question («باش»، «بكم»، combien), «نشوف»، «نخمم»، «شكراً», hesitation or a question about the product: answer those with the full price, no discount. It decides what you may say; say its sentence word for word, never another price.",
  input_schema: {
    type: "object",
    properties: {
      product_id: { type: "string", description: "The product id from the catalog." },
      offered_price: {
        type: "number",
        description: "The price per piece the customer proposed, in new ouguiya (convert old ouguiya by dividing by 10). Omit when the customer objects without a number.",
      },
      area: {
        type: "string",
        description: "Where the customer is, if they said it (a Nouakchott district, «نواكشوط», an interior town or «الداخل»). Omit when unknown.",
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
  language?: string | null;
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
      await settings();
      const said = typeof input.area === "string" && input.area.trim() ? input.area.trim() : null;
      const place = negotiationPlace(said) ?? negotiationPlace(area ?? q.area);
      const agreed = q.agreed_price === null || q.agreed_price === undefined ? null : Number(q.agreed_price);
      const decision = negotiate({
        price: Number(q.price),
        lastPrice: q.last_price === null ? null : Number(q.last_price),
        place,
        offered: offeredRaw,
        agreedPrice: Number.isFinite(agreed) && (agreed as number) > 0 ? agreed : null,
      });
      const discount = decision.action === "give_discount_with_reason" || decision.action === "accept_offer_with_reason";
      if (decision.action !== "no_negotiation") {
        await rpc(db, "wa_negotiation_save", {
          p_conversation: conversationId,
          p_product: productId,
          p_objections: (Number(q.objections) || 0) + 1,
          p_last_price_said: q.last_price_said === true || discount || decision.action === "already_discounted",
          p_agreed_price: discount ? decision.price : null,
        });
      }
      log("bot: negotiation", { conversationId, productId, offered: offeredRaw, action: decision.action });
      const lang = langOf(q.language);
      const x = t(lang);
      const fmt = (n: number) => `${n} ${q.currency === "MRU" ? (lang === "fr" ? "MRU" : "أوقية") : q.currency}`;
      const persuade = "Then persuade with the value (original product, guarantee, pay on delivery, free delivery) in one or two short sentences.";
      let say: string;
      switch (decision.action) {
        case "no_negotiation":
          say = `No discount on this product: the price stays ${fmt(decision.price)}. Never mention a lower price. ${persuade}`;
          break;
        case "ask_location":
          say = `Ask exactly: «${x.negAskLocation}». No price, no discount yet.`;
          break;
        case "interior_no_discount":
          say = `Say kindly: «${x.negInteriorFinal(fmt(decision.price))}». No discount for the interior. ${persuade}`;
          break;
        case "already_discounted":
          say = `Say exactly: «${x.negDiscount(fmt(Math.max(0, Number(q.price) - decision.price)), fmt(decision.price))}». This is the last price: no second discount in this chat. ${persuade}`;
          break;
        default:
          say =
            `Say exactly: «${x.negDiscount(fmt(Math.max(0, Number(q.price) - decision.price)), fmt(decision.price))}». ` +
            (said
              ? "The customer just gave their place in answer to your question: that place is the confirmation (اسم المكان يعني التأكيد). Call create_order now with this area; the discounted price is applied by the shop."
              : "Then ask for their district to record the order at this price.");
      }
      return { ok: true, result: JSON.stringify({ decision: decision.action, ...decision, instruction: say }) };
    },
  };
}
