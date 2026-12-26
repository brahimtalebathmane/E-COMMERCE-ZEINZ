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

/*
 * 142: free-text offers. The team writes the whole offer in 1 to 3 paragraphs (WhatsApp
 * refuses a line break inside a variable, so each paragraph is one variable) and sets
 * the price; the template with that many paragraphs is picked: zeinz_offer_<kind>_<n>.
 * No customer name. The price goes in the text where the team writes [السعر] ([prix]).
 */
export type OfferKind = "video" | "image" | "imgvid";
/**
 * 146: image header + buttons «اطلب الآن» / «شاهد الفيديو» / «لست مهتمًا». Body: the price
 * ({{1}}) and cash on delivery in the first two lines, then the team's text ({{2}}, one
 * paragraph). «شاهد الفيديو» makes the bot send the campaign's followup video.
 */
export const OFFER_IMGVID_TEMPLATE = "zeinz_offer_imgvid";
export const OFFER_IMGVID_MAX_LENGTH = 600;
export const OFFER_MAX_PARAGRAPHS = 3;
/** Each paragraph, and all of them together (Meta: the whole body is at most 1024 characters). */
export const OFFER_MAX_PARAGRAPH_LENGTH = 700;
export const OFFER_MAX_TEXT_LENGTH = 900;
export const OFFER_PRICE_TOKENS = ["[السعر]", "[prix]"];
const OFFER_TEMPLATE_RE = /^zeinz_offer_(video|image)_([1-3])$/;

export function isImageVideoOffer(name: string | null | undefined): boolean {
  return name === OFFER_IMGVID_TEMPLATE;
}

export function isOfferTemplate(name: string | null | undefined): boolean {
  return OFFER_TEMPLATE_RE.test(name ?? "") || isImageVideoOffer(name);
}

export function offerTemplateName(kind: OfferKind, paragraphs: number): string {
  if (kind === "imgvid") return OFFER_IMGVID_TEMPLATE;
  return `zeinz_offer_${kind}_${paragraphs}`;
}

/** The kind (video / image) of an offer template, or null. */
export function offerTemplateKind(name: string | null | undefined): OfferKind | null {
  if (isImageVideoOffer(name)) return "imgvid";
  const m = OFFER_TEMPLATE_RE.exec(name ?? "");
  return m ? (m[1] as OfferKind) : null;
}

/** The price as written in the offer: "950 أوقية" / "950 MRU". */
export function offerPriceText(price: number, language: "ar" | "fr"): string {
  const n = promoPriceText(price);
  return n ? `${n} ${language === "fr" ? "MRU" : "أوقية"}` : "";
}

/**
 * The team's text as the template's paragraphs: blank lines separate paragraphs, a single
 * line break inside one becomes a space (WhatsApp refuses line breaks, tabs and more than
 * four spaces in a variable), the price tokens become the price.
 */
export function offerParagraphs(text: string, price: number | null, language: "ar" | "fr"): string[] {
  const priced = price && price > 0 ? OFFER_PRICE_TOKENS.reduce((t, tok) => t.split(tok).join(offerPriceText(price, language)), text) : text;
  return priced
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n+/)
    .map((p) => p.replace(/[\n\t]+/g, " ").replace(/ {2,}/g, " ").trim())
    .filter(Boolean);
}

export function offerParams(paragraphs: string[]): ParamSpec[] {
  return paragraphs.map((value) => ({ kind: "text", value }));
}

/** 146: the variables of an offer template: imgvid = [price, the whole text in one paragraph]. */
export function offerTemplateParams(kind: OfferKind, paragraphs: string[], price: number | null, language: "ar" | "fr"): ParamSpec[] {
  if (kind !== "imgvid") return offerParams(paragraphs);
  return [
    { kind: "text", value: price ? offerPriceText(price, language) : "" },
    { kind: "text", value: paragraphs.join(" ").trim() },
  ];
}

/** Why the offer text cannot be sent, or null. Messages are shown to the admin (Arabic). */
export function offerTextIssue(text: string, price: number | null, language: "ar" | "fr", kind: OfferKind = "video"): string | null {
  const label = language === "fr" ? "النص الفرنسي" : "نص العرض";
  if (!text.trim()) return `اكتب ${label}.`;
  if (kind === "imgvid") {
    // The price is the template's first line; the text is one short paragraph.
    const joined = offerParagraphs(text, price, language).join(" ");
    if (joined.length > OFFER_IMGVID_MAX_LENGTH) return `${label}: ${OFFER_IMGVID_MAX_LENGTH} حرف على الأكثر (نص مختصر، السعر والدفع عند الاستلام في أول القالب).`;
    return null;
  }
  if (!OFFER_PRICE_TOKENS.some((tok) => text.includes(tok))) {
    return `اكتب ${language === "fr" ? "[prix]" : "[السعر]"} في ${label} حيث تريد أن يظهر السعر، حتى يطابق السعر في الرسالة سعر الطلب.`;
  }
  const paragraphs = offerParagraphs(text, price, language);
  if (paragraphs.length > OFFER_MAX_PARAGRAPHS) return `${label}: ${OFFER_MAX_PARAGRAPHS} فقرات على الأكثر (افصل بين الفقرات بسطر فارغ).`;
  if (paragraphs.some((p) => p.length > OFFER_MAX_PARAGRAPH_LENGTH)) return `${label}: كل فقرة ${OFFER_MAX_PARAGRAPH_LENGTH} حرف على الأكثر.`;
  if (paragraphs.join("").length > OFFER_MAX_TEXT_LENGTH) return `${label}: ${OFFER_MAX_TEXT_LENGTH} حرف على الأكثر.`;
  return null;
}

/** The price the team set: a positive amount, at most two decimals. */
export function parseOfferPrice(raw: string | number | null | undefined): number | null {
  const n = typeof raw === "number" ? raw : Number(String(raw ?? "").replace(/[\s,]/g, ""));
  if (!Number.isFinite(n) || n <= 0 || n > 10_000_000) return null;
  return Math.round(n * 100) / 100;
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
/** 146 */
export const VIDEO_BUTTON_TEXTS = ["شاهد الفيديو", "Voir la vidéo"];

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

/** 146: «شاهد الفيديو» / «Voir la vidéo». */
export function videoButtonIndex(t: Pick<WaTemplateInfo, "buttons">): number | null {
  return quickReplyIndex(t, VIDEO_BUTTON_TEXTS);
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

export type HeaderMedia = { imageUrl?: string | null; videoUrl?: string | null; /** 146: imgvid offer */ followupVideoUrl?: string | null };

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
  const maxLength = isOfferTemplate(t.name) ? OFFER_MAX_PARAGRAPH_LENGTH : MAX_PARAM_LENGTH;
  if (isImageVideoOffer(t.name) && (!media.followupVideoUrl || !/^https:\/\/\S+$/.test(media.followupVideoUrl))) {
    return "ارفع فيديو الحملة الذي يُرسل عند الضغط على «شاهد الفيديو».";
  }
  if (isImageVideoOffer(t.name) && videoButtonIndex(t) === null) return "زر «شاهد الفيديو» غير موجود في هذا القالب.";
  for (const [i, p] of params.entries()) {
    if (p.kind === "text") {
      const v = p.value.trim();
      if (!v) return `المتغير {{${i + 1}}} فارغ.`;
      if (v.length > maxLength) return `المتغير {{${i + 1}}} أطول من ${maxLength} حرفاً.`;
      if (/ {5,}/.test(v)) return `المتغير {{${i + 1}}} فيه أكثر من أربع مسافات متتالية.`;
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
  if ((isPromoTemplate(t.name) || isOfferTemplate(t.name)) && (orderButtonIndex(t) === null || declineButtonIndex(t) === null)) {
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
