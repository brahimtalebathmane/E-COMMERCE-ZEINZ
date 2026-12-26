/**
 * 141: taps on a promo campaign template and on the stop-promotions button.
 *
 *   «اطلب الآن» (za:promo:<recipient>:yes)
 *     - recorded on the recipient (marketing_promo_respond: same number only,
 *       the same answer twice changes nothing), the conversation's product_id
 *       becomes the promoted product;
 *     - the sales bot runs at once with its current rules (the template text is
 *       in the chat history, so it goes on from the area question); no order is
 *       created by the tap itself;
 *     - chat in human mode: the team is alerted instead of the bot;
 *     - product no longer sold by the bot: a polite message + the team is alerted.
 *   «لست مهتمًا» (za:promo:<recipient>:no)
 *     - recorded; no bot run, no follow-up because of it; one reply with one
 *       button «إيقاف كل العروض» (ZEINZ_STOP_PROMO); the person is left out of
 *       every later campaign for the same product (SQL).
 *   «شاهد الفيديو» (za:promo:<recipient>:video) — 146, image template
 *     - marketing_promo_video_view: same number only, counted on the campaign;
 *       neither an order nor a decline (the recipient's response is untouched);
 *       the same event twice (webhook retry) sends nothing the second time;
 *     - the campaign video as a normal video message in the customer's
 *       language, then one «اطلب الآن» button (za:promo:<recipient>:yes, same
 *       campaign). No bot run. Chat in human mode: still sent (the customer asked).
 *   ZEINZ_STOP_PROMO
 *     - wa_ingest_message already set marketing_opt_out; a short confirmation,
 *       no bot run.
 */
import type { AppClient } from "../bot/types.ts";
import { encodePayload, langOf, mayAutoSend, STOP_PROMO_PAYLOAD, type AutomationSettings } from "./logic.ts";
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
  },
  fr: {
    declined: "Merci pour votre réponse, nous ne vous enverrons plus cette offre.",
    stopButton: "Stopper les offres",
    stopped: "C'est fait : vous ne recevrez plus nos offres.",
    unavailable: "Merci de votre intérêt 🙏 Ce produit n'est pas disponible pour le moment, un membre de notre équipe vous contactera bientôt.",
    videoCaption: "🎥 Vidéo du produit",
    videoOrder: "Le produit vous plaît ? Appuyez sur « Commander » et nous finalisons votre commande ici.",
    orderButton: "Commander",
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
    await autoSend(
      {
        to,
        text: T.declined,
        interactive: { type: "buttons", buttons: [{ id: STOP_PROMO_PAYLOAD, title: T.stopButton }] },
        purpose: "promo_declined",
        externalId: `promo-no-${recipientId}`,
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

  return "promo_run_bot";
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
