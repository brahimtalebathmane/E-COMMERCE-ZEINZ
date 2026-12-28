"use server";

import { revalidatePath } from "next/cache";
import { assertAnyPermission, assertOwnerUser, assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { getCountryScope, requireLocalOperationsScope } from "@/lib/auth/country-scope";
import { createServiceClient } from "@/lib/supabase/service";
import {
  campaignTemplateIssue,
  declineButtonIndex,
  isCampaignTemplate,
  isOfferTemplate,
  isPromoTemplate,
  offerParagraphs,
  offerTemplateName,
  offerTemplateKind,
  offerTemplateParams,
  offerTextIssue,
  isImageVideoOffer,
  videoButtonIndex,
  orderButtonIndex,
  parseOfferPrice,
  type OfferKind,
  promoParams,
  promoPriceText,
  renderTemplateBody,
  stopButtonIndex,
  type ParamSpec,
} from "@/lib/whatsapp/campaign-template";
import { checkUsageVideoFile } from "@/lib/automation/usage-video";
import { finalizeStoredVideo } from "@/lib/automation/stored-video";
import { listApprovedTemplates, sendWhatsApp, type WaTemplateInfo } from "@/lib/whatsapp/wa-send-client";
import { NAME_FALLBACK_AR } from "@/lib/whatsapp/templates";
import { effectiveDailyCap, tierLimit } from "@/lib/whatsapp/marketing-limits";
import {
  loadMarketingSettings,
  loadTeamNumbers,
  ORDER_AUDIENCE_STATUSES,
  resolveAudience,
  resolveOrdersAudience,
  searchAllCustomers,
  shippedPhonesForProducts,
  type AudienceType,
  type RecipientRow,
} from "./data";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 141: the all_contacts audience filters (the promo-status filter is never needed: stopped people are always left out). */
export type ContactsAudienceFilters = {
  ordered?: "yes" | "no" | "";
  product_id?: string;
  language?: "ar" | "fr" | "";
  last_days?: number | null;
  /** 143: the answer to an earlier campaign (the second step of a sequence). */
  prev_campaign_id?: string;
  prev_response?: PrevResponse | "";
};

/** 143: what a number did after an earlier campaign's message was sent to it. */
export type PrevResponse = "received" | "no_reply" | "tapped_no_order" | "ordered" | "declined";
const PREV_RESPONSES: readonly string[] = ["received", "no_reply", "tapped_no_order", "ordered", "declined"];

/** 141: all_contacts campaigns are stored as audience_type manual with audience_filters.kind = all_contacts. */
function isAllContacts(c: { audience_filters?: unknown }): boolean {
  return (c.audience_filters as { kind?: unknown } | null)?.kind === "all_contacts";
}

function cleanAudienceFilters(raw: ContactsAudienceFilters | null | undefined): Record<string, unknown> {
  const f: Record<string, unknown> = {};
  if (raw?.ordered === "yes" || raw?.ordered === "no") f.ordered = raw.ordered;
  if (typeof raw?.product_id === "string" && UUID.test(raw.product_id)) f.product_id = raw.product_id;
  if (raw?.language === "ar" || raw?.language === "fr") f.language = raw.language;
  if ([7, 30, 90].includes(Number(raw?.last_days))) f.last_days = Number(raw?.last_days);
  if (typeof raw?.prev_campaign_id === "string" && UUID.test(raw.prev_campaign_id)) {
    f.prev_campaign_id = raw.prev_campaign_id;
    f.prev_response = PREV_RESPONSES.includes(String(raw.prev_response)) ? raw.prev_response : "received";
  }
  return f;
}

export type ContactsAudienceCounts = {
  matched: number;
  eligible: number;
  opted_out: number;
  team_number: number;
  declined_product: number;
  open_order: number;
  fr_unavailable: number;
  eligible_fr: number;
};

async function contactsAudience(filters: Record<string, unknown>, promoProductId: string | null, frOk: boolean, campaignId: string | null) {
  const { data, error } = await createServiceClient().rpc("marketing_contacts_audience", {
    p_filters: filters,
    p_promo_product: promoProductId,
    p_fr_ok: frOk,
    p_campaign: campaignId,
  });
  if (error) throw new Error(error.message);
  const r = (data ?? {}) as Record<string, unknown>;
  const n = (k: string) => Number(r[k] ?? 0);
  return {
    matched: n("matched"),
    eligible: n("eligible"),
    opted_out: n("opted_out"),
    team_number: n("team_number"),
    declined_product: n("declined_product"),
    open_order: n("open_order"),
    fr_unavailable: n("fr_unavailable"),
    eligible_fr: n("eligible_fr"),
    inserted: n("inserted"),
  };
}

/** 141: what the all_contacts audience comes to right now, after every exclusion. */
export async function previewContactsAudienceAction(
  filters: ContactsAudienceFilters,
  promoProductId: string | null,
  frOk: boolean,
): Promise<{ ok: true; counts: ContactsAudienceCounts } | { ok: false; error: string }> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const promo = promoProductId && UUID.test(promoProductId) ? promoProductId : null;
    const counts = await contactsAudience(cleanAudienceFilters(filters), promo, frOk, null);
    return { ok: true, counts };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر حساب الجمهور." };
  }
}

/** 141: the promoted product as the bot sells it (price = what the bot says). */
export type PromoProductInfo = {
  id: string;
  nameAr: string;
  nameFr: string | null;
  price: number;
  botEnabled: boolean;
  usageVideoUrl: string | null;
  imageUrl: string | null;
};

async function readPromoProduct(productId: string): Promise<PromoProductInfo | null> {
  const service = createServiceClient();
  const [{ data: p }, { data: nameFr }, { data: catalog }] = await Promise.all([
    service
      .from("products")
      .select("id, name_ar, price, discount_price, bot_enabled, usage_video_url, bot_image_url, media_type, media_url, deleted_at")
      .eq("id", productId)
      .maybeSingle(),
    service.rpc("product_name_fr", { p_product: productId }),
    service.rpc("wa_bot_catalog"),
  ]);
  if (!p || p.deleted_at) return null;
  const inCatalog = Array.isArray(catalog) && (catalog as Array<{ id?: string }>).some((x) => x?.id === productId);
  const price = Number(p.discount_price ?? p.price);
  const image = (p.bot_image_url as string | null)?.trim() || (p.media_type === "image" ? (p.media_url as string | null)?.trim() || null : null);
  return {
    id: String(p.id),
    nameAr: String(p.name_ar ?? ""),
    nameFr: typeof nameFr === "string" && nameFr.trim() ? nameFr.trim() : null,
    price: Number.isFinite(price) ? price : 0,
    botEnabled: inCatalog,
    usageVideoUrl: (p.usage_video_url as string | null) ?? null,
    imageUrl: image && /^https:\/\//.test(image) ? image : null,
  };
}

export async function promoProductInfoAction(productId: string): Promise<{ ok: true; product: PromoProductInfo } | { ok: false; error: string }> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    if (!UUID.test(productId)) return { ok: false, error: "منتج غير صالح." };
    const product = await readPromoProduct(productId);
    if (!product) return { ok: false, error: "المنتج غير موجود." };
    return { ok: true, product };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر قراءة المنتج." };
  }
}

/* 141: the campaign video (template header). Same rules as the usage video (106): the browser
   uploads straight to storage with a signed URL, MP4 up to 16 MB, H.264 only (HEVC refused). */
const CAMPAIGN_VIDEO_PATH = /^campaign-videos\/[0-9a-f-]{36}\/\d+\.mp4$/;

export async function createCampaignVideoUploadAction(file: { size: number; type: string }): Promise<{ ok: true; path: string; token: string } | { ok: false; error: string }> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    if (file.type !== "video/mp4") return { ok: false, error: "الفيديو يجب أن يكون MP4 حتى يقبله واتساب في القالب." };
    const bad = checkUsageVideoFile(file);
    if (bad) return { ok: false, error: bad };
    const path = `campaign-videos/${crypto.randomUUID()}/${Date.now()}.mp4`;
    const { data, error } = await createServiceClient().storage.from("public-assets").createSignedUploadUrl(path);
    if (error || !data) return { ok: false, error: error?.message ?? "تعذّر تجهيز الرفع." };
    return { ok: true, path: data.path, token: data.token };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر تجهيز الرفع." };
  }
}

export async function finalizeCampaignVideoAction(
  path: string,
): Promise<{ ok: true; url: string; bytes: number; changed: boolean; warnings: string[] } | { ok: false; error: string }> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    if (!CAMPAIGN_VIDEO_PATH.test(path)) return { ok: false, error: "ملف غير صالح." };
    const bucket = createServiceClient().storage.from("public-assets");
    const folder = path.slice(0, path.lastIndexOf("/"));
    const name = path.slice(path.lastIndexOf("/") + 1);
    const { data: list, error: listErr } = await bucket.list(folder, { search: name });
    const obj = (list ?? []).find((o) => o.name === name);
    if (listErr || !obj) return { ok: false, error: listErr?.message ?? "لم يُعثر على الملف المرفوع." };
    const size = Number((obj.metadata as { size?: number } | null)?.size ?? 0);
    const bad = checkUsageVideoFile({ size, type: "video/mp4" });
    if (bad) {
      await bucket.remove([path]);
      return { ok: false, error: bad };
    }
    // 146: codec check + moov first (new path, video/mp4); a failed download or save stops here.
    const stored = await finalizeStoredVideo(bucket, path);
    if (!stored.ok) return stored;
    return { ok: true, url: stored.url, bytes: stored.bytes, changed: stored.changed, warnings: stored.warnings };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر حفظ الفيديو." };
  }
}

/** What the inbox and the bot read for a template: its body, footer and buttons ({{n}} left for the sender). */
function templateText(t: WaTemplateInfo): string {
  const buttons = t.buttons.filter((b) => b.text).map((b) => `«${b.text}»`).join(" · ");
  return [t.body ?? "", t.footer ?? "", buttons ? `[${buttons}]` : ""].filter((x) => x.trim()).join("\n\n");
}

export type PreviewAudienceResult = { ok: true; recipients: RecipientRow[] } | { ok: false; error: string };

const OLD_CAMPAIGN_ERROR = "حملة قديمة (نص حر عبر الخدمة السابقة) لا يمكن إرسالها؛ أنشئ حملة جديدة بقالب معتمد.";

/**
 * Recipient-count preview for the two automatic audience modes, shown
 * before the admin commits to Send. Scoped to whichever country is
 * currently selected — consistent with the rest of the admin panel.
 */
export async function previewAudienceAction(
  audienceType: "all_confirmed" | "by_product",
  productId?: string | null,
  excludeShippedProductIds: string[] = [],
): Promise<PreviewAudienceResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const { selectedCountryId } = await getCountryScope();
    const recipients = await resolveAudience(
      audienceType,
      productId,
      excludeShippedProductIds,
      selectedCountryId,
    );
    return { ok: true, recipients };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Failed to load audience." };
  }
}

/** 144: by_orders audience filters (products × current order statuses), cleaned. */
function cleanOrdersAudience(raw: { productIds?: unknown; statuses?: unknown } | null | undefined): { product_ids: string[]; statuses: string[] } {
  const ids = Array.isArray(raw?.productIds) ? raw.productIds.filter((x): x is string => typeof x === "string" && UUID.test(x)) : [];
  const allowed: readonly string[] = ORDER_AUDIENCE_STATUSES;
  const statuses = Array.isArray(raw?.statuses) ? raw.statuses.filter((x): x is string => typeof x === "string" && allowed.includes(x)) : [];
  return { product_ids: [...new Set(ids)].slice(0, 50), statuses: [...new Set(statuses)] };
}

/** 144: the recipients of an automatic-audience campaign (by_orders, or the older all_confirmed / by_product). */
async function resolveCampaignAudience(campaign: {
  audience_type: string;
  product_id: string | null;
  exclude_shipped_product_ids: unknown;
  country_id: string | null;
  audience_filters?: unknown;
}): Promise<RecipientRow[]> {
  const f = (campaign.audience_filters ?? {}) as { kind?: unknown; product_ids?: unknown; statuses?: unknown };
  const exclude = (campaign.exclude_shipped_product_ids ?? []) as string[];
  if (f.kind === "orders") {
    const o = cleanOrdersAudience({ productIds: f.product_ids, statuses: f.statuses });
    return resolveOrdersAudience(o.product_ids, o.statuses, exclude, campaign.country_id);
  }
  return resolveAudience(campaign.audience_type as "all_confirmed" | "by_product", campaign.product_id, exclude, campaign.country_id);
}

/** 144: live count for the by_orders audience (products × current order statuses). */
export async function previewOrdersAudienceAction(
  productIds: string[],
  statuses: string[],
  excludeShippedProductIds: string[] = [],
): Promise<PreviewAudienceResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const { selectedCountryId } = await getCountryScope();
    const o = cleanOrdersAudience({ productIds, statuses });
    const recipients = await resolveOrdersAudience(o.product_ids, o.statuses, excludeShippedProductIds, selectedCountryId);
    return { ok: true, recipients };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Failed to load audience." };
  }
}

/** Manual-mode customer search (name or phone substring); already-shipped customers for the excluded products never appear in results. Scoped to the currently selected country. */
export async function searchCustomersAction(
  term: string,
  excludeShippedProductIds: string[] = [],
): Promise<PreviewAudienceResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const { selectedCountryId } = await getCountryScope();
    const recipients = await searchAllCustomers(term, excludeShippedProductIds, selectedCountryId);
    return { ok: true, recipients };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Failed to search customers." };
  }
}

export type CreateCampaignResult = { ok: true; campaignId: string } | { ok: false; error: string };

export type ListTemplatesResult = { ok: true; templates: WaTemplateInfo[] } | { ok: false; error: string };

/** Approved marketing templates of the WhatsApp account, for the campaign form. */
export async function listMarketingTemplatesAction(): Promise<ListTemplatesResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const templates = (await listApprovedTemplates()).filter(isCampaignTemplate);
    templates.sort((x, y) => x.name.localeCompare(y.name));
    return { ok: true, templates };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر تحميل القوالب." };
  }
}

/**
 * Creates a campaign as `draft`, sent later as an approved WhatsApp marketing
 * template through the official API. For manual audience, also inserts the
 * admin-picked recipients as `pending` rows right away (so they're locked in
 * at creation time, before Send) — the two automatic modes resolve their
 * audience fresh at Send time instead, since "who currently qualifies" can
 * change between creating the draft and clicking Send.
 *
 * The template is re-read from the WhatsApp account here (not trusted from
 * the browser): it must still be approved, MARKETING, and match the variables.
 * Mauritania only: the official number is Mauritanian.
 */
export async function createCampaignAction(input: {
  templateName: string;
  templateLanguage: string;
  params: ParamSpec[];
  headerImageUrl?: string | null;
  /** 141 */
  headerVideoUrl?: string | null;
  /** 146: the video the bot sends on «شاهد الفيديو» (image + video offer). */
  followupVideoUrl?: string | null;
  promo?: { productId: string; benefitAr: string; benefitFr?: string | null } | null;
  /** 142: free-text offer (the template is picked here from the number of paragraphs). */
  offer?: { kind: OfferKind; productId: string; price: number | string; textAr: string; textFr?: string | null } | null;
  audienceFilters?: ContactsAudienceFilters | null;
  /** 144: by_orders — products (none = any) × current order statuses (none = any). */
  ordersAudience?: { productIds: string[]; statuses: string[] } | null;
  audienceType: AudienceType;
  productId?: string | null;
  excludeShippedProductIds?: string[];
  manualRecipients?: RecipientRow[];
}): Promise<CreateCampaignResult> {
  try {
    const session = await assertPermission(PERMISSIONS.marketing_messages);
    await requireLocalOperationsScope();

    const templates = await listApprovedTemplates();
    // 142: an offer's template follows its text (1 to 3 paragraphs), never the browser's choice.
    let offerError: string | null = null;
    let offerTemplate: string | null = null;
    if (input.offer) {
      const kind: OfferKind | null =
        input.offer.kind === "video" || input.offer.kind === "image" || input.offer.kind === "imgvid" ? input.offer.kind : null;
      const price = parseOfferPrice(input.offer.price);
      const textAr = String(input.offer.textAr ?? "");
      offerError = !kind ? "نوع العرض غير صالح." : !price ? "اكتب سعراً صالحاً للعرض." : offerTextIssue(textAr, price, "ar", kind);
      if (!offerError && kind && price) offerTemplate = offerTemplateName(kind, offerParagraphs(textAr, price, "ar").length);
      if (offerError) return { ok: false, error: offerError };
    }
    const template = offerTemplate
      ? templates.find((t) => t.name === offerTemplate && t.language === "ar")
      : templates.find((t) => t.name === input.templateName && t.language === input.templateLanguage);
    if (offerTemplate && !template) {
      return { ok: false, error: `قالب العرض بهذا العدد من الفقرات (${offerTemplate}) غير معتمد بعد من Meta.` };
    }
    let params: ParamSpec[] = (Array.isArray(input.params) ? input.params : []).map((p) =>
      p && p.kind === "customer_name" ? { kind: "customer_name" } : { kind: "text", value: String((p as { value?: unknown })?.value ?? "").trim() },
    );
    const headerFormat = template?.headerFormat?.toUpperCase() ?? null;
    const headerImageUrl = headerFormat === "IMAGE" ? input.headerImageUrl?.trim() || null : null;
    const headerVideoUrl = headerFormat === "VIDEO" ? input.headerVideoUrl?.trim() || null : null;
    const imageVideo = template ? isImageVideoOffer(template.name) : false;
    const followupVideoUrl = imageVideo ? input.followupVideoUrl?.trim() || null : null;

    // 141: the promo templates take their variables from the program, never from the browser.
    const promoTemplate = template ? isPromoTemplate(template.name) : false;
    let promo: null | {
      product: PromoProductInfo;
      benefitAr: string;
      benefitFr: string | null;
      paramsFr: ParamSpec[] | null;
      frTemplate: WaTemplateInfo | null;
    } = null;
    if (template && isOfferTemplate(template.name) && !input.offer) return { ok: false, error: "اختر «عرض بنص حر» واكتب النص والسعر." };
    if (template && isOfferTemplate(template.name) && input.offer) {
      // 142: the team's own text and price; the product only says what is sold and what the bot sells.
      const productId = input.offer.productId ?? "";
      if (!UUID.test(productId)) return { ok: false, error: "اختر «المنتج المعروض»." };
      const product = await readPromoProduct(productId);
      if (!product) return { ok: false, error: "المنتج المعروض غير موجود." };
      if (!product.botEnabled) return { ok: false, error: "المنتج المعروض غير مفعّل في البوت: من يضغط «اطلب الآن» لن يجد من يكمل معه البيع." };
      const price = parseOfferPrice(input.offer.price) as number;
      const kind = offerTemplateKind(template.name) ?? "video";
      const paragraphsAr = offerParagraphs(String(input.offer.textAr ?? ""), price, "ar");
      params = offerTemplateParams(kind, paragraphsAr, price, "ar");
      const textFr = String(input.offer.textFr ?? "").trim();
      let paramsFr: ParamSpec[] | null = null;
      let frTemplate: WaTemplateInfo | null = null;
      if (textFr) {
        const frIssue = offerTextIssue(textFr, price, "fr", kind);
        if (frIssue) return { ok: false, error: frIssue };
        const paragraphsFr = offerParagraphs(textFr, price, "fr");
        if (kind !== "imgvid" && paragraphsFr.length !== paragraphsAr.length) {
          return { ok: false, error: `النص الفرنسي يجب أن يكون بعدد فقرات النص العربي (${paragraphsAr.length}).` };
        }
        frTemplate = templates.find((t) => t.name === template.name && t.language === "fr" && isCampaignTemplate(t)) ?? null;
        paramsFr = frTemplate ? offerTemplateParams(kind, paragraphsFr, price, "fr") : null;
      }
      promo = {
        product: { ...product, price },
        benefitAr: "",
        benefitFr: null,
        paramsFr,
        frTemplate: paramsFr ? frTemplate : null,
      };
    } else if (promoTemplate) {
      const productId = input.promo?.productId ?? "";
      if (!UUID.test(productId)) return { ok: false, error: "اختر «المنتج المعروض»." };
      const product = await readPromoProduct(productId);
      if (!product) return { ok: false, error: "المنتج المعروض غير موجود." };
      if (!product.botEnabled) return { ok: false, error: "المنتج المعروض غير مفعّل في البوت: من يضغط «اطلب الآن» لن يجد من يكمل معه البيع." };
      if (!(product.price > 0)) return { ok: false, error: "سعر المنتج المعروض غير صالح." };
      const benefitAr = String(input.promo?.benefitAr ?? "").replace(/[\r\n\t]+/g, " ").trim();
      if (!benefitAr) return { ok: false, error: "اكتب أهم فائدة للمنتج." };
      const benefitFr = String(input.promo?.benefitFr ?? "").replace(/[\r\n\t]+/g, " ").trim() || null;
      const priceText = promoPriceText(product.price);
      params = promoParams({ productName: product.nameAr, benefit: benefitAr, price: priceText });
      const frTemplate = templates.find((t) => t.name === template!.name && t.language === "fr" && isCampaignTemplate(t)) ?? null;
      const paramsFr =
        frTemplate && benefitFr && product.nameFr ? promoParams({ productName: product.nameFr, benefit: benefitFr, price: priceText }) : null;
      promo = { product, benefitAr, benefitFr, paramsFr, frTemplate: paramsFr ? frTemplate : null };
    }

    const issue = campaignTemplateIssue(template, params, { imageUrl: headerImageUrl, videoUrl: headerVideoUrl, followupVideoUrl });
    if (issue || !template) return { ok: false, error: issue ?? "اختر قالباً معتمداً." };
    // What the campaign list shows: the body with {{1}} as a placeholder name.
    const messageText = renderTemplateBody(template.body, params, "{الاسم}");

    if (input.audienceType === "by_product" && !input.productId) {
      return { ok: false, error: "اختر منتجاً." };
    }
    if (!["all_confirmed", "by_product", "manual", "all_contacts", "by_orders"].includes(input.audienceType)) {
      return { ok: false, error: "نوع جمهور غير معروف." };
    }
    if (input.audienceType === "manual" && !(input.manualRecipients && input.manualRecipients.length > 0)) {
      return { ok: false, error: "أضف مستلماً واحداً على الأقل." };
    }

    const excludeShippedProductIds = input.excludeShippedProductIds ?? [];
    const ordersAudience = cleanOrdersAudience(input.ordersAudience);

    // Manual mode locks its recipient list in at creation time, so the
    // exclusion filter has to be applied here too, not just at Send.
    let manualRecipients = input.manualRecipients ?? [];
    if (input.audienceType === "manual" && excludeShippedProductIds.length > 0) {
      const excluded = await shippedPhonesForProducts(excludeShippedProductIds);
      manualRecipients = manualRecipients.filter((r) => !excluded.has(r.phone));
      if (manualRecipients.length === 0) {
        return { ok: false, error: "تم استبعاد جميع المستلمين المختارين (تم شحن المنتج المستبعد لهم)." };
      }
    }

    const { selectedCountryId } = await getCountryScope();
    const supabase = createServiceClient();

    const { data: campaign, error: cErr } = await supabase
      .from("marketing_campaigns")
      .insert({
        message_text: messageText,
        image_url: headerImageUrl,
        channel: "template",
        template_name: template.name,
        template_language: template.language,
        template_params: params,
        template_text_ar: templateText(template),
        header_image_url: headerImageUrl,
        header_video_url: headerVideoUrl,
        stop_button_index: stopButtonIndex(template),
        order_button_index: promo ? orderButtonIndex(template) : null,
        decline_button_index: promo ? declineButtonIndex(template) : null,
        followup_video_url: followupVideoUrl,
        video_button_index: imageVideo ? videoButtonIndex(template) : null,
        promo_product_id: promo?.product.id ?? null,
        promo_kind: promo ? (headerFormat === "VIDEO" ? "video" : "image") : null,
        promo_name_ar: promo?.product.nameAr ?? null,
        promo_name_fr: promo?.product.nameFr ?? null,
        promo_benefit_ar: promo?.benefitAr || null,
        promo_benefit_fr: promo?.benefitFr || null,
        promo_price: promo?.product.price ?? null,
        template_language_fr: promo?.frTemplate ? promo.frTemplate.language : null,
        template_params_fr: promo?.frTemplate ? promo.paramsFr : null,
        template_text_fr: promo?.frTemplate ? templateText(promo.frTemplate) : null,
        // 141: all_contacts = manual + kind; 144: by_orders = by_product (products) / all_confirmed (any product) + kind orders.
        audience_type:
          input.audienceType === "all_contacts"
            ? "manual"
            : input.audienceType === "by_orders"
              ? ordersAudience.product_ids.length
                ? "by_product"
                : "all_confirmed"
              : input.audienceType,
        audience_filters:
          input.audienceType === "all_contacts"
            ? { kind: "all_contacts", ...cleanAudienceFilters(input.audienceFilters) }
            : input.audienceType === "by_orders"
              ? { kind: "orders", ...ordersAudience }
              : {},
        product_id:
          input.audienceType === "by_product" ? input.productId : input.audienceType === "by_orders" ? ordersAudience.product_ids[0] ?? null : null,
        exclude_shipped_product_ids: input.audienceType === "all_contacts" ? [] : excludeShippedProductIds,
        status: "draft",
        total_recipients: input.audienceType === "manual" ? manualRecipients.length : 0,
        country_id: selectedCountryId,
        created_by: session.access.userId,
      })
      .select("id")
      .single();
    if (cErr || !campaign) return { ok: false, error: cErr?.message || "Failed to create campaign." };

    if (input.audienceType === "manual" && manualRecipients.length) {
      const rows = manualRecipients.map((r) => ({
        campaign_id: campaign.id,
        phone: r.phone,
        customer_name: r.customerName,
        status: "pending" as const,
      }));
      const { error: insErr } = await supabase
        .from("marketing_campaign_recipients")
        .upsert(rows, { onConflict: "campaign_id,phone", ignoreDuplicates: true });
      if (insErr) return { ok: false, error: insErr.message };
    }

    revalidatePath("/admin/marketing");
    return { ok: true, campaignId: String(campaign.id) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Failed to create campaign." };
  }
}

/**
 * 141: the price on a promo campaign must still be the product's price (what the bot says).
 * 142: a free-text offer keeps the team's own price (the bot and the order use it).
 */
async function promoPriceIssue(campaign: {
  promo_product_id: string | null;
  promo_price: number | string | null;
  template_name?: string | null;
}): Promise<string | null> {
  if (!campaign.promo_product_id) return null;
  const product = await readPromoProduct(campaign.promo_product_id);
  if (!product) return "المنتج المعروض لم يعد موجوداً.";
  if (!product.botEnabled) return "المنتج المعروض لم يعد مفعّلاً في البوت.";
  if (isOfferTemplate(campaign.template_name)) return Number(campaign.promo_price) > 0 ? null : "سعر العرض غير صالح.";
  if (Number(campaign.promo_price) !== product.price) {
    return `تغيّر سعر المنتج (${promoPriceText(Number(campaign.promo_price))} ← ${promoPriceText(product.price)} أوقية). احذف هذه المسودة وأنشئ الحملة من جديد حتى يطابق السعر ما يقوله البوت.`;
  }
  return null;
}

export type SendPreview = {
  recipients: number;
  /** all_contacts only: who was left out and why. */
  excluded: Omit<ContactsAudienceCounts, "matched" | "eligible" | "eligible_fr"> | null;
  frRecipients: number | null;
  dailyCap: number;
  days: number;
  pricePerMessage: number;
  currency: string;
  cost: number;
  hours: string;
  minDaysBetween: number;
};

/** 141: the confirmation before a send: final count after the exclusions, days, estimated cost. */
export async function campaignSendPreviewAction(campaignId: string): Promise<{ ok: true; preview: SendPreview } | { ok: false; error: string }> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const supabase = createServiceClient();
    const { data: campaign, error } = await supabase
      .from("marketing_campaigns")
      .select("id, audience_type, product_id, exclude_shipped_product_ids, status, country_id, channel, promo_product_id, promo_price, template_language_fr, audience_filters, template_name")
      .eq("id", campaignId)
      .maybeSingle();
    if (error || !campaign) return { ok: false, error: error?.message || "الحملة غير موجودة." };
    if (campaign.status !== "draft") return { ok: false, error: "هذه الحملة ليست في وضع المسودة." };
    const priceIssue = await promoPriceIssue(campaign);
    if (priceIssue) return { ok: false, error: priceIssue };

    let recipients = 0;
    let excluded: SendPreview["excluded"] = null;
    let frRecipients: number | null = null;
    if (isAllContacts(campaign)) {
      const c = await contactsAudience(
        (campaign.audience_filters ?? {}) as Record<string, unknown>,
        campaign.promo_product_id,
        Boolean(campaign.template_language_fr),
        null,
      );
      recipients = c.eligible;
      frRecipients = c.eligible_fr;
      excluded = { opted_out: c.opted_out, team_number: c.team_number, declined_product: c.declined_product, open_order: c.open_order, fr_unavailable: c.fr_unavailable };
    } else if (campaign.audience_type === "manual") {
      const { count } = await supabase.from("marketing_campaign_recipients").select("id", { count: "exact", head: true }).eq("campaign_id", campaignId);
      recipients = count ?? 0;
    } else {
      recipients = (await resolveCampaignAudience(campaign)).length;
    }
    const settings = await loadMarketingSettings();
    const cap = effectiveDailyCap(settings);
    return {
      ok: true,
      preview: {
        recipients,
        excluded,
        frRecipients,
        dailyCap: cap,
        days: cap > 0 ? Math.ceil(recipients / cap) : 0,
        pricePerMessage: settings.pricePerMessage,
        currency: settings.priceCurrency,
        cost: Math.round(recipients * settings.pricePerMessage * 100) / 100,
        hours: `${String(settings.sendStartHour).padStart(2, "0")}:00–${String(settings.sendEndHour).padStart(2, "0")}:00`,
        minDaysBetween: settings.minDaysBetween,
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر تجهيز التأكيد." };
  }
}

export async function deleteDraftCampaignAction(campaignId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const { data, error } = await createServiceClient()
      .from("marketing_campaigns")
      .delete()
      .eq("id", campaignId)
      .eq("status", "draft")
      .select("id")
      .maybeSingle();
    if (error) return { ok: false, error: error.message };
    if (!data) return { ok: false, error: "لا يمكن حذف حملة بدأ إرسالها." };
    revalidatePath("/admin/marketing");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر الحذف." };
  }
}

export type SendCampaignResult = { ok: true; recipientCount: number } | { ok: false; error: string };

/**
 * Flips a draft campaign to `sending` and (for the two automatic audience
 * modes) bulk-inserts the recipient rows resolved fresh right now. Does NOT
 * send anything itself — the wa-send Edge Function's campaign tick (run
 * every minute by the Netlify scheduler) picks it up. The
 * `.eq("status", "draft")` guard prevents a double-submit from
 * double-inserting/double-starting; the DB's unique(campaign_id, phone)
 * index is a second line of defense. Historical (Baileys) drafts cannot be
 * sent any more.
 */
export async function sendCampaignAction(campaignId: string): Promise<SendCampaignResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const supabase = createServiceClient();

    const { data: campaign, error: gErr } = await supabase
      .from("marketing_campaigns")
      .select("id, audience_type, product_id, exclude_shipped_product_ids, status, country_id, channel, promo_product_id, promo_price, template_language_fr, audience_filters, template_name")
      .eq("id", campaignId)
      .maybeSingle();
    if (gErr || !campaign) return { ok: false, error: gErr?.message || "الحملة غير موجودة." };
    if (campaign.status !== "draft") return { ok: false, error: "هذه الحملة ليست في وضع المسودة." };
    if (campaign.channel !== "template") return { ok: false, error: OLD_CAMPAIGN_ERROR };
    // 141: the price is checked again at send time.
    const priceIssue = await promoPriceIssue(campaign);
    if (priceIssue) return { ok: false, error: priceIssue };

    const { selectedCountryId } = await getCountryScope();
    if (campaign.country_id !== selectedCountryId) {
      return {
        ok: false,
        error: "هذه الحملة تابعة لدولة أخرى. يرجى التبديل إلى دولة الحملة قبل الإرسال.",
      };
    }

    let recipientCount = 0;

    if (isAllContacts(campaign)) {
      // 141: inserted inside the database (INSERT … SELECT), newest contact first — never cut at 1000 rows.
      const c = await contactsAudience(
        (campaign.audience_filters ?? {}) as Record<string, unknown>,
        campaign.promo_product_id,
        Boolean(campaign.template_language_fr),
        campaignId,
      );
      recipientCount = c.inserted;
      if (recipientCount === 0) return { ok: false, error: "لا يوجد عملاء مطابقون بعد الاستبعاد." };
    } else if (campaign.audience_type === "manual") {
      const { count } = await supabase
        .from("marketing_campaign_recipients")
        .select("id", { count: "exact", head: true })
        .eq("campaign_id", campaignId);
      recipientCount = count ?? 0;
      if (recipientCount === 0) return { ok: false, error: "لا يوجد مستلمون لهذه الحملة." };
    } else {
      const recipients = await resolveCampaignAudience(campaign);
      if (recipients.length === 0) return { ok: false, error: "لا يوجد عملاء مطابقون لهذا الاختيار." };

      const rows = recipients.map((r) => ({
        campaign_id: campaignId,
        phone: r.phone,
        customer_name: r.customerName,
        status: "pending" as const,
      }));
      const { error: insErr } = await supabase
        .from("marketing_campaign_recipients")
        .upsert(rows, { onConflict: "campaign_id,phone", ignoreDuplicates: true });
      if (insErr) return { ok: false, error: insErr.message };
      recipientCount = recipients.length;
    }

    const { data: updated, error: uErr } = await supabase
      .from("marketing_campaigns")
      .update({
        status: "sending",
        total_recipients: recipientCount,
        started_at: new Date().toISOString(),
      })
      .eq("id", campaignId)
      .eq("status", "draft")
      .select("id")
      .maybeSingle();
    if (uErr) return { ok: false, error: uErr.message };
    if (!updated) return { ok: false, error: "تم إرسال هذه الحملة بالفعل." };

    revalidatePath("/admin/marketing");
    return { ok: true, recipientCount };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Failed to start sending." };
  }
}

export type ResumeCampaignResult = { ok: true } | { ok: false; error: string };

/**
 * Resumes a template campaign: auto-paused after 3 failures in a row (status failed), or paused
 * by hand / by the number's quality (141: status failed + paused_reason). Refused while the last known quality
 * is still YELLOW or RED (the sender would pause it again at once).
 */
export async function resumeCampaignAction(campaignId: string): Promise<ResumeCampaignResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const settings = await loadMarketingSettings();
    if (settings.numberQuality === "YELLOW" || settings.numberQuality === "RED") {
      return { ok: false, error: `جودة الرقم ما زالت ${settings.numberQuality === "RED" ? "حمراء" : "صفراء"}؛ انتظر حتى تعود خضراء ثم استأنف.` };
    }
    const supabase = createServiceClient();
    const { data, error } = await supabase
      .from("marketing_campaigns")
      .update({ status: "sending", consecutive_failures: 0, paused_reason: null, paused_at: null })
      .eq("id", campaignId)
      .eq("status", "failed")
      .eq("channel", "template")
      .select("id")
      .maybeSingle();
    if (error) return { ok: false, error: error.message };
    if (!data) return { ok: false, error: "لا يمكن استئناف هذه الحملة (ليست متوقفة، أو حملة قديمة قبل الربط الرسمي)." };

    revalidatePath("/admin/marketing");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Failed to resume campaign." };
  }
}

/** 141: «إيقاف مؤقت»: the sender takes no one from this campaign until it is resumed. */
export async function pauseCampaignAction(campaignId: string): Promise<ResumeCampaignResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const { data, error } = await createServiceClient()
      .from("marketing_campaigns")
      .update({ status: "failed", paused_reason: "manual", paused_at: new Date().toISOString() })
      .eq("id", campaignId)
      .eq("status", "sending")
      .select("id")
      .maybeSingle();
    if (error) return { ok: false, error: error.message };
    if (!data) return { ok: false, error: "هذه الحملة ليست قيد الإرسال." };
    revalidatePath("/admin/marketing");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر الإيقاف." };
  }
}

/** 141: the owner's sending settings (daily cap never above Meta's tier, price per message for the cost estimate). */
export async function saveMarketingSettingsAction(input: {
  dailyCap: number;
  pricePerMessage: number;
  priceCurrency: string;
  /** 149: days without a second offer for the same product (0 = off). */
  sameProductDays?: number;
}): Promise<ResumeCampaignResult> {
  try {
    const session = await assertOwnerUser();
    const dailyCap = Math.floor(Number(input.dailyCap));
    const price = Number(input.pricePerMessage);
    if (!Number.isFinite(dailyCap) || dailyCap < 0) return { ok: false, error: "الحد اليومي غير صالح." };
    if (!Number.isFinite(price) || price < 0 || price > 1000) return { ok: false, error: "سعر الرسالة غير صالح." };
    const sameProductDays = input.sameProductDays === undefined ? undefined : Math.floor(Number(input.sameProductDays));
    if (sameProductDays !== undefined && (!Number.isFinite(sameProductDays) || sameProductDays < 0 || sameProductDays > 365)) {
      return { ok: false, error: "مدة المنتج نفسه بين 0 و365 يومًا." };
    }
    const currency = ["USD", "MRU", "EUR"].includes(input.priceCurrency) ? input.priceCurrency : "USD";
    const settings = await loadMarketingSettings();
    const tier = tierLimit(settings.numberMessagingLimit);
    if (tier && dailyCap > tier) return { ok: false, error: `الحد اليومي لا يتجاوز حد Meta الحالي (${tier} رسالة).` };
    const { error } = await createServiceClient()
      .from("marketing_settings")
      .upsert({
        id: true,
        daily_cap: dailyCap,
        price_per_message: price,
        price_currency: currency,
        ...(sameProductDays !== undefined ? { same_product_days: sameProductDays } : {}),
        updated_at: new Date().toISOString(),
        updated_by: session.access.userId,
      });
    if (error) return { ok: false, error: error.message };
    revalidatePath("/admin/marketing");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر الحفظ." };
  }
}

export type RecipientStatus = "pending" | "sending" | "sent" | "failed" | "skipped";

export type RecipientListRow = {
  id: string;
  phone: string;
  customerName: string | null;
  status: RecipientStatus;
  errorMessage: string | null;
  sentAt: string | null;
  /** 141 */
  response: "ordered" | "declined" | null;
  respondedAt: string | null;
  language: string | null;
  nextTryAt: string | null;
  /** WhatsApp's delivery status of the sent template (delivered, read, failed …) and its error. */
  deliveryStatus: string | null;
  deliveryError: string | null;
};

export type ListRecipientsResult = { ok: true; recipients: RecipientListRow[] } | { ok: false; error: string };

/** Full recipient list for a campaign's drill-down view. */
export async function listCampaignRecipientsAction(campaignId: string): Promise<ListRecipientsResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const supabase = createServiceClient();
    const { data, error } = await supabase
      .from("marketing_campaign_recipients")
      .select("id, phone, customer_name, status, error_message, sent_at, response, responded_at, language, next_try_at, wamid")
      .eq("campaign_id", campaignId)
      .order("responded_at", { ascending: false, nullsFirst: false })
      .order("sent_at", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: true })
      .limit(500);
    if (error) return { ok: false, error: error.message };

    // Delivery statuses arrive later through the webhook, on the recorded message.
    const wamids = (data ?? []).map((r) => r.wamid).filter((w): w is string => typeof w === "string" && w.length > 0);
    const delivery = new Map<string, { status: string | null; error: string | null }>();
    for (let i = 0; i < wamids.length; i += 200) {
      const { data: msgs } = await supabase.from("wa_messages").select("wamid, status, error").in("wamid", wamids.slice(i, i + 200));
      for (const m of msgs ?? []) delivery.set(String(m.wamid), { status: m.status ?? null, error: m.error ?? null });
    }

    return {
      ok: true,
      recipients: (data ?? []).map((r) => ({
        id: String(r.id),
        phone: r.phone,
        customerName: r.customer_name,
        status: r.status as RecipientStatus,
        errorMessage: r.error_message,
        sentAt: r.sent_at,
        response: r.response === "ordered" || r.response === "declined" ? r.response : null,
        respondedAt: r.responded_at ?? null,
        language: r.language ?? null,
        nextTryAt: r.next_try_at ?? null,
        deliveryStatus: r.wamid ? delivery.get(r.wamid)?.status ?? null : null,
        deliveryError: r.wamid ? delivery.get(r.wamid)?.error ?? null : null,
      })),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Failed to load recipients." };
  }
}

/*
 * 145: «إرسال تجريبي». The campaign's message, as a recipient would get it, to ONE of the
 * team's own numbers (marketing_team_numbers), never to a customer. No campaign recipient
 * is written: it counts in no statistic, the 7-day rule and the daily cap do not hold it,
 * and it gives no offer price (marketing_offer_prices reads recipients only). The buttons
 * go without their campaign payloads, so a tap there records no answer for the campaign.
 */
const TEST_NAME_FR = "Cher client";

function testParams(specs: unknown, language: "ar" | "fr"): string[] {
  if (!Array.isArray(specs)) return [];
  return specs.map((spec) => {
    if (spec && typeof spec === "object" && (spec as { kind?: unknown }).kind === "customer_name") {
      return language === "fr" ? TEST_NAME_FR : NAME_FALLBACK_AR;
    }
    const value = spec && typeof spec === "object" ? (spec as { value?: unknown }).value : null;
    return typeof value === "string" && value.trim() ? value.trim() : "-";
  });
}

export async function testSendCampaignAction(
  campaignId: string,
  phone: string,
  language: "ar" | "fr" = "ar",
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    if (!UUID.test(campaignId)) return { ok: false, error: "حملة غير صالحة." };
    const team = await loadTeamNumbers();
    const to = team.find((t) => t.phone === String(phone ?? "").replace(/\D/g, ""));
    if (!to) return { ok: false, error: "الإرسال التجريبي لأرقام الفريق المسجلة فقط." };

    const { data: c, error } = await createServiceClient()
      .from("marketing_campaigns")
      .select("id, channel, country_id, template_name, template_language, template_params, template_language_fr, template_params_fr, template_text_ar, template_text_fr, header_image_url, header_video_url")
      .eq("id", campaignId)
      .maybeSingle();
    if (error || !c) return { ok: false, error: error?.message || "الحملة غير موجودة." };
    if (c.channel !== "template" || !c.template_name) return { ok: false, error: OLD_CAMPAIGN_ERROR };
    const { selectedCountryId } = await getCountryScope();
    if (c.country_id !== selectedCountryId) return { ok: false, error: "هذه الحملة تابعة لدولة أخرى." };

    const fr = language === "fr" && Boolean(c.template_language_fr);
    if (language === "fr" && !fr) return { ok: false, error: "لا توجد نسخة فرنسية لهذه الحملة." };
    const templateLanguage = fr ? String(c.template_language_fr) : String(c.template_language);
    const approved = await listApprovedTemplates();
    if (!approved.some((t) => t.name === c.template_name && t.language === templateLanguage && isCampaignTemplate(t))) {
      return { ok: false, error: "قالب هذه الحملة لم يعد معتمداً من Meta." };
    }
    const bodyParams = testParams(fr ? c.template_params_fr ?? c.template_params : c.template_params, fr ? "fr" : "ar");
    const body = String((fr ? c.template_text_fr : c.template_text_ar) ?? "").trim();
    const text = body ? body.replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n: string) => bodyParams[Number(n) - 1] ?? m) : null;

    const result = await sendWhatsApp({
      purpose: "campaign",
      to: { phone: to.phone },
      template: {
        name: String(c.template_name),
        language: templateLanguage,
        bodyParams,
        headerImageUrl: c.header_image_url ?? null,
        headerVideoUrl: c.header_video_url ?? null,
        quickReplyPayloads: [],
      },
      ref: `campaign-test:${campaignId}`,
      templateText: text ? `🧪 إرسال تجريبي\n\n${text}` : null,
    });
    if (result.ok) return { ok: true };
    if (result.skipped === "opted_out") return { ok: false, error: "هذا الرقم أوقف العروض، فلا تصله رسائل تسويقية." };
    if (result.skipped) return { ok: false, error: `لم يُرسل (${result.skipped}).` };
    // 146: Meta's per-user marketing limit; no automatic retry.
    if (String(result.errorCode ?? "") === "131049" || /\b131049\b/.test(String(result.errorMessage ?? ""))) {
      return { ok: false, error: "Meta أوقفت الرسالة مؤقتًا لهذا الرقم، جرّب رقمًا آخر أو انتظر" };
    }
    return { ok: false, error: `رفض واتساب الرسالة${result.errorCode ? ` (${result.errorCode})` : ""}: ${result.errorMessage}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر الإرسال التجريبي." };
  }
}

/**
 * 149: «تم الاتصال» in «ضغط اطلب ولم يكمل»: who called and when; the customer leaves the list.
 * Staff who handle orders can use it, not only the campaign managers.
 */
export async function markPromoFollowupCalledAction(recipientId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const session = await assertAnyPermission([PERMISSIONS.marketing_messages, PERMISSIONS.confirm_orders, PERMISSIONS.cancel_orders]);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(recipientId)) return { ok: false, error: "معرّف غير صالح." };
    const { data, error } = await createServiceClient().rpc("marketing_promo_mark_called", {
      p_recipient: recipientId,
      p_user: session.access.userId,
    });
    if (error) return { ok: false, error: error.message };
    if (data !== true) return { ok: false, error: "سُجّل الاتصال بهذا الزبون من قبل." };
    revalidatePath("/admin/marketing");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر الحفظ." };
  }
}
