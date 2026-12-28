/**
 * 141: taps on a promo campaign template and on the stop-promotions button.
 *
 *   «اطلب الآن» (za:promo:<recipient>:yes)
 *     - recorded on the recipient (marketing_promo_respond: same number only,
 *       the same answer twice changes nothing), the conversation's product_id
 *       becomes the promoted product;
 *     - 149: a fixed answer (product, the campaign's price, free delivery) with
 *       the districts list (areaRows; plain text when the list is off or
 *       refused), raw.purpose promo_order_area. The bot does NOT run on the tap:
 *       the district the customer picks next runs it (usage video, summary,
 *       buttons), at the offer price (marketing_offer_prices). An area saved
 *       from an older order is not taken as the answer. No order is created by
 *       the tap itself. If the answer cannot be sent (other than test mode),
 *       the bot runs as before so the customer is not left without a reply;
 *     - chat in human mode: the team is alerted instead of the bot;
 *     - product no longer sold by the bot: a polite message + the team is alerted.
 *   «لست مهتمًا» (za:promo:<recipient>:no)
 *     - recorded; no bot run, no follow-up because of it;
 *     - 149: one list «ما السبب؟» with four rows: price / later / question
 *       (za:pr:<recipient>:p|l|q) and «إيقاف كل العروض» (ZEINZ_STOP_PROMO);
 *       if WhatsApp refuses the list, the old reply with its one button
 *       «إيقاف كل العروض»; the person is left out of every later campaign for
 *       the same product (SQL).
 *   reason (za:pr:<recipient>:p|l|q) — 149
 *     - marketing_promo_decline_reason: same number only, once per decline (a
 *       repeated tap sends nothing). price / later: a thank-you, no bot run, no
 *       discount; question: the decline is cleared (the offer price holds),
 *       «تفضل، ما سؤالك؟», the bot answers the customer's next message.
 *   «شاهد الفيديو» (za:promo:<recipient>:video) — 146, image template
 *     - marketing_promo_video_view: same number only, counted on the campaign;
 *       neither an order nor a decline (the recipient's response is untouched);
 *       the same event twice (webhook retry) sends nothing the second time;
 *     - the campaign video as a normal video message in the customer's
 *       language, then one «اطلب الآن» button (za:promo:<recipient>:yes, same
 *       campaign). No bot run. Chat in human mode: still sent (the customer asked).
 *   ZEINZ_STOP_PROMO (a button or a list row)
 *     - wa_ingest_message already set marketing_opt_out; a short confirmation,
 *       no bot run; 149: recorded as the reason of a recent decline.
 */
import type { AppClient } from "../bot/types.ts";
import {
  areaListBody,
  encodePayload,
  fmtAmount,
  langOf,
  mayAutoSend,
  STOP_PROMO_PAYLOAD,
  type AutomationSettings,
  type PromoDeclineReason,
} from "./logic.ts";
import { t, type Lang } from "./texts.ts";
import { autoSend, type SendDeps } from "./send.ts";
import type { AutomationStore } from "./store.ts";

export type PromoOutcome =
  | "promo_run_bot"
  | "promo_human"
  | "promo_unavailable"
  | "promo_declined"
  | "promo_repeat"
  | "promo_not_ours"
  | "promo_stopped"
  | "promo_video"
  | "promo_video_repeat"
  | "promo_order_area"
  | "promo_test_mode"
  | "promo_reason"
  | "promo_question"
  | "failed";

export const PROMO_TEXTS = {
  ar: {
    declined: "شكرًا لردك، لن نرسل لك هذا العرض مرة أخرى.",
    stopButton: "إيقاف كل العروض",
    stopped: "تم إيقاف العروض، لن نرسل لك رسائل تسويقية بعد الآن.",
    unavailable: "شكرًا لاهتمامك 🙏 هذا المنتج غير متوفر حاليًا، وسيتواصل معك أحد أفراد فريقنا قريبًا.",
    videoCaption: "🎥 فيديو المنتج",
    videoOrder: "أعجبك المنتج؟ اضغط «اطلب الآن» وسنكمل معك طلبك هنا في المحادثة.",
    orderButton: "اطلب الآن",
    // 149
    orderArea: (product: string, price: string | null) =>
      `اختيار ممتاز 👍 *${product}*${price ? ` بسعر العرض *${price} أوقية*` : ""}، والتوصيل مجاني.\n*لتأكيد طلبك، أرسل اسم مقاطعتك أو موقعك 📍*`,
    reasonQuestion: "شكرًا لردك 🙏 ما السبب؟",
    reasonButton: "اختر السبب",
    reasonSection: "السبب",
    reasons: { price: "السعر مرتفع", later: "لا أحتاجه الآن", question: "عندي سؤال" },
    reasonReplies: {
      price: "شكرًا لصراحتك، سنأخذ رأيك بعين الاعتبار.",
      later: "شكرًا لك، نحن هنا متى احتجت إلينا.",
      question: "تفضل، ما سؤالك؟",
    },
  },
  fr: {
    declined: "Merci pour votre réponse, nous ne vous enverrons plus cette offre.",
    stopButton: "Stopper les offres",
    stopped: "C'est fait : vous ne recevrez plus nos offres.",
    unavailable: "Merci de votre intérêt 🙏 Ce produit n'est pas disponible pour le moment, un membre de notre équipe vous contactera bientôt.",
    videoCaption: "🎥 Vidéo du produit",
    videoOrder: "Le produit vous plaît ? Appuyez sur « Commander » et nous finalisons votre commande ici.",
    orderButton: "Commander",
    // 149
    orderArea: (product: string, price: string | null) =>
      `Excellent choix 👍 *${product}*${price ? ` au prix de l'offre *${price} MRU*` : ""}, livraison gratuite.\n*Pour confirmer, envoyez votre quartier ou votre position 📍*`,
    reasonQuestion: "Merci pour votre réponse 🙏 Quelle est la raison ?",
    reasonButton: "Choisir",
    reasonSection: "Raison",
    reasons: { price: "Prix trop élevé", later: "Pas besoin maintenant", question: "J'ai une question" },
    reasonReplies: {
      price: "Merci pour votre franchise, nous en tiendrons compte.",
      later: "Merci, nous sommes là si besoin.",
      question: "Je vous écoute, quelle est votre question ?",
    },
  },
} as const;

export type PromoDeps = SendDeps & { store: AutomationStore; app: AppClient };

type PromoInput = { conversationId: string; waId: string | null; messageId?: string | null };

function humanNow(mode: string | null | undefined, humanUntil: string | null | undefined, nowMs: number): boolean {
  if (mode !== "human") return false;
  if (!humanUntil) return true;
  const until = Date.parse(humanUntil);
  return !Number.isFinite(until) || until > nowMs;
}

export async function handlePromoTap(
  input: PromoInput,
  recipientId: string,
  answer: "yes" | "no" | "video",
  settings: AutomationSettings,
  deps: PromoDeps,
): Promise<PromoOutcome> {
  if (answer === "video") return handlePromoVideo(input, recipientId, settings, deps);
  if (!deps.store.promoRespond) return "failed";
  const r = await deps.store.promoRespond(recipientId, input.waId, answer === "yes" ? "ordered" : "declined");
  // Not one of ours (another number, unknown recipient): the tap is read like a typed message.
  if (!r.ok) {
    deps.log("promo: tap not recorded", { conversationId: input.conversationId, reason: r.reason ?? null });
    return "promo_not_ours";
  }
  if (!r.changed) return "promo_repeat";

  const lang = langOf(r.language ?? (await deps.store.conversationLanguage?.(input.conversationId).catch(() => null)) ?? null);
  const T = PROMO_TEXTS[lang];
  const to = { phone: input.waId, userId: null };
  const productName = (lang === "fr" ? r.product_name_fr : null) || r.product_name_ar || "";
  const who = r.customer_name?.trim() || null;

  if (answer === "no") {
    // 149: «ما السبب؟» as one list; refused → the old reply with «إيقاف كل العروض» (always reachable).
    const reasons: PromoDeclineReason[] = ["price", "later", "question"];
    await autoSend(
      {
        to,
        text: T.reasonQuestion,
        interactive: {
          type: "list",
          button: T.reasonButton,
          sectionTitle: T.reasonSection,
          rows: [
            ...reasons.map((reason) => ({ id: encodePayload({ kind: "promo_reason", recipientId, reason }), title: T.reasons[reason] })),
            { id: STOP_PROMO_PAYLOAD, title: T.stopButton },
          ],
        },
        fallbackText: T.declined,
        fallbackInteractive: { type: "buttons", buttons: [{ id: STOP_PROMO_PAYLOAD, title: T.stopButton }] },
        purpose: "promo_declined",
        externalId: `promo-no-${recipientId}-${Math.floor(deps.now() / 60_000)}`,
        extraRaw: { campaign_recipient_id: recipientId, campaign_id: r.campaign_id ?? null },
      },
      settings,
      deps,
    );
    return "promo_declined";
  }

  if (!r.available) {
    await autoSend(
      { to, text: T.unavailable, purpose: "promo_unavailable", externalId: `promo-na-${recipientId}`, extraRaw: { campaign_recipient_id: recipientId } },
      settings,
      deps,
    );
    await deps.app
      .notifyHandoff({
        conversationId: input.conversationId,
        customerName: who,
        reason: `ضغط «اطلب الآن» على حملة ${productName ? `«${productName}» ` : ""}لكن المنتج غير متاح للبوت`,
        kind: "handoff",
      })
      .catch((e) => deps.log("promo: team alert failed", { error: e instanceof Error ? e.message : String(e) }));
    return "promo_unavailable";
  }

  if (humanNow(r.mode, r.human_until, deps.now())) {
    await deps.app
      .notifyHandoff({
        conversationId: input.conversationId,
        customerName: who,
        reason: `ضغط «اطلب الآن» على حملة ${productName ? `«${productName}» ` : ""}والمحادثة عند الفريق`,
        kind: "handoff",
      })
      .catch((e) => deps.log("promo: team alert failed", { error: e instanceof Error ? e.message : String(e) }));
    return "promo_human";
  }

  // 149: the fixed answer with the districts list; the bot runs on the district the customer picks.
  const price = Number(r.promo_price);
  const text = T.orderArea(productName || (lang === "fr" ? "ce produit" : "هذا المنتج"), Number.isFinite(price) && price > 0 ? fmtAmount(price) : null);
  const listBody = settings.area_list_enabled ? areaListBody(text) : null;
  const sent = await autoSend(
    {
      to,
      text: listBody ?? text,
      interactive: listBody ? { type: "list", button: t(lang).areaListButton, sectionTitle: t(lang).areaListSection, rows: promoAreaRows(lang) } : null,
      fallbackText: text,
      purpose: "promo_order_area",
      externalId: `promo-yes-${recipientId}-${Math.floor(deps.now() / 60_000)}`,
      extraRaw: { campaign_recipient_id: recipientId, campaign_id: r.campaign_id ?? null, product_id: r.product_id ?? null },
    },
    settings,
    deps,
  );
  if (sent.ok) return "promo_order_area";
  if (sent.reason === "test_mode") return "promo_test_mode";
  deps.log("promo: order answer not sent, the bot answers instead", { conversationId: input.conversationId, reason: sent.reason, error: sent.error ?? null });
  return "promo_run_bot";
}

/** The rows of «اختر مقاطعتك» (same ids as customer.ts areaRows: the tap runs the bot). */
function promoAreaRows(lang: Lang): Array<{ id: string; title: string }> {
  const x = t(lang);
  return [
    ...x.districts.map((title, i) => ({ id: encodePayload({ kind: "area", index: i + 1 }), title })),
    { id: encodePayload({ kind: "area_out" }), title: x.outsideNouakchott },
  ];
}

/** 149: the reason picked in «ما السبب؟» after «لست مهتمًا». */
export async function handlePromoReason(
  input: PromoInput,
  recipientId: string,
  reason: PromoDeclineReason,
  settings: AutomationSettings,
  deps: PromoDeps,
): Promise<PromoOutcome> {
  if (!deps.store.promoDeclineReason) return "failed";
  const r = await deps.store.promoDeclineReason(recipientId, input.waId, reason);
  if (!r.ok) {
    deps.log("promo: reason not recorded", { conversationId: input.conversationId, reason: r.reason ?? null });
    return "promo_not_ours";
  }
  if (!r.changed) return "promo_repeat";
  const lang = langOf(r.language ?? (await deps.store.conversationLanguage?.(input.conversationId).catch(() => null)) ?? null);
  await autoSend(
    {
      to: { phone: input.waId, userId: null },
      text: PROMO_TEXTS[lang].reasonReplies[reason],
      purpose: "promo_reason",
      externalId: `promo-reason-${recipientId}-${reason}-${Math.floor(deps.now() / 60_000)}`,
      extraRaw: { campaign_recipient_id: recipientId, campaign_id: r.campaign_id ?? null, reason },
    },
    settings,
    deps,
  );
  return reason === "question" ? "promo_question" : "promo_reason";
}

/** 146: «شاهد الفيديو» under the image template: the campaign video, then «اطلب الآن». */
export async function handlePromoVideo(input: PromoInput, recipientId: string, settings: AutomationSettings, deps: PromoDeps): Promise<PromoOutcome> {
  if (!deps.store.promoVideoView) return "failed";
  const eventKey = input.messageId ? `msg:${input.messageId}` : null;
  const v = await deps.store.promoVideoView(recipientId, input.waId, eventKey);
  if (!v.ok) {
    deps.log("promo: video tap not recorded", { conversationId: input.conversationId, reason: v.reason ?? null });
    return "promo_not_ours";
  }
  if (!v.first || !v.video_url) return "promo_video_repeat";
  const lang = langOf(v.language ?? (await deps.store.conversationLanguage?.(input.conversationId).catch(() => null)) ?? null);
  const T = PROMO_TEXTS[lang];
  const to = { phone: input.waId, userId: null };
  const tag = input.messageId ?? `${recipientId}-${Math.floor(deps.now() / 60_000)}`;

  if (!mayAutoSend(settings, to.phone)) {
    deps.log("promo: video not sent (test mode)", { conversationId: input.conversationId });
    return "promo_video";
  }
  if (deps.provider.sendVideo) {
    const r = await deps.provider.sendVideo(to, { url: v.video_url }, T.videoCaption, { externalId: `promo-video-${tag}` });
    if (r.ok) {
      await deps
        .recordOutbound({
          kind: "outbound",
          sender: "system",
          wa_id: to.phone,
          wa_user_id: to.userId,
          wamid: r.wamid,
          provider_message_id: r.providerMessageId,
          type: "video",
          text: T.videoCaption,
          status: r.status,
          sent_at: new Date(deps.now()).toISOString(),
          raw: { purpose: "promo_video", automation: true, campaign_recipient_id: recipientId, campaign_id: v.campaign_id ?? null, video_url: v.video_url },
        })
        .catch((e) => deps.log("promo: video sent but not recorded", { error: e instanceof Error ? e.message : String(e) }));
    } else {
      deps.log("promo: video not sent", { conversationId: input.conversationId, error: r.errorMessage ?? null });
    }
  }
  await autoSend(
    {
      to,
      text: T.videoOrder,
      interactive: { type: "buttons", buttons: [{ id: encodePayload({ kind: "promo", recipientId, answer: "yes" }), title: T.orderButton }] },
      purpose: "promo_video_order",
      externalId: `promo-video-order-${tag}`,
      extraRaw: { campaign_recipient_id: recipientId, campaign_id: v.campaign_id ?? null },
    },
    settings,
    deps,
  );
  return "promo_video";
}

/** The stop-promotions tap: marketing_opt_out is already set by wa_ingest_message. */
export async function handleStopPromo(input: PromoInput, settings: AutomationSettings, deps: PromoDeps): Promise<PromoOutcome> {
  // 149: picked in «ما السبب؟»: counted as that decline's reason (best effort).
  await deps.store.promoStopReason?.(input.waId).catch((e) => deps.log("promo: stop reason not recorded", { error: e instanceof Error ? e.message : String(e) }));
  const lang = langOf(await deps.store.conversationLanguage?.(input.conversationId).catch(() => null));
  await autoSend(
    {
      to: { phone: input.waId, userId: null },
      text: PROMO_TEXTS[lang].stopped,
      purpose: "promo_stopped",
      externalId: `promo-stop-${input.conversationId}-${Math.floor(deps.now() / 60_000)}`,
    },
    settings,
    deps,
  );
  return "promo_stopped";
}
