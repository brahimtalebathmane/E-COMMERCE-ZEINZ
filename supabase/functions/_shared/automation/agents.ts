/**
 * Automation E/F — delivery agents on WhatsApp.
 *
 *   «بدء» / «إنهاء» (or the buttons): available / not available today.
 *   A confirmed order is offered to every available agent (product and
 *   destination only); the first «أقبل الطلب» wins (dispatch_claim_order: one
 *   UPDATE … WHERE delivery_agent_id IS NULL); later ones get «أخذه مندوب آخر».
 *   The winner gets the full details and the «تحديث الحالة» list:
 *     لم يرد → call_attempts + 1, the customer is told; after two, the team
 *     مؤجل → today 18:00 / tomorrow 09:00 / tomorrow 18:00 / after tomorrow 09:00 / other date
 *     تم التسليم → Nouakchott: the payment method (the active treasury accounts) or another amount (typed,
 *       parsed, confirmed, price via B, then the method); the choice delivers the order and records the money
 *       in one database call (record_delivery_collection, 116). Interior: left at the station, no amount
 *     ملغي → reason list
 *   interior shipped / cancelled go through the app (updateOrderStatusWithEffects).
 *
 * Every tap carries the order id and the action; the server checks the
 * transition from the CURRENT state; a repeated or late tap gets a polite
 * answer and changes nothing.
 */
import type { AppClient } from "../bot/types.ts";
import type { TemplateMessage } from "../provider/types.ts";
import {
  agentHeader,
  agentLocationLine,
  agentLanguages,
  agentLinesBlock,
  agentMayAct,
  agentSpeaks,
  agentStartWord,
  agentStopWord,
  canResendToAgents,
  CANCEL_REASONS,
  detailsText,
  encodePayload,
  fmtAmount,
  fmtWhenLong,
  langOf,
  LIMITS,
  mayAutoSend,
  myOrdersWord,
  noLanguageAgentText,
  offerText,
  withInteriorNotice,
  orderLanguage,
  parseAgentWhen,
  parseAmount,
  parsePayload,
  paymentChoices,
  postponeAt,
  productLabel,
  STATUS_ROWS,
  type AgentOrder,
  type AutomationSettings,
  type CancelReason,
  type PaymentAccount,
} from "./logic.ts";
import { autoSend, type AutoResult, type SendDeps } from "./send.ts";
import type { Agent, AgentSession, AutomationStore, CollectionResult } from "./store.ts";

/** 119: interior wallet payment — re-ask every 60 minutes, at most 3 times, then the team is alerted. */
export const INTERIOR_PAY = { everyMinutes: 60, maxReasks: 3 } as const;
import { t as customerTexts } from "./texts.ts";

export type AgentDeps = SendDeps & {
  store: AutomationStore;
  app: AppClient;
  /** The text of a stored message (the agent typed an amount, a date, «بدء»…). Absent: customer-side callers. */
  messageText?: (messageId: string) => Promise<string | null>;
};

/** Utility templates (docs/automation/templates.json) used only when the 24 h window is closed. */
export const TEMPLATES = {
  customerAgentCalling: "zeinz_delivery_calling",
  agentPostponedDue: "zeinz_agent_postponed_due",
  agentNewOrder: "zeinz_agent_new_order",
  /** 118: the invoice (document header), ar and fr; its texts are in invoice.ts. */
  orderInvoice: "zeinz_order_invoice",
} as const;

const T = {
  welcomeOff: "مرحباً 👋\nاضغط *بدء العمل* لتصلك طلبات التوصيل اليوم.",
  nowOn: "أنت الآن *متاح* ✅\nستصلك الطلبات الجديدة هنا. اضغط *إنهاء العمل* عند الانتهاء.",
  nowOff: "تم ✅ أنت الآن *غير متاح*.\nأرسل «بدء» عندما تبدأ العمل.",
  onHelp: "أنت متاح ✅ الطلبات تصلك هنا تلقائياً.\nأرسل «إنهاء» لإنهاء العمل.",
  taken: "أخذه مندوب آخر 🙏 شكراً لك.",
  notOpen: "هذا الطلب لم يعد متاحاً.",
  notYours: "هذا الطلب ليس عندك.",
  withdrawn: "هذا الطلب لم يعد مسنداً إليك",
  stale: "تم تسجيل هذا سابقاً 👍",
  rejected: "حسناً 👍",
  noAnswerDone: "تم ✅ أرسلنا للزبون أنك تحاول الاتصال به.",
  noAnswerTeam: "تم ✅ الزبون لم يرد مرتين، أبلغنا الفريق.",
  askAmount: "اكتب المبلغ الذي استلمته (بالأرقام).",
  badAmount: "لم أفهم المبلغ. اكتبه بالأرقام فقط، مثلاً: 1300",
  askDate: "متى؟ اكتب اليوم والوقت (مثال: الخميس 7 مساءً)",
  badDate: "لم أفهم الموعد. اكتب اليوم والوقت، مثلاً: الخميس 7 مساءً، أو غدوه 10 الصبح، أو بعد ساعتين",
  dateTooSoon: "أقرب موعد ممكن بعد ساعة من الآن. اكتب موعداً آخر (مثال: الخميس 7 مساءً)",
  dateTooFar: "أبعد موعد ممكن بعد 7 أيام. اكتب موعداً أقرب (مثال: الخميس 7 مساءً)",
  askNote: "اكتب ملاحظة قصيرة عن سبب الإلغاء ✍️",
  noteSaved: "تم حفظ الملاحظة ✅ شكراً لك.",
  cancelledByCustomer: "❌ هذا الطلب ألغاه الزبون.",
  noOpenOrders: "ليس عندك طلبات مفتوحة الآن 👍",
  pickOrder: "اختر الطلب 👇",
  replyHint: "لم أفهم. للطلبات المفتوحة اكتب «طلباتي»، أو رد على رسالة الطلب.",
  giveUp: "لم نفهم الرد، سيتواصل معك الفريق 🙏",
  askPayment: "كيف دفع الزبون؟ اختر طريقة الدفع 👇",
  paymentGone: "طريقة الدفع هذه لم تعد متاحة، اختر من جديد 👇",
  deliveredInterior: "تم تسجيل التسليم للمحطة ✅ الزبون يدفع مباشرة للمحفظة. شكراً لك.",
  askInteriorPay: "سلّمت الطرد للمحطة ✅ هل دفع الزبون؟ على أي حساب وصل المبلغ؟",
  reaskInteriorPay: "⏰ تذكير: هل دفع الزبون؟ على أي حساب وصل المبلغ؟",
  interiorNotPaid: "حسناً 👍 سنسألك مرة أخرى بعد ساعة.",
  interiorPaidAlready: "تم تسجيل الدفع سابقاً 👍",
  cancelled: "تم تسجيل الإلغاء ✅",
  failed: "تعذّر التسجيل، أبلغنا الفريق 🙏",
  optionGone: "انتهى هذا الموعد، اختر من جديد.",
};

const MINE_TITLE = "📋 طلباتي";

function to(agent: Pick<Agent, "whatsapp_phone">) {
  return { phone: agent.whatsapp_phone, userId: null };
}

async function say(
  agent: Agent,
  text: string,
  settings: AutomationSettings,
  deps: AgentDeps,
  extra: Partial<Parameters<typeof autoSend>[0]> = {},
  orderId: string | null = null,
): Promise<AutoResult> {
  const r = await autoSend({ to: to(agent), text, purpose: "agent", externalId: `agent-${agent.id}-${deps.now()}`, ...extra }, settings, deps);
  // Section 6.3: remember which order this message is about, so a reply to it is tied to the right order.
  if (r.ok && r.wamid && orderId && deps.store.linkAgentMessage) {
    await deps.store.linkAgentMessage(r.wamid, agent.id, orderId).catch((e) => deps.log("automation: link failed", { orderId, error: String(e) }));
  }
  return r;
}

function statusList(orderId: string) {
  return {
    type: "list" as const,
    button: "تحديث الحالة",
    sectionTitle: "حالة الطلب",
    rows: [
      ...STATUS_ROWS.map((r) => ({ id: encodePayload({ kind: "agent", orderId, action: r.action }), title: r.title })),
      { id: encodePayload({ kind: "agent_mine" }), title: MINE_TITLE },
    ],
  };
}

async function alertTeam(orderId: string, reason: string, deps: AgentDeps, conversationId?: string | null, kind = "automation_error"): Promise<void> {
  await deps.store.flagOrder(orderId, reason).catch((e) => deps.log("automation: flag failed", { orderId, error: String(e) }));
  await deps.app
    .alert?.({ title: "التوصيل", body: reason, orderId, conversationId: conversationId ?? null, kind })
    .catch((e) => deps.log("automation: alert push failed", { orderId, error: e instanceof Error ? e.message : String(e) }));
}

/** A push only (nothing to flag on the order: a delivery, a due postponement). */
async function notifyTeam(orderId: string, title: string, body: string, kind: string, deps: AgentDeps, conversationId?: string | null): Promise<void> {
  await deps.app
    .alert?.({ title, body, orderId, conversationId: conversationId ?? null, kind })
    .catch((e) => deps.log("automation: push failed", { orderId, error: e instanceof Error ? e.message : String(e) }));
}

/** Details + the «تحديث الحالة» list to the agent holding the order. */
export async function sendDetails(agent: Agent, o: AgentOrder, settings: AutomationSettings, deps: AgentDeps, heading?: string, template?: TemplateMessage | null) {
  return say(agent, detailsText(o, heading), settings, deps, { interactive: statusList(o.id), purpose: "agent_details", template: template ?? null }, o.id);
}

async function offerTo(agent: Agent, o: AgentOrder, settings: AutomationSettings, deps: AgentDeps): Promise<boolean> {
  const r = await say(agent, offerText(o), settings, deps, {
    purpose: "agent_offer",
    interactive: {
      type: "buttons",
      buttons: [
        { id: encodePayload({ kind: "agent", orderId: o.id, action: "acc" }), title: "أقبل الطلب" },
        { id: encodePayload({ kind: "agent", orderId: o.id, action: "rej" }), title: "أرفض" },
      ],
    },
  }, o.id);
  await deps.store.recordOffer?.(o.id, agent.id, r.ok ? r.wamid : null, r.ok ? null : `${r.reason}${r.error ? `: ${r.error}` : ""}`);
  return r.ok;
}

function orderCode(o: Pick<AgentOrder, "id" | "short_code">): string {
  return o.short_code ? `#${o.short_code}` : `#${o.id.slice(0, 6).toUpperCase()}`;
}

/** The agents a new offer may go to now: dispatch on, available, under their limit, reachable (test mode). */
async function offerableAgents(settings: AutomationSettings, deps: AgentDeps, except: string | null): Promise<Agent[]> {
  const s = deps.store;
  const list = s.dispatchableAgents ? await s.dispatchableAgents() : ((await s.availableAgents?.()) ?? []);
  return list.filter((a) => a.id !== except && mayAutoSend(settings, a.whatsapp_phone));
}

export type ResendInput = {
  orderId: string;
  userId: string | null;
  expectedAgentId: string | null;
  /** 109: «إرسال لكل المندوبين رغم اللغة» — honoured only when no available agent speaks the order's language. */
  ignoreLanguage?: boolean;
};

export type ResendResult =
  | {
      ok: true;
      sent: number;
      agents: number;
      previousAgent: string | null;
      previousNotified: boolean;
      language: "ar" | "fr";
      languageOverride: boolean;
    }
  | {
      ok: false;
      error: "agents_off" | "not_found" | "not_open" | "no_agent" | "no_language_agent" | "changed" | "rate_limited";
      retryIn?: number;
      /** no_language_agent: the order's language and how many other agents are available. */
      language?: "ar" | "fr";
      others?: number;
    };

/**
 * «إعادة الإرسال للمندوبين» (staff, 108). Withdraws the order from the agent
 * who holds it (he is told, his later taps on it are refused), puts it back on
 * offer (offered_at = now: the «nobody accepted» timeout restarts) and offers
 * it to every available agent except him — with offerTo, the same message and
 * buttons as the first offer; older offers stay valid while nobody holds it,
 * and dispatch_claim_order still lets exactly one accept win.
 */
export async function resendOrder(input: ResendInput, settings: AutomationSettings, deps: AgentDeps): Promise<ResendResult> {
  const s = deps.store;
  if (!settings.agents_dispatch_enabled) return { ok: false, error: "agents_off" };
  if (!s.reofferPrepare || !s.agentOrder) return { ok: false, error: "agents_off" };
  const before = await s.agentOrder(input.orderId);
  if (!before) return { ok: false, error: "not_found" };
  if (!canResendToAgents(before.status, before.delivery_state)) return { ok: false, error: "not_open" };
  // 109: only agents who speak the order's language, unless the staff member
  // explicitly chose «إرسال لكل المندوبين رغم اللغة» (only when none of them is available).
  const language = orderLanguage(before);
  const all = await offerableAgents(settings, deps, before.delivery_agent_id);
  if (!all.length) return { ok: false, error: "no_agent" };
  const speaking = all.filter((a) => agentSpeaks(a, language));
  const override = input.ignoreLanguage === true && speaking.length === 0;
  const agents = override ? all : speaking;
  if (!agents.length) return { ok: false, error: "no_language_agent", language, others: all.length };

  const prep = await s.reofferPrepare(input.orderId, input.userId, input.expectedAgentId);
  if (!prep.ok) return { ok: false, error: prep.error, ...(prep.retry_in !== undefined ? { retryIn: prep.retry_in } : {}) };

  const o = (await s.agentOrder(input.orderId)) ?? before;
  let previousAgent: Agent | null = null;
  let previousNotified = false;
  if (prep.previous_agent_id) {
    previousAgent = await agentById(prep.previous_agent_id, deps);
    if (previousAgent) {
      const r = await say(
        previousAgent,
        `سُحب الطلب ${orderCode(o)}: ${productLabel(o)}، ${o.customer_name?.trim() || "—"}، ${o.delivery_area?.trim() || "—"}`,
        settings,
        deps,
        { purpose: "agent_withdrawn" },
      );
      previousNotified = r.ok;
    }
  }
  let sent = 0;
  for (const a of agents) {
    if (a.id === prep.previous_agent_id) continue;
    if (await offerTo(a, o, settings, deps)) sent += 1;
  }
  await s
    .reofferLog?.(input.orderId, input.userId, override ? "language override" : "re-offered", {
      agents: sent,
      offered_to: agents.length,
      previous_agent_id: prep.previous_agent_id,
      previous_agent: previousAgent?.name ?? null,
      language,
      ...(override ? { speaking_agents: 0 } : {}),
    })
    .catch((e) => deps.log("automation: re-offer log failed", { orderId: input.orderId, error: String(e) }));
  return { ok: true, sent, agents: agents.length, previousAgent: previousAgent?.name ?? null, previousNotified, language, languageOverride: override };
}

/**
 * «بدء العمل» with auto_reoffer_on_available (108): every confirmed order on
 * offer that nobody holds, oldest first, as many as his open-order limit
 * leaves room for; never one withdrawn from him in the last hour.
 */
async function autoReoffer(agent: Agent, settings: AutomationSettings, deps: AgentDeps): Promise<number> {
  const s = deps.store;
  if (!settings.auto_reoffer_on_available || !(s.reofferCandidatesLang || s.reofferCandidates) || !s.agentOrder) return 0;
  if (!agent.dispatch_enabled || !mayAutoSend(settings, agent.whatsapp_phone)) return 0;
  const limit = settings.max_open_orders_per_agent;
  const open = limit === null ? 0 : ((await s.agentOpenOrders?.(agent.id)) ?? []).length;
  // 128: no limit = up to 50 waiting orders per «بدء العمل» (the SQL candidates cap), a batch size, not a limit on what he holds.
  const room = limit === null ? 50 : Math.max(0, limit - open);
  if (room === 0) return 0;
  let offered = 0;
  // 109: only orders in a language he speaks (filtered in SQL, so the limit counts only those).
  const languages = agentLanguages(agent);
  const ids = s.reofferCandidatesLang
    ? await s.reofferCandidatesLang(agent.id, room, languages)
    : await s.reofferCandidates!(agent.id, room);
  for (const id of ids) {
    const o = await s.agentOrder(id);
    if (!o || o.delivery_agent_id || o.status !== "confirmed") continue;
    if (!agentSpeaks(agent, orderLanguage(o))) continue;
    if (!(await offerTo({ ...agent, is_available: true }, o, settings, deps))) continue;
    offered += 1;
    await s
      .reofferLog?.(id, null, "auto re-offered on availability", { agents: 1, agent_id: agent.id, agent: agent.name })
      .catch((e) => deps.log("automation: auto re-offer log failed", { orderId: id, error: String(e) }));
  }
  return offered;
}

/**
 * F.3 — offers a confirmed order to every available agent who speaks the
 * customer's language (once, 109). Nobody speaks it: nobody is offered, the
 * team is alerted (same path as «nobody accepted»); an agent who speaks it and
 * presses «بدء العمل» later gets it through the auto re-offer.
 */
export async function dispatchOrder(orderId: string, settings: AutomationSettings, deps: AgentDeps): Promise<"offered" | "no_agent" | "no_language_agent" | "skipped"> {
  const s = deps.store;
  if (!s.markOffered || !s.availableAgents || !s.agentOrder) return "skipped";
  if (!(await s.markOffered(orderId))) return "skipped";
  const o = await s.agentOrder(orderId);
  if (!o) return "skipped";
  // Section 6.4: an agent at his open-order limit gets no new offer.
  const all = s.dispatchableAgents ? await s.dispatchableAgents() : await s.availableAgents();
  if (!all.length) {
    if (await s.markDispatchAlerted?.(orderId)) await alertTeam(orderId, `طلب مؤكد ولا يوجد مندوب متاح ${agentHeader(o, false)}`, deps, o.wa_conversation_id, "dispatch");
    return "no_agent";
  }
  // 154: the order's zone has an agent who can take it now: it is his, nobody else is offered it.
  if (await zoneDispatch(o, all, settings, deps)) return "offered";
  const language = orderLanguage(o);
  const agents = all.filter((a) => agentSpeaks(a, language));
  if (!agents.length) {
    if (await s.markDispatchAlerted?.(orderId)) await alertTeam(orderId, noLanguageAgentText(language, orderCode(o)), deps, o.wa_conversation_id, "dispatch");
    return "no_language_agent";
  }
  for (const a of agents) await offerTo(a, o, settings, deps);
  return "offered";
}

/**
 * 154 — delivery zones. The order's address is in a zone that has an agent,
 * and that agent can take it now (dispatchable: active, dispatch on,
 * available, under his limit; reachable; speaks the customer's language;
 * never withdrawn from him): the order is given to him directly (the same
 * claim as «أقبل الطلب») and he gets the details and «تحديث الحالة». No
 * offer goes to the other agents. Anything else (no zone, nobody on it, he
 * is off today…): false, and the order is offered to everybody as before;
 * when he presses «بدء العمل», the orders of his zones still on offer are
 * given to him (zoneOnAvailable).
 */
async function zoneDispatch(o: AgentOrder, dispatchable: Agent[], settings: AutomationSettings, deps: AgentDeps): Promise<boolean> {
  const s = deps.store;
  if (!s.zoneAgent || !s.zoneAssign) return false;
  const zone = await s.zoneAgent(o.id).catch((e) => {
    deps.log("automation: zone read failed", { orderId: o.id, error: e instanceof Error ? e.message : String(e) });
    return null;
  });
  if (!zone?.agent_id) return false;
  const agent = dispatchable.find((a) => a.id === zone.agent_id);
  if (!agent || !mayAutoSend(settings, agent.whatsapp_phone) || !agentSpeaks(agent, orderLanguage(o))) {
    deps.log("automation: zone agent cannot take it now, offered to all", { orderId: o.id, zone: zone.zone_name, agentId: zone.agent_id });
    return false;
  }
  return giveToZoneAgent(agent, o.id, zone.zone_id, zone.zone_name, settings, deps);
}

async function giveToZoneAgent(agent: Agent, orderId: string, zoneId: string, zoneName: string, settings: AutomationSettings, deps: AgentDeps): Promise<boolean> {
  const s = deps.store;
  const r = await s.zoneAssign!(orderId, agent.id, zoneId).catch((e) => {
    deps.log("automation: zone assign failed", { orderId, error: e instanceof Error ? e.message : String(e) });
    return "not_open" as const;
  });
  // taken: another agent holds it already (an older offer); nothing to offer.
  if (r === "taken") return true;
  if (r !== "won") return false;
  const o = await s.agentOrder?.(orderId);
  if (!o) return true;
  const sent = await sendDetails(agent, o, settings, deps, `📍 *طلب جديد في منطقتك (${zoneName})*`);
  if (!sent.ok) {
    await alertTeam(orderId, `أُسند الطلب ${orderCode(o)} لمندوب منطقة ${zoneName} (${agent.name}) لكن تعذّر إرسال تفاصيله له`, deps, o.wa_conversation_id, "dispatch");
  }
  return true;
}

/** 154: «بدء العمل» — the orders of his zones that were offered to everybody while he was off become his. */
async function zoneOnAvailable(agent: Agent, settings: AutomationSettings, deps: AgentDeps): Promise<number> {
  const s = deps.store;
  if (!settings.agents_dispatch_enabled || !s.zoneCandidates || !s.zoneAgent || !s.zoneAssign || !s.agentOrder) return 0;
  if (!agent.dispatch_enabled || !mayAutoSend(settings, agent.whatsapp_phone)) return 0;
  const limit = settings.max_open_orders_per_agent;
  const open = limit === null ? 0 : ((await s.agentOpenOrders?.(agent.id)) ?? []).length;
  const room = limit === null ? 50 : Math.max(0, limit - open);
  if (room === 0) return 0;
  let given = 0;
  for (const id of await s.zoneCandidates(agent.id, room, agentLanguages(agent))) {
    const zone = await s.zoneAgent(id);
    if (!zone || zone.agent_id !== agent.id) continue;
    if (await giveToZoneAgent({ ...agent, is_available: true }, id, zone.zone_id, zone.zone_name, settings, deps)) given += 1;
  }
  return given;
}

/** The tick part of E/F. */
export async function runDispatchTick(settings: AutomationSettings, deps: AgentDeps): Promise<Record<string, unknown>> {
  if (!settings.agents_dispatch_enabled) return { state: "off" };
  const s = deps.store;
  const out = { reset: 0, offered: 0, no_agent: 0, timed_out: 0 };
  out.reset = (await s.resetAvailability?.()) ?? 0;
  const due = (await s.dispatchDue?.(20)) ?? { to_offer: [], timed_out: [], postponed_due: [] };
  for (const id of due.to_offer) {
    const r = await dispatchOrder(id, settings, deps);
    if (r === "offered") out.offered += 1;
    else if (r === "no_agent" || r === "no_language_agent") out.no_agent += 1;
  }
  for (const id of due.timed_out) {
    if (await s.markDispatchAlerted?.(id)) {
      out.timed_out += 1;
      await alertTeam(id, `لم يقبل أي مندوب الطلب خلال ${settings.dispatch_timeout_minutes} دقائق`, deps, null, "dispatch");
    }
  }
  // Postponed orders due: runPostponedDue (always on, claimed once) — no second path here.
  return out;
}

/**
 * Section 7: a postponed order whose time came (set by an agent or by the
 * staff). Claimed before anything is sent (automation_postponed_due_claim),
 * so overlapping minute ticks never repeat it. Always on: the team is told;
 * with agent dispatch on, the agent holding it gets the details again.
 */
export async function runPostponedDue(settings: AutomationSettings, deps: AgentDeps): Promise<Record<string, unknown>> {
  const s = deps.store;
  if (!s.postponedDueClaim) return { state: "unsupported" };
  const due = await s.postponedDueClaim(20);
  let agents = 0;
  for (const d of due) {
    const code = d.short_code ? `#${d.short_code}` : `#${d.id.slice(0, 6).toUpperCase()}`;
    await notifyTeam(d.id, "طلب مؤجل", `حان موعد الطلب المؤجل ${code} (${d.product_name})`, "postponed_due", deps, d.wa_conversation_id);
    if (!settings.agents_dispatch_enabled || !d.delivery_agent_id || d.delivery_state !== "postponed") continue;
    const o = await s.agentOrder?.(d.id);
    const agent = await agentById(d.delivery_agent_id, deps);
    if (!o || !agent) continue;
    const r = await sendDetails(agent, o, settings, deps, "⏰ *موعد الطلب المؤجل*", {
      name: TEMPLATES.agentPostponedDue,
      language: "ar",
      bodyParams: [productLabel(o), o.delivery_area ?? "—"],
    });
    if (r.ok) agents += 1;
    else await alertTeam(d.id, "تعذّر تذكير المندوب بطلب مؤجل حان موعده", deps, null, "postponed_due");
  }
  return { due: due.length, agents };
}

async function agentById(id: string, deps: AgentDeps): Promise<Agent | null> {
  // Agents are few: the available list or the phone lookup is enough; read the order's agent through its phone.
  const list = (await deps.store.availableAgents?.()) ?? [];
  const hit = list.find((a) => a.id === id);
  if (hit) return hit;
  return (await deps.store.agentById?.(id)) ?? null;
}

export type AgentInput = { conversationId: string; messageId: string | null; waId: string | null; payload: string | null };

function startButton() {
  return { type: "buttons" as const, buttons: [{ id: encodePayload({ kind: "agent_on" }), title: "بدء العمل" }] };
}

/** Orders per «طلباتي» page when they do not fit one list (9 + «المزيد…» = WhatsApp's 10 rows). */
const MINE_PAGE_SIZE = LIMITS.rows - 1;

/**
 * Section 6.2: «طلباتي» — all the agent's open orders (128: no limit); a row
 * re-sends that order's details and list. Up to 10: one message as before.
 * More: pages of 9 with «المزيد…» (the last page leads back to the first); a
 * page that no longer exists (the list shrank) shows the nearest valid one.
 */
async function sendMine(agent: Agent, settings: AutomationSettings, deps: AgentDeps, page = 0): Promise<string> {
  const all = (await deps.store.agentOpenOrders?.(agent.id)) ?? [];
  if (!all.length) {
    await say(agent, T.noOpenOrders, settings, deps);
    return "mine_empty";
  }
  const paged = all.length > LIMITS.rows;
  const pages = paged ? Math.ceil(all.length / MINE_PAGE_SIZE) : 1;
  const at = paged ? Math.min(Math.max(Math.floor(page) || 0, 0), pages - 1) : 0;
  const list = paged ? all.slice(at * MINE_PAGE_SIZE, (at + 1) * MINE_PAGE_SIZE) : all;
  const state = (x: (typeof list)[number]) =>
    x.delivery_state === "postponed" && x.postponed_until
      ? `مؤجل إلى ${fmtWhenLong(Date.parse(x.postponed_until))}`
      : x.delivery_state === "no_answer"
        ? "لم يرد"
        : "مقبول";
  const title = paged ? `📋 *طلباتك المفتوحة (${all.length}) — صفحة ${at + 1} من ${pages}*` : `📋 *طلباتك المفتوحة (${all.length})*`;
  // The list's body is capped by WhatsApp (1024): lines that do not fit are cut, the rows still list every order of the page.
  const lines = [title];
  for (const x of list) {
    // 140: an order of several products shows each with its quantity, and the amount to collect.
    const many = agentLinesBlock(x, false);
    const line = many.length
      ? [`• ${agentHeader(x)} — ${state(x)}`, `   ${many.join("، ")}${x.total_price !== undefined && x.total_price !== null ? ` — 💰 ${fmtAmount(Number(x.total_price))} أوقية` : ""}`].join("\n")
      : `• ${agentHeader(x)} — ${state(x)}`;
    if (Array.from([...lines, line].join("\n")).length > LIMITS.body - 2) {
      lines.push("…");
      break;
    }
    lines.push(line);
  }
  const rows: { id: string; title: string; description?: string }[] = list.map((x) => ({
    id: encodePayload({ kind: "agent", orderId: x.id, action: "status" }),
    title: Array.from(`${x.short_code ? `#${x.short_code}` : `#${x.id.slice(0, 6).toUpperCase()}`} ${productLabel(x)}`).slice(0, 24).join(""),
    description: Array.from(`${x.customer_name ?? ""} — ${x.delivery_area ?? ""}`).slice(0, 72).join(""),
  }));
  if (paged) rows.push({ id: encodePayload({ kind: "agent_mine", page: (at + 1) % pages }), title: "المزيد…" });
  await say(agent, lines.join("\n"), settings, deps, {
    purpose: "agent_mine",
    interactive: {
      type: "list",
      button: "اختر الطلب",
      sectionTitle: "طلباتي",
      rows,
    },
  });
  return "mine";
}

/** A message from an agent's number (routed here by ycloud-webhook; never the sales bot). */
export async function handleAgentMessage(input: AgentInput, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
  if (!input.waId || !deps.store.agentByPhone) return "not_agent";
  const agent = await deps.store.agentByPhone(input.waId);
  if (!agent) return "not_agent";
  const s = deps.store;
  const p = parsePayload(input.payload);
  let text: string | null = null;
  let replyOrderId: string | null = null;
  if (!p && input.messageId) {
    // Section 6.3: a reply to one of our messages names its order (wa_messages.reply_to_wamid → agent_message_links).
    const inbound = s.agentInbound ? await s.agentInbound(input.messageId, agent.id).catch(() => null) : null;
    text = inbound ? inbound.text : ((await deps.messageText?.(input.messageId)) ?? null);
    replyOrderId = inbound?.reply_order_id ?? null;
  }

  const goOn = async () => {
    await s.setAgentAvailable?.(agent.id, true);
    await say(agent, T.nowOn, settings, deps, {
      interactive: { type: "buttons", buttons: [{ id: encodePayload({ kind: "agent_off" }), title: "إنهاء العمل" }] },
    });
    // 154: first the orders of his zones (his, no competition), then the others nobody took yet.
    await zoneOnAvailable(agent, settings, deps).catch((e) =>
      deps.log("automation: zone orders on availability failed", { agentId: agent.id, error: e instanceof Error ? e.message : String(e) }),
    );
    // Orders nobody took yet go to the agent who just started (108: switch, limit, withdrawals).
    await autoReoffer(agent, settings, deps).catch((e) =>
      deps.log("automation: auto re-offer failed", { agentId: agent.id, error: e instanceof Error ? e.message : String(e) }),
    );
    return "available";
  };
  const goOff = async () => {
    await s.setAgentAvailable?.(agent.id, false);
    await say(agent, T.nowOff, settings, deps, { interactive: startButton() });
    return "unavailable";
  };

  if (p?.kind === "agent_on") return goOn();
  if (p?.kind === "agent_off") return goOff();
  if (p?.kind === "agent_mine") return sendMine(agent, settings, deps, p.page ?? 0);

  if (!p) {
    const clean = (text ?? "").trim();
    const word = myOrdersWord(clean) || agentStartWord(clean) || agentStopWord(clean);
    // Section 8: the note asked after an agent cancel (10 minutes) comes first.
    if (clean && !word && s.notePending) {
      const noteOrder = await s.notePending(agent.id);
      if (noteOrder && (!replyOrderId || replyOrderId === noteOrder)) {
        await s.noteSave?.(agent.id, noteOrder, Array.from(clean).slice(0, 500).join(""));
        await say(agent, T.noteSaved, settings, deps);
        return "note_saved";
      }
    }
    if (myOrdersWord(clean)) return sendMine(agent, settings, deps);
    if (agentStartWord(clean)) return goOn();
    if (agentStopWord(clean)) return goOff();
    const session = (await s.session?.(agent.id)) ?? null;
    if (clean && (session || replyOrderId)) return typedAnswer(agent, session, replyOrderId, clean, settings, deps);
    if (!agent.is_available) {
      await say(agent, T.welcomeOff, settings, deps, { interactive: startButton() });
      return "welcome";
    }
    await say(agent, T.onHelp, settings, deps);
    return "help";
  }

  if (p.kind !== "agent" && p.kind !== "agent_postpone" && p.kind !== "agent_date" && p.kind !== "agent_amount" && p.kind !== "agent_cancel" && p.kind !== "agent_pay" && p.kind !== "agent_pay_page" && p.kind !== "agent_ipay" && p.kind !== "agent_ipay_page") {
    return "not_agent_payload";
  }
  const orderId = p.orderId;

  if (p.kind === "agent" && p.action === "acc") {
    const r = (await s.claim?.(orderId, agent.id)) ?? "not_open";
    if (r === "withdrawn") {
      await say(agent, T.withdrawn, settings, deps);
      return "withdrawn";
    }
    if (r === "taken") {
      await say(agent, T.taken, settings, deps);
      return "taken";
    }
    if (r === "not_open") {
      const o = await s.agentOrder?.(orderId);
      if (o?.status === "cancelled") {
        await say(agent, `❌ أُلغي الطلب ${agentHeader(o, false)}`, settings, deps);
        return "cancelled_order";
      }
      await say(agent, T.notOpen, settings, deps);
      return "not_open";
    }
    const o = await s.agentOrder?.(orderId);
    if (o) await sendDetails(agent, o, settings, deps);
    return "won";
  }
  // 108: the staff withdrew this order from him (and did not offer it to him again).
  const withdrawnFromHim = async () => {
    if (!(await s.agentWithdrawn?.(orderId, agent.id))) return false;
    const holder = (await s.agentOrder?.(orderId))?.delivery_agent_id ?? null;
    return holder !== agent.id;
  };
  if (p.kind === "agent" && p.action === "rej") {
    if (await withdrawnFromHim()) {
      await say(agent, T.withdrawn, settings, deps);
      return "withdrawn";
    }
    await s.rejectOffer?.(orderId, agent.id);
    await say(agent, T.rejected, settings, deps);
    return "rejected";
  }
  if (p.kind === "agent" && p.action === "no") {
    // «ليس هذا الطلب»: nothing recorded; the session is dropped and the list sent.
    const session = await s.session?.(agent.id);
    if (session?.order_id === orderId) await s.setSession?.(agent.id, null);
    return sendMine(agent, settings, deps);
  }

  const o = await s.agentOrder?.(orderId);
  if (!o) {
    await say(agent, T.notOpen, settings, deps);
    return "not_open";
  }
  if (o.delivery_agent_id !== agent.id) {
    if (await withdrawnFromHim()) {
      await say(agent, T.withdrawn, settings, deps);
      return "withdrawn";
    }
    await say(agent, T.notYours, settings, deps);
    return "not_yours";
  }
  const stale = async () => {
    if (o.status === "cancelled") await say(agent, `❌ أُلغي الطلب ${agentHeader(o)}`, settings, deps);
    else await say(agent, T.stale, settings, deps);
    return "stale";
  };

  if (p.kind === "agent") {
    switch (p.action) {
      case "status":
        await sendDetails(agent, o, settings, deps);
        return "details";
      case "na":
        return noAnswer(agent, o, settings, deps);
      case "pp":
        if (!agentMayAct("pp", o.delivery_state)) return stale();
        // Section 7a: the agent types the day and time.
        await s.setSession?.(agent.id, { order_id: orderId, kind: "date", failures: 0 });
        await say(agent, `${agentHeader(o)}\n${T.askDate}`, settings, deps, {}, orderId);
        return "ask_date";
      // «المبلغ صحيح» of messages sent before 116 asks the same question.
      case "dl":
      case "amt_ok":
        if (!agentMayAct("dl", o.delivery_state)) return stale();
        if (o.is_interior) return shipInterior(agent, o, settings, deps);
        return askPayment(agent, o, settings, deps);
      case "amt_diff":
        if (!agentMayAct("dl", o.delivery_state)) return stale();
        await s.setSession?.(agent.id, { order_id: orderId, kind: "amount", failures: 0 });
        await say(agent, `${agentHeader(o)}\n${T.askAmount}`, settings, deps, {}, orderId);
        return "ask_amount";
      case "inp":
        return interiorNotPaid(agent, o, settings, deps);
      case "cx":
        if (!agentMayAct("cx", o.delivery_state)) return stale();
        await say(agent, `${agentHeader(o)}\nما سبب الإلغاء؟`, settings, deps, {
          interactive: {
            type: "list",
            button: "سبب الإلغاء",
            sectionTitle: "الأسباب",
            rows: CANCEL_REASONS.map((c) => ({ id: encodePayload({ kind: "agent_cancel", orderId, reason: c.code }), title: c.title })),
          },
        }, orderId);
        return "cancel_menu";
      default:
        return "ignored";
    }
  }
  if (p.kind === "agent_postpone") {
    // Old messages (before 103) still carry the fixed choices: honoured.
    if (!agentMayAct("pp", o.delivery_state)) return stale();
    if (p.option === "other") {
      await s.setSession?.(agent.id, { order_id: orderId, kind: "date", failures: 0 });
      await say(agent, `${agentHeader(o)}\n${T.askDate}`, settings, deps, {}, orderId);
      return "ask_date";
    }
    const at = postponeAt(p.option, deps.now());
    if (at === null) {
      await say(agent, T.optionGone, settings, deps);
      return "option_gone";
    }
    return postpone(agent, o, at, settings, deps);
  }
  if (p.kind === "agent_date") {
    if (!agentMayAct("pp", o.delivery_state)) return stale();
    if (p.at <= deps.now()) {
      await say(agent, T.optionGone, settings, deps);
      return "option_gone";
    }
    return postpone(agent, o, p.at, settings, deps);
  }
  if (p.kind === "agent_pay_page") {
    if (!agentMayAct("dl", o.delivery_state)) return stale();
    return askPayment(agent, o, settings, deps, p.page);
  }
  if (p.kind === "agent_pay") {
    if (!agentMayAct("dl", o.delivery_state)) return stale();
    return collect(agent, o, p.accountId, settings, deps);
  }
  if (p.kind === "agent_ipay_page") {
    if (!interiorAwaiting(o)) return interiorStale(agent, o, settings, deps);
    return askInteriorPayment(agent, o, settings, deps, p.page);
  }
  if (p.kind === "agent_ipay") {
    if (!interiorAwaiting(o)) return interiorStale(agent, o, settings, deps);
    return collectInterior(agent, o, p.accountId, settings, deps);
  }
  if (p.kind === "agent_amount") {
    if (!agentMayAct("dl", o.delivery_state)) return stale();
    if (!deps.app.setPrice) return "failed";
    const r = await deps.app.setPrice({ orderId, total: p.amount, agentId: agent.id, source: "agent" });
    if (!r.ok) {
      await alertTeam(orderId, `تعذّر تحديث المبلغ الذي أدخله المندوب (${p.amount}) ${agentHeader(o, false)}`, deps);
      await say(agent, T.failed, settings, deps);
      return "failed";
    }
    const priced = { ...o, total_price: p.amount };
    return o.is_interior ? shipInterior(agent, priced, settings, deps) : askPayment(agent, priced, settings, deps);
  }
  // agent_cancel
  if (!agentMayAct("cx", o.delivery_state)) return stale();
  return cancel(agent, o, p.reason, settings, deps);
}

/** A pure number (the amount), not a date: "1300", "١٣٠٠", "1300 أوقية". */
function looksLikeAmount(text: string): boolean {
  return /^[\s0-9٠-٩.,]+(أوقية|اوقية|اوقيه|أوقيه|ouguiya|ouguiyas|um|mru)?\s*$/i.test(text) && (parseAmount(text) ?? 0) >= 50;
}

/**
 * A typed answer (amount or postponement date). The order is the one the
 * message replies to, else the one of the open question (agent_sessions).
 * Nothing is recorded here: the agent confirms with a button naming the
 * whole order, so a wrong guess costs one tap on «ليس هذا الطلب».
 */
async function typedAnswer(
  agent: Agent,
  session: AgentSession,
  replyOrderId: string | null,
  text: string,
  settings: AutomationSettings,
  deps: AgentDeps,
): Promise<string> {
  const s = deps.store;
  const orderId = replyOrderId ?? session?.order_id;
  if (!orderId) return "ignored";
  const o = await s.agentOrder?.(orderId);
  if (o && o.delivery_agent_id !== agent.id && (await s.agentWithdrawn?.(orderId, agent.id))) {
    await say(agent, T.withdrawn, settings, deps);
    return "withdrawn";
  }
  if (!o || o.delivery_agent_id !== agent.id) {
    await say(agent, o ? T.notYours : T.notOpen, settings, deps);
    return o ? "not_yours" : "not_open";
  }
  const own = session && session.order_id === orderId ? session : null;
  // With no question open for this order, the text says what it is.
  const kind: "amount" | "date" | null = own?.kind ?? (looksLikeAmount(text) ? "amount" : parseAgentWhen(text, deps.now()).ok ? "date" : null);
  if (!kind) {
    await say(agent, T.replyHint, settings, deps);
    return "hint";
  }
  if (kind === "amount" && !agentMayAct("dl", o.delivery_state)) return (await say(agent, T.stale, settings, deps), "stale");
  if (kind === "date" && !agentMayAct("pp", o.delivery_state)) return (await say(agent, T.stale, settings, deps), "stale");

  const fail = async (again: string) => {
    const failures = (own?.failures ?? 0) + 1;
    if (failures >= 2) {
      await s.setSession?.(agent.id, null);
      await alertTeam(
        orderId,
        `${kind === "amount" ? "المندوب لم يُدخل المبلغ بشكل مفهوم مرتين" : "المندوب لم يُدخل موعد التأجيل بشكل مفهوم مرتين"}: ${agentHeader(o)} (${agent.name}): «${Array.from(text).slice(0, 60).join("")}»`,
        deps,
        o.wa_conversation_id,
        "parse_failed",
      );
      await say(agent, T.giveUp, settings, deps);
      return "gave_up";
    }
    await s.setSession?.(agent.id, { order_id: orderId, kind, failures });
    await say(agent, again, settings, deps, {}, orderId);
    return "retry";
  };
  const notThis = { id: encodePayload({ kind: "agent", orderId, action: "no" }), title: "ليس هذا الطلب" };

  if (kind === "amount") {
    const n = parseAmount(text);
    if (n === null) return fail(T.badAmount);
    if (own) await s.setSession?.(agent.id, null);
    await say(agent, `${fmtAmount(n)} أوقية لطلب ${agentHeader(o)}؟`, settings, deps, {
      interactive: {
        type: "buttons",
        buttons: [
          { id: encodePayload({ kind: "agent_amount", orderId, amount: Math.round(n) }), title: "تأكيد" },
          notThis,
          { id: encodePayload({ kind: "agent", orderId, action: "amt_diff" }), title: "إعادة الكتابة" },
        ],
      },
    }, orderId);
    return "confirm_amount";
  }
  const w = parseAgentWhen(text, deps.now());
  if (!w.ok) return fail(w.reason === "too_soon" ? T.dateTooSoon : w.reason === "too_far" ? T.dateTooFar : T.badDate);
  if (own) await s.setSession?.(agent.id, null);
  await say(agent, `تأجيل ${agentHeader(o)} إلى *${fmtWhenLong(w.at)}*؟`, settings, deps, {
    interactive: {
      type: "buttons",
      buttons: [
        { id: encodePayload({ kind: "agent_date", orderId, at: w.at }), title: "تأكيد" },
        { id: encodePayload({ kind: "agent_postpone", orderId, option: "other" }), title: "تعديل" },
        notThis,
      ],
    },
  }, orderId);
  return "confirm_date";
}

async function noAnswer(agent: Agent, o: AgentOrder, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
  if (!agentMayAct("na", o.delivery_state)) {
    await say(agent, T.stale, settings, deps);
    return "stale";
  }
  if (!(await deps.store.setDeliveryState?.(o.id, agent.id, ["accepted", "no_answer", "postponed"], "no_answer", { inc_call: true }))) {
    await say(agent, T.stale, settings, deps);
    return "stale";
  }
  const attempts = o.call_attempts + 1;
  const c = o.conversation;
  const customerPhone = c?.wa_id ?? (o.phone ? o.phone.replace(/\D/g, "") : null);
  let told = false;
  if (customerPhone && !c?.opted_out) {
    const r = await autoSend(
      {
        to: { phone: customerPhone, userId: c?.wa_user_id ?? null },
        text: withInteriorNotice(customerTexts(langOf(c?.language)).agentCalling, o, langOf(c?.language)),
        purpose: "agent_calling",
        externalId: `calling-${o.id}-${attempts}`,
        template: { name: TEMPLATES.customerAgentCalling, language: "ar", bodyParams: [productLabel(o)] },
        extraRaw: { order_id: o.id },
      },
      settings,
      deps,
    );
    told = r.ok;
    if (!r.ok && r.reason === "window_closed") await alertTeam(o.id, `الزبون لم يرد على المندوب ونافذة واتساب مغلقة (القالب غير معتمد) ${agentHeader(o, false)}`, deps, o.wa_conversation_id, "call_list");
  }
  if (attempts >= 2) {
    await alertTeam(o.id, `الزبون لم يرد على المندوب (${attempts} محاولات) ${agentHeader(o, false)}`, deps, o.wa_conversation_id, "call_list");
    await say(agent, `${agentHeader(o)}\n${T.noAnswerTeam}`, settings, deps, { interactive: statusList(o.id) }, o.id);
    return "no_answer_team";
  }
  await say(agent, `${agentHeader(o)}\n${told ? T.noAnswerDone : "تم ✅ سجّلنا أن الزبون لم يرد."}`, settings, deps, { interactive: statusList(o.id) }, o.id);
  return "no_answer";
}

async function postpone(agent: Agent, o: AgentOrder, at: number, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
  const ok = await deps.store.setDeliveryState?.(o.id, agent.id, ["accepted", "no_answer", "postponed"], "postponed", {
    postponed_until: new Date(at).toISOString(),
  });
  if (!ok) {
    await say(agent, T.stale, settings, deps);
    return "stale";
  }
  await say(agent, `تم تأجيل ${agentHeader(o, false)} إلى *${fmtWhenLong(at)}* ✅\nسنذكّرك بالطلب في موعده.`, settings, deps, {}, o.id);
  return "postponed";
}

/** 116: «تم التسليم» changes nothing yet: the agent first says where the money went. */
async function askPayment(agent: Agent, o: AgentOrder, settings: AutomationSettings, deps: AgentDeps, page = 0, text: string = T.askPayment): Promise<string> {
  let accounts: PaymentAccount[] = [];
  try {
    accounts = (await deps.store.paymentAccounts?.(o.id)) ?? [];
  } catch (e) {
    deps.log("automation: payment accounts failed", { orderId: o.id, error: e instanceof Error ? e.message : String(e) });
  }
  if (!accounts.length) {
    await alertTeam(o.id, `المندوب سلّم الطلب ولا توجد طرق دفع مفعّلة في الخزينة، سجّل التحصيل يدوياً ${agentHeader(o, false)}`, deps, o.wa_conversation_id);
    await say(agent, T.failed, settings, deps);
    return "failed";
  }
  await say(agent, [agentHeader(o), ...agentLinesBlock(o), `المبلغ: *${fmtAmount(o.total_price)} أوقية*`, text].join("\n"), settings, deps, {
    interactive: paymentChoices(o.id, accounts, page),
  }, o.id);
  return "ask_payment";
}

/**
 * 116: the order delivered and its money on the chosen account, in one
 * database transaction. A second tap (or the same webhook twice) finds the
 * collection already there and records nothing.
 */
async function collect(agent: Agent, o: AgentOrder, accountId: string, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
  let r: CollectionResult;
  try {
    r = (await deps.store.recordCollection?.(o.id, accountId, agent.id)) ?? { ok: false, error: "unavailable" };
  } catch (e) {
    r = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (!r.ok) {
    if (r.error === "unknown_account") return askPayment(agent, o, settings, deps, 0, T.paymentGone);
    if (r.error === "bad_status") return (await say(agent, T.stale, settings, deps), "stale");
    await alertTeam(o.id, `تعذّر تسجيل التسليم والتحصيل من المندوب: ${r.error}`, deps);
    await say(agent, T.failed, settings, deps);
    return "failed";
  }
  if (r.unchanged) {
    await say(agent, T.stale, settings, deps);
    return "stale";
  }
  const code = orderCode(o);
  await say(agent, [`تم تسجيل التسليم ✅ ${code}`, ...agentLinesBlock(o), `المبلغ: *${fmtAmount(r.amount)} أوقية* — ${r.account}`].join("\n"), settings, deps);
  // Section 9: ✅ delivered.
  await notifyTeam(o.id, "تم التسليم", `✅ تم تسليم ${code}، ${productLabel(o)}، ${fmtAmount(r.amount)} أوقية (${r.account})، ${agent.name}`, "delivered", deps, o.wa_conversation_id);
  return "delivered";
}

/** Interior: left at the transport station. The customer pays the wallet; the team confirms that payment. */
async function shipInterior(agent: Agent, o: AgentOrder, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
  if (!deps.app.orderAction) return "failed";
  const r = await deps.app.orderAction({ action: "ship", orderId: o.id, agentId: agent.id });
  if (!r.ok) {
    await alertTeam(o.id, `تعذّر تسجيل التسليم من المندوب: ${r.error}`, deps);
    await say(agent, T.failed, settings, deps);
    return "failed";
  }
  if (r.unchanged) {
    await say(agent, T.stale, settings, deps);
    return "stale";
  }
  // 119: the agent now says whether the customer paid and on which account (re-asked every
  // 60 minutes, at most 3 times). The team hears «تم التسليم» once the account is known,
  // or «دفع بانتظار التأكيد» on «لم يدفع بعد».
  const fresh = (await deps.store.agentOrder?.(o.id)) ?? o;
  const code = orderCode(o);
  const asked = interiorAwaiting(fresh) ? await askInteriorPayment(agent, fresh, settings, deps) : "not_awaiting";
  if (asked === "ask_interior_payment" || asked === "send_failed") {
    await deps.store.interiorPaySchedule?.(o.id, INTERIOR_PAY.everyMinutes, true).catch((e) => deps.log("automation: interior pay schedule failed", { orderId: o.id, error: String(e) }));
  }
  if (asked !== "ask_interior_payment") {
    // Nothing to ask (no account, or no wallet payment awaited): the team confirms as before.
    if (asked === "not_awaiting") await say(agent, T.deliveredInterior, settings, deps);
    await notifyTeam(o.id, "تم التسليم", `✅ تم تسليم ${code}، ${productLabel(o)}، ${fmtAmount(o.total_price)} أوقية، ${agent.name}`, "delivered", deps, o.wa_conversation_id);
    await notifyTeam(o.id, "دفع بانتظار التأكيد", `💳 ${code}، ${productLabel(o)}: سُلّم للمحطة، تأكد من دفع ${fmtAmount(o.total_price)} أوقية في المحفظة`, "wallet_payment", deps, o.wa_conversation_id);
  }
  return "delivered";
}

/** 119: interior order shipped and still waiting for the wallet payment. */
function interiorAwaiting(o: AgentOrder): boolean {
  return o.status === "shipped" && o.payment_state === "awaiting_payment";
}

async function interiorStale(agent: Agent, o: AgentOrder, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
  if (o.status === "cancelled") return (await say(agent, `❌ أُلغي الطلب ${agentHeader(o)}`, settings, deps), "stale");
  await say(agent, o.payment_state === "paid" ? T.interiorPaidAlready : T.stale, settings, deps);
  return "stale";
}

/** 119: «هل دفع الزبون؟ على أي حساب وصل المبلغ؟» — the active treasury accounts and «لم يدفع بعد». */
async function askInteriorPayment(
  agent: Agent,
  o: AgentOrder,
  settings: AutomationSettings,
  deps: AgentDeps,
  page = 0,
  text: string = T.askInteriorPay,
  purpose = "agent",
): Promise<string> {
  let accounts: PaymentAccount[] = [];
  try {
    accounts = (await deps.store.paymentAccounts?.(o.id)) ?? [];
  } catch (e) {
    deps.log("automation: payment accounts failed", { orderId: o.id, error: e instanceof Error ? e.message : String(e) });
  }
  if (!accounts.length) {
    await say(agent, T.deliveredInterior, settings, deps);
    return "no_accounts";
  }
  const r = await say(agent, [agentHeader(o), ...agentLinesBlock(o), `المبلغ: *${fmtAmount(o.total_price)} أوقية*`, text].join("\n"), settings, deps, {
    purpose,
    interactive: paymentChoices(o.id, accounts, page, true),
  }, o.id);
  return r.ok ? "ask_interior_payment" : "send_failed";
}

/** 119: the wallet payment reached this account — same transaction as Nouakchott (record_delivery_collection). */
async function collectInterior(agent: Agent, o: AgentOrder, accountId: string, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
  let r: CollectionResult;
  try {
    r = (await deps.store.recordCollection?.(o.id, accountId, agent.id)) ?? { ok: false, error: "unavailable" };
  } catch (e) {
    r = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (!r.ok) {
    if (r.error === "unknown_account") return askInteriorPayment(agent, o, settings, deps, 0, T.paymentGone);
    if (r.error === "bad_status") return interiorStale(agent, o, settings, deps);
    await alertTeam(o.id, `تعذّر تسجيل دفع طلب الداخل من المندوب: ${r.error} ${agentHeader(o, false)}`, deps, o.wa_conversation_id);
    await say(agent, T.failed, settings, deps);
    return "failed";
  }
  if (r.unchanged) {
    await say(agent, T.interiorPaidAlready, settings, deps);
    return "stale";
  }
  const code = orderCode(o);
  await say(agent, [`تم تسجيل الدفع ✅ ${code} — ${fmtAmount(r.amount)} أوقية — ${r.account}`, ...agentLinesBlock(o)].join("\n"), settings, deps);
  // Section 9: ✅ delivered (the station) and paid.
  await notifyTeam(o.id, "تم التسليم", `✅ تم تسليم ${code} للمحطة ودفع الزبون، ${productLabel(o)}، ${fmtAmount(r.amount)} أوقية (${r.account})، ${agent.name}`, "delivered", deps, o.wa_conversation_id);
  return "interior_paid";
}

/** 119: «لم يدفع بعد» — still awaiting_payment; the team is told, the agent is asked again in 60 minutes. */
async function interiorNotPaid(agent: Agent, o: AgentOrder, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
  if (!interiorAwaiting(o)) return interiorStale(agent, o, settings, deps);
  const code = orderCode(o);
  await deps.store.interiorPaySchedule?.(o.id, INTERIOR_PAY.everyMinutes, false).catch((e) => deps.log("automation: interior pay schedule failed", { orderId: o.id, error: String(e) }));
  await say(agent, `${code}\n${T.interiorNotPaid}`, settings, deps, {}, o.id);
  await notifyTeam(o.id, "دفع بانتظار التأكيد", `💳 ${code}، ${productLabel(o)}: سُلّم للمحطة، الزبون لم يدفع بعد ${fmtAmount(o.total_price)} أوقية (${agent.name})`, "wallet_payment", deps, o.wa_conversation_id);
  return "interior_not_paid";
}

/**
 * 119: the minute tick — interior orders whose wallet payment is still not
 * confirmed: the agent is asked again (claimed once per due time), and after
 * three unanswered re-asks the team is alerted.
 */
export async function runInteriorPayDue(settings: AutomationSettings, deps: AgentDeps): Promise<Record<string, unknown>> {
  const s = deps.store;
  if (!s.interiorPayDueClaim) return { state: "unsupported" };
  if (!settings.agents_dispatch_enabled) return { state: "off" };
  const due = await s.interiorPayDueClaim(20, INTERIOR_PAY.maxReasks, INTERIOR_PAY.everyMinutes);
  let asked = 0;
  let alerted = 0;
  for (const d of due) {
    const o = await s.agentOrder?.(d.id);
    if (!o || !interiorAwaiting(o) || !o.delivery_agent_id) continue;
    const agent = await agentById(o.delivery_agent_id, deps);
    if (d.action === "alert" || !agent) {
      await alertTeam(
        o.id,
        `المندوب${agent ? ` ${agent.name}` : ""} لم يؤكد دفع طلب الداخل بعد ${d.asks} تذكيرات: ${agentHeader(o, false)} — ${fmtAmount(o.total_price)} أوقية. أكّد الدفع يدوياً.`,
        deps,
        o.wa_conversation_id,
        "wallet_payment",
      );
      alerted += 1;
      continue;
    }
    const r = await askInteriorPayment(agent, o, settings, deps, 0, T.reaskInteriorPay, "agent_reminder");
    if (r === "ask_interior_payment") asked += 1;
  }
  return { due: due.length, asked, alerted };
}

async function cancel(agent: Agent, o: AgentOrder, reason: CancelReason, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
  if (!deps.app.orderAction) return "failed";
  const r = await deps.app.orderAction({ action: "cancel", orderId: o.id, agentId: agent.id, cancelReason: reason });
  if (!r.ok) {
    await alertTeam(o.id, `تعذّر تسجيل الإلغاء من المندوب: ${r.error}`, deps);
    await say(agent, T.failed, settings, deps);
    return "failed";
  }
  if (r.unchanged) return (await say(agent, T.stale, settings, deps), "stale");
  // Section 8: who cancelled, then a short note (10 minutes; without it the cancel stands and the report shows the gap).
  await deps.store.markCancelSource?.(o.id, "agent").catch((e) => deps.log("automation: cancel source failed", { orderId: o.id, error: String(e) }));
  await deps.store.noteRequest?.(agent.id, o.id).catch((e) => deps.log("automation: note request failed", { orderId: o.id, error: String(e) }));
  await say(agent, `${T.cancelled}\n${T.askNote}`, settings, deps, {}, o.id);
  return "cancelled";
}

/** Section 5: the customer cancelled an order an agent had accepted → the agent is told. */
export async function notifyAgentCancelled(
  orderId: string,
  agentId: string,
  settings: AutomationSettings,
  deps: AgentDeps,
  why: "customer" | "auto" = "customer",
): Promise<string> {
  const o = await deps.store.agentOrder?.(orderId);
  const agent = await agentById(agentId, deps);
  if (!o || !agent) return "no_agent";
  const code = o.short_code ? `#${o.short_code}` : `#${o.id.slice(0, 6).toUpperCase()}`;
  const session = await deps.store.session?.(agent.id);
  if (session?.order_id === orderId) await deps.store.setSession?.(agent.id, null);
  // 160: the automatic cancel (no answer for 48 h): the agent brings the product back.
  const tail =
    why === "auto"
      ? "أُلغي الطلب تلقائياً لأن الزبون لم يرد منذ 48 ساعة. لا تذهب إليه، وأعد المنتج إلى المخزن 🙏"
      : "الزبون ألغى الطلب، لا تذهب إليه 🙏";
  const r = await say(agent, `❌ أُلغي الطلب ${code}: ${productLabel(o)}، ${o.customer_name?.trim() || "—"}، ${o.delivery_area?.trim() || "—"}\n${tail}`, settings, deps, { purpose: "agent_cancelled" }, orderId);
  return r.ok ? "sent" : r.reason;
}

/** 160: a short message to the agent holding an order (the customer wrote again after «لا يرد» / «مؤجل»). */
export async function tellAgentAboutOrder(orderId: string, agentId: string, text: string, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
  const o = await deps.store.agentOrder?.(orderId);
  const agent = await agentById(agentId, deps);
  if (!o || !agent) return "no_agent";
  const code = o.short_code ? `#${o.short_code}` : `#${o.id.slice(0, 6).toUpperCase()}`;
  const r = await say(agent, `📣 الطلب ${code}: ${productLabel(o)}، ${o.customer_name?.trim() || "—"}\n${text}`, settings, deps, { purpose: "agent_order_notice" }, orderId);
  return r.ok ? "sent" : r.reason;
}

/**
 * 117 / 140: the products of an order an agent holds changed — the customer
 * accepted the add-on offer (kind "upsell"), or asked the bot for another
 * product (kind "item"): ONE message with every product and the new amount.
 */
export async function notifyAddOnAccepted(
  orderId: string,
  settings: AutomationSettings,
  deps: AgentDeps,
  kind: "upsell" | "item" | "edit" = "upsell",
): Promise<string> {
  if (!settings.agents_dispatch_enabled) return "off";
  const o = await deps.store.agentOrder?.(orderId);
  if (!o?.delivery_agent_id || !["accepted", "no_answer", "postponed"].includes(o.delivery_state ?? "")) return "no_agent";
  const agent = await agentById(o.delivery_agent_id, deps);
  if (!agent) return "no_agent";
  const heading =
    kind === "edit"
      ? "*تحديث الطلب: عدّل الزبون طلبه* ✏️"
      : kind === "item"
        ? "*تحديث الطلب: أضاف الزبون منتجاً* ✅"
        : "*تحديث الطلب: أضاف الزبون العرض التكميلي* ✅";
  const lines = [agentHeader(o), heading];
  const many = agentLinesBlock(o);
  if (many.length) lines.push(...many);
  else {
    lines.push(`📦 ${o.product_name} × ${o.quantity}`);
    for (const i of o.upsell_items ?? []) if (i.name_ar) lines.push(`➕ ${i.name_ar} × ${i.quantity ?? 1}`);
  }
  lines.push(`💰 ${fmtAmount(Number(o.total_price))} أوقية`);
  const r = await say(agent, lines.join("\n"), settings, deps, { purpose: "agent_price_update" }, o.id);
  return r.ok ? "sent" : r.reason;
}

/** 150: the customer sent a new location for an order an agent holds: one message with the link. */
export async function notifyLocationUpdated(orderId: string, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
  if (!settings.agents_dispatch_enabled) return "off";
  const o = await deps.store.agentOrder?.(orderId);
  if (!o?.delivery_agent_id || !["accepted", "no_answer", "postponed"].includes(o.delivery_state ?? "")) return "no_agent";
  const agent = await agentById(o.delivery_agent_id, deps);
  if (!agent) return "no_agent";
  const where = agentLocationLine(o);
  if (!where.length) return "no_location";
  const r = await say(agent, [agentHeader(o), "📍 *الزبون حدّث موقع التوصيل*", ...where].join("\n"), settings, deps, { purpose: "agent_location_update" }, o.id);
  return r.ok ? "sent" : r.reason;
}

/** B → F: the staff changed the price (or, 140, the products) of an order an agent holds: one message. */
export async function notifyPriceUpdate(orderId: string, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
  if (!settings.agents_dispatch_enabled) return "off";
  const o = await deps.store.agentOrder?.(orderId);
  if (!o?.delivery_agent_id || !["accepted", "no_answer", "postponed"].includes(o.delivery_state ?? "")) return "no_agent";
  const agent = await agentById(o.delivery_agent_id, deps);
  if (!agent) return "no_agent";
  const many = agentLinesBlock(o);
  const text = many.length
    ? [`تحديث الطلب: *${fmtAmount(o.total_price)} أوقية*`, agentHeader(o), ...many].join("\n")
    : `تحديث المبلغ: *${fmtAmount(o.total_price)} أوقية*\n📦 ${o.product_name} — ${o.delivery_area ?? ""}`;
  const r = await say(agent, text, settings, deps, {
    purpose: "agent_price_update",
  });
  return r.ok ? "sent" : r.reason;
}
