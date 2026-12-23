/**
 * 118: the invoice (PDF) and the feedback message after «تم التسليم».
 *
 * The database schedules (trg_orders_wa_invoice_on_shipped) and claims
 * (wa_invoice_claim_due, at most once); this module builds the PDF, keeps it in
 * the private bucket «invoices» and sends it through autoSend():
 *   - template «zeinz_order_invoice» approved: always that template, one
 *     message (PDF header, the text, the two buttons), whether the 24 h window
 *     is open or closed;
 *   - not approved and window open (fallback only): the PDF, then the feedback
 *     message with two buttons;
 *   - not approved and window closed → waiting_template, claimed again when it
 *     is approved or when the customer writes.
 * The customer's tap comes back through handleCustomerButton (customer.ts).
 */
import type { CreateTemplateResult, TemplateDefinition, TemplateInfo, TemplateMessage } from "../provider/types.ts";
import { TEMPLATES } from "./agents.ts";
import { WINDOW_MS } from "./customer.ts";
import { encodePayload, localizeArea, mayAutoSend, phoneKey, placeNameFor, withoutInteriorPrefix, type AutomationSettings } from "./logic.ts";
import { autoSend, type SendDeps } from "./send.ts";
import { t, type Lang } from "./texts.ts";

export const INVOICE_CONTACT = "33713957";
export const INVOICE_BUCKET = "invoices";
/** Long enough for WhatsApp and for the panel's «عرض الفاتورة» (10 years). */
const LINK_SECONDS = 10 * 365 * 24 * 60 * 60;
/** Few per tick (an Edge Function's CPU time is short); the tick runs every minute. */
const PER_TICK = 3;
const TEMPLATE_CHECK_MS = 5 * 60 * 1000;
const MAX_BUILD_ATTEMPTS = 3;

export type InvoiceLine = { name: string; quantity: number | null; unitPrice: number | null; amount: number };

export type InvoiceData = {
  lang: Lang;
  number: string;
  codes: string[];
  deliveredAt: string | null;
  customerName: string | null;
  phone: string | null;
  area: string | null;
  wilaya: string | null;
  moughataa: string | null;
  transportCompany: string | null;
  interior: boolean;
  currency: string;
  lines: InvoiceLine[];
  total: number;
  contact: string;
};

type ContextOrder = {
  id: string;
  code: string | null;
  shipped_at: string | null;
  quantity: number;
  unit_price: number | null;
  total: number;
  name_ar: string;
  name_fr: string | null;
  extras: Array<{ name_ar: string | null; name_fr: string | null; quantity: number; unit_price: number | null }>;
};

/** wa_invoice_context (118). */
export type InvoiceContext = {
  lead: string;
  number: string;
  attempts: number;
  language: Lang;
  customer_name: string | null;
  phone: string | null;
  currency: string | null;
  area: string | null;
  wilaya: string | null;
  moughataa: string | null;
  transport_company: string | null;
  transport_company_fr: string | null;
  interior: boolean;
  conversation: { id: string; wa_id: string | null; wa_user_id: string | null; opted_out: boolean; last_customer_message_at: string | null } | null;
  orders: ContextOrder[] | null;
};

const cents = (n: number) => Math.round(n * 100) / 100;

/**
 * The lines, adding up exactly to what the customer paid (orders.total_price, the
 * amount the treasury holds). total_price = unit_price × quantity + the add-ons +
 * the interior transport fee; a price set by hand rounds unit_price, so a
 * difference under 1 goes into the product's amount and any other one is a line.
 */
export function invoiceLines(orders: ContextOrder[], interior: boolean, lang: Lang): { lines: InvoiceLine[]; total: number } {
  const fr = lang === "fr";
  const name = (x: { name_ar: string | null; name_fr: string | null }) =>
    (fr && x.name_fr?.trim() ? x.name_fr : x.name_ar)?.trim() || (fr ? "Article" : "منتج");
  const lines: InvoiceLine[] = [];
  let total = 0;
  let rest = 0;
  for (const o of orders) {
    const orderTotal = cents(Number(o.total));
    const quantity = Number(o.quantity) || 1;
    const extras = (o.extras ?? []).map((e) => {
      const q = Number(e.quantity) || 1;
      const unit = cents(Number(e.unit_price ?? 0));
      return { name: name(e), quantity: q, unitPrice: unit, amount: cents(unit * q) };
    });
    const extrasSum = extras.reduce((n, e) => n + e.amount, 0);
    const unit = o.unit_price === null ? cents((orderTotal - extrasSum) / quantity) : cents(Number(o.unit_price));
    let amount = cents(unit * quantity);
    const diff = cents(orderTotal - amount - extrasSum);
    if (Math.abs(diff) < 1) amount = cents(amount + diff);
    else rest = cents(rest + diff);
    lines.push({ name: name(o), quantity, unitPrice: unit, amount }, ...extras);
    total = cents(total + orderTotal);
  }
  if (rest > 0) {
    const label = interior ? (fr ? "Frais de transport" : "رسوم شركة النقل") : fr ? "Frais de livraison" : "رسوم التوصيل";
    lines.push({ name: label, quantity: null, unitPrice: null, amount: rest });
  } else if (rest < 0) {
    lines.push({ name: fr ? "Remise" : "تخفيض", quantity: null, unitPrice: null, amount: rest });
  }
  return { lines, total };
}

export function invoiceData(ctx: InvoiceContext): InvoiceData {
  const lang: Lang = ctx.language === "fr" ? "fr" : "ar";
  const orders = ctx.orders ?? [];
  const { lines, total } = invoiceLines(orders, ctx.interior, lang);
  const wilaya = ctx.wilaya?.trim() ? placeNameFor(ctx.wilaya, lang) : null;
  const moughataa = ctx.moughataa?.trim() ? localizeArea(ctx.moughataa, lang) : null;
  const area = localizeArea(withoutInteriorPrefix(ctx.area), lang) || null;
  const company = ctx.transport_company?.trim() || null;
  return {
    lang,
    number: ctx.number,
    codes: orders.map((o) => o.code ?? o.id.slice(0, 6).toUpperCase()),
    deliveredAt: orders.map((o) => o.shipped_at ?? "").sort().at(-1) || null,
    customerName: ctx.customer_name,
    phone: ctx.phone,
    // An interior area is only "wilaya - town" again.
    area: wilaya || moughataa ? null : area,
    wilaya,
    moughataa,
    transportCompany: company && lang === "fr" ? ctx.transport_company_fr?.trim() || placeNameFor(company, "fr") : company,
    interior: ctx.interior,
    currency: ctx.currency ?? "MRU",
    lines,
    total,
    contact: INVOICE_CONTACT,
  };
}

// ------------------------------------------------------------------- storage

type RpcDb = { rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string } | null }> };
type StorageDb = {
  storage: {
    from(bucket: string): {
      upload(path: string, body: Uint8Array, opts: { contentType: string; upsert: boolean }): Promise<{ error: { message: string } | null }>;
      createSignedUrl(path: string, seconds: number): Promise<{ data: { signedUrl: string } | null; error: { message: string } | null }>;
    };
  };
};

async function call<T>(db: unknown, fn: string, args: Record<string, unknown> = {}): Promise<T | null> {
  const { data, error } = await (db as RpcDb).rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return (data ?? null) as T | null;
}

const fileName = (number: string) => `Facture-Zeina-${number}.pdf`;

/** Builds the PDF, stores it, returns a long-lived signed link. */
async function storeInvoice(data: InvoiceData, folder: string, db: unknown): Promise<{ url: string; filename: string }> {
  const { buildInvoicePdf } = await import("./invoice-pdf.ts");
  const pdf = await buildInvoicePdf(data);
  const filename = fileName(data.number);
  const path = `${folder}/${filename}`;
  const bucket = (db as StorageDb).storage.from(INVOICE_BUCKET);
  const up = await bucket.upload(path, pdf, { contentType: "application/pdf", upsert: true });
  if (up.error) throw new Error(`invoice upload: ${up.error.message}`);
  const signed = await bucket.createSignedUrl(path, LINK_SECONDS);
  if (signed.error || !signed.data?.signedUrl) throw new Error(`invoice link: ${signed.error?.message ?? "no url"}`);
  return { url: signed.data.signedUrl, filename };
}

// ------------------------------------------------------------------ template

const TEMPLATE_TEXT: Record<Lang, { body: string; buttons: [string, string] }> = {
  ar: {
    body:
      "مرحباً، تم تسليم طلبكم رقم {{1}} من متجر زينة، وتجدون فاتورته رقم {{2}} في المستند المرفق أعلاه.\n" +
      "شكراً لكم. إذا واجهتم أي مشكلة في المنتج فتواصلوا معنا على هذا الرقم أو على 33713957، ونحن نضمن لكم حقكم كاملاً.\n" +
      "نرجو تأكيد حالة الطلب بالضغط على أحد الزرين.",
    buttons: ["راضٍ عن الخدمة", "عندي مشكلة"],
  },
  fr: {
    body:
      "Bonjour, votre commande {{1}} de la boutique Zeina a été livrée. Sa facture n° {{2}} se trouve dans le document ci-dessus.\n" +
      "Merci. En cas de problème avec le produit, contactez-nous sur ce numéro ou au 33713957 : nous vous garantissons entièrement vos droits.\n" +
      "Merci de confirmer l'état de la commande avec l'un des deux boutons.",
    buttons: ["Satisfait", "J'ai un problème"],
  },
};

const LANGS: Lang[] = ["ar", "fr"];

export function invoiceTemplate(lang: Lang, code: string, number: string, doc: { url: string; filename: string }, lead: string): TemplateMessage {
  return {
    name: TEMPLATES.orderInvoice,
    language: lang,
    bodyParams: [code, number],
    headerDocument: doc,
    quickReplyPayloads: [
      encodePayload({ kind: "feedback", orderId: lead, satisfied: true }),
      encodePayload({ kind: "feedback", orderId: lead, satisfied: false }),
    ],
  };
}

type TemplateProvider = {
  listTemplates: () => Promise<TemplateInfo[]>;
  createTemplate: (def: TemplateDefinition) => Promise<CreateTemplateResult>;
};

const statusMap = (list: TemplateInfo[]): Record<string, string> =>
  Object.fromEntries(list.filter((x) => x.name === TEMPLATES.orderInvoice).map((x) => [x.language, x.status.toUpperCase()]));

function sampleData(lang: Lang): InvoiceData {
  const fr = lang === "fr";
  return {
    lang,
    number: "ZN-2026-00000",
    codes: ["A100"],
    deliveredAt: "2026-12-14T12:00:00Z",
    customerName: fr ? "Exemple de client" : "زبون تجريبي",
    phone: "22233713957",
    area: fr ? "Tevragh Zeina" : "تفرغ زينة",
    wilaya: null,
    moughataa: null,
    transportCompany: null,
    interior: false,
    currency: "MRU",
    lines: [
      { name: fr ? "Pare-soleil pour voiture" : "مظلة السيارات", quantity: 2, unitPrice: 695, amount: 1390 },
      { name: fr ? "Pompe à air sans fil pour voiture" : "منظم السيارة", quantity: 1, unitPrice: 490, amount: 490 },
    ],
    total: 1880,
    contact: INVOICE_CONTACT,
  };
}

/** wa-bot action invoice_template: the status of «zeinz_order_invoice» (ar, fr); create submits the missing ones. */
export async function ensureInvoiceTemplates(
  provider: TemplateProvider,
  db: unknown,
  create: boolean,
): Promise<{ templates: Array<Pick<TemplateInfo, "language" | "status" | "category" | "headerFormat" | "buttons">>; created: Record<string, CreateTemplateResult> }> {
  let list = (await provider.listTemplates()).filter((x) => x.name === TEMPLATES.orderInvoice);
  const created: Record<string, CreateTemplateResult> = {};
  if (create) {
    for (const lang of LANGS) {
      if (list.some((x) => x.language === lang)) continue;
      const sample = await storeInvoice(sampleData(lang), `sample-${lang}`, db);
      const x = TEMPLATE_TEXT[lang];
      created[lang] = await provider.createTemplate({
        name: TEMPLATES.orderInvoice,
        language: lang,
        category: "UTILITY",
        headerDocumentExampleUrl: sample.url,
        body: x.body,
        bodyExamples: ["#A100", "ZN-2026-00001"],
        quickReplies: [...x.buttons],
      });
    }
    list = (await provider.listTemplates()).filter((x) => x.name === TEMPLATES.orderInvoice);
  }
  await call(db, "wa_invoice_template_status", { p_status: statusMap(list) });
  return {
    templates: list.map((x) => ({ language: x.language, status: x.status, category: x.category, headerFormat: x.headerFormat, buttons: x.buttons })),
    created,
  };
}

// ---------------------------------------------------------------------- send

export type InvoiceDeps = SendDeps & {
  db?: unknown;
  listTemplates?: () => Promise<TemplateInfo[]>;
};

export type InvoiceResult = { ok: boolean; status: "sent" | "waiting_template" | "failed" | "skipped" | "scheduled"; error: string | null };

/** The approved state, read again from WhatsApp when what we know is older than 5 minutes. */
async function templateStatus(settings: AutomationSettings, deps: InvoiceDeps): Promise<Record<string, string>> {
  const known = settings.invoice_template_status;
  const age = settings.invoice_template_checked_at ? deps.now() - Date.parse(settings.invoice_template_checked_at) : Infinity;
  if (age < TEMPLATE_CHECK_MS || !deps.listTemplates) return known;
  try {
    const fresh = statusMap(await deps.listTemplates());
    await call(deps.db, "wa_invoice_template_status", { p_status: fresh });
    return fresh;
  } catch (e) {
    deps.log("invoice: template status unreadable", { error: e instanceof Error ? e.message : String(e) });
    return known;
  }
}

/** Sends one claimed invoice (its orders are 'sending') and records the result. */
export async function sendInvoice(
  lead: string,
  settings: AutomationSettings,
  deps: InvoiceDeps,
  opts: { manual?: boolean; userId?: string | null } = {},
): Promise<InvoiceResult> {
  const mark = async (status: InvoiceResult["status"], error: string | null = null, via: string | null = null, messageId: string | null = null) => {
    await call(deps.db, "wa_invoice_mark", { p_lead: lead, p_status: status, p_error: error, p_via: via, p_message: messageId, p_user: opts.userId ?? null });
    deps.log("invoice: done", { lead, status, via, error });
    return { ok: status === "sent", status, error } satisfies InvoiceResult;
  };

  let ctx: InvoiceContext | null = null;
  let doc: { url: string; filename: string };
  try {
    ctx = await call<InvoiceContext>(deps.db, "wa_invoice_context", { p_lead: lead });
    if (!ctx?.orders?.length) return mark("failed", "لا توجد طلبات في الفاتورة");
    doc = await storeInvoice(invoiceData(ctx), lead, deps.db);
    await call(deps.db, "wa_invoice_set_url", { p_lead: lead, p_url: doc.url });
  } catch (e) {
    // Nothing was sent yet: safe to try again.
    const error = `تعذر إنشاء الفاتورة: ${e instanceof Error ? e.message : String(e)}`;
    return mark(!opts.manual && (ctx?.attempts ?? MAX_BUILD_ATTEMPTS) < MAX_BUILD_ATTEMPTS ? "scheduled" : "failed", error);
  }

  const c = ctx.conversation;
  if (c?.opted_out) return mark("skipped", "الزبون أوقف استقبال الرسائل");
  const to = { phone: c?.wa_id ?? phoneKey(ctx.phone), userId: c?.wa_user_id ?? null };
  if (!to.phone && !to.userId) return mark("failed", "لا يوجد رقم واتساب للزبون");
  if (!mayAutoSend(settings, to.phone)) return mark("skipped", "وضع الاختبار: الرقم ليس في القائمة البيضاء");

  const lang: Lang = ctx.language === "fr" ? "fr" : "ar";
  const x = t(lang);
  const codes = ctx.orders.map((o) => `#${o.code ?? o.id.slice(0, 6).toUpperCase()}`).join(lang === "fr" ? ", " : "، ");
  const last = c?.last_customer_message_at ? Date.parse(c.last_customer_message_at) : NaN;
  const open = Number.isFinite(last) && deps.now() - last < WINDOW_MS;
  const ready = (await templateStatus(settings, deps))[lang] === "APPROVED";
  if (!open && !ready) return mark("waiting_template", "النافذة مغلقة (أكثر من 24 ساعة) والقالب لم يُعتمد بعد");

  const ref = `${lead}-${ctx.attempts}`;
  const extraRaw = { order_id: lead, invoice_number: ctx.number };
  const sent = await autoSend(
    {
      to,
      text: x.invoiceCaption(codes),
      document: doc,
      template: ready ? invoiceTemplate(lang, codes, ctx.number, doc, lead) : null,
      templateFirst: ready,
      purpose: "order_invoice",
      externalId: `invoice-${ref}`,
      extraRaw,
    },
    settings,
    deps,
  );
  if (!sent.ok) {
    if (sent.reason === "window_closed" && !ready) return mark("waiting_template", "النافذة مغلقة (أكثر من 24 ساعة) والقالب لم يُعتمد بعد");
    return mark("failed", sent.error ?? sent.reason);
  }
  // The template already carries the thanks and the two buttons.
  if (sent.via === "template") return mark("sent", null, "template", sent.messageId);

  const feedback = await autoSend(
    {
      to,
      text: x.invoiceFeedback,
      interactive: {
        type: "buttons",
        buttons: [
          { id: encodePayload({ kind: "feedback", orderId: lead, satisfied: true }), title: x.feedbackOk },
          { id: encodePayload({ kind: "feedback", orderId: lead, satisfied: false }), title: x.feedbackProblem },
        ],
      },
      purpose: "order_feedback",
      externalId: `feedback-${ref}`,
      extraRaw,
    },
    settings,
    deps,
  );
  // The invoice did go out: 'sent', with the problem of the second message in the order's log.
  return mark("sent", feedback.ok ? null : `لم تُرسل رسالة المتابعة: ${feedback.error ?? feedback.reason}`, "document", sent.messageId);
}

function inBackground(p: Promise<unknown>): Promise<unknown> | null {
  const edge = (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime;
  if (!edge) return p;
  edge.waitUntil(p);
  return null;
}

/** Tick phase: claims the due invoices (at most once) and sends them in the background. */
export async function runInvoiceTick(settings: AutomationSettings, deps: InvoiceDeps): Promise<Record<string, unknown>> {
  if (!settings.invoice_feedback_enabled) return { state: "off" };
  const waiting = (await call<boolean>(deps.db, "wa_invoice_waiting_template")) === true;
  const status = waiting ? await templateStatus(settings, deps) : settings.invoice_template_status;
  const fresh: AutomationSettings = { ...settings, invoice_template_status: status };
  const ready = LANGS.filter((l) => status[l] === "APPROVED");
  const leads = (await call<string[]>(deps.db, "wa_invoice_claim_due", { p_limit: PER_TICK, p_ready_languages: ready })) ?? [];
  if (!leads.length) return { state: "done", claimed: 0 };
  await inBackground(
    (async () => {
      for (const lead of leads) {
        try {
          await sendInvoice(lead, fresh, deps);
        } catch (e) {
          // Stays 'sending': wa_invoice_claim_due turns it into 'failed' after 15 minutes.
          deps.log("invoice: failed", { lead, error: e instanceof Error ? e.message : String(e) });
        }
      }
    })(),
  );
  return { state: "done", claimed: leads.length };
}

const CLAIM_ERROR: Record<string, string> = {
  not_found: "الطلب غير موجود",
  not_delivered: "الطلب ليس «تم التسليم»",
  never_enabled: "فعّل «الفاتورة ورسالة المتابعة» أولاً من إعدادات الأتمتة",
  not_covered: "هذا الطلب غير مشمول: سُلّم قبل تشغيل الميزة، أو ليس طلباً محلياً",
  busy: "يجري إرسال الفاتورة الآن، انتظر قليلاً",
};

/** The panel's «إعادة إرسال الفاتورة» (also before the due time). */
export async function sendInvoiceManually(
  input: { orderId: string; userId: string | null },
  settings: AutomationSettings,
  deps: InvoiceDeps,
): Promise<Record<string, unknown>> {
  const claim = await call<{ ok: boolean; lead?: string; error?: string }>(deps.db, "wa_invoice_claim", {
    p_order: input.orderId,
    p_manual: true,
    p_user: input.userId,
  });
  if (!claim?.ok || !claim.lead) return { ok: false, status: null, error: CLAIM_ERROR[claim?.error ?? ""] ?? "تعذر إرسال الفاتورة" };
  return { ...(await sendInvoice(claim.lead, settings, deps, { manual: true, userId: input.userId })) };
}
