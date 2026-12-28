/**
 * Automatic follow-ups (v6, phase 3): chats that went quiet after our message
 * get at most two fixed reminders per stage, without the model.
 *
 * Every 10 minutes (Netlify scheduled function → wa-bot `followups_tick`):
 *   wa_followup_candidates() → bot chats, last message ours, customer wrote
 *   < 23 h ago (WhatsApp's 24 h window), no order, not opted out, not locked
 *   → planFollowup() decides the stage from OUR last real message:
 *       A  the first reply ("لتأكيد طلبك، أرسل اسم مقاطعتك"), no area yet:
 *          +1 h [تذكير 1] (customer came 22:00–07:59 → [تذكير الصباح]), +20 h [تذكير أخير]
 *       B  ends with "هل نؤكد طلبك؟": +30 min [تذكير التأكيد], +20 h [تذكير التأكيد الأخير]
 *       C  the rules' [نشوف] text: +20 h [تذكير أخير]
 *     only 08:00–21:59 Nouakchott; never after [لا] or a handoff text
 *   → lock, never the same reminder (label or text) twice in one chat,
 *     wa_followup_mark() (at most once), send, record (raw.purpose = followup).
 * The greeting of a follow-up is picked from the time AT SENDING (timeGreeting),
 * never hard-coded.
 * 149: after a promo «اطلب الآن» our last real message is the fixed answer
 * with the districts list (raw.purpose promo_order_area): stage A, even when
 * an area is saved from an older order and even when the number has an older
 * order (wa_followup_candidates lets these chats through until an order is
 * recorded after the tap); never when the customer stopped the offers or
 * changed the answer to «لست مهتمًا». The duplicate check only looks at the
 * follow-ups sent after that answer.
 * A customer reply (or a new real message from us) resets the count.
 * The team can override a text by writing the same [label] in the shop rules.
 */
import type { InteractiveMessage, SendResult, WhatsAppProvider } from "../provider/types.ts";
import {
  areaListBody,
  AUTOMATION_OFF,
  confirmQuestionBody,
  encodePayload,
  mayAutoSend,
  phoneKey,
  type AutomationSettings,
} from "../automation/logic.ts";
import { areaRows } from "../automation/customer.ts";
import { langOf, t, type Lang } from "../automation/texts.ts";
import { gate } from "./engine.ts";
import { isNight, nouakchottHour } from "./prompt.ts";
import { normalizeForMatch, parseTemplates, productMentioned, productMessageNames } from "./rules-text.ts";
import type { BotLanguage, BotProduct, BotRule, BotSettings, BotStore } from "./types.ts";

export type FollowupStage = "A" | "B" | "C";

export type FollowupCandidate = {
  id: string;
  wa_id: string | null;
  wa_user_id: string | null;
  language: string | null;
  mode: "bot" | "human";
  human_until: string | null;
  opted_out: boolean;
  area: string | null;
  bot_last_input_at: string | null;
  product_id: string | null;
  followup_stage: FollowupStage | null;
  followup_count: number;
  last_followup_at: string | null;
  last_customer_message_at: string | null;
  /** Our last message that is not a follow-up. */
  last_text: string | null;
  last_type: string | null;
  last_sender: string | null;
  last_sent_at: string | null;
  last_image_caption: string | null;
  /** 149: raw.purpose of our last real message (promo_order_area = the «اطلب الآن» answer). */
  last_purpose?: string | null;
  marketing_opt_out?: boolean | null;
  /** 149: the newest promo answer of this number (read only when last_purpose is promo_order_area). */
  promo_response?: string | null;
  promo_responded_at?: string | null;
};

export type FollowupBatch = { settings: BotSettings | null; rules: BotRule[]; products: BotProduct[]; candidates: FollowupCandidate[] };

export interface FollowupStore extends Pick<BotStore, "tryLock" | "unlock" | "recordOutbound"> {
  followupCandidates(limit: number): Promise<FollowupBatch>;
  /** Records the follow-up only if last_followup_at is still `expectedLast`; false = someone else did. */
  followupMark(conversationId: string, stage: FollowupStage, count: number, expectedLast: string | null, at: string): Promise<boolean>;
  /** The follow-ups already sent in this chat (label + text); absent = no duplicate check. */
  followupsSent?(conversationId: string): Promise<{ label: string | null; text: string | null; sent_at?: string | null }[]>;
}

type Label = "first" | "morning" | "last" | "confirm" | "confirmLast";

/** The texts of the owner's brief; [label] in the shop rules overrides one. */
export const FOLLOWUP_TEXTS: Record<BotLanguage, Record<Label, { label: string; text: string }>> = {
  ar: {
    first: { label: "تذكير 1", text: "ما زال بإمكانك طلب *{المنتج}*\n🚚 توصيل مجاني ودفع عند الاستلام\n*لتأكيد طلبك، أرسل اسم مقاطعتك أو موقعك 📍*" },
    morning: { label: "تذكير الصباح", text: "{التحية}، التوصيل اليوم مجاني\n*لتأكيد طلبك، أرسل اسم مقاطعتك أو موقعك 📍*" },
    last: { label: "تذكير أخير", text: "تذكير أخير بخصوص *{المنتج}*\n*لتأكيد طلبك، أرسل اسم مقاطعتك أو موقعك 📍*" },
    confirm: { label: "تذكير التأكيد", text: '*هل نؤكد طلبك؟*\nاكتب "نعم" فقط' },
    confirmLast: { label: "تذكير التأكيد الأخير", text: 'تذكير أخير: *هل نؤكد طلبك؟*\nاكتب "نعم" فقط' },
  },
  fr: {
    first: { label: "rappel 1", text: "Vous pouvez toujours commander *{produit}*\n🚚 Livraison gratuite, paiement à la livraison\n*Pour confirmer, envoyez votre quartier ou votre position 📍*" },
    morning: { label: "rappel matin", text: "{salutation}, la livraison est gratuite aujourd'hui\n*Pour confirmer, envoyez votre quartier ou votre position 📍*" },
    last: { label: "dernier rappel", text: "Dernier rappel pour *{produit}*\n*Pour confirmer, envoyez votre quartier ou votre position 📍*" },
    confirm: { label: "rappel confirmation", text: '*On confirme votre commande ?*\nRépondez simplement "oui"' },
    confirmLast: { label: "dernier rappel confirmation", text: 'Dernier rappel : *on confirme votre commande ?*\nRépondez simplement "oui"' },
  },
};

const HOUR = 60 * 60 * 1000;
/** WhatsApp's free-form window is 24 h after the customer's last message; keep an hour of margin. */
export const WINDOW_MS = 23 * HOUR;
export const DELAYS: Record<FollowupStage, number[]> = { A: [1 * HOUR, 20 * HOUR], B: [30 * 60 * 1000, 20 * HOUR], C: [20 * HOUR] };
export const FOLLOWUP_LIMIT = 50;

/** Markers of our messages, compared without *, emojis, harakat or final punctuation. */
const FIRST_REPLY_ASKS = ["لتأكيد طلبك، أرسل اسم مقاطعتك", "لتأكيد طلبك أرسل اسم مقاطعتك", "envoyez votre quartier"];
const CONFIRM_QUESTION = ["هل نؤكد طلبك", "on confirme votre commande"];

function bare(text: string | null | undefined): string {
  return normalizeForMatch(text).replace(/[?؟!.\s]+$/u, "").toLowerCase();
}

/**
 * The greeting for the time in Nouakchott (UTC+0) at the moment of sending.
 * Arabic: 05:00–11:59 «صباح النور», 12:00–04:59 «مساء النور».
 * French: 05:00–17:59 «Bonjour», 18:00–04:59 «Bonsoir».
 */
export function greetingFor(nowMs: number, lang: BotLanguage): string {
  const h = nouakchottHour(nowMs);
  if (lang === "fr") return h >= 5 && h < 18 ? "Bonjour" : "Bonsoir";
  return h >= 5 && h < 12 ? "صباح النور" : "مساء النور";
}

/**
 * Fills {التحية} / {salutation} and replaces any morning/evening greeting in a
 * text (ours or a shop-rules override) by the one for the current time.
 */
export function timeGreeting(text: string, nowMs: number): string {
  const ar = greetingFor(nowMs, "ar");
  const fr = greetingFor(nowMs, "fr");
  return text
    .replace(/\{التحية\}/gu, ar)
    .replace(/\{salutation\}/giu, fr)
    .replace(/(صباح|مساء)\s+(الخير|النور)/gu, ar)
    .replace(/\b(Bonjour|Bonsoir)\b/giu, (m) => (m[0] === m[0].toLowerCase() ? fr.toLowerCase() : fr));
}

/** 149: our last real message is the «اطلب الآن» answer of a promo campaign. */
export const PROMO_ORDER_AREA = "promo_order_area";

export type FollowupPlan =
  | { send: true; stage: FollowupStage; count: number; label: string; text: string; promo?: boolean }
  | { send: false; reason: string };

export function planFollowup(
  c: FollowupCandidate,
  nowMs: number,
  ctx: { settings: BotSettings; templates: Map<string, string>; productName: string | null },
): FollowupPlan {
  if (isNight(nowMs)) return { send: false, reason: "night" };
  const customerAt = c.last_customer_message_at ? Date.parse(c.last_customer_message_at) : NaN;
  if (!Number.isFinite(customerAt) || nowMs - customerAt >= WINDOW_MS) return { send: false, reason: "window_closed" };
  const ourAt = c.last_sent_at ? Date.parse(c.last_sent_at) : NaN;
  if (!Number.isFinite(ourAt) || ourAt < customerAt) return { send: false, reason: "not_our_turn" };

  const last = bare(c.last_text);
  const no = ctx.templates.get("لا");
  const handoffs = [ctx.settings.handoff_message_ar, ctx.settings.handoff_message_fr, ctx.settings.handoff_message_night_ar, ctx.settings.handoff_message_night_fr];
  if ((no && last === bare(no)) || handoffs.some((h) => h && last === bare(h))) return { send: false, reason: "closed" };

  const seeLater = ctx.templates.get("نشوف");
  const promo = c.last_purpose === PROMO_ORDER_AREA;
  let stage: FollowupStage | null = null;
  if (promo) {
    // 149: the «اطلب الآن» answer asks for the district whatever area an older order left.
    if (c.marketing_opt_out || c.opted_out) return { send: false, reason: "promo_stopped" };
    if (c.promo_response !== "ordered") return { send: false, reason: "promo_declined" };
    stage = "A";
  } else if (CONFIRM_QUESTION.some((q) => last.endsWith(bare(q)))) stage = "B";
  else if (seeLater && last === bare(seeLater)) stage = "C";
  else if (!c.area?.trim() && FIRST_REPLY_ASKS.some((q) => last.includes(bare(q)))) stage = "A";
  if (!stage) return { send: false, reason: "no_stage" };

  // The count holds only for follow-ups sent after the customer's and our last real message.
  const lastFollowup = c.last_followup_at ? Date.parse(c.last_followup_at) : NaN;
  const fresh = c.followup_stage === stage && Number.isFinite(lastFollowup) && lastFollowup > customerAt && lastFollowup > ourAt;
  const count = fresh ? c.followup_count : 0;
  const delays = DELAYS[stage];
  if (count >= delays.length) return { send: false, reason: "done" };
  if (nowMs - ourAt < delays[count]) return { send: false, reason: "not_yet" };

  const lang: BotLanguage = c.language === "fr" ? "fr" : "ar";
  let key: Label;
  if (stage === "B") key = count === 0 ? "confirm" : "confirmLast";
  else if (stage === "C") key = "last";
  else if (count === 0) key = isNight(customerAt) ? "morning" : "first";
  else key = "last";
  const def = FOLLOWUP_TEXTS[lang][key];
  let text = ctx.templates.get(def.label) ?? def.text;
  if (/\{(المنتج|produit)\}/.test(text)) {
    if (!ctx.productName) return { send: false, reason: "no_product" };
    text = text.replace(/\{(المنتج|produit)\}/g, ctx.productName);
  }
  text = timeGreeting(text, nowMs);
  return { send: true, stage, count, label: def.label, text, ...(promo ? { promo: true } : {}) };
}

/**
 * Automation A.3 / A.4: a stage-A follow-up asking for the district becomes
 * the "اختر مقاطعتك" list (9 districts + outside Nouakchott); a stage-B
 * «هل نؤكد طلبك؟» becomes "نعم، أكّد طلبي" / "عندي سؤال". Null = plain text.
 */
export function followupInteractive(
  plan: { stage: FollowupStage; text: string },
  auto: AutomationSettings,
  waId: string | null,
  lang: Lang = "ar",
): InteractiveMessage | null {
  if (!mayAutoSend(auto, waId)) return null;
  const x = t(lang);
  if (plan.stage === "A" && auto.area_list_enabled) {
    const body = areaListBody(plan.text);
    if (body) return { type: "list", body, button: x.areaListButton, sectionTitle: x.areaListSection, rows: areaRows(lang) };
  }
  if (plan.stage === "B" && auto.confirm_buttons_enabled) {
    const body = confirmQuestionBody(plan.text);
    if (body) {
      return {
        type: "buttons",
        body,
        buttons: [
          { id: encodePayload({ kind: "say", what: "yes" }), title: x.buttons.sayYes },
          { id: encodePayload({ kind: "say", what: "question" }), title: x.buttons.sayQuestion },
        ],
      };
    }
  }
  return null;
}

export type FollowupDeps = {
  store: FollowupStore;
  provider: Pick<WhatsAppProvider, "sendText"> & Partial<Pick<WhatsAppProvider, "sendInteractive">>;
  /** Automation switches (A.3 district list, A.4 confirm buttons); absent = plain text as before. */
  automation?: () => Promise<AutomationSettings>;
  now: () => number;
  newId: () => string;
  log: (message: string, fields?: Record<string, unknown>) => void;
};

export type FollowupSummary = { state: "disabled" | "done"; candidates: number; sent: number; failed: number; skipped: Record<string, number> };

/** One tick: plans and sends the due follow-ups. */
export async function runFollowups(deps: FollowupDeps, limit = FOLLOWUP_LIMIT): Promise<FollowupSummary> {
  const batch = await deps.store.followupCandidates(limit);
  const summary: FollowupSummary = { state: "done", candidates: batch.candidates.length, sent: 0, failed: 0, skipped: {} };
  const settings = batch.settings;
  if (!settings?.enabled || !settings.followups_enabled) return { ...summary, state: "disabled" };
  const skip = (reason: string) => {
    summary.skipped[reason] = (summary.skipped[reason] ?? 0) + 1;
  };
  const templates = parseTemplates(batch.rules);
  const names = productMessageNames(batch.rules, batch.products);
  const auto = deps.automation ? await deps.automation().catch(() => AUTOMATION_OFF) : AUTOMATION_OFF;

  for (const c of batch.candidates) {
    const now = deps.now();
    // The owner's report number is never followed up as a customer.
    if (auto.owner_report_phone && phoneKey(c.wa_id) === phoneKey(auto.owner_report_phone)) {
      skip("owner");
      continue;
    }
    const g = gate(settings, { ...c, wa_id: c.wa_id ?? "" } as never, now);
    if (!g.ok) {
      skip(g.reason);
      continue;
    }
    const productId = c.product_id ?? (c.last_image_caption ? productMentioned(c.last_image_caption, batch.products, names) : null);
    const product = productId ? batch.products.find((p) => p.id === productId) : undefined;
    const productName = product ? (names.get(product.id) ?? product.name_ar) : null;
    const plan = planFollowup(c, now, { settings, templates, productName });
    if (!plan.send) {
      skip(plan.reason);
      continue;
    }

    const token = deps.newId();
    if (!(await deps.store.tryLock(c.id, token, 60))) {
      skip("locked");
      continue;
    }
    try {
      const interactive = followupInteractive(plan, auto, c.wa_id, langOf(c.language));
      if (deps.store.followupsSent) {
        let sent: { label: string | null; text: string | null; sent_at?: string | null }[];
        try {
          sent = await deps.store.followupsSent(c.id);
          // 149: a returning customer's older reminders never block the ones after a new «اطلب الآن».
          if (plan.promo) {
            const since = c.last_sent_at ? Date.parse(c.last_sent_at) : NaN;
            sent = sent.filter((m) => !Number.isFinite(since) || !m.sent_at || Date.parse(m.sent_at) > since);
          }
        } catch (e) {
          skip("dedupe_error");
          deps.log("followup: duplicate check failed, not sent", { conversationId: c.id, error: e instanceof Error ? e.message : String(e) });
          continue;
        }
        const texts = new Set([bare(plan.text), interactive ? bare(interactive.body) : ""].filter(Boolean));
        if (sent.some((m) => m.label === plan.label || texts.has(bare(m.text)))) {
          // Already sent in this chat: count the step as done (a later stage can still come), send nothing.
          await deps.store.followupMark(c.id, plan.stage, plan.count + 1, c.last_followup_at, new Date(now).toISOString());
          skip("duplicate");
          continue;
        }
      }
      if (!(await deps.store.followupMark(c.id, plan.stage, plan.count + 1, c.last_followup_at, new Date(now).toISOString()))) {
        skip("already_marked");
        continue;
      }
      const to = { phone: c.wa_id, userId: c.wa_user_id };
      const externalId = `followup-${c.id}-${plan.stage}${plan.count + 1}`;
      let r: SendResult | null = null;
      let sentText = plan.text;
      let sentType = "text";
      if (interactive && deps.provider.sendInteractive) {
        r = await deps.provider.sendInteractive(to, interactive, { externalId });
        if (r.ok) {
          sentText = interactive.body;
          sentType = "interactive";
        } else {
          // Refused: the same follow-up goes as plain text, exactly as before.
          deps.log("followup: interactive refused, plain text", { conversationId: c.id, error: r.errorMessage });
          r = null;
        }
      }
      if (!r) r = await deps.provider.sendText(to, plan.text, { externalId });
      if (!r.ok) {
        summary.failed += 1;
        deps.log("followup: not sent", { conversationId: c.id, stage: plan.stage, error: r.errorMessage });
        continue;
      }
      summary.sent += 1;
      await deps.store
        .recordOutbound({
          kind: "outbound",
          sender: "bot",
          wa_id: c.wa_id,
          wa_user_id: c.wa_user_id,
          wamid: r.wamid,
          provider_message_id: r.providerMessageId,
          type: sentType,
          text: sentText,
          status: r.status,
          sent_at: new Date(deps.now()).toISOString(),
          raw: { purpose: "followup", stage: plan.stage, count: plan.count + 1, label: plan.label, ...(plan.promo ? { promo: true } : {}) },
        })
        .catch((e) => deps.log("followup: sent but not recorded", { conversationId: c.id, error: e instanceof Error ? e.message : String(e) }));
    } finally {
      await deps.store.unlock(c.id, token).catch(() => {});
    }
  }
  deps.log("followup: tick", summary);
  return summary;
}
