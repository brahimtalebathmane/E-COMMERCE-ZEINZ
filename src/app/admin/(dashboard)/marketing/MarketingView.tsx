"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { adminAr as a } from "@/locales/admin-ar";
import {
  AdminBadge,
  AdminButton,
  AdminCard,
  AdminEmptyState,
  AdminPageHeader,
  AdminSelect,
  type StatusHue,
  AdminFilePicker,
} from "@/components/admin/ui";
import { createClient } from "@/lib/supabase/client";
import {
  campaignTemplateIssue,
  defaultParams,
  isOfferTemplate,
  isPromoTemplate,
  OFFER_MAX_PARAGRAPHS,
  offerParagraphs,
  offerTemplateName,
  offerTemplateParams,
  offerTextIssue,
  OFFER_IMGVID_TEMPLATE,
  parseOfferPrice,
  promoParams,
  type OfferKind,
  promoPriceText,
  renderTemplateBody,
  stopButtonIndex,
  type ParamSpec,
} from "@/lib/whatsapp/campaign-template";
import type { WaTemplateInfo } from "@/lib/whatsapp/wa-send-client";
import { CAMPAIGN_VIDEO_TARGET_BYTES, prepareWhatsAppVideo } from "@/lib/media/compress-video";
import { compressImageToJpeg, snapshotFromVideo } from "@/lib/media/compress-image";
import { effectiveDailyCap } from "@/lib/whatsapp/marketing-limits";
import type { AudienceType, CampaignRow, CampaignStatus, MarketingData, RecipientRow, TeamNumber } from "./data";
import { FollowupList } from "./FollowupList";
import type { ContactsAudienceCounts, PrevResponse, PromoProductInfo, RecipientListRow, RecipientStatus, SendPreview } from "./actions";
import {
  campaignSendPreviewAction,
  createCampaignAction,
  createCampaignVideoUploadAction,
  deleteDraftCampaignAction,
  finalizeCampaignVideoAction,
  listCampaignRecipientsAction,
  listMarketingTemplatesAction,
  pauseCampaignAction,
  previewAudienceAction,
  previewOrdersAudienceAction,
  previewContactsAudienceAction,
  promoProductInfoAction,
  resumeCampaignAction,
  saveMarketingSettingsAction,
  searchCustomersAction,
  sendCampaignAction,
  testSendCampaignAction,
} from "./actions";

export type MarketingPrefill = {
  ordered: "yes" | "no" | "";
  productId: string;
  language: "ar" | "fr" | "";
  lastDays: number | null;
};

/** 143: the answer to an earlier campaign, as the audience filter offers it. */
const PREV_RESPONSE_LABEL: Record<PrevResponse, string> = {
  no_reply: "لم يرد عليها",
  tapped_no_order: "ضغط «اطلب الآن» ولم يطلب",
  declined: "ضغط «لست مهتمًا»",
  ordered: "طلب بعدها",
  received: "وصلته (أي رد)",
};

/** 143: a campaign named in a list (template, product, date). */
function campaignLabel(c: CampaignRow): string {
  const day = new Date(c.createdAt).toLocaleDateString("ar-MR", { day: "numeric", month: "short", timeZone: "UTC" });
  return `${c.templateName ?? "حملة"}${c.promoNameAr ? ` · ${c.promoNameAr}` : ""} · ${day} (${NUM.format(c.sentCount)} أُرسلت)`;
}

const RECIPIENT_STATUS: Record<RecipientStatus, { hue: StatusHue; label: string }> = {
  pending: { hue: "slate", label: a.marketing.recipientStatusPending },
  sending: { hue: "sky", label: a.marketing.recipientStatusSending },
  sent: { hue: "emerald", label: a.marketing.recipientStatusSent },
  failed: { hue: "red", label: a.marketing.recipientStatusFailed },
  skipped: { hue: "amber", label: a.marketing.recipientStatusSkipped },
};

const SKIP_REASON: Record<string, string> = {
  opted_out: "أوقف العروض",
  team_number: "رقم من الفريق",
  declined_product: "رفض هذا المنتج سابقاً",
  open_order: "لديه طلب مفتوح للمنتج",
  fr_unavailable: "يتحدث الفرنسية ولا توجد نسخة فرنسية معتمدة",
  no_number: "رقم غير صالح",
};

const DELIVERY_LABEL: Record<string, string> = {
  accepted: "مقبولة",
  sent: "أُرسلت",
  delivered: "وصلت",
  read: "قُرئت",
  failed: "لم تصل",
};

const TIER: Record<string, string> = {
  TIER_50: "50", TIER_250: "250", TIER_1K: "1000", TIER_2K: "2000", TIER_10K: "10000", TIER_100K: "100000",
};

function limitText(limit: string | null | undefined): string | null {
  if (!limit || limit === "TIER_NOT_SET") return null;
  if (limit === "TIER_UNLIMITED") return a.marketing.limitUnlimited;
  return TIER[limit] ? `${TIER[limit]} ${a.marketing.limitUnit}` : limit;
}

const templateKey = (t: Pick<WaTemplateInfo, "name" | "language">) => `${t.name}|${t.language}`;

const STATUS_HUE: Record<CampaignStatus, StatusHue> = {
  draft: "slate",
  sending: "sky",
  paused: "amber",
  completed: "emerald",
  failed: "red",
};

const STATUS_LABEL: Record<CampaignStatus, string> = {
  draft: a.marketing.statusDraft,
  sending: a.marketing.statusSending,
  paused: "موقوفة مؤقتاً",
  completed: a.marketing.statusCompleted,
  failed: a.marketing.statusFailed,
};

const AUDIENCE_LABEL: Record<AudienceType, string> = {
  all_contacts: "كل من تواصل معنا عبر واتساب",
  all_confirmed: a.marketing.audienceAllConfirmed,
  by_product: a.marketing.audienceByProduct,
  by_orders: "حسب الطلبات",
  manual: a.marketing.audienceManual,
};

/** 144: order statuses the by_orders audience offers (the order's current status). */
const ORDER_STATUS_OPTIONS = ["pending", "no_answer", "customer_postponed", "confirmed", "shipped", "cancelled", "internal_return"] as const;
type OrderStatusOption = (typeof ORDER_STATUS_OPTIONS)[number];

const DATE_FORMATTER = new Intl.DateTimeFormat("ar", { dateStyle: "medium", timeStyle: "short" });
const NUM = new Intl.NumberFormat("ar");

function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "—" : DATE_FORMATTER.format(d);
}

const pct = (n: number, of: number) => (of > 0 ? `${Math.round((100 * n) / of)}%` : "—");

type SenderStatus = { connected?: boolean; qualityRating?: string | null; messagingLimit?: string | null };

function SenderStatusBadge() {
  const [status, setStatus] = useState<SenderStatus | null>(null);
  const [checking, setChecking] = useState(true);

  const check = useCallback(() => {
    setChecking(true);
    fetch("/api/admin/marketing-sender-status", { cache: "no-store" })
      .then((res) => res.json())
      .then((json: SenderStatus) => setStatus(json))
      .catch(() => setStatus({ connected: false }))
      .finally(() => setChecking(false));
  }, []);

  useEffect(() => {
    check();
  }, [check]);

  const quality = status?.qualityRating ? a.marketing.quality[status.qualityRating as keyof typeof a.marketing.quality] ?? status.qualityRating : null;
  const limit = limitText(status?.messagingLimit);

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs font-semibold text-muted">{a.marketing.senderStatusLabel}</span>
      {checking ? (
        <AdminBadge hue="slate" size="sm">…</AdminBadge>
      ) : status?.connected ? (
        <AdminBadge hue="emerald" size="sm">{a.marketing.senderConnected}</AdminBadge>
      ) : (
        <AdminBadge hue="red" size="sm">{a.marketing.senderDisconnected}</AdminBadge>
      )}
      {!checking && status?.connected && quality ? (
        <AdminBadge hue={status.qualityRating === "GREEN" ? "emerald" : status.qualityRating === "RED" ? "red" : "amber"} size="sm" dot={false}>
          {a.marketing.qualityLabel}: {quality}
        </AdminBadge>
      ) : null}
      {!checking && status?.connected && limit ? (
        <AdminBadge hue="slate" size="sm" dot={false}>
          {a.marketing.limitLabel}: {limit}
        </AdminBadge>
      ) : null}
      <button type="button" onClick={check} aria-label="↻" className="text-xs font-semibold text-brand underline-offset-2 hover:underline">
        ↻
      </button>
    </div>
  );
}

/** A WhatsApp-like bubble: media, text, footer, buttons. */
function WhatsAppPreview({
  imageUrl,
  videoUrl,
  body,
  footer,
  buttons,
  dir,
}: {
  imageUrl?: string | null;
  videoUrl?: string | null;
  body: string;
  footer?: string | null;
  buttons: string[];
  dir: "rtl" | "ltr";
}) {
  return (
    <div className="rounded-2xl bg-[#e5ddd5] p-3 dark:bg-[#0b141a]">
      <div className="max-w-sm overflow-hidden rounded-xl bg-white text-[#111b21] shadow-sm dark:bg-[#202c33] dark:text-[#e9edef]" dir={dir}>
        {videoUrl ? (
          <video src={videoUrl} controls playsInline className="max-h-72 w-full bg-black object-contain" />
        ) : imageUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={imageUrl} alt="" className="max-h-72 w-full object-cover" />
        ) : null}
        <div className="px-3 py-2">
          <p className="whitespace-pre-wrap text-sm leading-relaxed">{body}</p>
          {footer ? <p className="mt-1.5 text-xs text-[#667781] dark:text-[#8696a0]">{footer}</p> : null}
        </div>
        {buttons.map((b, i) => (
          <div key={i} className="border-t border-black/10 py-2 text-center text-sm font-medium text-[#027eb5] dark:border-white/10 dark:text-[#53bdeb]">
            ↩ {b}
          </div>
        ))}
      </div>
    </div>
  );
}

function SettingsCard({ data }: { data: MarketingData }) {
  const router = useRouter();
  const s = data.settings;
  const [cap, setCap] = useState(String(s.dailyCap));
  const [price, setPrice] = useState(String(s.pricePerMessage));
  const [currency, setCurrency] = useState(s.priceCurrency);
  const [sameDays, setSameDays] = useState(String(s.sameProductDays));
  const [saving, setSaving] = useState(false);
  const effective = effectiveDailyCap(s);
  const limit = limitText(s.numberMessagingLimit);

  async function save() {
    setSaving(true);
    try {
      const r = await saveMarketingSettingsAction({
        dailyCap: Number(cap),
        pricePerMessage: Number(price),
        priceCurrency: currency,
        sameProductDays: Number(sameDays || 0),
      });
      if (!r.ok) return toast.error(r.error);
      toast.success("تم حفظ إعدادات الإرسال.");
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  return (
    <AdminCard className="space-y-3">
      <h2 className="text-base font-semibold text-ink">الإرسال الآمن</h2>
      <div className="grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl bg-fill p-3">
          <p className="text-xs text-muted">الحد اليومي الفعلي</p>
          <p className="text-lg font-semibold tabular-nums">{NUM.format(effective)}</p>
          <p className="text-[11px] text-muted">
            {limit ? `حد Meta: ${limit}، مع ترك ${s.reservePct}% لرسائل الطلبات والفواتير` : "حد Meta غير معروف بعد"}
          </p>
        </div>
        <div className="rounded-xl bg-fill p-3">
          <p className="text-xs text-muted">أُرسل اليوم</p>
          <p className="text-lg font-semibold tabular-nums">{NUM.format(s.sentToday)}</p>
        </div>
        <div className="rounded-xl bg-fill p-3">
          <p className="text-xs text-muted">ساعات الإرسال (نواكشوط)</p>
          <p className="text-lg font-semibold tabular-nums">
            {String(s.sendStartHour).padStart(2, "0")}:00–{String(s.sendEndHour).padStart(2, "0")}:00
          </p>
        </div>
        <div className="rounded-xl bg-fill p-3">
          <p className="text-xs text-muted">لكل شخص</p>
          <p className="text-lg font-semibold">رسالة تسويقية كل {s.minDaysBetween} أيام</p>
          <p className="text-[11px] text-muted">
            {s.sameProductDays > 0 ? `وعرض المنتج نفسه مرة واحدة كل ${s.sameProductDays} يومًا` : "دون حد لعرض المنتج نفسه"}
          </p>
        </div>
      </div>
      {data.isOwner ? (
        <div className="grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto_auto] sm:items-end">
          <label className="block space-y-1.5">
            <span className="text-xs font-semibold text-ink">الحد اليومي (المالك فقط)</span>
            <input className="admin-input" inputMode="numeric" value={cap} onChange={(e) => setCap(e.target.value.replace(/\D/g, ""))} />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs font-semibold text-ink">سعر الرسالة التسويقية (للتكلفة التقديرية)</span>
            <input className="admin-input" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value.replace(/[^\d.]/g, ""))} />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs font-semibold text-ink">أيام قبل عرض المنتج نفسه مجددًا (0 = بلا حد)</span>
            <input className="admin-input" inputMode="numeric" value={sameDays} onChange={(e) => setSameDays(e.target.value.replace(/\D/g, ""))} />
          </label>
          <AdminSelect value={currency} onChange={(e) => setCurrency(e.target.value)}>
            <option value="USD">USD</option>
            <option value="MRU">MRU</option>
            <option value="EUR">EUR</option>
          </AdminSelect>
          <AdminButton disabled={saving} onClick={() => void save()}>
            {saving ? "جارٍ الحفظ…" : "حفظ"}
          </AdminButton>
        </div>
      ) : (
        <p className="text-xs text-muted">
          الحد اليومي: {NUM.format(s.dailyCap)} · سعر الرسالة: {s.pricePerMessage} {s.priceCurrency} (يعدّلهما المالك)
        </p>
      )}
    </AdminCard>
  );
}

type ConfirmState = { campaignId: string; preview: SendPreview | null; error: string | null; loading: boolean };

export function MarketingView({ data, prefill = null }: { data: MarketingData; prefill?: MarketingPrefill | null }) {
  const router = useRouter();

  const [templates, setTemplates] = useState<WaTemplateInfo[] | null>(null);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState("");
  const [params, setParams] = useState<ParamSpec[]>([]);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [mediaUploading, setMediaUploading] = useState(false);
  // 146: browser compression progress / result, the image + video offer's video, the last picked video file
  const [videoProgress, setVideoProgress] = useState<number | null>(null);
  const [videoNote, setVideoNote] = useState<{ text: string; warning: string | null } | null>(null);
  const [followupVideoUrl, setFollowupVideoUrl] = useState<string | null>(null);
  const [lastVideoFile, setLastVideoFile] = useState<File | null>(null);

  // 141: promo templates
  const [promoProductId, setPromoProductId] = useState("");
  const [promoProduct, setPromoProduct] = useState<PromoProductInfo | null>(null);
  const [benefitAr, setBenefitAr] = useState("");
  const [benefitFr, setBenefitFr] = useState("");
  const [previewLang, setPreviewLang] = useState<"ar" | "fr">("ar");
  // 142: free-text offer (the team's whole text and price; the template follows the paragraphs)
  const [offerTextAr, setOfferTextAr] = useState("");
  const [offerTextFr, setOfferTextFr] = useState("");
  const [offerPrice, setOfferPrice] = useState("");

  const offerKind: OfferKind | null =
    selectedKey === "offer:video" ? "video" : selectedKey === "offer:image" ? "image" : selectedKey === "offer:imgvid" ? "imgvid" : null;
  const offerPriceNum = parseOfferPrice(offerPrice);
  const offerParasAr = useMemo(() => (offerKind ? offerParagraphs(offerTextAr, offerPriceNum, "ar") : []), [offerKind, offerTextAr, offerPriceNum]);
  const offerParasFr = useMemo(() => (offerKind ? offerParagraphs(offerTextFr, offerPriceNum, "fr") : []), [offerKind, offerTextFr, offerPriceNum]);
  const offerCount = Math.min(Math.max(offerParasAr.length, 1), OFFER_MAX_PARAGRAPHS);
  const offerKindsApproved = useMemo(
    () =>
      (["video", "image", "imgvid"] as OfferKind[]).filter((k) =>
        (templates ?? []).some((t) => t.language === "ar" && (k === "imgvid" ? t.name === OFFER_IMGVID_TEMPLATE : t.name.startsWith(`zeinz_offer_${k}_`))),
      ),
    [templates],
  );

  const selectedTemplate = useMemo(() => {
    if (offerKind) return templates?.find((t) => t.name === offerTemplateName(offerKind, offerCount) && t.language === "ar") ?? null;
    return templates?.find((t) => templateKey(t) === selectedKey) ?? null;
  }, [templates, selectedKey, offerKind, offerCount]);
  const promo = offerKind !== null || (selectedTemplate ? isPromoTemplate(selectedTemplate.name) : false);
  const frTemplate = useMemo(
    () => (promo && selectedTemplate ? templates?.find((t) => t.name === selectedTemplate.name && t.language === "fr") ?? null : null),
    [promo, selectedTemplate, templates],
  );
  const headerKind = offerKind ? (offerKind === "imgvid" ? "IMAGE" : offerKind.toUpperCase()) : selectedTemplate?.headerFormat?.toUpperCase() ?? null;

  const effectiveParams: ParamSpec[] = useMemo(() => {
    if (offerKind) return offerTemplateParams(offerKind, offerParasAr.length ? offerParasAr : [""], offerPriceNum, "ar");
    if (!promo) return params;
    return promoParams({
      productName: promoProduct?.nameAr ?? "",
      benefit: benefitAr,
      price: promoProduct ? promoPriceText(promoProduct.price) : "",
    });
  }, [offerKind, offerParasAr, offerPriceNum, promo, params, promoProduct, benefitAr]);
  const frParams: ParamSpec[] | null = useMemo(() => {
    if (offerKind) return offerParasFr.length ? offerTemplateParams(offerKind, offerParasFr, offerPriceNum, "fr") : null;
    if (!promo || !promoProduct) return null;
    return promoParams({ productName: promoProduct.nameFr ?? "", benefit: benefitFr, price: promoPriceText(promoProduct.price) });
  }, [offerKind, offerParasFr, offerPriceNum, promo, promoProduct, benefitFr]);

  const offerFrIssue = offerKind && offerTextFr.trim()
    ? offerTextIssue(offerTextFr, offerPriceNum, "fr", offerKind) ??
      (offerKind !== "imgvid" && offerParasFr.length !== offerParasAr.length ? `النص الفرنسي يجب أن يكون بعدد فقرات النص العربي (${offerParasAr.length}).` : null)
    : null;
  const offerIssue = offerKind
    ? !offerPriceNum
      ? "اكتب سعر العرض."
      : offerTextIssue(offerTextAr, offerPriceNum, "ar", offerKind) ??
        offerFrIssue ??
        (!selectedTemplate
          ? offerKind === "imgvid"
            ? `قالب الصورة مع «شاهد الفيديو» (${OFFER_IMGVID_TEMPLATE}) غير معتمد بعد من Meta.`
            : `قالب العرض بـ ${offerCount} فقرة (${offerTemplateName(offerKind, offerCount)}) غير معتمد بعد من Meta.`
          : null)
    : null;
  const templateIssue =
    promo && !promoProductId
      ? "اختر «المنتج المعروض»."
      : offerIssue ?? campaignTemplateIssue(selectedTemplate, effectiveParams, { imageUrl, videoUrl, followupVideoUrl });
  const stopIndex = selectedTemplate ? stopButtonIndex(selectedTemplate) : null;
  const frReady = offerKind
    ? Boolean(frTemplate && offerTextFr.trim() && !offerFrIssue)
    : Boolean(frTemplate && promoProduct?.nameFr && benefitFr.trim());

  useEffect(() => {
    let cancelled = false;
    listMarketingTemplatesAction().then((res) => {
      if (cancelled) return;
      if (res.ok) setTemplates(res.templates);
      else {
        setTemplates([]);
        setTemplatesError(res.error);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!promoProductId) {
      setPromoProduct(null);
      return;
    }
    let cancelled = false;
    promoProductInfoAction(promoProductId).then((r) => {
      if (cancelled) return;
      if (r.ok) setPromoProduct(r.product);
      else {
        setPromoProduct(null);
        toast.error(r.error);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [promoProductId]);

  // 142: the offer price starts at the product's price; the team can change it.
  useEffect(() => {
    if (promoProduct) setOfferPrice(promoPriceText(promoProduct.price));
  }, [promoProduct]);

  function onSelectTemplate(key: string) {
    setSelectedKey(key);
    const t = templates?.find((x) => templateKey(x) === key);
    setParams(t ? defaultParams(t) : []);
    const offer = key.startsWith("offer:") ? key.slice("offer:".length) : null;
    const kind = offer ? (offer === "imgvid" ? "IMAGE" : offer.toUpperCase()) : t?.headerFormat?.toUpperCase();
    if (kind !== "IMAGE") setImageUrl(null);
    if (kind !== "VIDEO") setVideoUrl(null);
    if (offer !== "imgvid") setFollowupVideoUrl(null);
    setVideoNote(null);
    setPreviewLang("ar");
  }

  function setParam(index: number, spec: ParamSpec) {
    setParams((prev) => prev.map((p, i) => (i === index ? spec : p)));
  }

  const [audienceType, setAudienceType] = useState<AudienceType>("all_contacts");
  const [contactsOrdered, setContactsOrdered] = useState<"yes" | "no" | "">(prefill?.ordered ?? "");
  const [contactsDays, setContactsDays] = useState<number | null>(prefill?.lastDays ?? null);
  const [contactsProduct, setContactsProduct] = useState(prefill?.productId ?? "");
  const [contactsLanguage, setContactsLanguage] = useState<"ar" | "fr" | "">(prefill?.language ?? "");
  // 143: the answer to an earlier campaign
  const [prevCampaignId, setPrevCampaignId] = useState("");
  const [prevResponse, setPrevResponse] = useState<PrevResponse>("no_reply");
  const [contactsCounts, setContactsCounts] = useState<ContactsAudienceCounts | null>(null);

  const [productId, setProductId] = useState<string>("");
  const [excludeProductIds, setExcludeProductIds] = useState<string[]>([]);
  // 144: by_orders — products × current order statuses (none = any)
  const [orderProductIds, setOrderProductIds] = useState<string[]>([]);
  const [orderStatuses, setOrderStatuses] = useState<OrderStatusOption[]>(["confirmed"]);

  const [previewRecipients, setPreviewRecipients] = useState<RecipientRow[] | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const [manualSearch, setManualSearch] = useState("");
  const [manualSearchResults, setManualSearchResults] = useState<RecipientRow[]>([]);
  const [manualSearching, setManualSearching] = useState(false);
  const [manualSelected, setManualSelected] = useState<RecipientRow[]>([]);

  const [senderConnected, setSenderConnected] = useState<boolean | null>(null);

  const [creating, setCreating] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [activeCampaignId, setActiveCampaignId] = useState<string | null>(null);
  const [recipientRows, setRecipientRows] = useState<RecipientListRow[] | null>(null);
  const [recipientRowsLoading, setRecipientRowsLoading] = useState(false);

  useEffect(() => {
    fetch("/api/admin/marketing-sender-status", { cache: "no-store" })
      .then((res) => res.json())
      .then((json: { connected?: boolean }) => setSenderConnected(Boolean(json.connected)))
      .catch(() => setSenderConnected(false));
  }, []);

  const contactsFilters = useMemo(
    () => ({
      ordered: contactsOrdered,
      last_days: contactsDays,
      product_id: contactsProduct,
      language: contactsLanguage,
      ...(prevCampaignId ? { prev_campaign_id: prevCampaignId, prev_response: prevResponse } : {}),
    }),
    [contactsOrdered, contactsDays, contactsProduct, contactsLanguage, prevCampaignId, prevResponse],
  );

  useEffect(() => {
    if (audienceType !== "all_contacts") return;
    let cancelled = false;
    setPreviewLoading(true);
    previewContactsAudienceAction(contactsFilters, promo ? promoProductId || null : null, frReady)
      .then((r) => {
        if (cancelled) return;
        if (r.ok) setContactsCounts(r.counts);
        else {
          setContactsCounts(null);
          toast.error(r.error);
        }
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [audienceType, contactsFilters, promo, promoProductId, frReady]);

  const recipientCount =
    audienceType === "manual"
      ? manualSelected.length
      : audienceType === "all_contacts"
        ? contactsCounts?.eligible ?? null
        : previewRecipients?.length ?? null;

  useEffect(() => {
    if (audienceType === "manual" || audienceType === "all_contacts") {
      setPreviewRecipients(null);
      return;
    }
    if (audienceType === "by_product" && !productId) {
      setPreviewRecipients(null);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    (audienceType === "by_orders"
      ? previewOrdersAudienceAction(orderProductIds, orderStatuses, excludeProductIds)
      : previewAudienceAction(audienceType, audienceType === "by_product" ? productId : null, excludeProductIds)
    )
      .then((res) => {
        if (cancelled) return;
        if (res.ok) setPreviewRecipients(res.recipients);
        else {
          setPreviewRecipients(null);
          toast.error(res.error);
        }
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [audienceType, productId, excludeProductIds, orderProductIds, orderStatuses]);

  async function onManualSearch() {
    setManualSearching(true);
    try {
      const res = await searchCustomersAction(manualSearch, excludeProductIds);
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      setManualSearchResults(res.recipients);
    } finally {
      setManualSearching(false);
    }
  }

  function toggleExcludeProduct(id: string) {
    setExcludeProductIds((prev) => (prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id]));
  }

  function addManualRecipient(recipient: RecipientRow) {
    setManualSelected((prev) => (prev.some((r) => r.phone === recipient.phone) ? prev : [...prev, recipient]));
  }

  function removeManualRecipient(phone: string) {
    setManualSelected((prev) => prev.filter((r) => r.phone !== phone));
  }

  async function uploadImage(file: File): Promise<string> {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("folder", "marketing");
    const res = await fetch("/api/admin/upload-image", { method: "POST", body: fd });
    const json = (await res.json()) as { url?: string; error?: string };
    if (!res.ok || !json.url) throw new Error(json.error || a.marketing.imageUploadError);
    return json.url;
  }

  /** 146: a still of the campaign video as the header image (compressed JPEG). */
  async function onSnapshot() {
    const source = lastVideoFile ?? followupVideoUrl ?? videoUrl;
    if (!source) return toast.error("ارفع الفيديو أولاً.");
    setMediaUploading(true);
    try {
      const still = await snapshotFromVideo(source);
      setImageUrl(await uploadImage(still));
      toast.success(`أُخذت لقطة من الفيديو (${Math.round(still.size / 1024)} كيلوبايت).`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "تعذّر أخذ لقطة من الفيديو.");
    } finally {
      setMediaUploading(false);
    }
  }

  async function onImageChange(file: File | null) {
    if (!file) return;
    setMediaUploading(true);
    try {
      // 146: compressed JPEG (target under 300 KB); the original only if the browser cannot.
      let upload = file;
      try {
        upload = await compressImageToJpeg(file);
      } catch {
        upload = file;
      }
      setImageUrl(await uploadImage(upload));
      if (upload !== file) toast.success(`الصورة: ${Math.round(file.size / 1024)} ← ${Math.round(upload.size / 1024)} كيلوبايت (JPEG).`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : a.marketing.imageUploadError);
    } finally {
      setMediaUploading(false);
    }
  }

  /**
   * 146: the campaign video is compressed in the browser first (H.264 Main, ≤ 720 px,
   * ≤ 30 fps, AAC 96 kbps, moov first, ~3 MB), then the server checks it again.
   * target "followup" = the image + video offer's «شاهد الفيديو» video.
   */
  async function onVideoChange(file: File | null, target: "header" | "followup" = "header") {
    if (!file) return;
    setMediaUploading(true);
    setVideoNote(null);
    setVideoProgress(0);
    try {
      const prepared = await prepareWhatsAppVideo(file, { targetBytes: CAMPAIGN_VIDEO_TARGET_BYTES, onProgress: (f) => setVideoProgress(f) });
      setVideoProgress(null);
      if (!prepared.ok) return toast.error(prepared.error);
      const out = prepared.file;
      const prep = await createCampaignVideoUploadAction({ size: out.size, type: "video/mp4" });
      if (!prep.ok) return toast.error(prep.error);
      const { error } = await createClient().storage.from("public-assets").uploadToSignedUrl(prep.path, prep.token, out, { contentType: "video/mp4" });
      if (error) return toast.error(error.message);
      const saved = await finalizeCampaignVideoAction(prep.path);
      if (!saved.ok) return toast.error(saved.error);
      if (target === "followup") setFollowupVideoUrl(saved.url);
      else setVideoUrl(saved.url);
      setLastVideoFile(out);
      const warning = [prepared.warning, ...saved.warnings.filter(() => out === file)].filter(Boolean).join(" ") || null;
      setVideoNote({ text: prepared.note, warning });
    } finally {
      setVideoProgress(null);
      setMediaUploading(false);
    }
  }

  const audienceReady = audienceType === "by_product" ? Boolean(productId) : audienceType === "manual" ? manualSelected.length > 0 : true;
  const canCreate = templateIssue === null && Boolean(recipientCount && recipientCount > 0) && audienceReady && senderConnected === true && !creating;

  async function openConfirm(campaignId: string) {
    setConfirm({ campaignId, preview: null, error: null, loading: true });
    const r = await campaignSendPreviewAction(campaignId);
    setConfirm({ campaignId, preview: r.ok ? r.preview : null, error: r.ok ? null : r.error, loading: false });
  }

  async function onCreate() {
    if (!selectedTemplate) return;
    setCreating(true);
    try {
      const createRes = await createCampaignAction({
        templateName: selectedTemplate.name,
        templateLanguage: selectedTemplate.language,
        params: effectiveParams,
        headerImageUrl: imageUrl,
        headerVideoUrl: videoUrl,
        followupVideoUrl: offerKind === "imgvid" ? followupVideoUrl : null,
        promo: promo && !offerKind ? { productId: promoProductId, benefitAr, benefitFr: frReady ? benefitFr : null } : null,
        offer: offerKind
          ? { kind: offerKind, productId: promoProductId, price: offerPrice, textAr: offerTextAr, textFr: frReady ? offerTextFr : null }
          : null,
        audienceFilters: audienceType === "all_contacts" ? contactsFilters : null,
        audienceType,
        productId: audienceType === "by_product" ? productId : null,
        ordersAudience: audienceType === "by_orders" ? { productIds: orderProductIds, statuses: orderStatuses } : null,
        excludeShippedProductIds: excludeProductIds,
        manualRecipients: audienceType === "manual" ? manualSelected : undefined,
      });
      if (!createRes.ok) {
        toast.error(createRes.error);
        return;
      }
      router.refresh();
      await openConfirm(createRes.campaignId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : a.marketing.sendError);
    } finally {
      setCreating(false);
    }
  }

  async function onConfirmSend() {
    if (!confirm) return;
    const current = confirm;
    setConfirm({ ...current, loading: true });
    try {
      const sendRes = await sendCampaignAction(current.campaignId);
      if (!sendRes.ok) {
        setConfirm({ ...current, loading: false, error: sendRes.error });
        return;
      }
      toast.success(`${a.marketing.sendSuccess} (${NUM.format(sendRes.recipientCount)})`);
      setConfirm(null);
      setSelectedKey("");
      setParams([]);
      setImageUrl(null);
      setVideoUrl(null);
      setFollowupVideoUrl(null);
      setLastVideoFile(null);
      setVideoNote(null);
      setPromoProductId("");
      setBenefitAr("");
      setBenefitFr("");
      setOfferTextAr("");
      setOfferTextFr("");
      setOfferPrice("");
      setPrevCampaignId("");
      setOrderProductIds([]);
      setOrderStatuses(["confirmed"]);
      setManualSelected([]);
      setManualSearchResults([]);
      setProductId("");
      setExcludeProductIds([]);
      router.refresh();
    } catch (error) {
      setConfirm({ ...current, loading: false, error: error instanceof Error ? error.message : a.marketing.sendError });
    }
  }

  async function runCampaignAction(id: string, fn: (id: string) => Promise<{ ok: true } | { ok: false; error: string }>) {
    setBusyId(id);
    try {
      const res = await fn(id);
      if (!res.ok) return toast.error(res.error);
      router.refresh();
    } finally {
      setBusyId(null);
    }
  }

  async function onOpenRecipients(campaignId: string) {
    setActiveCampaignId(campaignId);
    setRecipientRows(null);
    setRecipientRowsLoading(true);
    try {
      const res = await listCampaignRecipientsAction(campaignId);
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      setRecipientRows(res.recipients);
    } finally {
      setRecipientRowsLoading(false);
    }
  }

  const activeCampaign = useMemo(() => data.campaigns.find((c) => c.id === activeCampaignId) ?? null, [data.campaigns, activeCampaignId]);
  const effectiveCap = effectiveDailyCap(data.settings);
  const qualityBad = data.settings.numberQuality === "YELLOW" || data.settings.numberQuality === "RED";
  const promoProducts = data.products.filter((p) => p.botEnabled);
  // 143: campaigns that reached someone, newest first (data.campaigns is already newest first).
  const followUpCampaigns = data.campaigns.filter((c) => c.channel === "template" && c.sentCount > 0);

  const previewTemplate = previewLang === "fr" && frTemplate ? frTemplate : selectedTemplate;
  const previewParams = previewLang === "fr" && frParams ? frParams : effectiveParams;

  return (
    <div className="space-y-8">
      <AdminPageHeader title={a.marketing.title} subtitle={a.marketing.subtitle} actions={<SenderStatusBadge />} />

      {senderConnected === false ? <p className="admin-alert-error">{a.marketing.senderOfflineWarning}</p> : null}
      {qualityBad ? (
        <p className="admin-alert-error">
          جودة رقم واتساب {data.settings.numberQuality === "RED" ? "حمراء" : "صفراء"}: أوقفنا كل الحملات تلقائياً. الاستئناف يدوي بعد أن تعود الجودة خضراء.
        </p>
      ) : null}

      <SettingsCard data={data} />

      <FollowupList rows={data.followups} />

      <AdminCard className="space-y-6">
        <h2 className="text-base font-semibold text-ink">{a.marketing.newCampaign}</h2>

        <div className="space-y-2">
          {templates === null ? (
            <p className="text-sm text-muted">{a.marketing.templatesLoading}</p>
          ) : templates.length === 0 ? (
            <p className="admin-alert-error">{templatesError ? `${a.marketing.templatesError} ${templatesError}` : a.marketing.templatesEmpty}</p>
          ) : (
            <AdminSelect label={a.marketing.template} value={selectedKey} onChange={(e) => onSelectTemplate(e.target.value)}>
              <option value="">{a.marketing.templatePlaceholder}</option>
              {offerKindsApproved.map((k) => (
                <option key={`offer:${k}`} value={`offer:${k}`}>
                  {k === "imgvid" ? "عرض بصورة + زر «شاهد الفيديو»" : `عرض بنص حر (${k === "video" ? "فيديو" : "صورة"})`}
                </option>
              ))}
              {templates
                // 142: the offer templates are picked from the text; the old promo ones give way to them.
                .filter((t) => !isOfferTemplate(t.name))
                .filter((t) => !(isPromoTemplate(t.name) && (t.language === "fr" || offerKindsApproved.length > 0)))
                .map((t) => (
                  <option key={templateKey(t)} value={templateKey(t)}>
                    {t.name} ({t.language})
                  </option>
                ))}
            </AdminSelect>
          )}
        </div>

        {selectedTemplate || offerKind ? (
          <div className="grid gap-6 lg:grid-cols-2">
            <div className="space-y-4">
              {promo ? (
                <>
                  <AdminSelect label="المنتج المعروض" value={promoProductId} onChange={(e) => setPromoProductId(e.target.value)}>
                    <option value="">اختر المنتج</option>
                    {promoProducts.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.nameAr}
                      </option>
                    ))}
                  </AdminSelect>
                  {promoProduct ? (
                    <div className="grid grid-cols-2 gap-2 text-sm">
                      <div className="rounded-xl bg-fill p-3">
                        <p className="text-xs text-muted">الاسم</p>
                        <p className="font-semibold">{promoProduct.nameAr}</p>
                        <p className="text-xs text-muted" dir="ltr">
                          {promoProduct.nameFr ?? "— (لا يوجد اسم فرنسي)"}
                        </p>
                      </div>
                      <div className="rounded-xl bg-fill p-3">
                        <p className="text-xs text-muted">{offerKind ? "السعر في البرنامج" : "السعر الحالي (كما يقوله البوت)"}</p>
                        <p className="font-semibold tabular-nums">{promoPriceText(promoProduct.price)} أوقية</p>
                      </div>
                    </div>
                  ) : null}
                  {offerKind ? (
                    <>
                      <label className="block space-y-1.5">
                        <span className="text-xs font-semibold text-ink">سعر العرض (أوقية)</span>
                        <input
                          className="admin-input tabular-nums"
                          inputMode="decimal"
                          dir="ltr"
                          value={offerPrice}
                          onChange={(e) => setOfferPrice(e.target.value)}
                          placeholder="950"
                        />
                        <span className="block text-xs text-muted">
                          البوت يعرض هذا السعر على من وصلته الرسالة، والطلب يُسجَّل به، لمدة 7 أيام من الإرسال ولهذا المنتج فقط.
                        </span>
                      </label>
                      <label className="block space-y-1.5">
                        <span className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-ink">نص العرض</span>
                          <AdminButton variant="sm-ghost" onClick={() => setOfferTextAr((t) => `${t}${t && !/\s$/.test(t) ? " " : ""}[السعر]`)}>
                            إدراج [السعر]
                          </AdminButton>
                        </span>
                        <textarea
                          className="admin-input min-h-40"
                          value={offerTextAr}
                          onChange={(e) => setOfferTextAr(e.target.value)}
                          placeholder={
                            offerKind === "imgvid"
                              ? "نص مختصر للعرض (فقرة واحدة). السعر والدفع عند الاستلام في أول سطرين من القالب تلقائياً."
                              : "اكتب العرض كما تريده أن يصل.\n\nافصل بين الفقرات بسطر فارغ (3 فقرات على الأكثر)، واكتب [السعر] حيث يظهر السعر."
                          }
                        />
                        <span className="block text-xs text-muted">
                          {offerKind === "imgvid"
                            ? "أول سطرين: «💰 السعر» و«🚚 الدفع عند الاستلام»، ثم نصك في فقرة واحدة، ثم الأزرار «اطلب الآن» و«شاهد الفيديو» و«لست مهتمًا»."
                            : `${offerParasAr.length} من ${OFFER_MAX_PARAGRAPHS} فقرات. واتساب لا يقبل سطراً جديداً داخل الفقرة، فيصبح مسافة.`}
                        </span>
                      </label>
                      <label className="block space-y-1.5">
                        <span className="text-xs font-semibold text-ink">النص بالفرنسية (اختياري)</span>
                        <textarea
                          className="admin-input min-h-32"
                          dir="ltr"
                          value={offerTextFr}
                          onChange={(e) => setOfferTextFr(e.target.value)}
                          placeholder={"Écrivez l'offre en français, avec [prix] à la place du prix."}
                        />
                        <span className="block text-xs text-muted">
                          {!offerTextFr.trim()
                            ? "دون نص فرنسي يُتخطّى من لغة محادثته الفرنسية مع تسجيل السبب."
                            : !frTemplate
                              ? "النسخة الفرنسية من هذا القالب غير معتمدة بعد: من لغته الفرنسية سيُتخطّى."
                              : offerFrIssue ?? "من لغة محادثته الفرنسية تصله النسخة الفرنسية."}
                        </span>
                      </label>
                    </>
                  ) : (
                  <>
                  <label className="block space-y-1.5">
                    <span className="text-xs font-semibold text-ink">أهم فائدة ({"{{3}}"})</span>
                    <input
                      className="admin-input"
                      maxLength={200}
                      value={benefitAr}
                      onChange={(e) => setBenefitAr(e.target.value.replace(/[\r\n\t]/g, " "))}
                      placeholder="مثال: ينظف المطبخ في دقيقتين"
                    />
                  </label>
                  <label className="block space-y-1.5">
                    <span className="text-xs font-semibold text-ink">أهم فائدة بالفرنسية</span>
                    <input
                      className="admin-input"
                      dir="ltr"
                      maxLength={200}
                      value={benefitFr}
                      onChange={(e) => setBenefitFr(e.target.value.replace(/[\r\n\t]/g, " "))}
                      placeholder="Ex : nettoie la cuisine en deux minutes"
                    />
                    <span className="block text-xs text-muted">
                      {!frTemplate
                        ? "النسخة الفرنسية غير معتمدة بعد: من لغته الفرنسية سيُتخطّى مع تسجيل السبب."
                        : promoProduct && !promoProduct.nameFr
                          ? "لا يوجد اسم فرنسي لهذا المنتج: من لغته الفرنسية سيُتخطّى."
                          : !benefitFr.trim()
                            ? "اكتب الفائدة بالفرنسية وإلا سيُتخطّى من لغته الفرنسية."
                            : "من لغة محادثته الفرنسية تصله النسخة الفرنسية كاملة."}
                    </span>
                  </label>
                  </>
                  )}
                </>
              ) : (
                params.map((p, i) => (
                  <div key={i} className="grid gap-2 sm:grid-cols-[auto_1fr] sm:items-end">
                    <AdminSelect
                      label={a.marketing.templateVariable.replace("{n}", `{{${i + 1}}}`)}
                      value={p.kind}
                      onChange={(e) => setParam(i, e.target.value === "customer_name" ? { kind: "customer_name" } : { kind: "text", value: "" })}
                    >
                      <option value="customer_name">{a.marketing.variableCustomerName}</option>
                      <option value="text">{a.marketing.variableText}</option>
                    </AdminSelect>
                    {p.kind === "text" ? (
                      <input
                        className="admin-input"
                        maxLength={200}
                        placeholder={a.marketing.variableTextPlaceholder}
                        value={p.value}
                        onChange={(e) => setParam(i, { kind: "text", value: e.target.value.replace(/[\r\n\t]/g, " ") })}
                      />
                    ) : null}
                  </div>
                ))
              )}

              {headerKind === "IMAGE" ? (
                <div className="space-y-2">
                  <span className="text-xs font-semibold text-ink">{a.marketing.headerImage}</span>
                  {imageUrl ? (
                    <AdminButton type="button" variant="ghost" onClick={() => setImageUrl(null)}>
                      {a.marketing.removeImage}
                    </AdminButton>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <AdminFilePicker
                        accept="image/jpeg,image/png"
                        disabled={mediaUploading}
                        onChange={(e) => void onImageChange(e.target.files?.[0] ?? null)}
                        buttonLabel="اختيار صورة"
                      />
                      {promoProduct?.imageUrl ? (
                        <AdminButton variant="sm-ghost" onClick={() => setImageUrl(promoProduct.imageUrl)}>
                          استخدام صورة المنتج
                        </AdminButton>
                      ) : null}
                      {offerKind === "imgvid" && (lastVideoFile || followupVideoUrl) ? (
                        <AdminButton variant="sm-ghost" disabled={mediaUploading} onClick={() => void onSnapshot()}>
                          لقطة من الفيديو
                        </AdminButton>
                      ) : null}
                    </div>
                  )}
                  <span className="block text-xs text-muted">تُضغط الصورة إلى JPEG أقل من 300 كيلوبايت قبل الرفع.</span>
                </div>
              ) : null}

              {offerKind === "imgvid" ? (
                <div className="space-y-2">
                  <span className="text-xs font-semibold text-ink">فيديو «شاهد الفيديو» (يرسله البوت عند الضغط على الزر)</span>
                  {followupVideoUrl ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <a href={followupVideoUrl} target="_blank" rel="noreferrer" className="text-sm text-brand underline">
                        مشاهدة الفيديو
                      </a>
                      <AdminButton type="button" variant="ghost" onClick={() => setFollowupVideoUrl(null)}>
                        إزالة الفيديو
                      </AdminButton>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <AdminFilePicker
                        accept="video/*"
                        disabled={mediaUploading}
                        onChange={(e) => {
                          const f = e.target.files?.[0] ?? null;
                          e.target.value = "";
                          void onVideoChange(f, "followup");
                        }}
                        buttonLabel="رفع فيديو"
                      />
                      {promoProduct?.usageVideoUrl?.endsWith(".mp4") ? (
                        <AdminButton variant="sm-ghost" onClick={() => setFollowupVideoUrl(promoProduct.usageVideoUrl)}>
                          استخدام فيديو طريقة الاستخدام
                        </AdminButton>
                      ) : null}
                    </div>
                  )}
                  <span className="block text-xs text-muted">
                    يُضغط في المتصفح (حتى 200 ميغابايت للأصل، الهدف نحو 3 ميغابايت). الضغطة لا تُحسب طلباً ولا رفضاً، وتُعدّ مشاهدة.
                  </span>
                </div>
              ) : null}

              {headerKind === "VIDEO" ? (
                <div className="space-y-2">
                  <span className="text-xs font-semibold text-ink">فيديو القالب (يُضغط في المتصفح قبل الرفع: الأصل حتى 200 ميغابايت، الناتج نحو 3 ميغابايت)</span>
                  {videoUrl ? (
                    <AdminButton type="button" variant="ghost" onClick={() => setVideoUrl(null)}>
                      إزالة الفيديو
                    </AdminButton>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <AdminFilePicker
                        accept="video/*"
                        disabled={mediaUploading}
                        onChange={(e) => {
                          const f = e.target.files?.[0] ?? null;
                          e.target.value = "";
                          void onVideoChange(f);
                        }}
                        buttonLabel="رفع فيديو"
                      />
                      {promoProduct?.usageVideoUrl?.endsWith(".mp4") ? (
                        <AdminButton variant="sm-ghost" onClick={() => setVideoUrl(promoProduct.usageVideoUrl)}>
                          استخدام فيديو طريقة الاستخدام
                        </AdminButton>
                      ) : null}
                    </div>
                  )}
                </div>
              ) : null}
              {videoProgress !== null ? (
                <div className="space-y-1">
                  <div className="h-2 overflow-hidden rounded-full bg-fill">
                    <div className="h-full rounded-full bg-[var(--accent)]" style={{ width: `${Math.round(videoProgress * 100)}%` }} />
                  </div>
                  <p className="text-xs text-muted">جارٍ ضغط الفيديو… {Math.round(videoProgress * 100)}%</p>
                </div>
              ) : mediaUploading ? (
                <p className="text-xs text-muted">{a.marketing.uploadingImage}</p>
              ) : null}
              {videoNote ? (
                <div className="space-y-1 text-xs">
                  <p className="text-muted">{videoNote.text}</p>
                  {videoNote.warning ? <p className="text-warning">{videoNote.warning}</p> : null}
                </div>
              ) : null}
              {templateIssue ? <p className="text-xs text-danger">{templateIssue}</p> : null}
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold text-muted">{a.marketing.templatePreview}</p>
                {promo && frTemplate ? (
                  <div className="flex gap-1">
                    {(["ar", "fr"] as const).map((l) => (
                      <button key={l} type="button" className="admin-chip" data-active={previewLang === l ? "true" : undefined} onClick={() => setPreviewLang(l)}>
                        {l === "ar" ? "العربية" : "Français"}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
              {previewTemplate ? (
                <WhatsAppPreview
                  imageUrl={headerKind === "IMAGE" ? imageUrl : null}
                  videoUrl={headerKind === "VIDEO" ? videoUrl : null}
                  body={renderTemplateBody(previewTemplate.body, previewParams, previewLang === "fr" ? "Aïcha" : "عائشة")}
                  footer={previewTemplate.footer}
                  buttons={previewTemplate.buttons.map((b) => b.text ?? "").filter(Boolean)}
                  dir={previewLang === "fr" ? "ltr" : "rtl"}
                />
              ) : (
                <p className="text-xs text-muted">تظهر المعاينة بعد اعتماد القالب المناسب لعدد الفقرات.</p>
              )}
              {stopIndex !== null ? (
                <p className="text-xs text-muted">{a.marketing.stopButtonNote.replace("{button}", selectedTemplate?.buttons[stopIndex]?.text ?? "")}</p>
              ) : null}
              {promo ? (
                <p className="text-xs text-muted">«اطلب الآن» يكمل البيع مع البوت في المحادثة، و«لست مهتمًا» يستبعد العميل من حملات هذا المنتج.</p>
              ) : null}
            </div>
          </div>
        ) : null}

        <div className="space-y-3">
          <span className="text-xs font-semibold text-ink">{a.marketing.audienceType}</span>
          <div className="flex flex-wrap gap-2">
            {(["all_contacts", "by_orders", "manual"] as AudienceType[]).map((type) => (
              <button key={type} type="button" onClick={() => setAudienceType(type)} className="admin-chip" data-active={audienceType === type ? "true" : undefined}>
                {AUDIENCE_LABEL[type]}
              </button>
            ))}
          </div>

          {audienceType === "all_contacts" ? (
            <div className="space-y-2">
              <div className="grid gap-2 sm:grid-cols-4">
                <AdminSelect value={contactsOrdered} onChange={(e) => setContactsOrdered(e.target.value as "yes" | "no" | "")}>
                  <option value="">الكل</option>
                  <option value="no">لم يطلب من قبل</option>
                  <option value="yes">طلب من قبل</option>
                </AdminSelect>
                <AdminSelect value={contactsDays ? String(contactsDays) : ""} onChange={(e) => setContactsDays(e.target.value ? Number(e.target.value) : null)}>
                  <option value="">آخر تواصل: الكل</option>
                  <option value="7">آخر 7 أيام</option>
                  <option value="30">آخر 30 يوماً</option>
                  <option value="90">آخر 90 يوماً</option>
                </AdminSelect>
                <AdminSelect value={contactsProduct} onChange={(e) => setContactsProduct(e.target.value)}>
                  <option value="">كل المنتجات</option>
                  {data.products.map((p) => (
                    <option key={p.id} value={p.id}>
                      سأل عن: {p.nameAr}
                    </option>
                  ))}
                </AdminSelect>
                <AdminSelect value={contactsLanguage} onChange={(e) => setContactsLanguage(e.target.value as "ar" | "fr" | "")}>
                  <option value="">كل اللغات</option>
                  <option value="ar">العربية</option>
                  <option value="fr">الفرنسية</option>
                </AdminSelect>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <AdminSelect value={prevCampaignId} onChange={(e) => setPrevCampaignId(e.target.value)}>
                  <option value="">دون شرط على حملة سابقة</option>
                  {followUpCampaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {campaignLabel(c)}
                    </option>
                  ))}
                </AdminSelect>
                {prevCampaignId ? (
                  <AdminSelect value={prevResponse} onChange={(e) => setPrevResponse(e.target.value as PrevResponse)}>
                    {(Object.keys(PREV_RESPONSE_LABEL) as PrevResponse[]).map((k) => (
                      <option key={k} value={k}>
                        {PREV_RESPONSE_LABEL[k]}
                      </option>
                    ))}
                  </AdminSelect>
                ) : null}
              </div>
              {prevCampaignId ? (
                <p className="text-xs text-muted">
                  الرد يُحسب من لحظة وصول الرسالة إلى كل رقم. ويبقى حد الرسالة الواحدة كل 7 أيام: من وصلته الحملة السابقة قبل أقل من 7 أيام تتأجل رسالته ولا تُحذف.
                </p>
              ) : null}
              {contactsCounts ? (
                <p className="text-xs text-muted">
                  مطابقون: {NUM.format(contactsCounts.matched)} · مستبعدون: أوقفوا العروض {NUM.format(contactsCounts.opted_out)}، أرقام الفريق{" "}
                  {NUM.format(contactsCounts.team_number)}
                  {promo
                    ? `، رفضوا المنتج ${NUM.format(contactsCounts.declined_product)}، طلب مفتوح ${NUM.format(contactsCounts.open_order)}، فرنسية بلا نسخة معتمدة ${NUM.format(contactsCounts.fr_unavailable)}`
                    : ""}
                </p>
              ) : null}
            </div>
          ) : null}

          {audienceType === "by_orders" ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-xl bg-fill p-3">
                <p className="text-xs font-semibold text-ink">طلبوا أحد هذه المنتجات</p>
                <p className="mt-0.5 text-xs text-muted">دون اختيار = أي منتج. يُحسب المنتج الرئيسي والمنتجات الإضافية في الطلب.</p>
                <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto">
                  {data.products.map((p) => (
                    <li key={p.id}>
                      <label className="flex items-center gap-2 py-1 text-sm">
                        <input
                          type="checkbox"
                          checked={orderProductIds.includes(p.id)}
                          onChange={() =>
                            setOrderProductIds((prev) => (prev.includes(p.id) ? prev.filter((x) => x !== p.id) : [...prev, p.id]))
                          }
                          className="h-4 w-4 shrink-0 rounded accent-[var(--accent)]"
                        />
                        <span className="truncate">{p.nameAr}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </div>
              <div className="rounded-xl bg-fill p-3">
                <p className="text-xs font-semibold text-ink">وحالة طلبهم الآن</p>
                <p className="mt-0.5 text-xs text-muted">دون اختيار = أي حالة، حتى غير المؤكد. يكفي أن يكون له طلب واحد بهذه الحالة لأحد المنتجات المختارة.</p>
                <ul className="mt-2 space-y-1">
                  {ORDER_STATUS_OPTIONS.map((st) => (
                    <li key={st}>
                      <label className="flex items-center gap-2 py-1 text-sm">
                        <input
                          type="checkbox"
                          checked={orderStatuses.includes(st)}
                          onChange={() =>
                            setOrderStatuses((prev) => (prev.includes(st) ? prev.filter((x) => x !== st) : [...prev, st]))
                          }
                          className="h-4 w-4 shrink-0 rounded accent-[var(--accent)]"
                        />
                        <span>{a.orderStatus[st]}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ) : null}

          {audienceType === "by_product" ? (
            <AdminSelect value={productId} onChange={(e) => setProductId(e.target.value)}>
              <option value="">{a.marketing.selectProduct}</option>
              {data.products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.nameAr}
                </option>
              ))}
            </AdminSelect>
          ) : null}

          {audienceType === "manual" ? (
            <div className="space-y-3">
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  type="text"
                  value={manualSearch}
                  onChange={(e) => setManualSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void onManualSearch();
                    }
                  }}
                  placeholder={a.marketing.searchCustomers}
                  className="admin-input flex-1"
                />
                <AdminButton type="button" variant="ghost" disabled={manualSearching} onClick={() => void onManualSearch()}>
                  {manualSearching ? a.marketing.searching : a.marketing.searchCustomers}
                </AdminButton>
              </div>
              {manualSearchResults.length > 0 ? (
                <ul className="max-h-56 space-y-1 overflow-y-auto rounded-xl bg-fill p-2">
                  {manualSearchResults.map((r) => {
                    const alreadyAdded = manualSelected.some((s) => s.phone === r.phone);
                    return (
                      <li key={r.phone} className="flex items-center justify-between gap-2 px-2 py-1.5 text-sm">
                        <span className="min-w-0 truncate">
                          {r.customerName ?? "—"} <span className="text-muted" dir="ltr">{r.phone}</span>
                        </span>
                        <button
                          type="button"
                          disabled={alreadyAdded}
                          onClick={() => addManualRecipient(r)}
                          className="shrink-0 text-xs font-semibold text-brand underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {alreadyAdded ? a.marketing.added : a.marketing.addCustomer}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
              {manualSelected.length > 0 ? (
                <div>
                  <p className="text-xs font-semibold text-ink">{a.marketing.manualSelectedTitle}</p>
                  <ul className="mt-2 space-y-1 rounded-xl bg-fill p-2">
                    {manualSelected.map((r) => (
                      <li key={r.phone} className="flex items-center justify-between gap-2 px-2 py-1.5 text-sm">
                        <span className="min-w-0 truncate">
                          {r.customerName ?? "—"} <span className="text-muted" dir="ltr">{r.phone}</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => removeManualRecipient(r.phone)}
                          className="shrink-0 text-xs font-semibold text-danger underline-offset-2 hover:underline"
                        >
                          {a.marketing.removeRecipient}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}

          {audienceType !== "all_contacts" ? (
            <div className="rounded-xl bg-fill p-3">
              <p className="text-xs font-semibold text-ink">{a.marketing.excludeShippedTitle}</p>
              <p className="mt-0.5 text-xs text-muted">{a.marketing.excludeShippedHint}</p>
              <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto">
                {data.products.map((p) => (
                  <li key={p.id}>
                    <label className="flex items-center gap-2 py-1 text-sm">
                      <input
                        type="checkbox"
                        checked={excludeProductIds.includes(p.id)}
                        onChange={() => toggleExcludeProduct(p.id)}
                        className="h-4 w-4 shrink-0 rounded accent-[var(--accent)]"
                      />
                      <span className="truncate">{p.nameAr}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <p className="text-sm font-medium text-ink">
            {previewLoading
              ? a.marketing.loadingRecipients
              : recipientCount !== null
                ? `${a.marketing.recipientCount.replace("{count}", NUM.format(recipientCount))}${effectiveCap > 0 ? ` · نحو ${NUM.format(Math.ceil(recipientCount / effectiveCap))} يوم` : ""}`
                : ""}
          </p>
          <p className="text-xs text-muted">
            يُستبعد دائماً: من أوقف العروض، وأرقام الفريق والمندوبين{promo ? "، ومن رفض هذا المنتج، ومن لديه طلب مفتوح له" : ""}. ويُفحص الإيقاف والرفض مرة أخرى لحظة الإرسال.
          </p>
          {!previewLoading && recipientCount === 0 ? <p className="text-xs text-muted">{a.marketing.noRecipients}</p> : null}
        </div>

        <div className="border-t border-line pt-4">
          <AdminButton type="button" disabled={!canCreate} onClick={() => void onCreate()}>
            {creating ? "جارٍ التجهيز…" : "مراجعة وإرسال"}
          </AdminButton>
        </div>
      </AdminCard>

      <AdminCard className="overflow-hidden" noPadding>
        <div className="border-b border-line px-4 py-4 sm:px-5">
          <h2 className="text-base font-semibold text-ink">{a.marketing.historyTitle}</h2>
        </div>
        {data.campaigns.length === 0 ? (
          <AdminEmptyState title={a.marketing.historyEmpty} />
        ) : (
          <ul className="divide-y divide-line">
            {data.campaigns.map((c: CampaignRow) => (
              <CampaignItem
                key={c.id}
                c={c}
                cap={effectiveCap}
                busy={busyId === c.id}
                onRecipients={() => void onOpenRecipients(c.id)}
                onSend={() => void openConfirm(c.id)}
                onPause={() => void runCampaignAction(c.id, pauseCampaignAction)}
                onResume={() => void runCampaignAction(c.id, resumeCampaignAction)}
                onDelete={() => void runCampaignAction(c.id, deleteDraftCampaignAction)}
                teamNumbers={data.teamNumbers}
                onFollowUp={() => {
                  setAudienceType("all_contacts");
                  setPrevCampaignId(c.id);
                  setPrevResponse("no_reply");
                  window.scrollTo({ top: 0, behavior: "smooth" });
                }}
              />
            ))}
          </ul>
        )}
      </AdminCard>

      {confirm ? (
        <SendConfirm
          state={confirm}
          teamNumbers={data.teamNumbers}
          frEnabled={data.campaigns.find((c) => c.id === confirm.campaignId)?.frEnabled ?? false}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void onConfirmSend()}
        />
      ) : null}

      {activeCampaign ? (
        <RecipientsDrawer
          campaign={activeCampaign}
          rows={recipientRows}
          loading={recipientRowsLoading}
          onClose={() => {
            setActiveCampaignId(null);
            setRecipientRows(null);
          }}
        />
      ) : null}
    </div>
  );
}

function CampaignItem({
  c,
  cap,
  busy,
  onRecipients,
  onSend,
  onPause,
  onResume,
  onDelete,
  onFollowUp,
  teamNumbers,
}: {
  c: CampaignRow;
  cap: number;
  busy: boolean;
  onRecipients: () => void;
  onSend: () => void;
  onPause: () => void;
  onResume: () => void;
  onDelete: () => void;
  onFollowUp: () => void;
  teamNumbers: TeamNumber[];
}) {
  const [testOpen, setTestOpen] = useState(false);
  const done = c.sentCount + c.failedCount + c.skippedCount;
  const left = Math.max(0, c.totalRecipients - done);
  const progress = c.totalRecipients > 0 ? Math.min(100, Math.round((100 * done) / c.totalRecipients)) : 0;
  const daysLeft = cap > 0 && left > 0 ? Math.ceil(left / cap) : 0;
  return (
    <li className="space-y-2 px-4 py-3.5 sm:px-5">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 truncate text-[15px] font-semibold text-ink">
          {c.channel === "template" ? (
            <>
              <span dir="ltr">{c.templateName}</span>
              {c.promoNameAr ? (
                <span className="text-muted">
                  {" "}
                  · {c.promoNameAr}
                  {c.promoPrice ? ` (${promoPriceText(c.promoPrice)} أوقية)` : ""}
                </span>
              ) : null}
            </>
          ) : (
            <span className="text-muted">{a.marketing.oldCampaign}</span>
          )}
        </p>
        <AdminBadge hue={STATUS_HUE[c.status]} size="sm">
          {STATUS_LABEL[c.status]}
          {c.status === "paused" && c.pausedReason === "quality" ? " (جودة الرقم)" : ""}
        </AdminBadge>
      </div>
      <p className="text-[13px] text-muted">
        {formatDate(c.createdAt)} · {AUDIENCE_LABEL[c.audienceType]}
        {c.promoProductId ? (c.frEnabled ? " · عربي + فرنسي" : " · عربي فقط") : ""}
      </p>
      <div className="grid grid-cols-3 gap-2 text-center sm:grid-cols-6">
        <Stat label={a.marketing.colRecipients} value={NUM.format(c.totalRecipients)} />
        <Stat label="أُرسلت" value={NUM.format(c.sentCount)} tone="text-success" />
        <Stat label={a.marketing.colFailed} value={NUM.format(c.failedCount)} tone={c.failedCount > 0 ? "text-danger" : ""} />
        <Stat label="تُخطّي" value={NUM.format(c.skippedCount)} />
        <Stat label="ضغطوا «اطلب الآن»" value={`${NUM.format(c.results?.orderTaps ?? c.orderedCount)} · ${pct(c.results?.orderTaps ?? c.orderedCount, c.sentCount)}`} tone="text-success" />
        <Stat label="ضغطوا «لست مهتمًا»" value={`${NUM.format(c.results?.declinedTaps ?? c.declinedCount)} · ${pct(c.results?.declinedTaps ?? c.declinedCount, c.sentCount)}`} />
      </div>
      {c.results ? (
        <div className="space-y-1">
          <div className="grid grid-cols-3 gap-2 text-center">
            <Stat label="سجّلوا طلبًا" value={`${NUM.format(c.results.ordered)} · ${pct(c.results.ordered, c.results.sent)}`} tone="text-success" />
            <Stat label="تم التسليم" value={`${NUM.format(c.results.delivered)} · ${pct(c.results.delivered, c.results.sent)}`} tone="text-success" />
            <Stat label="أُرسل" value={NUM.format(c.results.sent)} />
          </div>
          {c.results.declinedTaps > 0 ? (
            <p className="text-[12px] text-muted">
              أسباب «لست مهتمًا»: السعر مرتفع {NUM.format(c.results.reasons.price)} · لا يحتاجه الآن {NUM.format(c.results.reasons.later)} · عنده سؤال{" "}
              {NUM.format(c.results.reasons.question)} · أوقف العروض {NUM.format(c.results.reasons.stop)} · بلا سبب{" "}
              {NUM.format(
                Math.max(
                  0,
                  c.results.declinedTaps - c.results.reasons.price - c.results.reasons.later - c.results.reasons.question - c.results.reasons.stop,
                ),
              )}
            </p>
          ) : null}
        </div>
      ) : null}
      {c.followupVideoUrl ? (
        <p className="text-[13px] text-muted">
          «شاهد الفيديو»: {NUM.format(c.videoViews)} مشاهدة من {NUM.format(c.videoViewers)} شخص ({pct(c.videoViewers, c.sentCount)} ممن وصلتهم).{" "}
          <a href={c.followupVideoUrl} target="_blank" rel="noreferrer" className="text-brand underline">
            الفيديو
          </a>
        </p>
      ) : null}
      {c.status !== "draft" && c.totalRecipients > 0 ? (
        <div className="space-y-1">
          <div className="h-2 overflow-hidden rounded-full bg-fill">
            <div className="h-full rounded-full bg-[var(--accent)]" style={{ width: `${progress}%` }} />
          </div>
          <p className="text-[11px] text-muted">
            {progress}%{left > 0 && c.status !== "completed" ? ` · بقي ${NUM.format(left)} · نحو ${NUM.format(daysLeft)} يوم` : ""}
          </p>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <AdminButton variant="sm-ghost" onClick={onRecipients}>
          {a.marketing.recipientsListTitle}
        </AdminButton>
        {c.status === "draft" && c.channel === "template" ? (
          <>
            <AdminButton variant="sm-ghost" disabled={busy} onClick={onSend}>
              مراجعة وإرسال
            </AdminButton>
            <AdminButton variant="sm-ghost" disabled={busy} onClick={onDelete}>
              حذف المسودة
            </AdminButton>
          </>
        ) : null}
        {c.status === "sending" ? (
          <AdminButton variant="sm-ghost" disabled={busy} onClick={onPause}>
            إيقاف مؤقت
          </AdminButton>
        ) : null}
        {(c.status === "paused" || c.status === "failed") && c.channel === "template" ? (
          <AdminButton variant="sm-ghost" disabled={busy} onClick={onResume}>
            {busy ? a.marketing.resuming : "استئناف"}
          </AdminButton>
        ) : null}
        {c.channel === "template" && c.sentCount > 0 ? (
          <AdminButton variant="sm-ghost" onClick={onFollowUp}>
            حملة متابعة
          </AdminButton>
        ) : null}
        {c.channel === "template" ? (
          <AdminButton variant="sm-ghost" onClick={() => setTestOpen((v) => !v)}>
            إرسال تجريبي
          </AdminButton>
        ) : null}
      </div>
      {testOpen ? <TestSendPanel campaignId={c.id} teamNumbers={teamNumbers} frEnabled={c.frEnabled} /> : null}
    </li>
  );
}

/**
 * 145: «إرسال تجريبي» — the campaign's message to one team number, as a customer would get it.
 * It counts in no statistic and is not held by the 7-day rule or the daily cap.
 */
function TestSendPanel({ campaignId, teamNumbers, frEnabled }: { campaignId: string; teamNumbers: TeamNumber[]; frEnabled: boolean }) {
  const [phone, setPhone] = useState(teamNumbers[0]?.phone ?? "");
  const [language, setLanguage] = useState<"ar" | "fr">("ar");
  const [sending, setSending] = useState(false);
  if (teamNumbers.length === 0) {
    return <p className="text-xs text-muted">لا يوجد رقم مسجّل للفريق، فلا يمكن الإرسال التجريبي.</p>;
  }
  async function send() {
    setSending(true);
    try {
      const r = await testSendCampaignAction(campaignId, phone, language);
      if (r.ok) toast.success("أُرسلت الرسالة التجريبية.");
      else toast.error(r.error);
    } finally {
      setSending(false);
    }
  }
  return (
    <div className="space-y-2 rounded-xl bg-fill p-3">
      <p className="text-xs font-semibold text-ink">إرسال تجريبي لرقم من الفريق</p>
      <div className="grid gap-2 sm:grid-cols-[1fr_auto_auto]">
        <AdminSelect value={phone} onChange={(e) => setPhone(e.target.value)}>
          {teamNumbers.map((t) => (
            <option key={t.phone} value={t.phone}>
              {t.label ? `${t.label} · ` : ""}+{t.phone}
            </option>
          ))}
        </AdminSelect>
        {frEnabled ? (
          <AdminSelect value={language} onChange={(e) => setLanguage(e.target.value as "ar" | "fr")}>
            <option value="ar">العربية</option>
            <option value="fr">الفرنسية</option>
          </AdminSelect>
        ) : null}
        <AdminButton variant="sm-ghost" disabled={sending || !phone} onClick={() => void send()}>
          {sending ? "جارٍ الإرسال…" : "إرسال"}
        </AdminButton>
      </div>
      <p className="text-[11px] text-muted">
        لا يُحسب في نتائج الحملة، ولا يخضع لقاعدة الأيام السبعة ولا للحد اليومي، ولا يمنح أحداً سعر العرض. ضغط الأزرار فيه لا يُسجَّل للحملة.
      </p>
    </div>
  );
}

function Stat({ label, value, tone = "" }: { label: string; value: string; tone?: string }) {
  return (
    <div className="rounded-lg bg-fill px-2 py-1.5">
      <p className="text-[11px] text-muted">{label}</p>
      <p className={`font-semibold tabular-nums ${tone}`}>{value}</p>
    </div>
  );
}

function SendConfirm({
  state,
  teamNumbers,
  frEnabled,
  onCancel,
  onConfirm,
}: {
  state: ConfirmState;
  teamNumbers: TeamNumber[];
  frEnabled: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const p = state.preview;
  return (
    <div className="admin-shell fixed inset-0 z-[100] flex items-end justify-center p-0 sm:items-center sm:p-4" dir="rtl" lang="ar">
      <button type="button" className="admin-overlay absolute inset-0 bg-[var(--overlay)]" onClick={onCancel} aria-label={a.marketing.close} />
      <div className="relative z-10 w-full max-w-md space-y-4 rounded-t-[24px] bg-[var(--admin-elevated)] p-5 shadow-[var(--admin-shadow-lg)] sm:rounded-2xl">
        <h2 className="text-lg font-semibold">{a.marketing.sendConfirmTitle}</h2>
        {state.loading && !p ? <p className="text-sm text-muted">جارٍ الحساب…</p> : null}
        {state.error ? <p className="admin-alert-error">{state.error}</p> : null}
        {p ? (
          <div className="space-y-2 text-sm">
            <div className="grid grid-cols-3 gap-2 text-center">
              <Stat label="المستلمون" value={NUM.format(p.recipients)} />
              <Stat label="الأيام المتوقعة" value={NUM.format(p.days)} />
              <Stat label="التكلفة التقديرية" value={`${p.cost} ${p.currency}`} />
            </div>
            <p className="text-xs text-muted">
              {NUM.format(p.dailyCap)} رسالة يومياً على الأكثر، بين {p.hours} بتوقيت نواكشوط، ورسالة تسويقية واحدة لكل شخص كل {p.minDaysBetween} أيام (من لم يحن موعده يُؤجَّل).
              {p.pricePerMessage === 0 ? " سعر الرسالة غير مُدخل في الإعدادات." : ` السعر: ${p.pricePerMessage} ${p.currency} للرسالة.`}
            </p>
            {p.frRecipients !== null ? <p className="text-xs text-muted">منهم {NUM.format(p.frRecipients)} بالنسخة الفرنسية.</p> : null}
            {p.excluded ? (
              <p className="text-xs text-muted">
                استُبعد:{" "}
                {Object.entries(p.excluded)
                  .filter(([, n]) => n > 0)
                  .map(([k, n]) => `${SKIP_REASON[k] ?? k} ${NUM.format(n)}`)
                  .join("، ") || "لا أحد"}
              </p>
            ) : null}
          </div>
        ) : null}
        <TestSendPanel campaignId={state.campaignId} teamNumbers={teamNumbers} frEnabled={frEnabled} />
        <div className="flex gap-2">
          <AdminButton disabled={!p || state.loading || p.recipients === 0} onClick={onConfirm}>
            {state.loading && p ? a.marketing.sending : `إرسال إلى ${p ? NUM.format(p.recipients) : "…"}`}
          </AdminButton>
          <AdminButton variant="ghost" onClick={onCancel}>
            لاحقاً (تبقى مسودة)
          </AdminButton>
        </div>
      </div>
    </div>
  );
}

function RecipientsDrawer({
  campaign,
  rows,
  loading,
  onClose,
}: {
  campaign: CampaignRow;
  rows: RecipientListRow[] | null;
  loading: boolean;
  onClose: () => void;
}) {
  return (
    <div className="admin-shell fixed inset-0 z-[100] flex items-end justify-center p-0 sm:items-center sm:p-4" dir="rtl" lang="ar">
      <button type="button" className="admin-overlay absolute inset-0 bg-[var(--overlay)] md:backdrop-blur-[2px]" onClick={onClose} aria-label={a.marketing.close} />
      <div className="relative z-10 flex max-h-[min(92dvh,900px)] w-full max-w-lg flex-col admin-sheet-panel rounded-t-[24px] bg-[var(--admin-elevated)] shadow-[var(--admin-shadow-lg)] sm:max-h-[85vh] sm:rounded-2xl">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-4 sm:px-5">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold">{a.marketing.recipientsListTitle}</h2>
            <p className="mt-0.5 truncate text-xs text-muted">
              {AUDIENCE_LABEL[campaign.audienceType]} · {STATUS_LABEL[campaign.status]} · أول 500 (الردود أولاً)
            </p>
          </div>
          <button type="button" onClick={onClose} className="admin-btn-secondary !min-h-[40px] shrink-0 !px-3 !py-2 text-sm">
            {a.marketing.close}
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
          {loading || !rows ? (
            <p className="text-sm text-muted">…</p>
          ) : rows.length === 0 ? (
            <AdminEmptyState title={a.marketing.historyEmpty} />
          ) : (
            <ul className="space-y-2">
              {rows.map((r) => (
                <li key={r.id} className="space-y-1 rounded-lg bg-fill px-3 py-2 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate">
                      {r.customerName ?? "—"} <span className="text-muted" dir="ltr">{r.phone}</span>
                      {r.language === "fr" ? <span className="text-muted"> · FR</span> : null}
                    </span>
                    <AdminBadge hue={(RECIPIENT_STATUS[r.status] ?? RECIPIENT_STATUS.pending).hue} size="sm">
                      {(RECIPIENT_STATUS[r.status] ?? RECIPIENT_STATUS.pending).label}
                    </AdminBadge>
                  </div>
                  <p className="text-xs text-muted">
                    {r.response === "ordered"
                      ? `ضغط «اطلب الآن» · ${formatDate(r.respondedAt)}`
                      : r.response === "declined"
                        ? `رفض · ${formatDate(r.respondedAt)}`
                        : r.status === "sent"
                          ? `أُرسلت ${formatDate(r.sentAt)}${r.deliveryStatus ? ` · ${DELIVERY_LABEL[r.deliveryStatus] ?? r.deliveryStatus}` : ""}${r.deliveryError ? ` · ${r.deliveryError}` : ""}`
                          : r.status === "skipped"
                            ? SKIP_REASON[r.errorMessage ?? ""] ?? r.errorMessage ?? ""
                            : r.status === "failed"
                              ? r.errorMessage ?? ""
                              : r.nextTryAt
                                ? `مؤجل حتى ${formatDate(r.nextTryAt)} (رسالة كل 7 أيام)`
                                : ""}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
