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
  CONFIRM_BUTTONS,
  confirmSummaryText,
  encodePayload,
  fmtAmount,
  NOUAKCHOTT_DISTRICTS,
  OUTSIDE_NOUAKCHOTT,
  parsePayload,
  planConfirm,
  type AutomationSettings,
  type OrderBrief,
} from "./logic.ts";
import { autoSend, type AutoResult, type SendDeps } from "./send.ts";
import type { AutomationStore } from "./store.ts";

export type CustomerDeps = SendDeps & {
  store: AutomationStore;
  app: AppClient;
  upsellRespond?: (eventId: string, accept: boolean) => Promise<UpsellAnswer>;
};

/** The customer service window, with the same 10-minute margin as the rest of the code. */
export const WINDOW_MS = 24 * 60 * 60 * 1000 - 10 * 60 * 1000;

const OPEN_CONFIRM_STATES = ["awaiting", "reminded_1", "reminded_2", "call_list"];

function windowOpen(o: OrderBrief, nowMs: number): boolean {
  const last = o.conversation?.last_customer_message_at ? Date.parse(o.conversation.last_customer_message_at) : NaN;
  return Number.isFinite(last) && nowMs - last < WINDOW_MS;
}

/**
 * Sends the summary + the two buttons (reminder 0 = the first one). The first
 * send sets confirm_state = awaiting; reminders move it on. Returns the send
 * result, or a reason when nothing was sent.
 */
export async function sendOrderConfirmation(
  orderId: string,
  settings: AutomationSettings,
  deps: CustomerDeps,
  opts: { reminder?: 0 | 1 | 2; fallbackText?: string } = {},
): Promise<AutoResult | { ok: false; reason: string }> {
  const reminder = opts.reminder ?? 0;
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
  const r = await autoSend(
    {
      to: { phone: c.wa_id, userId: c.wa_user_id },
      text: confirmSummaryText(o, deps.now(), reminder),
      interactive: {
        type: "buttons",
        buttons: [
          { id: encodePayload({ kind: "confirm", orderId, choice: "ok" }), title: CONFIRM_BUTTONS.ok },
          { id: encodePayload({ kind: "confirm", orderId, choice: "edit" }), title: CONFIRM_BUTTONS.edit },
        ],
      },
      // The first message replaces the bot's own confirmation text, which goes instead if the buttons fail.
      fallbackText: opts.fallbackText,
      purpose: reminder ? `confirm_reminder_${reminder}` : "confirm_buttons",
      externalId: `confirm-${orderId}-${reminder}`,
      extraRaw: { order_id: orderId },
    },
    settings,
    deps,
  );
  if (!r.ok) return r;
  if (reminder === 0) await deps.store.setConfirmState(orderId, null, "awaiting");
  return r;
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
        if (await deps.store.setConfirmState(o.id, ["awaiting", "reminded_1", "reminded_2"], "call_list")) out.call_list += 1;
        continue;
      }
      const r = await sendOrderConfirmation(o.id, settings, deps, { reminder: step === "remind_1" ? 1 : 2 });
      if (r.ok) out.reminded += 1;
      else {
        out.skipped += 1;
        // No reminder possible (window closed, opted out, test mode): straight to the call list.
        if (r.reason !== "not_pending" && r.reason !== "already_sent") {
          await deps.store.setConfirmState(o.id, ["awaiting", "reminded_1", "reminded_2"], "call_list");
        }
      }
    } catch (e) {
      out.skipped += 1;
      deps.log("automation: reminder failed", { orderId: o.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

export type ButtonInput = { conversationId: string; waId: string | null; payload: string | null };

export type ButtonOutcome =
  | "confirmed"
  | "already_confirmed"
  | "not_open"
  | "edit_requested"
  | "upsell_accepted"
  | "upsell_declined"
  | "upsell_already"
  | "area_out"
  | "not_ours"
  | "failed";

const TEXTS = {
  confirmed: "تم تأكيد طلبك ✅\nسيتصل بك المندوب قبل الوصول 📞",
  alreadyConfirmed: "طلبك مؤكد بالفعل 👍\nسيتصل بك المندوب قبل الوصول 📞",
  notOpen: "هذا الطلب لم يعد مفتوحاً. لأي سؤال، راسلنا هنا وسيرد عليك فريقنا 🌷",
  edit: "حسناً 👍 سيتواصل معك أحد أعضاء فريقنا لتعديل طلبك.",
  editAgain: "طلب التعديل مسجّل، سيتواصل معك فريقنا قريباً 👍",
  failed: "شكراً لك، سيتواصل معك أحد أعضاء فريقنا لتأكيد طلبك 🌷",
  upsellDeclined: "حسناً، شكراً لك 🌷",
  upsellAlready: "تم تسجيل ردك سابقاً 👍",
  areaOut: "اكتب من فضلك اسم ولايتك أو مدينتك 📍",
};

/** A customer tapped one of our buttons (routed here by ycloud-webhook instead of the sales bot). */
export async function handleCustomerButton(input: ButtonInput, settings: AutomationSettings, deps: CustomerDeps): Promise<ButtonOutcome> {
  const p = parsePayload(input.payload);
  const to = { phone: input.waId, userId: null };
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
    const lines = [`تمت إضافة *${r.product_name ?? "المنتج"}* إلى طلبك ✅`];
    if (r.total !== undefined) lines.push(`💰 المجموع الجديد: *${fmtAmount(r.total)} أوقية*`);
    lines.push("🚚 التوصيل مجاني مع طلبك");
    await reply(lines.join("\n"), "upsell_answer");
    return "upsell_accepted";
  }

  if (p.kind !== "confirm") return "not_ours";
  const o = await deps.store.orderBrief(p.orderId);
  // The order must belong to the chat that tapped (an id copied elsewhere does nothing).
  if (!o || o.deleted || o.wa_conversation_id !== input.conversationId) {
    await reply(TEXTS.notOpen, "confirm_answer");
    return "not_open";
  }

  if (p.choice === "edit") {
    if (o.status !== "pending" && o.status !== "confirmed") {
      await reply(TEXTS.notOpen, "confirm_answer");
      return "not_open";
    }
    const changed = await deps.store.setConfirmState(o.id, OPEN_CONFIRM_STATES.concat(["confirmed"]), "edit_requested");
    if (!changed) {
      await reply(TEXTS.editAgain, "confirm_answer");
      return "edit_requested";
    }
    await deps.store.flagOrder(o.id, "الزبون طلب تعديل الطلب");
    await deps.app
      .notifyHandoff({ conversationId: input.conversationId, customerName: null, reason: "الزبون ضغط «تعديل الطلب»", kind: "notice" })
      .catch((e) => deps.log("automation: edit push failed", { orderId: o.id, error: e instanceof Error ? e.message : String(e) }));
    await reply(TEXTS.edit, "confirm_answer");
    return "edit_requested";
  }

  // "تأكيد الطلب"
  if (o.status === "confirmed" || o.status === "shipped") {
    await reply(TEXTS.alreadyConfirmed, "confirm_answer");
    return "already_confirmed";
  }
  if (o.status !== "pending" || (o.confirm_state && !OPEN_CONFIRM_STATES.includes(o.confirm_state))) {
    await reply(o.confirm_state === "edit_requested" ? TEXTS.editAgain : TEXTS.notOpen, "confirm_answer");
    return "not_open";
  }
  if (!deps.app.orderAction) return "failed";
  const r = await deps.app.orderAction({ action: "confirm", orderId: o.id });
  if (!r.ok) {
    const again = await deps.store.orderBrief(o.id);
    if (again?.status === "confirmed") {
      await reply(TEXTS.alreadyConfirmed, "confirm_answer");
      return "already_confirmed";
    }
    deps.log("automation: confirm refused", { orderId: o.id, error: r.error });
    await deps.store.flagOrder(o.id, `تعذر التأكيد الآلي: ${r.error}`);
    await reply(TEXTS.failed, "confirm_answer");
    return "failed";
  }
  await deps.store.setConfirmState(o.id, OPEN_CONFIRM_STATES, "confirmed");
  await reply(TEXTS.confirmed, "confirm_answer");
  return "confirmed";
}

/** The ten rows of "اختر مقاطعتك" (nine districts + outside Nouakchott). */
export function areaRows(): Array<{ id: string; title: string }> {
  return [
    ...NOUAKCHOTT_DISTRICTS.map((title, i) => ({ id: encodePayload({ kind: "area", index: i + 1 }), title })),
    { id: encodePayload({ kind: "area_out" }), title: OUTSIDE_NOUAKCHOTT },
  ];
}
