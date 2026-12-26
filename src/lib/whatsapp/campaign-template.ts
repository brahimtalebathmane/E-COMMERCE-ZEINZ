/**
 * Rules for a campaign sent as an approved WhatsApp template. Shared by the
 * marketing page (live preview) and the server action (final check), so both
 * agree on what can be sent.
 */
import type { WaTemplateInfo } from "@/lib/whatsapp/wa-send-client";
import { NAME_FALLBACK_AR } from "@/lib/whatsapp/templates";

/** One body variable: the recipient's name, or a fixed text typed by the admin. */
export type ParamSpec = { kind: "customer_name" } | { kind: "text"; value: string };

export const MAX_PARAM_LENGTH = 200;

/** 141: the two promo templates (video / image header) with «اطلب الآن» / «لست مهتمًا». */
export const PROMO_TEMPLATES = ["zeinz_promo_video", "zeinz_promo_image"] as const;
export type PromoTemplateName = (typeof PROMO_TEMPLATES)[number];

export function isPromoTemplate(name: string | null | undefined): name is PromoTemplateName {
  return (PROMO_TEMPLATES as readonly string[]).includes(name ?? "");
}

/** Only approved marketing templates can be used for campaigns. */
export function isCampaignTemplate(t: Pick<WaTemplateInfo, "category" | "status">): boolean {
  return t.category.toUpperCase() === "MARKETING" && t.status.toUpperCase() === "APPROVED";
}

const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

/** The stop-promotions button's text (141: matched by text, never by position). */
export const STOP_BUTTON_TEXTS = ["إيقاف العروض"];
export const ORDER_BUTTON_TEXTS = ["اطلب الآن", "Commander"];
export const DECLINE_BUTTON_TEXTS = ["لست مهتمًا", "لست مهتماً", "Pas intéressé"];

function quickReplyIndex(t: Pick<WaTemplateInfo, "buttons">, texts: string[]): number | null {
  const i = t.buttons.findIndex((b) => b.type.toUpperCase() === "QUICK_REPLY" && texts.includes(norm(b.text)));
  return i >= 0 ? i : null;
}

/**
 * Index of the stop-promotions quick-reply button, found by its text «إيقاف العروض», or null.
 * (Before 141 it was the first quick reply, which would have made «اطلب الآن» unsubscribe.)
 */
export function stopButtonIndex(t: Pick<WaTemplateInfo, "buttons">): number | null {
  return quickReplyIndex(t, STOP_BUTTON_TEXTS);
}

/** 141: «اطلب الآن» / «Commander». */
export function orderButtonIndex(t: Pick<WaTemplateInfo, "buttons">): number | null {
  return quickReplyIndex(t, ORDER_BUTTON_TEXTS);
}

/** 141: «لست مهتمًا» / «Pas intéressé». */
export function declineButtonIndex(t: Pick<WaTemplateInfo, "buttons">): number | null {
  return quickReplyIndex(t, DECLINE_BUTTON_TEXTS);
}

/** Default variables: {{1}} is the customer's name (as in our templates), the rest empty text. */
export function defaultParams(t: Pick<WaTemplateInfo, "bodyParamCount">): ParamSpec[] {
  return Array.from({ length: t.bodyParamCount }, (_, i) => (i === 0 ? { kind: "customer_name" } : { kind: "text", value: "" }));
}

/** The body as one recipient would read it ({{n}} replaced). */
export function renderTemplateBody(body: string | null, params: ParamSpec[], customerName = "عائشة"): string {
  return (body ?? "").replace(/\{\{\s*(\d+)\s*\}\}/g, (match, n: string) => {
    const spec = params[Number(n) - 1];
    if (!spec) return match;
    if (spec.kind === "customer_name") return customerName.trim() || NAME_FALLBACK_AR;
    return spec.value.trim() || match;
  });
}

export type HeaderMedia = { imageUrl?: string | null; videoUrl?: string | null };

/** Why this campaign cannot be sent, or null when it can. Messages are shown to the admin (Arabic). */
export function campaignTemplateIssue(
  t: WaTemplateInfo | null | undefined,
  params: ParamSpec[],
  header: string | null | undefined | HeaderMedia,
): string | null {
  const media: HeaderMedia = typeof header === "object" && header !== null ? header : { imageUrl: header ?? null };
  if (!t) return "اختر قالباً معتمداً.";
  if (!isCampaignTemplate(t)) return "هذا القالب ليس قالباً تسويقياً معتمداً.";
  if (params.length !== t.bodyParamCount) return "عدد المتغيرات لا يطابق القالب.";
  for (const [i, p] of params.entries()) {
    if (p.kind === "text") {
      const v = p.value.trim();
      if (!v) return `المتغير {{${i + 1}}} فارغ.`;
      if (v.length > MAX_PARAM_LENGTH) return `المتغير {{${i + 1}}} أطول من ${MAX_PARAM_LENGTH} حرفاً.`;
      if (/[\r\n\t]/.test(v)) return `المتغير {{${i + 1}}} لا يقبل أسطراً جديدة.`;
    } else if (p.kind !== "customer_name") {
      return `المتغير {{${i + 1}}} غير صالح.`;
    }
  }
  const kind = t.headerFormat?.toUpperCase() ?? null;
  if (kind === "IMAGE") {
    if (!media.imageUrl || !/^https:\/\/\S+$/.test(media.imageUrl)) return "هذا القالب يحتاج صورة.";
  } else if (kind === "VIDEO") {
    if (!media.videoUrl || !/^https:\/\/\S+$/.test(media.videoUrl)) return "هذا القالب يحتاج فيديو (MP4 حتى 16 ميغابايت).";
  } else if (kind && kind !== "TEXT") {
    return "هذا النوع من رأس القالب غير مدعوم (الصورة أو الفيديو فقط).";
  }
  if (isPromoTemplate(t.name) && (orderButtonIndex(t) === null || declineButtonIndex(t) === null)) {
    return "زرا «اطلب الآن» و«لست مهتمًا» غير موجودين في هذا القالب.";
  }
  return null;
}

/** 141: what the promo templates' four variables hold ({{1}} name, {{2}} product, {{3}} benefit, {{4}} price). */
export function promoParams(input: { productName: string; benefit: string; price: string }): ParamSpec[] {
  return [
    { kind: "customer_name" },
    { kind: "text", value: input.productName },
    { kind: "text", value: input.benefit },
    { kind: "text", value: input.price },
  ];
}

/** Price written the way the bot writes amounts (fmtAmount): whole numbers without decimals. */
export function promoPriceText(n: number): string {
  if (!Number.isFinite(n)) return "";
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}
