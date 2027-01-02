/**
 * 153b: orders the customer postponed BEFORE confirming (status
 * customer_postponed): exactly ONE WhatsApp reminder, never a second one,
 * never a call asked of the team.
 *
 * The database decides and claims (order_postpone_claim_due /
 * order_postpone_claim_one, one row per reminder in order_postpone_sends, so
 * a tick that runs twice never sends twice); this module only sends:
 *   - 24 h window open: a normal message with «اليوم» / «غدًا» / «لاحقًا»;
 *   - closed: the approved template zeinz_postponed_reminder (ar / fr);
 *   - closed and the template not approved yet: waiting_template, claimed
 *     again once approved.
 * 160: 48 h after the reminder actually reached the customer, the order is
 * cancelled automatically (orders.auto_cancel_at, the auto_cancel tick phase).
 * A reminder that did not reach the customer (template not approved, failed,
 * opted out) never starts that: the order stays «مؤجل» with «لم يصل التذكير»
 * and the team is told once (order_postpone_alert_claim).
 * The customer's taps come back here (handlePostponeButton).
 */
import type { CreateTemplateResult, TemplateDefinition, TemplateInfo, TemplateMessage } from "../provider/types.ts";
import { WINDOW_MS, sendOrderConfirmation, type CustomerDeps } from "./customer.ts";
import { encodePayload, parsePayload, phoneKey, type AutomationSettings } from "./logic.ts";
import { autoSend, type SendDeps } from "./send.ts";
import { t as customerTexts, type Lang } from "./texts.ts";

export const POSTPONE_TEMPLATE = "zeinz_postponed_reminder";
const LANGS: Lang[] = ["ar", "fr"];
const PER_TICK = 5;
const TEMPLATE_CHECK_MS = 5 * 60 * 1000;

export const POSTPONE_TEXTS: Record<
  Lang,
  {
    body: (product: string) => string;
    buttons: [string, string, string];
    askDay: string;
    dayButton: string;
    days: Array<{ days: number; title: string }>;
    dayPicked: (when: string) => string;
    dayUnknown: string;
    notOpen: string;
    alreadyAsked: string;
    summaryFailed: string;
  }
> = {
  ar: {
    body: (product) => `السلام عليكم، طلبكم لـ${product} ما زال مسجلًا لدينا. متى يناسبكم التوصيل؟`,
    buttons: ["اليوم", "غدًا", "لاحقًا"],
    askDay: "حسنًا 👍 أي يوم يناسبكم؟",
    dayButton: "اختر اليوم",
    days: [
      { days: 1, title: "غدًا" },
      { days: 2, title: "بعد يومين" },
      { days: 3, title: "بعد 3 أيام" },
      { days: 7, title: "بعد أسبوع" },
      { days: 0, title: "لا أعرف بعد" },
    ],
    dayPicked: (when) => `تم 👍 سنذكّركم بطلبكم ${when}.`,
    dayUnknown: "لا مشكلة 👍 طلبكم محفوظ لدينا، راسلونا متى ما كنتم جاهزين.",
    notOpen: "طلبكم لم يعد مؤجلًا لدينا. إذا احتجتم أي شيء فراسلونا هنا 🙏",
    alreadyAsked: "تم تسجيل جوابكم 👍",
    summaryFailed: "تم 👍 سيتواصل معكم فريقنا لتأكيد الطلب.",
  },
  fr: {
    body: (product) => `Bonjour, votre commande de ${product} est toujours enregistrée chez nous. Quand souhaitez-vous être livré ?`,
    buttons: ["Aujourd'hui", "Demain", "Plus tard"],
    askDay: "Très bien 👍 Quel jour vous conviendrait ?",
    dayButton: "Choisir le jour",
    days: [
      { days: 1, title: "Demain" },
      { days: 2, title: "Dans 2 jours" },
      { days: 3, title: "Dans 3 jours" },
      { days: 7, title: "Dans une semaine" },
      { days: 0, title: "Je ne sais pas encore" },
    ],
    dayPicked: (when) => `C'est noté 👍 Nous vous rappellerons votre commande ${when}.`,
    dayUnknown: "Pas de souci 👍 Votre commande reste enregistrée, écrivez-nous quand vous serez prêt.",
    notOpen: "Votre commande n'est plus en attente chez nous. Écrivez-nous ici si besoin 🙏",
    alreadyAsked: "Votre réponse est bien enregistrée 👍",
    summaryFailed: "C'est noté 👍 Notre équipe vous contactera pour confirmer la commande.",
  },
};

/** The two templates the owner asked for (text as written in the brief, {{1}} = the product). */
export const POSTPONE_TEMPLATE_TEXT: Record<Lang, { body: string; buttons: [string, string, string]; example: string }> = {
  ar: {
    body: "السلام عليكم، طلبكم لـ{{1}} ما زال مسجلًا لدينا. متى يناسبكم التوصيل؟",
    buttons: ["اليوم", "غدًا", "لاحقًا"],
    example: "مظلة السيارات",
  },
  fr: {
    body: "Bonjour, votre commande de {{1}} est toujours enregistrée chez nous. Quand souhaitez-vous être livré ?",
    buttons: ["Aujourd'hui", "Demain", "Plus tard"],
    example: "Pare-soleil pour voiture",
  },
};

type RpcDb = { rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string } | null }> };

async function call<T>(db: unknown, fn: string, args: Record<string, unknown> = {}): Promise<T | null> {
  if (!db) throw new Error(`${fn}: no database`);
  const { data, error } = await (db as RpcDb).rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return (data ?? null) as T | null;
}

export type PostponeDeps = SendDeps & {
  db?: unknown;
  /** 160: the team push when a reminder could not reach the customer. */
  app?: { alert?: (input: { title: string; body: string; orderId?: string | null; conversationId?: string | null; kind?: string | null }) => Promise<void> };
  listTemplates?: () => Promise<TemplateInfo[]>;
};

type TemplateProvider = {
  listTemplates: () => Promise<TemplateInfo[]>;
  createTemplate: (def: TemplateDefinition) => Promise<CreateTemplateResult>;
};

const statusMap = (list: TemplateInfo[]): Record<string, string> =>
  Object.fromEntries(list.filter((x) => x.name === POSTPONE_TEMPLATE).map((x) => [x.language, x.status.toUpperCase()]));

/** wa-bot action postpone_template: the templates' status; create submits the missing languages. */
export async function ensurePostponeTemplates(
  provider: TemplateProvider,
  db: unknown,
  create: boolean,
): Promise<{ templates: Array<Pick<TemplateInfo, "language" | "status" | "category" | "buttons">>; created: Record<string, CreateTemplateResult> }> {
  let list = (await provider.listTemplates()).filter((x) => x.name === POSTPONE_TEMPLATE);
  const created: Record<string, CreateTemplateResult> = {};
  if (create) {
    for (const lang of LANGS) {
      if (list.some((x) => x.language === lang)) continue;
      const x = POSTPONE_TEMPLATE_TEXT[lang];
      created[lang] = await provider.createTemplate({
        name: POSTPONE_TEMPLATE,
        language: lang,
        category: "UTILITY",
        body: x.body,
        bodyExamples: [x.example],
        quickReplies: [...x.buttons],
      });
    }
    list = (await provider.listTemplates()).filter((x) => x.name === POSTPONE_TEMPLATE);
  }
  await call(db, "order_postpone_template_status", { p_status: statusMap(list) });
  return { templates: list.map((x) => ({ language: x.language, status: x.status, category: x.category, buttons: x.buttons })), created };
}

/** The approved state, read again from WhatsApp when what we know is older than 5 minutes. */
async function templateStatus(settings: AutomationSettings, deps: PostponeDeps, force = false): Promise<Record<string, string>> {
  const known = settings.postpone_template_status ?? {};
  const age = settings.postpone_template_checked_at ? deps.now() - Date.parse(settings.postpone_template_checked_at) : Infinity;
  if ((!force && age < TEMPLATE_CHECK_MS) || !deps.listTemplates) return known;
  try {
    const fresh = statusMap(await deps.listTemplates());
    await call(deps.db, "order_postpone_template_status", { p_status: fresh });
    return fresh;
  } catch (e) {
    deps.log("postpone: template status unreadable", { error: e instanceof Error ? e.message : String(e) });
    return known;
  }
}

type Context = {
  id: string;
  order_id: string;
  order_status: string;
  reminder_status: string;
  language: Lang;
  short_code: string | null;
  phone: string | null;
  product_ar: string;
  product_fr: string;
  conversation: { id: string; wa_id: string | null; wa_user_id: string | null; opted_out: boolean; last_customer_message_at: string | null; language: string | null } | null;
};

export type PostponeSendResult = { ok: boolean; status: "sent" | "waiting_template" | "failed" | "skipped"; error: string | null };

function reminderButtons(id: string, lang: Lang): Array<{ id: string; title: string }> {
  const b = POSTPONE_TEXTS[lang].buttons;
  return [
    { id: encodePayload({ kind: "postpone", postponementId: id, choice: "today" }), title: b[0] },
    { id: encodePayload({ kind: "postpone", postponementId: id, choice: "tomorrow" }), title: b[1] },
    { id: encodePayload({ kind: "postpone", postponementId: id, choice: "later" }), title: b[2] },
  ];
}

/** Sends one CLAIMED reminder (its row is 'sending') and records the result. */
export async function sendPostponeReminder(id: string, settings: AutomationSettings, deps: PostponeDeps): Promise<PostponeSendResult> {
  const mark = async (status: PostponeSendResult["status"], error: string | null = null, channel: string | null = null, messageId: string | null = null) => {
    await call(deps.db, "order_postpone_mark", { p_postponement: id, p_status: status, p_channel: channel, p_message: messageId, p_error: error });
    deps.log("postpone: reminder", { id, status, channel, error });
    if (status !== "sent") await reminderMissedAlert(id, error, deps);
    return { ok: status === "sent", status, error } satisfies PostponeSendResult;
  };
  const ctx = await call<Context>(deps.db, "order_postpone_context", { p_postponement: id });
  if (!ctx) return mark("failed", "التأجيل غير موجود");
  if (ctx.order_status !== "customer_postponed") return mark("skipped", "الطلب لم يعد مؤجلًا");
  const c = ctx.conversation;
  if (c?.opted_out) return mark("skipped", "الزبون أوقف استقبال الرسائل");
  const to = { phone: c?.wa_id ?? phoneKey(ctx.phone), userId: c?.wa_user_id ?? null };
  if (!to.phone && !to.userId) return mark("failed", "لا يوجد رقم واتساب للزبون");
  const lang: Lang = ctx.language === "fr" ? "fr" : "ar";
  const product = (lang === "fr" ? ctx.product_fr : ctx.product_ar).trim() || (lang === "fr" ? "votre produit" : "المنتج");
  const last = c?.last_customer_message_at ? Date.parse(c.last_customer_message_at) : NaN;
  const open = Number.isFinite(last) && deps.now() - last < WINDOW_MS;
  const ready = (await templateStatus(settings, deps, !open))[lang] === "APPROVED";
  if (!open && !ready) return mark("waiting_template", "النافذة مغلقة (أكثر من 24 ساعة) والقالب لم يُعتمد بعد");

  const template: TemplateMessage | null = ready
    ? {
        name: POSTPONE_TEMPLATE,
        language: lang,
        bodyParams: [product],
        quickReplyPayloads: reminderButtons(id, lang).map((b) => b.id),
      }
    : null;
  const sent = await autoSend(
    {
      to,
      text: POSTPONE_TEXTS[lang].body(product),
      interactive: open ? { type: "buttons", buttons: reminderButtons(id, lang) } : null,
      template,
      templateFirst: !open && ready,
      purpose: "postpone_reminder",
      // One external id per postponement: the provider de-duplicates a retried send too.
      externalId: `postpone-${id}`,
      extraRaw: { order_id: ctx.order_id, postponement_id: id },
    },
    settings,
    deps,
  );
  if (!sent.ok) {
    if (sent.reason === "window_closed" && !ready) return mark("waiting_template", "النافذة مغلقة (أكثر من 24 ساعة) والقالب لم يُعتمد بعد");
    if (sent.reason === "test_mode") return mark("skipped", "وضع الاختبار: الرقم ليس في القائمة البيضاء");
    return mark("failed", sent.error ?? sent.reason);
  }
  return mark("sent", null, sent.via === "template" ? "template" : "session", sent.messageId);
}

/** 160: the reminder did not reach the customer: the team is told ONCE (the order is not cancelled automatically). */
async function reminderMissedAlert(id: string, error: string | null, deps: PostponeDeps): Promise<void> {
  try {
    const c = await call<{ ok: boolean; order_id?: string; short_code?: string | null; conversation_id?: string | null; error?: string | null }>(
      deps.db,
      "order_postpone_alert_claim",
      { p_postponement: id },
    );
    if (!c?.ok || !c.order_id || !deps.app?.alert) return;
    const code = c.short_code ? `#${c.short_code}` : `#${c.order_id.slice(0, 6).toUpperCase()}`;
    await deps.app.alert({
      title: "مؤجل: لم يصل التذكير",
      body: `⚠️ ${code}: تذكير الطلب المؤجل لم يصل الزبون (${(c.error ?? error ?? "").slice(0, 90)}). لن يُلغى تلقائياً، تابعه بنفسك.`,
      orderId: c.order_id,
      conversationId: c.conversation_id ?? null,
      kind: "postpone_reminder_failed",
    });
  } catch (e) {
    deps.log("postpone: missed reminder alert failed", { id, error: e instanceof Error ? e.message : String(e) });
  }
}

function inBackground(p: Promise<unknown>): Promise<unknown> | null {
  const edge = (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime;
  if (!edge) return p;
  edge.waitUntil(p);
  return null;
}

/** Tick phase (always on: it only acts on orders postponed after 153b). */
export async function runPostponeTick(settings: AutomationSettings, deps: PostponeDeps): Promise<Record<string, unknown>> {
  if (!deps.db) return { state: "unsupported" };
  // 160: no more «مغلق: لم يكتمل» (the automatic cancel is the auto_cancel phase). The template's
  // status is read again every 5 minutes while a language is not approved, or a reminder waits for it.
  const waiting = (await call<boolean>(deps.db, "order_postpone_waiting_template")) === true;
  const known = settings.postpone_template_status ?? {};
  const notApproved = LANGS.some((l) => known[l] !== "APPROVED");
  const status = waiting || notApproved ? await templateStatus(settings, deps) : known;
  const fresh: AutomationSettings = { ...settings, postpone_template_status: status };
  const ready = LANGS.filter((l) => status[l] === "APPROVED");
  const ids = (await call<string[]>(deps.db, "order_postpone_claim_due", { p_limit: PER_TICK, p_ready_languages: ready })) ?? [];
  if (ids.length) {
    await inBackground(
      (async () => {
        for (const id of ids) {
          try {
            await sendPostponeReminder(id, fresh, deps);
          } catch (e) {
            // Stays 'sending': order_postpone_claim_due counts it failed after 15 minutes (never sent twice).
            deps.log("postpone: send crashed", { id, error: e instanceof Error ? e.message : String(e) });
          }
        }
      })(),
    );
  }
  return { state: "done", claimed: ids.length };
}

const CLAIM_ERROR: Record<string, string> = {
  not_found: "التأجيل غير موجود",
  not_postponed: "الطلب لم يعد مؤجلًا",
  already_sent: "أُرسل تذكير هذا التأجيل من قبل (تذكير واحد فقط)",
};

/** The panel's «إرسال التذكير الآن» (it is the one reminder). */
export async function sendPostponeManually(
  input: { postponementId: string; userId: string | null },
  settings: AutomationSettings,
  deps: PostponeDeps,
): Promise<Record<string, unknown>> {
  const claim = await call<{ ok: boolean; error?: string }>(deps.db, "order_postpone_claim_one", {
    p_postponement: input.postponementId,
    p_user: input.userId,
  });
  if (!claim?.ok) return { ok: false, status: null, error: CLAIM_ERROR[claim?.error ?? ""] ?? "تعذر إرسال التذكير" };
  return { ...(await sendPostponeReminder(input.postponementId, settings, deps)) };
}

// ------------------------------------------------------------------ taps

export type PostponeButtonDeps = CustomerDeps & { db?: unknown };

function whenText(daysAhead: number, lang: Lang, nowMs: number): string {
  if (daysAhead === 1) return lang === "fr" ? "demain" : "غدًا";
  const d = new Date(nowMs + daysAhead * 24 * 60 * 60 * 1000);
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  return lang === "fr" ? `le ${dd}/${mm}` : `يوم ${dd}/${mm}`;
}

/** «اليوم» / «غدًا» / «لاحقًا» and the day list after «لاحقًا». */
export async function handlePostponeButton(
  input: { conversationId: string; waId: string | null; payload: string | null; messageId?: string | null },
  settings: AutomationSettings,
  deps: PostponeButtonDeps,
): Promise<string> {
  const p = parsePayload(input.payload);
  if (!p || (p.kind !== "postpone" && p.kind !== "postpone_day")) return "not_ours";
  const to = { phone: input.waId, userId: null };
  const reply = (text: string, lang: Lang, interactive: Parameters<typeof autoSend>[0]["interactive"] = null) =>
    autoSend(
      { to, text, interactive, purpose: "postpone_answer", externalId: `pp-${input.messageId ?? `${input.conversationId}-${deps.now()}`}` },
      settings,
      deps,
    );

  if (p.kind === "postpone") {
    const r = await call<{ ok: boolean; error?: string; language?: string; order_id?: string; choice?: string }>(deps.db, "order_postpone_respond", {
      p_postponement: p.postponementId,
      p_conversation: input.conversationId,
      p_choice: p.choice,
    });
    const lang: Lang = r?.language === "fr" ? "fr" : "ar";
    const X = POSTPONE_TEXTS[lang];
    if (!r?.ok) {
      if (r?.error === "already_asked") {
        await reply(X.alreadyAsked, lang);
        return "postpone_already";
      }
      await reply(r?.error === "not_found" ? customerTexts(lang).notOpen : X.notOpen, lang);
      return "postpone_not_open";
    }
    if (p.choice === "later") {
      await reply(X.askDay, lang, {
        type: "list",
        button: X.dayButton,
        rows: X.days.map((d) => ({ id: encodePayload({ kind: "postpone_day", postponementId: p.postponementId, days: d.days }), title: d.title })),
      });
      return "postpone_later";
    }
    // «اليوم» / «غدًا»: the order is pending again → the normal summary with «تأكيد الطلب».
    const s = await sendOrderConfirmation(r.order_id ?? "", settings, deps).catch((e) => ({ ok: false as const, reason: e instanceof Error ? e.message : String(e) }));
    if (!s.ok) {
      deps.log("postpone: summary not sent after the answer", { orderId: r.order_id, reason: "reason" in s ? s.reason : null });
      await reply(X.summaryFailed, lang);
      await deps.store.flagOrder(r.order_id ?? "", `الزبون اختار التوصيل ${p.choice === "today" ? "اليوم" : "غدًا"} بعد التأجيل: أكّد الطلب`).catch(() => undefined);
    }
    return p.choice === "today" ? "postpone_today" : "postpone_tomorrow";
  }

  const r = await call<{ ok: boolean; error?: string; language?: string; days?: number }>(deps.db, "order_postpone_later_pick", {
    p_postponement: p.postponementId,
    p_conversation: input.conversationId,
    p_days: p.days,
  });
  const lang: Lang = r?.language === "fr" ? "fr" : "ar";
  const X = POSTPONE_TEXTS[lang];
  if (!r?.ok) {
    await reply(X.alreadyAsked, lang);
    return "postpone_day_stale";
  }
  await reply(p.days === 0 ? X.dayUnknown : X.dayPicked(whenText(p.days, lang, deps.now())), lang);
  return p.days === 0 ? "postpone_day_unknown" : "postpone_day_set";
}

export function isPostponePayload(raw: string | null | undefined): boolean {
  const p = parsePayload(raw);
  return p?.kind === "postpone" || p?.kind === "postpone_day";
}
