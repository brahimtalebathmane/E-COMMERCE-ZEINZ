import type { SupabaseClient } from "@supabase/supabase-js";
import { createServiceClient } from "@/lib/supabase/service";
import { fetchAllRows } from "@/lib/supabase/fetch-all";

export type CampaignStatus = "draft" | "sending" | "paused" | "completed" | "failed";
export type AudienceType = "all_confirmed" | "by_product" | "manual" | "all_contacts" | "by_orders";

/** 144: order statuses a by_orders audience can pick (orders.status, current status). */
export const ORDER_AUDIENCE_STATUSES = ["pending", "no_answer", "customer_postponed", "confirmed", "shipped", "cancelled", "internal_return"] as const;
export type OrderAudienceStatus = (typeof ORDER_AUDIENCE_STATUSES)[number];

export type CampaignRow = {
  id: string;
  messageText: string;
  imageUrl: string | null;
  audienceType: AudienceType;
  productId: string | null;
  excludeShippedProductIds: string[];
  status: CampaignStatus;
  totalRecipients: number;
  sentCount: number;
  failedCount: number;
  createdAt: string;
  /** template = sent through the official API; baileys_text = historical (Railway worker, retired). */
  channel: "template" | "baileys_text";
  templateName: string | null;
  headerImageUrl: string | null;
  /** 141 */
  headerVideoUrl: string | null;
  promoProductId: string | null;
  promoNameAr: string | null;
  promoPrice: number | null;
  frEnabled: boolean;
  pausedReason: "manual" | "quality" | null;
  orderedCount: number;
  declinedCount: number;
  skippedCount: number;
  audienceFilters: Record<string, unknown>;
  /** 146: image + video offer: the video sent on «شاهد الفيديو», taps and people who watched. */
  followupVideoUrl: string | null;
  videoViews: number;
  videoViewers: number;
  /** 149: what the people who got it did (marketing_campaign_results); null = not read. */
  results: CampaignResults | null;
};

/** 149: a campaign's results (sent recipients only). */
export type CampaignResults = {
  sent: number;
  orderTaps: number;
  ordered: number;
  delivered: number;
  declinedTaps: number;
  reasons: { price: number; later: number; question: number; stop: number };
};

/** 149: «ضغط اطلب ولم يكمل» (marketing_promo_followup_list). */
export type PromoFollowupRow = {
  recipientId: string;
  campaignId: string;
  campaignTemplate: string | null;
  campaignCreatedAt: string | null;
  phone: string;
  customerName: string | null;
  conversationId: string | null;
  productName: string | null;
  promoPrice: number | null;
  tappedAt: string;
};

/** 141: marketing_settings as the page needs it. */
export type MarketingSettings = {
  dailyCap: number;
  reservePct: number;
  pricePerMessage: number;
  priceCurrency: string;
  sendStartHour: number;
  sendEndHour: number;
  minDaysBetween: number;
  /** 149: no offer for the same product to a number that got one in the last N days. */
  sameProductDays: number;
  numberQuality: string | null;
  numberMessagingLimit: string | null;
  numberCheckedAt: string | null;
  sentToday: number;
};

export type ProductOption = { id: string; nameAr: string; price: number | null; botEnabled: boolean; hasUsageVideo: boolean };

/** 145: a team number a campaign test can go to. */
export type TeamNumber = { phone: string; label: string };

export type MarketingData = {
  /** 145 */
  teamNumbers: TeamNumber[];
  campaigns: CampaignRow[];
  products: ProductOption[];
  settings: MarketingSettings;
  isOwner: boolean;
  /** 149: «ضغط اطلب ولم يكمل» */
  followups: PromoFollowupRow[];
};

export { effectiveDailyCap, tierLimit } from "@/lib/whatsapp/marketing-limits";

const SETTINGS_DEFAULT: Omit<MarketingSettings, "sentToday"> = {
  dailyCap: 250,
  reservePct: 20,
  pricePerMessage: 0,
  priceCurrency: "USD",
  sendStartHour: 9,
  sendEndHour: 21,
  minDaysBetween: 7,
  sameProductDays: 30,
  numberQuality: null,
  numberMessagingLimit: null,
  numberCheckedAt: null,
};

export async function loadMarketingSettings(): Promise<MarketingSettings> {
  const service = createServiceClient();
  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0); // Nouakchott = UTC all year
  const [{ data }, { count }] = await Promise.all([
    service.from("marketing_settings").select("*").eq("id", true).maybeSingle(),
    service
      .from("marketing_campaign_recipients")
      .select("id", { count: "exact", head: true })
      .eq("status", "sent")
      .gte("sent_at", dayStart.toISOString()),
  ]);
  const r = (data ?? {}) as Record<string, unknown>;
  const num = (v: unknown, d: number) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? d : Number(v));
  return {
    dailyCap: num(r.daily_cap, SETTINGS_DEFAULT.dailyCap),
    reservePct: num(r.reserve_pct, SETTINGS_DEFAULT.reservePct),
    pricePerMessage: num(r.price_per_message, 0),
    priceCurrency: typeof r.price_currency === "string" ? r.price_currency : "USD",
    sendStartHour: num(r.send_start_hour, 9),
    sendEndHour: num(r.send_end_hour, 21),
    minDaysBetween: num(r.min_days_between, 7),
    sameProductDays: num(r.same_product_days, 30),
    numberQuality: typeof r.number_quality === "string" ? r.number_quality : null,
    numberMessagingLimit: typeof r.number_messaging_limit === "string" ? r.number_messaging_limit : null,
    numberCheckedAt: typeof r.number_checked_at === "string" ? r.number_checked_at : null,
    sentToday: count ?? 0,
  };
}

export type LoadMarketingResult = { ok: true; data: MarketingData } | { ok: false; error: string };

/**
 * Campaign list + product dropdown — both tables have proper RLS,
 * cookie-scoped client is fine. Scoped to the admin's currently-selected
 * country: the campaign list only shows that country's campaigns, and the
 * "by product" dropdown only offers that country's products (so picking a
 * product can never mismatch the country a campaign is scoped to).
 */
export async function loadMarketingData(
  cookieClient: SupabaseClient,
  countryId: string,
  isOwner = false,
): Promise<LoadMarketingResult> {
  const [campaignsRes, productsRes, settings, teamNumbers, followups] = await Promise.all([
    cookieClient
      .from("marketing_campaigns")
      .select(
        "id, message_text, image_url, audience_type, product_id, exclude_shipped_product_ids, status, total_recipients, sent_count, failed_count, created_at, channel, template_name, header_image_url, header_video_url, promo_product_id, promo_name_ar, promo_price, template_language_fr, paused_reason, ordered_count, declined_count, skipped_count, audience_filters, followup_video_url, video_views_count, video_viewers_count",
      )
      .eq("country_id", countryId)
      .order("created_at", { ascending: false }),
    cookieClient
      .from("products")
      .select("id, name_ar, price, discount_price, bot_enabled, usage_video_url")
      .eq("country_id", countryId)
      .is("deleted_at", null)
      .order("name_ar"),
    loadMarketingSettings(),
    loadTeamNumbers(),
    loadPromoFollowups(countryId),
  ]);

  if (campaignsRes.error) return { ok: false, error: campaignsRes.error.message };
  const results = await loadCampaignResults(
    (campaignsRes.data ?? []).filter((c) => c.channel === "template" && Number(c.sent_count ?? 0) > 0).map((c) => String(c.id)),
  );
  if (productsRes.error) return { ok: false, error: productsRes.error.message };

  return {
    ok: true,
    data: {
      campaigns: (campaignsRes.data ?? []).map((c) => ({
        id: String(c.id),
        messageText: c.message_text,
        imageUrl: c.image_url,
        // 141: all_contacts is stored as audience_type manual + audience_filters.kind (no CHECK change).
        // 144: by_orders is stored as all_confirmed / by_product + audience_filters.kind = orders.
        audienceType: (((c.audience_filters as { kind?: unknown } | null)?.kind === "all_contacts"
          ? "all_contacts"
          : (c.audience_filters as { kind?: unknown } | null)?.kind === "orders"
            ? "by_orders"
            : c.audience_type) as AudienceType),
        productId: c.product_id,
        excludeShippedProductIds: (c.exclude_shipped_product_ids ?? []) as string[],
        // 141: a paused campaign is status failed with a paused_reason (manual / quality).
        status: (c.status === "failed" && (c.paused_reason === "manual" || c.paused_reason === "quality") ? "paused" : c.status) as CampaignStatus,
        totalRecipients: c.total_recipients,
        sentCount: c.sent_count,
        failedCount: c.failed_count,
        createdAt: c.created_at,
        channel: c.channel === "template" ? "template" : "baileys_text",
        templateName: c.template_name ?? null,
        headerImageUrl: c.header_image_url ?? null,
        headerVideoUrl: c.header_video_url ?? null,
        promoProductId: c.promo_product_id ?? null,
        promoNameAr: c.promo_name_ar ?? null,
        promoPrice: c.promo_price === null || c.promo_price === undefined ? null : Number(c.promo_price),
        frEnabled: Boolean(c.template_language_fr),
        pausedReason: c.paused_reason === "manual" || c.paused_reason === "quality" ? c.paused_reason : null,
        orderedCount: Number(c.ordered_count ?? 0),
        declinedCount: Number(c.declined_count ?? 0),
        skippedCount: Number(c.skipped_count ?? 0),
        audienceFilters: (c.audience_filters ?? {}) as Record<string, unknown>,
        followupVideoUrl: c.followup_video_url ?? null,
        videoViews: Number(c.video_views_count ?? 0),
        videoViewers: Number(c.video_viewers_count ?? 0),
        results: results.get(String(c.id)) ?? null,
      })),
      products: (productsRes.data ?? []).map((p) => {
        const price = Number(p.discount_price ?? p.price);
        return {
          id: String(p.id),
          nameAr: p.name_ar ?? "",
          price: Number.isFinite(price) ? price : null,
          botEnabled: p.bot_enabled === true,
          hasUsageVideo: Boolean(p.usage_video_url),
        };
      }),
      settings,
      isOwner,
      teamNumbers,
      followups,
    },
  };
}

/** 149: per campaign, sent / «اطلب الآن» / orders / delivered / «لست مهتمًا» / reasons. Empty on a read error. */
export async function loadCampaignResults(campaignIds: string[]): Promise<Map<string, CampaignResults>> {
  const out = new Map<string, CampaignResults>();
  if (campaignIds.length === 0) return out;
  const { data, error } = await createServiceClient().rpc("marketing_campaign_results", { p_campaigns: campaignIds });
  if (error || !Array.isArray(data)) return out;
  const n = (v: unknown) => Number(v ?? 0) || 0;
  for (const r of data as Array<Record<string, unknown>>) {
    out.set(String(r.campaign_id), {
      sent: n(r.sent),
      orderTaps: n(r.order_taps),
      ordered: n(r.ordered),
      delivered: n(r.delivered),
      declinedTaps: n(r.declined_taps),
      reasons: { price: n(r.reason_price), later: n(r.reason_later), question: n(r.reason_question), stop: n(r.reason_stop) },
    });
  }
  return out;
}

/** 149: who tapped «اطلب الآن» 21 h ago or more and has no order for the product since (service role). */
export async function loadPromoFollowups(countryId: string | null): Promise<PromoFollowupRow[]> {
  const { data, error } = await createServiceClient().rpc("marketing_promo_followup_list", { p_country: countryId, p_hours: 21 });
  if (error || !Array.isArray(data)) return [];
  return (data as Array<Record<string, unknown>>).map((r) => ({
    recipientId: String(r.recipient_id),
    campaignId: String(r.campaign_id),
    campaignTemplate: typeof r.campaign_template === "string" ? r.campaign_template : null,
    campaignCreatedAt: typeof r.campaign_created_at === "string" ? r.campaign_created_at : null,
    phone: String(r.phone ?? ""),
    customerName: typeof r.customer_name === "string" ? r.customer_name : null,
    conversationId: typeof r.conversation_id === "string" ? r.conversation_id : null,
    productName: typeof r.product_name === "string" ? r.product_name : null,
    promoPrice: r.promo_price === null || r.promo_price === undefined ? null : Number(r.promo_price),
    tappedAt: String(r.tapped_at),
  }));
}

/** 145: the team's own numbers (marketing_team_numbers); empty when the read fails. */
export async function loadTeamNumbers(): Promise<TeamNumber[]> {
  const { data, error } = await createServiceClient().rpc("marketing_team_numbers");
  if (error || !Array.isArray(data)) return [];
  return (data as Array<{ phone?: unknown; label?: unknown }>)
    .filter((r) => typeof r.phone === "string" && r.phone)
    .map((r) => ({ phone: String(r.phone), label: typeof r.label === "string" ? r.label : "" }));
}

export type RecipientRow = {
  phone: string;
  customerName: string | null;
};

/**
 * Phones that have a shipped order (current status='shipped', OR ever
 * reached 'shipped' per order_status_history — a shipped order later marked
 * internal_return still means the customer received the product, which is
 * exactly the pricing-conflict scenario this exists to avoid) for any of the
 * given products. Empty input returns an empty set (no exclusion).
 */
export async function shippedPhonesForProducts(productIds: string[]): Promise<Set<string>> {
  if (productIds.length === 0) return new Set();
  const service = createServiceClient();
  // Paginated: an RPC result is cut at PostgREST's 1000-row cap like any
  // select, and a short exclusion list would let shipped customers through.
  const { rows, error, truncated } = await fetchAllRows<{ phone: string }>(
    () => service.rpc("marketing_shipped_phones", { p_product_ids: productIds }) as never,
    "phone",
  );
  if (error) throw new Error(error);
  if (truncated) throw new Error("Shipped-customer exclusion list is too large to load completely.");
  return new Set(rows.map((row) => row.phone));
}

function excludeByPhone(recipients: RecipientRow[], excluded: Set<string>): RecipientRow[] {
  if (excluded.size === 0) return recipients;
  return recipients.filter((r) => !excluded.has(r.phone));
}

/**
 * Audience for the two automatic modes, via the marketing_audience_confirmed
 * RPC (service-role client — order_status_history has RLS enabled with zero
 * policies, so it can only be read via service role). Applies the
 * already-shipped exclusion filter after the base audience is resolved.
 * Always scoped by country — `all_confirmed` has no product to derive a
 * country from, so it needs the explicit filter just as much as
 * `by_product` does.
 */
export async function resolveAudience(
  audienceType: "all_confirmed" | "by_product",
  productId: string | null | undefined,
  excludeShippedProductIds: string[] = [],
  countryId?: string | null,
): Promise<RecipientRow[]> {
  const service = createServiceClient();
  // Paginated by phone (unique in this RPC's result — distinct on phone):
  // an unpaginated call is silently cut at PostgREST's 1000-row cap, which
  // would send a campaign to only the first 1000 customers.
  const { rows, error, truncated } = await fetchAllRows<{
    phone: string;
    customer_name: string | null;
  }>(
    () =>
      service.rpc("marketing_audience_confirmed", {
        p_product_id: audienceType === "by_product" ? productId ?? null : null,
        p_country_id: countryId ?? null,
      }) as never,
    "phone",
  );
  if (error) throw new Error(error);
  if (truncated) throw new Error("Audience is too large to load completely.");
  const recipients = rows.map((row) => ({
    phone: row.phone,
    customerName: row.customer_name,
  }));
  const excluded = await shippedPhonesForProducts(excludeShippedProductIds);
  return excludeByPhone(recipients, excluded);
}

/**
 * 144: customers by their orders — any of the products (none = any product)
 * with an order whose current status is one of the statuses (none = any), in
 * the campaign's country; the already-shipped exclusion applies after.
 */
export async function resolveOrdersAudience(
  productIds: string[],
  statuses: string[],
  excludeShippedProductIds: string[] = [],
  countryId?: string | null,
): Promise<RecipientRow[]> {
  const service = createServiceClient();
  const { rows, error, truncated } = await fetchAllRows<{ phone: string; customer_name: string | null }>(
    () =>
      service.rpc("marketing_audience_orders", {
        p_product_ids: productIds.length ? productIds : null,
        p_statuses: statuses.length ? statuses : null,
        p_country_id: countryId ?? null,
      }) as never,
    "phone",
  );
  if (error) throw new Error(error);
  if (truncated) throw new Error("Audience is too large to load completely.");
  const recipients = rows.map((row) => ({ phone: row.phone, customerName: row.customer_name }));
  const excluded = await shippedPhonesForProducts(excludeShippedProductIds);
  return excludeByPhone(recipients, excluded);
}

/**
 * Manual mode: ALL past customers (not gated to confirmed), searchable by
 * name or phone — scoped to the admin's selected country via an inner join
 * on the order's product, so a manually-built list can't cross countries.
 */
export async function searchAllCustomers(
  searchTerm: string,
  excludeShippedProductIds: string[] = [],
  countryId?: string | null,
): Promise<RecipientRow[]> {
  const service = createServiceClient();
  const term = searchTerm.trim();

  let query = service
    .from("orders")
    .select("phone, customer_name, created_at, products!inner(country_id)")
    .is("deleted_at", null)
    .not("phone", "is", null)
    .order("phone", { ascending: true })
    .order("created_at", { ascending: false })
    .limit(500);

  if (countryId) {
    query = query.eq("products.country_id", countryId);
  }

  if (term) {
    const escaped = term.replace(/[%_]/g, (m) => `\\${m}`);
    query = query.or(`customer_name.ilike.%${escaped}%,phone.ilike.%${escaped}%`);
  }

  const { data, error } = await query;
  if (error) throw new Error(error.message);

  const seen = new Set<string>();
  const result: RecipientRow[] = [];
  for (const o of data ?? []) {
    const phone = String(o.phone);
    if (seen.has(phone)) continue;
    seen.add(phone);
    result.push({ phone, customerName: (o.customer_name as string | null) ?? null });
  }

  const excluded = await shippedPhonesForProducts(excludeShippedProductIds);
  return excludeByPhone(result, excluded);
}
