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
 *     تم التسليم → Nouakchott: amount right / different (typed, parsed, confirmed, price via B); interior: no amount
 *     ملغي → reason list
 *   shipped / cancelled go through the app (updateOrderStatusWithEffects).
 *
 * Every tap carries the order id and the action; the server checks the
 * transition from the CURRENT state; a repeated or late tap gets a polite
 * answer and changes nothing.
 */
import type { AppClient } from "../bot/types.ts";
import type { TemplateMessage } from "../provider/types.ts";
import {
  agentMayAct,
  agentStartWord,
  agentStopWord,
  CANCEL_REASONS,
  detailsText,
  encodePayload,
  fmtAmount,
  fmtWhen,
  offerText,
  parseAgentDate,
  parseAmount,
  parsePayload,
  postponeAt,
  postponeOptions,
  STATUS_ROWS,
  type AgentOrder,
  type AutomationSettings,
  type CancelReason,
} from "./logic.ts";
import { autoSend, type AutoResult, type SendDeps } from "./send.ts";
import type { Agent, AutomationStore } from "./store.ts";

export type AgentDeps = SendDeps & {
  store: AutomationStore;
  app: AppClient;
  /** The text of a stored message (the agent typed an amount, a date, «بدء»…). */
  messageText: (messageId: string) => Promise<string | null>;
};

/** Utility templates (docs/automation/templates.json) used only when the 24 h window is closed. */
export const TEMPLATES = {
  customerAgentCalling: "zeinz_delivery_calling",
  agentPostponedDue: "zeinz_agent_postponed_due",
  agentNewOrder: "zeinz_agent_new_order",
} as const;

const T = {
  welcomeOff: "مرحباً 👋\nاضغط *بدء العمل* لتصلك طلبات التوصيل اليوم.",
  nowOn: "أنت الآن *متاح* ✅\nستصلك الطلبات الجديدة هنا. اضغط *إنهاء العمل* عند الانتهاء.",
  nowOff: "تم ✅ أنت الآن *غير متاح*.\nأرسل «بدء» عندما تبدأ العمل.",
  onHelp: "أنت متاح ✅ الطلبات تصلك هنا تلقائياً.\nأرسل «إنهاء» لإنهاء العمل.",
  taken: "أخذه مندوب آخر 🙏 شكراً لك.",
  notOpen: "هذا الطلب لم يعد متاحاً.",
  notYours: "هذا الطلب ليس عندك.",
  stale: "تم تسجيل هذا سابقاً 👍",
  rejected: "حسناً 👍",
  noAnswerDone: "تم ✅ أرسلنا للزبون أنك تحاول الاتصال به.",
  noAnswerTeam: "تم ✅ الزبون لم يرد مرتين، أبلغنا الفريق.",
  askAmount: "اكتب المبلغ الذي استلمته (بالأرقام).",
  badAmount: "لم أفهم المبلغ. اكتبه بالأرقام فقط، مثلاً: 1300",
  askDate: "اكتب التاريخ والوقت، مثلاً: 15/12 10:00 أو غداً 18:00",
  badDate: "لم أفهم التاريخ. اكتب مثلاً: 15/12 10:00 أو غداً 18:00",
  giveUp: "لم نفهم الرد، سيتواصل معك الفريق 🙏",
  delivered: "تم تسجيل التسليم ✅ شكراً لك.",
  deliveredInterior: "تم تسجيل التسليم للمحطة ✅ الزبون يدفع مباشرة للمحفظة. شكراً لك.",
  cancelled: "تم تسجيل الإلغاء ✅",
  failed: "تعذّر التسجيل، أبلغنا الفريق 🙏",
  optionGone: "انتهى هذا الموعد، اختر من جديد.",
  customerCalling: "المندوب يحاول الاتصال بك، رد عليه من فضلك 📞",
};

function to(agent: Pick<Agent, "whatsapp_phone">) {
  return { phone: agent.whatsapp_phone, userId: null };
}

async function say(agent: Agent, text: string, settings: AutomationSettings, deps: AgentDeps, extra: Partial<Parameters<typeof autoSend>[0]> = {}): Promise<AutoResult> {
  return autoSend({ to: to(agent), text, purpose: "agent", externalId: `agent-${agent.id}-${deps.now()}`, ...extra }, settings, deps);
}

function statusList(orderId: string) {
  return {
    type: "list" as const,
    button: "تحديث الحالة",
    sectionTitle: "حالة الطلب",
    rows: STATUS_ROWS.map((r) => ({ id: encodePayload({ kind: "agent", orderId, action: r.action }), title: r.title })),
  };
}

async function alertTeam(orderId: string, reason: string, deps: AgentDeps, conversationId?: string | null): Promise<void> {
  await deps.store.flagOrder(orderId, reason).catch((e) => deps.log("automation: flag failed", { orderId, error: String(e) }));
  await deps.app
    .alert?.({ title: "التوصيل", body: reason, orderId, conversationId: conversationId ?? null })
    .catch((e) => deps.log("automation: alert push failed", { orderId, error: e instanceof Error ? e.message : String(e) }));
}

/** Details + the «تحديث الحالة» list to the agent holding the order. */
export async function sendDetails(agent: Agent, o: AgentOrder, settings: AutomationSettings, deps: AgentDeps, heading?: string, template?: TemplateMessage | null) {
  return say(agent, detailsText(o, heading), settings, deps, { interactive: statusList(o.id), purpose: "agent_details", template: template ?? null });
}

async function offerTo(agent: Agent, o: AgentOrder, settings: AutomationSettings, deps: AgentDeps): Promise<void> {
  const r = await say(agent, offerText(o), settings, deps, {
    purpose: "agent_offer",
    interactive: {
      type: "buttons",
      buttons: [
        { id: encodePayload({ kind: "agent", orderId: o.id, action: "acc" }), title: "أقبل الطلب" },
        { id: encodePayload({ kind: "agent", orderId: o.id, action: "rej" }), title: "أرفض" },
      ],
    },
  });
  await deps.store.recordOffer?.(o.id, agent.id, r.ok ? r.wamid : null, r.ok ? null : `${r.reason}${r.error ? `: ${r.error}` : ""}`);
}

/** F.3 — offers a confirmed order to every available agent (once). */
export async function dispatchOrder(orderId: string, settings: AutomationSettings, deps: AgentDeps): Promise<"offered" | "no_agent" | "skipped"> {
  const s = deps.store;
  if (!s.markOffered || !s.availableAgents || !s.agentOrder) return "skipped";
  if (!(await s.markOffered(orderId))) return "skipped";
  const o = await s.agentOrder(orderId);
  if (!o) return "skipped";
  const agents = await s.availableAgents();
  if (!agents.length) {
    if (await s.markDispatchAlerted?.(orderId)) await alertTeam(orderId, "طلب مؤكد ولا يوجد مندوب متاح", deps, (o as { wa_conversation_id?: string }).wa_conversation_id);
    return "no_agent";
  }
  for (const a of agents) await offerTo(a, o, settings, deps);
  return "offered";
}

/** The tick part of E/F. */
export async function runDispatchTick(settings: AutomationSettings, deps: AgentDeps): Promise<Record<string, unknown>> {
  if (!settings.agents_dispatch_enabled) return { state: "off" };
  const s = deps.store;
  const out = { reset: 0, offered: 0, no_agent: 0, timed_out: 0, postponed_due: 0 };
  out.reset = (await s.resetAvailability?.()) ?? 0;
  const due = (await s.dispatchDue?.(20)) ?? { to_offer: [], timed_out: [], postponed_due: [] };
  for (const id of due.to_offer) {
    const r = await dispatchOrder(id, settings, deps);
    if (r === "offered") out.offered += 1;
    else if (r === "no_agent") out.no_agent += 1;
  }
  for (const id of due.timed_out) {
    if (await s.markDispatchAlerted?.(id)) {
      out.timed_out += 1;
      await alertTeam(id, `لم يقبل أي مندوب الطلب خلال ${settings.dispatch_timeout_minutes} دقائق`, deps);
    }
  }
  for (const id of due.postponed_due) {
    if (!(await s.markPostponedNotified?.(id))) continue;
    const o = await s.agentOrder?.(id);
    const agent = o?.delivery_agent_id ? await agentById(o.delivery_agent_id, deps) : null;
    if (!o || !agent) continue;
    out.postponed_due += 1;
    const r = await sendDetails(agent, o, settings, deps, "⏰ *موعد الطلب المؤجل*", {
      name: TEMPLATES.agentPostponedDue,
      language: "ar",
      bodyParams: [o.product_name, o.delivery_area ?? "—"],
    });
    if (!r.ok) await alertTeam(id, "تعذّر تذكير المندوب بطلب مؤجل حان موعده", deps);
  }
  return out;
}

async function agentById(id: string, deps: AgentDeps): Promise<Agent | null> {
  // Agents are few: the available list or the phone lookup is enough; read the order's agent through its phone.
  const list = (await deps.store.availableAgents?.()) ?? [];
  const hit = list.find((a) => a.id === id);
  if (hit) return hit;
  return (await deps.store.agentById?.(id)) ?? null;
}

export type AgentInput = { conversationId: string; messageId: string | null; waId: string | null; payload: string | null };

/** A message from an agent's number (routed here by ycloud-webhook; never the sales bot). */
export async function handleAgentMessage(input: AgentInput, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
  if (!input.waId || !deps.store.agentByPhone) return "not_agent";
  const agent = await deps.store.agentByPhone(input.waId);
  if (!agent) return "not_agent";
  const s = deps.store;
  const p = parsePayload(input.payload);
  const text = !p && input.messageId ? await deps.messageText(input.messageId) : null;

  const goOn = async () => {
    await s.setAgentAvailable?.(agent.id, true);
    await say(agent, T.nowOn, settings, deps, {
      interactive: { type: "buttons", buttons: [{ id: encodePayload({ kind: "agent_off" }), title: "إنهاء العمل" }] },
    });
    // Orders nobody took yet go to the agent who just started.
    for (const id of (await s.openOffers?.()) ?? []) {
      const o = await s.agentOrder?.(id);
      if (o) await offerTo({ ...agent, is_available: true }, o, settings, deps);
    }
    return "available";
  };
  const goOff = async () => {
    await s.setAgentAvailable?.(agent.id, false);
    await say(agent, T.nowOff, settings, deps, {
      interactive: { type: "buttons", buttons: [{ id: encodePayload({ kind: "agent_on" }), title: "بدء العمل" }] },
    });
    return "unavailable";
  };

  if (p?.kind === "agent_on") return goOn();
  if (p?.kind === "agent_off") return goOff();

  if (!p) {
    // A typed answer to our question (amount, date) comes first.
    const session = await s.session?.(agent.id);
    if (session && text) return typedAnswer(agent, session, text, settings, deps);
    if (agentStartWord(text)) return goOn();
    if (agentStopWord(text)) return goOff();
    if (!agent.is_available) {
      await say(agent, T.welcomeOff, settings, deps, {
        interactive: { type: "buttons", buttons: [{ id: encodePayload({ kind: "agent_on" }), title: "بدء العمل" }] },
      });
      return "welcome";
    }
    await say(agent, T.onHelp, settings, deps);
    return "help";
  }

  if (p.kind !== "agent" && p.kind !== "agent_postpone" && p.kind !== "agent_date" && p.kind !== "agent_amount" && p.kind !== "agent_cancel") {
    return "not_agent_payload";
  }
  const orderId = p.orderId;

  if (p.kind === "agent" && p.action === "acc") {
    const r = (await s.claim?.(orderId, agent.id)) ?? "not_open";
    if (r === "taken") {
      await say(agent, T.taken, settings, deps);
      return "taken";
    }
    if (r === "not_open") {
      await say(agent, T.notOpen, settings, deps);
      return "not_open";
    }
    const o = await s.agentOrder?.(orderId);
    if (o) await sendDetails(agent, o, settings, deps);
    return "won";
  }
  if (p.kind === "agent" && p.action === "rej") {
    await s.rejectOffer?.(orderId, agent.id);
    await say(agent, T.rejected, settings, deps);
    return "rejected";
  }

  const o = await s.agentOrder?.(orderId);
  if (!o) {
    await say(agent, T.notOpen, settings, deps);
    return "not_open";
  }
  if (o.delivery_agent_id !== agent.id) {
    await say(agent, T.notYours, settings, deps);
    return "not_yours";
  }
  const stale = async () => {
    await say(agent, T.stale, settings, deps);
    return "stale";
  };

  if (p.kind === "agent") {
    switch (p.action) {
      case "status":
        await sendDetails(agent, o, settings, deps);
        return "details";
      case "na":
        return noAnswer(agent, o, settings, deps);
      case "pp": {
        if (!agentMayAct("pp", o.delivery_state)) return stale();
        await say(agent, "متى تريد التأجيل؟", settings, deps, {
          interactive: {
            type: "list",
            button: "اختر الموعد",
            sectionTitle: "التأجيل",
            rows: [
              ...postponeOptions(deps.now()).map((x) => ({ id: encodePayload({ kind: "agent_postpone", orderId, option: x.option }), title: x.title })),
              { id: encodePayload({ kind: "agent_postpone", orderId, option: "other" }), title: "تاريخ آخر" },
            ],
          },
        });
        return "postpone_menu";
      }
      case "dl": {
        if (!agentMayAct("dl", o.delivery_state)) return stale();
        if (o.is_interior) return ship(agent, o, settings, deps);
        await say(agent, `المبلغ: *${fmtAmount(o.total_price)} أوقية*`, settings, deps, {
          interactive: {
            type: "buttons",
            buttons: [
              { id: encodePayload({ kind: "agent", orderId, action: "amt_ok" }), title: "المبلغ صحيح" },
              { id: encodePayload({ kind: "agent", orderId, action: "amt_diff" }), title: "مبلغ مختلف" },
            ],
          },
        });
        return "amount_question";
      }
      case "amt_ok":
        if (!agentMayAct("dl", o.delivery_state)) return stale();
        return ship(agent, o, settings, deps);
      case "amt_diff":
        if (!agentMayAct("dl", o.delivery_state)) return stale();
        await s.setSession?.(agent.id, { order_id: orderId, kind: "amount", failures: 0 });
        await say(agent, T.askAmount, settings, deps);
        return "ask_amount";
      case "cx":
        if (!agentMayAct("cx", o.delivery_state)) return stale();
        await say(agent, "ما سبب الإلغاء؟", settings, deps, {
          interactive: {
            type: "list",
            button: "سبب الإلغاء",
            sectionTitle: "الأسباب",
            rows: CANCEL_REASONS.map((c) => ({ id: encodePayload({ kind: "agent_cancel", orderId, reason: c.code }), title: c.title })),
          },
        });
        return "cancel_menu";
      default:
        return "ignored";
    }
  }
  if (p.kind === "agent_postpone") {
    if (!agentMayAct("pp", o.delivery_state)) return stale();
    if (p.option === "other") {
      await s.setSession?.(agent.id, { order_id: orderId, kind: "date", failures: 0 });
      await say(agent, T.askDate, settings, deps);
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
  if (p.kind === "agent_amount") {
    if (!agentMayAct("dl", o.delivery_state)) return stale();
    if (!deps.app.setPrice) return "failed";
    const r = await deps.app.setPrice({ orderId, total: p.amount, agentId: agent.id, source: "agent" });
    if (!r.ok) {
      await alertTeam(orderId, `تعذّر تحديث المبلغ الذي أدخله المندوب (${p.amount})`, deps);
      await say(agent, T.failed, settings, deps);
      return "failed";
    }
    return ship(agent, { ...o, total_price: p.amount }, settings, deps);
  }
  // agent_cancel
  if (!agentMayAct("cx", o.delivery_state)) return stale();
  return cancel(agent, o, p.reason, settings, deps);
}

async function typedAnswer(agent: Agent, session: NonNullable<Awaited<ReturnType<NonNullable<AutomationStore["session"]>>>>, text: string, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
  const s = deps.store;
  const orderId = session.order_id;
  const fail = async (again: string) => {
    const failures = session.failures + 1;
    if (failures >= 2) {
      await s.setSession?.(agent.id, null);
      await alertTeam(orderId, session.kind === "amount" ? "المندوب لم يُدخل المبلغ بشكل مفهوم مرتين" : "المندوب لم يُدخل تاريخ التأجيل بشكل مفهوم مرتين", deps);
      await say(agent, T.giveUp, settings, deps);
      return "gave_up";
    }
    await s.setSession?.(agent.id, { ...session, failures });
    await say(agent, again, settings, deps);
    return "retry";
  };
  if (session.kind === "amount") {
    const n = parseAmount(text);
    if (n === null) return fail(T.badAmount);
    await s.setSession?.(agent.id, null);
    await say(agent, `المبلغ المستلم: *${fmtAmount(n)} أوقية*؟`, settings, deps, {
      interactive: {
        type: "buttons",
        buttons: [
          { id: encodePayload({ kind: "agent_amount", orderId, amount: Math.round(n) }), title: "تأكيد" },
          { id: encodePayload({ kind: "agent", orderId, action: "amt_diff" }), title: "إعادة الكتابة" },
        ],
      },
    });
    return "confirm_amount";
  }
  const at = parseAgentDate(text, deps.now());
  if (at === null) return fail(T.badDate);
  await s.setSession?.(agent.id, null);
  await say(agent, `التأجيل إلى *${fmtWhen(at)}*؟`, settings, deps, {
    interactive: {
      type: "buttons",
      buttons: [
        { id: encodePayload({ kind: "agent_date", orderId, at }), title: "تأكيد" },
        { id: encodePayload({ kind: "agent_postpone", orderId, option: "other" }), title: "تاريخ آخر" },
      ],
    },
  });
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
  const c = (o as AgentOrder & { conversation?: { wa_id: string | null; wa_user_id: string | null; opted_out: boolean } | null }).conversation;
  const customerPhone = c?.wa_id ?? (o.phone ? o.phone.replace(/\D/g, "") : null);
  let told = false;
  if (customerPhone && !c?.opted_out) {
    const r = await autoSend(
      {
        to: { phone: customerPhone, userId: c?.wa_user_id ?? null },
        text: T.customerCalling,
        purpose: "agent_calling",
        externalId: `calling-${o.id}-${attempts}`,
        template: { name: TEMPLATES.customerAgentCalling, language: "ar", bodyParams: [o.product_name] },
        extraRaw: { order_id: o.id },
      },
      settings,
      deps,
    );
    told = r.ok;
    if (!r.ok && r.reason === "window_closed") await alertTeam(o.id, "الزبون لم يرد على المندوب ونافذة واتساب مغلقة (القالب غير معتمد)", deps, (o as { wa_conversation_id?: string }).wa_conversation_id);
  }
  if (attempts >= 2) {
    await alertTeam(o.id, `الزبون لم يرد على المندوب (${attempts} محاولات)`, deps, (o as { wa_conversation_id?: string }).wa_conversation_id);
    await say(agent, T.noAnswerTeam, settings, deps, { interactive: statusList(o.id) });
    return "no_answer_team";
  }
  await say(agent, told ? T.noAnswerDone : "تم ✅ سجّلنا أن الزبون لم يرد.", settings, deps, { interactive: statusList(o.id) });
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
  await say(agent, `تم التأجيل إلى *${fmtWhen(at)}* ✅\nسنذكّرك بالطلب في موعده.`, settings, deps);
  return "postponed";
}

async function ship(agent: Agent, o: AgentOrder, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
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
  await say(agent, o.is_interior ? T.deliveredInterior : T.delivered, settings, deps);
  return "delivered";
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
  await say(agent, T.cancelled, settings, deps);
  return "cancelled";
}

/** B → F: the staff changed the price of an order an agent holds. */
export async function notifyPriceUpdate(orderId: string, settings: AutomationSettings, deps: AgentDeps): Promise<string> {
  if (!settings.agents_dispatch_enabled) return "off";
  const o = await deps.store.agentOrder?.(orderId);
  if (!o?.delivery_agent_id || !["accepted", "no_answer", "postponed"].includes(o.delivery_state ?? "")) return "no_agent";
  const agent = await agentById(o.delivery_agent_id, deps);
  if (!agent) return "no_agent";
  const r = await say(agent, `تحديث المبلغ: *${fmtAmount(o.total_price)} أوقية*\n📦 ${o.product_name} — ${o.delivery_area ?? ""}`, settings, deps, {
    purpose: "agent_price_update",
  });
  return r.ok ? "sent" : r.reason;
}
