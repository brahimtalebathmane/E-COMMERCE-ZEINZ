/**
 * Automation A (customer side): the order summary with "تأكيد الطلب ✅" /
 * "تعديل الطلب", its reminders and the taps on our customer buttons.
 *
 * Every tap is idempotent: the payload carries the order (or offer) id, the
 * server checks the transition is allowed from the CURRENT state, and a
 * repeated or late tap gets a polite answer and changes nothing.
 */
import type { AppClient, UpsellAnswer } from "../bot/types.ts";
import {
  confirmSummaryText,
  encodePayload,
  fmtAmount,
  langOf,
  parsePayload,
  orderLinesOf,
  planConfirm,
  productLabel,
  withInteriorNotice,
  isInteriorOrder,
  type AutomationSettings,
  type OrderBrief,
} from "./logic.ts";
import { autoSend, type AutoResult, type SendDeps } from "./send.ts";
import { t, type Lang } from "./texts.ts";
import type { AutomationStore } from "./store.ts";
import { notifyAddOnAccepted, notifyAgentCancelled } from "./agents.ts";
import { usageVideoBeforeSummary } from "./video.ts";
import { piecesOf } from "./lines.ts";
import { handlePromoReason, handlePromoTap, handleStopPromo, type PromoOutcome } from "./promo.ts";
import { STOP_PROMO_PAYLOAD } from "./logic.ts";

export type CustomerDeps = SendDeps & {
  store: AutomationStore;
  app: AppClient;
  upsellRespond?: (eventId: string, accept: boolean) => Promise<UpsellAnswer>;
  /** Section 12: the usage video's wait (tests pass a fast sleep / a short wait). */
  sleep?: (ms: number) => Promise<void>;
  videoWaitMs?: number;
};

/** The customer service window, with the same 10-minute margin as the rest of the code. */
export const WINDOW_MS = 24 * 60 * 60 * 1000 - 10 * 60 * 1000;

// 160: «تأكيد الطلب» always works while the order is open, also after «تعديل الطلب» (edit_requested, older orders).
const OPEN_CONFIRM_STATES = ["awaiting", "reminded_1", "reminded_2", "call_list", "edit_requested"];

function windowOpen(o: OrderBrief, nowMs: number): boolean {
  const last = o.conversation?.last_customer_message_at ? Date.parse(o.conversation.last_customer_message_at) : NaN;
  return Number.isFinite(last) && nowMs - last < WINDOW_MS;
}

/** 140: what makes an updated summary a new message (the outbound de-duplication keys on externalId). */
function updateKey(o: OrderBrief): string {
  const lines = orderLinesOf(o);
  return `u${lines.length}-${piecesOf(lines)}-${Math.round(Number(o.total_price) * 100)}`;
}

/**
 * Sends the summary + the two buttons (reminder 0 = the first one). The first
 * send sets confirm_state = awaiting; reminders move it on. Returns the send
 * result, or a reason when nothing was sent. `update` (140): the summary again
 * after add_to_order changed the pending order (new products' videos first; it
 * waits for the customer's confirmation again).
 */
export async function sendOrderConfirmation(
  orderId: string,
  settings: AutomationSettings,
  deps: CustomerDeps,
  opts: { reminder?: 0 | 1 | 2; fallbackText?: string; update?: boolean; locationKey?: string } = {},
): Promise<AutoResult | { ok: false; reason: string }> {
  const reminder = opts.update ? 0 : (opts.reminder ?? 0);
  const update = opts.update === true;
  const o = await deps.store.orderBrief(orderId);
  if (!o || o.deleted || o.status !== "pending") return { ok: false, reason: "not_pending" };
  const c = o.conversation;
  if (!c || c.opted_out) return { ok: false, reason: "no_conversation" };
  if (reminder > 0 && !windowOpen(o, deps.now())) return { ok: false, reason: "window_closed" };
  // Reminders: claim the step first (compare-and-set) so two overlapping ticks never both send it.
  if (reminder > 0) {
    const claimed = await deps.store.setConfirmState(
      orderId,
      reminder === 1 ? ["awaiting"] : ["awaiting", "reminded_1"],
      reminder === 1 ? "reminded_1" : "reminded_2",
      true,
    );
    if (!claimed) return { ok: false, reason: "already_sent" };
  }
  const lang = langOf(c.language);
  const b = t(lang).buttons;
  // Section 12: the usage video goes first; the summary waits for it (sent, or 10 s).
  if (reminder === 0 && settings.usage_video_enabled) {
    const v = await usageVideoBeforeSummary(orderId, { phone: c.wa_id, userId: c.wa_user_id }, c.language, settings, deps, { update });
    if (v !== "none" && v !== "off") deps.log("automation: usage video before the summary", { orderId, result: v });
  }
  const r = await autoSend(
    {
      to: { phone: c.wa_id, userId: c.wa_user_id },
      text: confirmSummaryText(o, deps.now(), reminder, lang, { update }),
      interactive: {
        type: "buttons",
        buttons: [
          { id: encodePayload({ kind: "confirm", orderId, choice: "ok" }), title: b.confirm },
          { id: encodePayload({ kind: "confirm", orderId, choice: "edit" }), title: b.edit },
        ],
      },
      // The first message replaces the bot's own confirmation text, which goes instead if the buttons fail.
      fallbackText: opts.fallbackText,
      purpose: update ? "confirm_buttons_update" : reminder ? `confirm_reminder_${reminder}` : opts.locationKey ? "confirm_buttons_location" : "confirm_buttons",
      // 150: a new location on a pending order sends the summary again (a new key per location message).
      externalId: update
        ? `confirm-${orderId}-0-${updateKey(o)}`
        : opts.locationKey && reminder === 0
          ? `confirm-${orderId}-0-loc-${opts.locationKey}`
          : `confirm-${orderId}-${reminder}`,
      extraRaw: { order_id: orderId },
    },
    settings,
    deps,
  );
  if (!r.ok) return r;
  if (reminder === 0) await deps.store.setConfirmState(orderId, null, "awaiting");
  // 150: the summary sent again for a new location: the order waits for «تأكيد الطلب» again (also after «تعديل الطلب»).
  if (reminder === 0 && opts.locationKey) await deps.store.setConfirmState(orderId, ["edit_requested", "reminded_1", "reminded_2", "call_list"], "awaiting");
  return r;
}

/**
 * 140: the updated summary of a CONFIRMED order after add_to_order: the new
 * products' videos, then the summary without buttons (the order stays confirmed).
 */
export async function sendOrderUpdate(
  orderId: string,
  settings: AutomationSettings,
  deps: CustomerDeps,
): Promise<AutoResult | { ok: false; reason: string }> {
  const o = await deps.store.orderBrief(orderId);
  if (!o || o.deleted || o.status !== "confirmed") return { ok: false, reason: "not_confirmed" };
  const c = o.conversation;
  if (!c || c.opted_out) return { ok: false, reason: "no_conversation" };
  const lang = langOf(c.language);
  if (settings.usage_video_enabled) {
    const v = await usageVideoBeforeSummary(orderId, { phone: c.wa_id, userId: c.wa_user_id }, c.language, settings, deps, { update: true });
    if (v !== "none" && v !== "off") deps.log("automation: usage video before the update", { orderId, result: v });
  }
  return autoSend(
    {
      to: { phone: c.wa_id, userId: c.wa_user_id },
      text: confirmSummaryText(o, deps.now(), 0, lang, { update: true, buttons: false }),
      purpose: "order_update",
      externalId: `update-${orderId}-${updateKey(o)}`,
      extraRaw: { order_id: orderId },
    },
    settings,
    deps,
  );
}

/** 140: after add_to_order — pending: the summary again with the buttons; confirmed: without them. */
export async function sendOrderUpdated(
  orderId: string,
  settings: AutomationSettings,
  deps: CustomerDeps,
  opts: { fallbackText?: string } = {},
): Promise<AutoResult | { ok: false; reason: string }> {
  const o = await deps.store.orderBrief(orderId);
  if (!o || o.deleted) return { ok: false, reason: "not_open" };
  if (o.status === "pending") return sendOrderConfirmation(orderId, settings, deps, { update: true, fallbackText: opts.fallbackText });
  if (o.status === "confirmed") return sendOrderUpdate(orderId, settings, deps);
  return { ok: false, reason: "not_open" };
}

/** Section 9: an order that needs a call (the customer never tapped «تأكيد الطلب»). */
async function callListAlert(orderId: string, deps: CustomerDeps): Promise<void> {
  const o = await deps.store.orderBrief(orderId).catch(() => null);
  if (!o) return;
  const code = o.short_code ? `#${o.short_code}` : `#${o.id.slice(0, 6).toUpperCase()}`;
  await deps.app
    .alert?.({
      title: "قائمة الاتصال",
      body: `📞 ${code}، ${productLabel(o)}${o.delivery_area ? `، ${o.delivery_area}` : ""}: لم يؤكد الزبون، اتصل به`,
      orderId: o.id,
      conversationId: o.wa_conversation_id,
      kind: "call_list",
    })
    .catch((e) => deps.log("automation: call list push failed", { orderId: o.id, error: e instanceof Error ? e.message : String(e) }));
}

export type ConfirmTickSummary = { reminded: number; call_list: number; skipped: number };

/** Reminders after 5 / 30 minutes, then the call list (orders the team calls). */
export async function runConfirmReminders(settings: AutomationSettings, deps: CustomerDeps, limit = 50): Promise<ConfirmTickSummary> {
  const out: ConfirmTickSummary = { reminded: 0, call_list: 0, skipped: 0 };
  if (!settings.confirm_buttons_enabled) return out;
  for (const o of await deps.store.confirmDue(limit)) {
    const step = planConfirm(o, settings, deps.now());
    if (!step) continue;
    try {
      if (step === "call_list") {
        if (await deps.store.setConfirmState(o.id, ["awaiting", "reminded_1", "reminded_2"], "call_list")) {
          out.call_list += 1;
          await callListAlert(o.id, deps);
        }
        continue;
      }
      const r = await sendOrderConfirmation(o.id, settings, deps, { reminder: step === "remind_1" ? 1 : 2 });
      if (r.ok) out.reminded += 1;
      else {
        out.skipped += 1;
        // No reminder possible (window closed, opted out, test mode): straight to the call list.
        if (r.reason !== "not_pending" && r.reason !== "already_sent") {
          if (await deps.store.setConfirmState(o.id, ["awaiting", "reminded_1", "reminded_2"], "call_list")) await callListAlert(o.id, deps);
        }
      }
    } catch (e) {
      out.skipped += 1;
      deps.log("automation: reminder failed", { orderId: o.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

/** 146: messageId = the inbound tap (wa_messages id), so a repeated event is handled once. */
export type ButtonInput = { conversationId: string; waId: string | null; payload: string | null; messageId?: string | null };

export type ButtonOutcome =
  | "confirmed"
  | "already_confirmed"
  | "not_open"
  | "edit_requested"
  | "upsell_accepted"
  | "upsell_declined"
  | "upsell_already"
  | "area_out"
  | "cancelled"
  | "cancel_kept"
  | "cancel_already"
  | "cancel_delivered"
  | "cancel_team"
  | "feedback_satisfied"
  | "feedback_problem"
  | "not_ours"
  | "failed"
  | PromoOutcome;

/** A customer tapped one of our buttons (routed here by ycloud-webhook instead of the sales bot). */
export async function handleCustomerButton(input: ButtonInput, settings: AutomationSettings, deps: CustomerDeps): Promise<ButtonOutcome> {
  // 141: the stop-promotions button (templates and «إيقاف كل العروض»), and the promo templates' two buttons.
  if (input.payload === STOP_PROMO_PAYLOAD) return handleStopPromo(input, settings, deps);
  const p = parsePayload(input.payload);
  if (p?.kind === "promo") return handlePromoTap(input, p.recipientId, p.answer, settings, deps);
  if (p?.kind === "promo_reason") return handlePromoReason(input, p.recipientId, p.reason, settings, deps);
  const to = { phone: input.waId, userId: null };
  const lang: Lang = langOf(await deps.store.conversationLanguage?.(input.conversationId).catch(() => null));
  const TEXTS = t(lang);
  const reply = (text: string, purpose: string) =>
    autoSend({ to, text, purpose, externalId: `btn-${input.conversationId}-${deps.now()}` }, settings, deps);

  if (!p) return "not_ours";
  if (p.kind === "area_out") {
    await reply(TEXTS.areaOut, "area_out");
    return "area_out";
  }

  if (p.kind === "upsell") {
    if (!deps.upsellRespond) return "failed";
    const r = await deps.upsellRespond(p.eventId, p.accept);
    if (!r.ok) {
      await reply(TEXTS.upsellAlready, "upsell_answer");
      return "upsell_already";
    }
    if (!p.accept) {
      await reply(TEXTS.upsellDeclined, "upsell_answer");
      return "upsell_declined";
    }
    const productName = r.product_name ?? (lang === "fr" ? "Le produit" : "المنتج");
    const lines = [TEXTS.upsellAdded(productName)];
    // 117: one more piece of the ordered product — the order line now reads × 2.
    if (r.same_product && r.quantity) lines.push(`📦 ${productName} × ${r.quantity}`);
    if (r.total !== undefined) lines.push(TEXTS.upsellNewTotal(fmtAmount(r.total)));
    lines.push(TEXTS.upsellFreeDelivery);
    await reply(lines.join("\n"), "upsell_answer");
    // 117: an agent already holding the order gets the new quantity / lines and total.
    if (r.order_id) {
      await notifyAddOnAccepted(r.order_id, settings, deps).catch((e) =>
        deps.log("automation: agent add-on notice failed", { orderId: r.order_id, error: e instanceof Error ? e.message : String(e) }),
      );
    }
    return "upsell_accepted";
  }

  if (p.kind === "feedback") return customerFeedback(input, p.orderId, p.satisfied, settings, deps);

  if (p.kind === "cancel") return customerCancel(input, p.orderId, p.confirm, settings, deps, lang, reply);

  if (p.kind === "edit_field") return editFieldPicked(input, p.orderId, p.field, settings, deps, lang, reply);

  if (p.kind !== "confirm") return "not_ours";
  const o = await deps.store.orderBrief(p.orderId);
  // Every message about an interior order carries the «not paid on delivery» notice (brief 2026-12-04).
  const about = (text: string) => withInteriorNotice(text, o, lang);
  // The order must belong to the chat that tapped (an id copied elsewhere does nothing).
  if (!o || o.deleted || o.wa_conversation_id !== input.conversationId) {
    await reply(TEXTS.notOpen, "confirm_answer");
    return "not_open";
  }

  if (p.choice === "edit") {
    // 160: «تعديل الطلب» opens a list (المكان، الكمية، وقت التوصيل، السعر، ضغطت بالخطأ). The order keeps
    // its status (a confirmed order stays confirmed, «تأكيد الطلب» still works): the bot applies the change.
    if (!["pending", "no_answer", "customer_postponed", "confirmed"].includes(o.status)) {
      await reply(TEXTS.notOpen, "confirm_answer");
      return "not_open";
    }
    const m = TEXTS.editMenu;
    const fields = ["place", "quantity", "time", "price", "mistake"] as const;
    await autoSend(
      {
        to,
        text: m.body,
        interactive: {
          type: "list",
          button: m.button,
          sectionTitle: m.section,
          rows: fields.map((f) => ({ id: encodePayload({ kind: "edit_field", orderId: o.id, field: f }), title: m.rows[f] })),
        },
        fallbackText: isInteriorOrder(o) ? about(TEXTS.edit) : TEXTS.editLocation,
        purpose: "edit_menu",
        externalId: `edit-menu-${o.id}-${deps.now()}`,
        extraRaw: { order_id: o.id },
      },
      settings,
      deps,
    );
    return "edit_requested";
  }

  // "تأكيد الطلب"
  if (o.status === "confirmed" || o.status === "shipped") {
    await reply(about(TEXTS.alreadyConfirmed), "confirm_answer");
    return "already_confirmed";
  }
  // 160: «لا يرد» / «مؤجل» before confirmation: the customer's tap confirms too (same path).
  const openUnconfirmed = o.status === "no_answer" || o.status === "customer_postponed";
  if (!openUnconfirmed && (o.status !== "pending" || (o.confirm_state && !OPEN_CONFIRM_STATES.includes(o.confirm_state)))) {
    await reply(TEXTS.notOpen, "confirm_answer");
    return "not_open";
  }
  if (!deps.app.orderAction) return "failed";
  const r = await deps.app.orderAction({ action: "confirm", orderId: o.id });
  if (!r.ok) {
    const again = await deps.store.orderBrief(o.id);
    if (again?.status === "confirmed") {
      await reply(about(TEXTS.alreadyConfirmed), "confirm_answer");
      return "already_confirmed";
    }
    deps.log("automation: confirm refused", { orderId: o.id, error: r.error });
    await deps.store.flagOrder(o.id, `تعذر التأكيد الآلي: ${r.error}`);
    await reply(about(TEXTS.failed), "confirm_answer");
    return "failed";
  }
  await deps.store.setConfirmState(o.id, OPEN_CONFIRM_STATES, "confirmed");
  await reply(about(TEXTS.confirmed), "confirm_answer");
  return "confirmed";
}

/**
 * 160: the row picked in the «تعديل الطلب» list. Nothing changes here: the
 * answer asks for the new value, and the bot applies it (update_order for the
 * place and the quantity, postpone_order for the time, the negotiation rule for
 * the price). «ضغطت بالخطأ»: the order stays as it is.
 */
async function editFieldPicked(
  input: ButtonInput,
  orderId: string,
  field: "place" | "quantity" | "time" | "price" | "mistake",
  settings: AutomationSettings,
  deps: CustomerDeps,
  lang: Lang,
  reply: (text: string, purpose: string) => Promise<unknown>,
): Promise<ButtonOutcome> {
  const x = t(lang);
  const o = await deps.store.orderBrief(orderId);
  if (!o || o.deleted || o.wa_conversation_id !== input.conversationId || !["pending", "no_answer", "customer_postponed", "confirmed"].includes(o.status)) {
    await reply(x.notOpen, "edit_answer");
    return "not_open";
  }
  let text = x.editAsk[field];
  if (field === "mistake" && o.status === "pending") text = `${text}\n${x.pressConfirm}`;
  if (field === "place" && isInteriorOrder(o)) text = withInteriorNotice(text, o, lang);
  await autoSend(
    { to: { phone: input.waId, userId: null }, text, purpose: `edit_${field}`, externalId: `edit-${orderId}-${field}-${deps.now()}`, extraRaw: { order_id: orderId } },
    settings,
    deps,
  );
  return "edit_requested";
}

/**
 * 118: «راضٍ عن الخدمة» / «عندي مشكلة» under the invoice. A problem hands the chat
 * to the team like the bot's handoff_to_human (mode human, no end) and pushes it;
 * «شكوى» in the reason keeps the chat with the team (wa_human_resume_due, 110).
 */
async function customerFeedback(
  input: ButtonInput,
  orderId: string,
  satisfied: boolean,
  settings: AutomationSettings,
  deps: CustomerDeps,
): Promise<ButtonOutcome> {
  const r = await deps.store.invoiceFeedback?.(orderId, input.conversationId, satisfied ? "satisfied" : "problem");
  if (!r) return "not_open";
  const TEXTS = t(langOf(r.language));
  const answer = (text: string) =>
    autoSend(
      {
        to: { phone: input.waId, userId: null },
        text,
        purpose: "feedback_answer",
        externalId: `btn-${input.conversationId}-${deps.now()}`,
        extraRaw: { order_id: orderId },
      },
      settings,
      deps,
    );
  if (satisfied) {
    if (r.changed) await answer(TEXTS.feedbackThanks);
    return "feedback_satisfied";
  }
  const code = r.code ? `#${r.code}` : `#${orderId.slice(0, 6).toUpperCase()}`;
  // The chat first (so the sales bot never answers the description), then the push, then the reply.
  await deps.store.patchConversation?.(input.conversationId, {
    mode: "human",
    human_until: null,
    needs_attention: true,
    attention_reason: `شكوى: الزبون لديه مشكلة بعد استلام الطلب ${code}`,
  });
  if (!r.changed) return "feedback_problem"; // tapped again: already reported and answered
  await deps.app
    .alert?.({
      title: "شكوى زبون بعد التسليم",
      body: `⚠️ ${code}، ${r.product_name ?? "—"}، ${r.customer_name?.trim() || "—"}: الزبون ضغط «عندي مشكلة»`,
      orderId,
      conversationId: input.conversationId,
      kind: "customer_problem",
    })
    .catch((e) => deps.log("automation: feedback push failed", { orderId, error: e instanceof Error ? e.message : String(e) }));
  await answer(TEXTS.feedbackAskProblem);
  return "feedback_problem";
}

export const CUSTOMER_CANCEL_NOTE = "ألغاه الزبون عبر واتساب";

/** The two buttons «نعم، ألغِ طلبي» / «لا، أريده» (the bot's request_order_cancellation, section 5). */
export async function sendCancelQuestion(
  conversationId: string,
  settings: AutomationSettings,
  deps: CustomerDeps,
): Promise<{ ok: boolean; messageId: string | null; reason?: string; state?: "ask" | "shipped" | "none" }> {
  const o = await deps.store.customerOrder?.(conversationId);
  if (!o) return { ok: false, messageId: null, reason: "no_order", state: "none" };
  if (o.status === "shipped") return { ok: false, messageId: null, reason: "shipped", state: "shipped" };
  const c = await deps.store.conversationLanguage?.(conversationId).catch(() => null);
  const brief = await deps.store.orderBrief(o.id);
  const conv = brief?.conversation;
  if (!conv || conv.opted_out) return { ok: false, messageId: null, reason: "no_conversation" };
  const cl = langOf(c ?? conv.language);
  const x = t(cl);
  const r = await autoSend(
    {
      to: { phone: conv.wa_id, userId: conv.wa_user_id },
      text: x.cancelQuestion(o.short_code ?? "", brief ? productLabel(brief, cl) : o.product_name),
      interactive: {
        type: "buttons",
        buttons: [
          { id: encodePayload({ kind: "cancel", orderId: o.id, confirm: true }), title: x.buttons.cancelYes },
          { id: encodePayload({ kind: "cancel", orderId: o.id, confirm: false }), title: x.buttons.cancelNo },
        ],
      },
      purpose: "cancel_question",
      externalId: `cancel-q-${o.id}-${deps.now()}`,
      extraRaw: { order_id: o.id },
    },
    settings,
    deps,
  );
  return r.ok ? { ok: true, messageId: r.messageId ?? null, state: "ask" } : { ok: false, messageId: null, reason: r.reason };
}

/**
 * Section 5: «نعم، ألغِ طلبي» → the app's cancel path (status history, Meta
 * event…), then who cancelled, the open offers closed, the agent who had
 * accepted told, the team told. Delivered (shipped) orders are never
 * cancelled here: the team takes over, as before. Repeated taps are answered
 * from the current state and change nothing.
 */
async function customerCancel(
  input: ButtonInput,
  orderId: string,
  confirm: boolean,
  settings: AutomationSettings,
  deps: CustomerDeps,
  lang: Lang,
  reply: (text: string, purpose: string) => Promise<unknown>,
): Promise<ButtonOutcome> {
  const x = t(lang);
  const o = await deps.store.orderBrief(orderId);
  if (!o || o.deleted || o.wa_conversation_id !== input.conversationId) {
    await reply(x.notOpen, "cancel_answer");
    return "not_open";
  }
  const handoff = async (reason: string) =>
    deps.app
      .notifyHandoff({ conversationId: input.conversationId, customerName: null, reason, kind: "notice" })
      .catch((e) => deps.log("automation: cancel push failed", { orderId, error: e instanceof Error ? e.message : String(e) }));
  if (o.status === "cancelled") {
    await reply(x.cancelAlready, "cancel_answer");
    return "cancel_already";
  }
  if (o.status === "shipped") {
    await reply(x.cancelDelivered, "cancel_answer");
    if (confirm) {
      await deps.store.flagOrder(o.id, "الزبون يريد إلغاء طلب سُلّم");
      await handoff("الزبون يريد إلغاء طلب سُلّم بالفعل");
    }
    return "cancel_delivered";
  }
  if (!confirm) {
    await reply(withInteriorNotice(x.cancelKept, o, lang), "cancel_answer");
    return "cancel_kept";
  }
  if (!settings.customer_cancel_enabled || !deps.app.orderAction) {
    // Switched off since the buttons went: the team handles it, as before.
    await deps.store.flagOrder(o.id, "الزبون طلب إلغاء الطلب");
    await handoff("الزبون طلب إلغاء الطلب");
    await reply(x.cancelTeam, "cancel_answer");
    return "cancel_team";
  }
  // 160: every cancellation ends as «ملغى» with its reason (a postponed or «لا يرد» order too).
  const r = await deps.app.orderAction({ action: "cancel", orderId: o.id, cancelSource: "customer", cancelReason: "changed_mind", cancelNote: CUSTOMER_CANCEL_NOTE });
  if (!r.ok) {
    deps.log("automation: customer cancel refused", { orderId: o.id, error: r.error });
    await deps.store.flagOrder(o.id, `تعذر الإلغاء الآلي: ${r.error}`);
    await handoff("الزبون طلب الإلغاء وتعذر الإلغاء الآلي");
    await reply(x.failed, "cancel_answer");
    return "failed";
  }
  if (r.unchanged) {
    await reply(x.cancelAlready, "cancel_answer");
    return "cancel_already";
  }
  await deps.store.markCancelSource?.(o.id, "customer", CUSTOMER_CANCEL_NOTE).catch(() => undefined);
  const after = (await deps.store.afterCustomerCancel?.(o.id).catch(() => null)) ?? null;
  await reply(x.cancelDone, "cancel_answer");
  const code = o.short_code ? `#${o.short_code}` : `#${o.id.slice(0, 6).toUpperCase()}`;
  const held = !!after?.agent_id && ["accepted", "no_answer", "postponed"].includes(after.delivery_state ?? "");
  if (held && after?.agent_id) {
    await notifyAgentCancelled(o.id, after.agent_id, settings, deps).catch((e) =>
      deps.log("automation: agent cancel notice failed", { orderId: o.id, error: e instanceof Error ? e.message : String(e) }),
    );
  }
  await deps.app
    .alert?.({
      title: "إلغاء من الزبون",
      body: `❌ الزبون ألغى ${code}، ${productLabel(o)}${held ? " (بعد قبول المندوب، أبلغناه)" : ""}`,
      orderId: o.id,
      conversationId: input.conversationId,
      kind: "customer_cancel",
    })
    .catch(() => undefined);
  return "cancelled";
}

/** The ten rows of "اختر مقاطعتك" (nine districts + outside Nouakchott), in the chat's language. */
export function areaRows(lang: Lang = "ar"): Array<{ id: string; title: string }> {
  const x = t(lang);
  return [
    ...x.districts.map((title, i) => ({ id: encodePayload({ kind: "area", index: i + 1 }), title })),
    { id: encodePayload({ kind: "area_out" }), title: x.outsideNouakchott },
  ];
}
