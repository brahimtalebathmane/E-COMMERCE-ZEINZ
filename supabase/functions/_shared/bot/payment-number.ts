/**
 * Our payment number with a WhatsApp "copy code" button.
 *
 * The bot's tool send_payment_number sends the MARKETING template
 * "zeina_payment_number" (ar / fr, body {{1}} = the number, one COPY_CODE
 * button whose text WhatsApp sets: «نسخ الرمز» / «Copier le code»). When the
 * template is not approved yet or WhatsApp refuses it, the shop's own
 * plain-text block «أرقام الدفع» from bot_rules goes instead (read, never
 * changed here). Every message sent is recorded in wa_messages with
 * raw.purpose = "payment_number".
 */
import type Anthropic from "npm:@anthropic-ai/sdk@1.14.0";
import type { CreateTemplateResult, Recipient, SendResult, TemplateDefinition, TemplateInfo, WhatsAppProvider } from "../provider/types.ts";
import type { BotConversation, BotRule, BotStore } from "./types.ts";

export const PAYMENT_NUMBER = "33713957";
export const PAYMENT_TEMPLATE_NAME = "zeina_payment_number";
export const PAYMENT_PURPOSE = "payment_number";

export const PAYMENT_TEMPLATE_BODIES: Record<"ar" | "fr", string> = {
  ar: "💳 *ادفع على رقم واحد من أي تطبيق:*\nبنكيلي • السداد • بيم بنك • كليك • مصرفي\n\n*{{1}}*\n\n📸 بعد التحويل، أرسل صورة الإيصال هنا",
  fr: "💳 *Payez sur un seul numéro, depuis n'importe quelle application :*\nBankily • Sedad • BimBank • Click • Masrvi\n\n*{{1}}*\n\n📸 Après le transfert, envoyez la capture du reçu ici",
};

export const PAYMENT_TOOL: Anthropic.Tool = {
  name: "send_payment_number",
  description:
    "Send our payment number with a copy button when the customer wants to pay before delivery, asks for the payment number or names a payment app. Then do not repeat the number in your text.",
  input_schema: { type: "object", properties: {} },
};

export function paymentTemplateDefinitions(): TemplateDefinition[] {
  return (["ar", "fr"] as const).map((language) => ({
    name: PAYMENT_TEMPLATE_NAME,
    language,
    category: "MARKETING",
    body: PAYMENT_TEMPLATE_BODIES[language],
    bodyExamples: [PAYMENT_NUMBER],
    copyCodeExample: PAYMENT_NUMBER,
  }));
}

const PAYMENT_HEADING = /^\s*عنوان\s*:\s*أرقام الدفع\s*$/;
const NEXT_HEADING = /^\s*عنوان\s*:/;

/**
 * The «أرقام الدفع» ready-made text of the shop rules, in the chat language:
 * the lines under «عنوان: أرقام الدفع» in the rule «القوالب الثابتة بالعربية»
 * (or «بالفرنسية»), up to the 📸 line (the block's last line), or else up to
 * the next heading. Null when the rules have no such block.
 */
export function paymentRulesText(rules: Pick<BotRule, "title" | "content">[], language: string | null): string | null {
  const wanted = language === "fr" ? "بالفرنسية" : "بالعربية";
  const ordered = [...rules.filter((r) => r.title.includes(wanted)), ...rules.filter((r) => !r.title.includes(wanted))];
  for (const rule of ordered) {
    const lines = rule.content.replace(/\r\n/g, "\n").split("\n");
    const at = lines.findIndex((l) => PAYMENT_HEADING.test(l));
    if (at < 0) continue;
    const body: string[] = [];
    for (const line of lines.slice(at + 1)) {
      if (NEXT_HEADING.test(line)) break;
      body.push(line);
      if (line.trim().startsWith("📸")) break;
    }
    const text = body.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (text) return text;
  }
  return null;
}

export type PaymentSendDeps = {
  provider: Pick<WhatsAppProvider, "sendText"> & Partial<Pick<WhatsAppProvider, "sendTemplate">>;
  store: Pick<BotStore, "recordOutbound">;
  now: () => number;
  log: (message: string, fields?: Record<string, unknown>) => void;
};

export type PaymentSendResult = {
  ok: boolean;
  /** "template" = the copy button went; "text" = the rules' plain text went instead. */
  channel: "template" | "text" | null;
  messageId: string | null;
  error: string | null;
};

/** Sends the payment number: the template, else the rules' plain text. Records what was sent. */
export async function sendPaymentNumber(
  conv: Pick<BotConversation, "id" | "wa_id" | "wa_user_id">,
  language: string | null,
  rules: Pick<BotRule, "title" | "content">[],
  runId: string | null,
  deps: PaymentSendDeps,
): Promise<PaymentSendResult> {
  const lang: "ar" | "fr" = language === "fr" ? "fr" : "ar";
  const to: Recipient = { phone: conv.wa_id, userId: conv.wa_user_id };
  const record = async (type: "template" | "text", text: string, r: Extract<SendResult, { ok: true }>, extra: Record<string, unknown>) => {
    try {
      return await deps.store.recordOutbound({
        kind: "outbound",
        sender: "bot",
        wa_id: conv.wa_id,
        wa_user_id: conv.wa_user_id,
        wamid: r.wamid,
        provider_message_id: r.providerMessageId,
        type,
        text,
        status: r.status,
        sent_at: new Date(deps.now()).toISOString(),
        raw: { purpose: PAYMENT_PURPOSE, run: runId, ...extra },
      });
    } catch (e) {
      deps.log("bot: payment number sent but not recorded", { conversationId: conv.id, error: e instanceof Error ? e.message : String(e) });
      return null;
    }
  };

  const sendTemplate = deps.provider.sendTemplate?.bind(deps.provider);
  const t: SendResult = sendTemplate
    ? await sendTemplate(
        to,
        { name: PAYMENT_TEMPLATE_NAME, language: lang, bodyParams: [PAYMENT_NUMBER], copyCode: { code: PAYMENT_NUMBER } },
        runId ? { externalId: runId } : {},
      ).catch((e): SendResult => ({ ok: false, errorCode: null, errorMessage: e instanceof Error ? e.message : String(e), retryable: false, windowClosed: false }))
    : { ok: false, errorCode: null, errorMessage: "provider cannot send templates", retryable: false, windowClosed: false };
  if (t.ok) {
    const id = await record("template", PAYMENT_TEMPLATE_BODIES[lang].replace("{{1}}", PAYMENT_NUMBER), t, { template: PAYMENT_TEMPLATE_NAME, language: lang });
    return { ok: true, channel: "template", messageId: id, error: null };
  }
  deps.log("bot: payment template not sent, plain text instead", { conversationId: conv.id, errorCode: t.errorCode, error: t.errorMessage });

  const text = paymentRulesText(rules, lang);
  if (!text) return { ok: false, channel: null, messageId: null, error: `template: ${t.errorCode ?? ""} ${t.errorMessage}; no «أرقام الدفع» text in the rules` };
  const p = await deps.provider.sendText(to, text, runId ? { externalId: runId } : {});
  if (!p.ok) return { ok: false, channel: null, messageId: null, error: `${p.errorCode ?? "send"}: ${p.errorMessage}` };
  const id = await record("text", text, p, { fallback: true, template_error: `${t.errorCode ?? ""} ${t.errorMessage}`.trim().slice(0, 300) });
  return { ok: true, channel: "text", messageId: id, error: null };
}

/** The template's status per language; with create, submits the languages that are missing. */
export async function ensurePaymentTemplate(
  provider: Pick<WhatsAppProvider, "listTemplates" | "createTemplate">,
  create: boolean,
): Promise<{ templates: Array<Pick<TemplateInfo, "language" | "status" | "category">>; created: Array<{ language: string; result: CreateTemplateResult }> }> {
  const list = async () =>
    (await provider.listTemplates()).filter((t) => t.name === PAYMENT_TEMPLATE_NAME).map((t) => ({ language: t.language, status: t.status, category: t.category }));
  let templates = await list();
  const created: Array<{ language: string; result: CreateTemplateResult }> = [];
  if (create) {
    for (const def of paymentTemplateDefinitions()) {
      if (templates.some((t) => t.language === def.language)) continue;
      created.push({ language: def.language, result: await provider.createTemplate(def) });
    }
    if (created.length) templates = await list();
  }
  return { templates, created };
}
