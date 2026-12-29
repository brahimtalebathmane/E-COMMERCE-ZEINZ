export type Testimonial = {
  name: string;
  quote: string;
  role?: string;
  image?: string;
  rating?: number;
  location?: string;
};

export type FAQ = {
  q: string;
  a: string;
};

export type Spec = { label: string; value: string };

/** Product pipeline status (migration 080). Allowed changes: src/lib/product-test-status.ts. */
export type ProductTestingStatus = "research" | "winner" | "failed";

export type ProductSourcingType = "local" | "import";

/** owned = we confirm/ship/deliver (COD, MRU). affiliate = COD Partner owns fulfillment. */
export type FulfillmentType = "owned" | "affiliate";

/** How a product is sold (migration 094). See src/lib/product-sales-channel.ts. */
export type ProductSalesChannel = "landing_page" | "whatsapp";

/** fixed = flat commission per shipped order. set_price = sell_price - cost_price - other_costs. */
export type AffiliateCommissionType = "fixed" | "set_price";

export type ProductRow = {
  id: string;
  /** Default storefront language for this landing page. */
  default_language: "ar" | "fr";
  brand_color: string;
  logo_url: string;
  name_ar: string;
  name_fr: string;
  hero_subtitle_ar: string;
  hero_subtitle_fr: string;
  /** Primary landing header promo line; FR optional (falls back to AR). Legacy columns are fallback when empty. */
  header_bar_text_ar: string;
  header_bar_text_fr: string;
  header_offer_text_ar: string;
  header_offer_text_fr: string;
  header_discount_text_ar: string;
  header_discount_text_fr: string;
  header_promo_text_ar: string;
  header_promo_text_fr: string;
  header_announcement_text_ar: string;
  header_announcement_text_fr: string;
  header_cta_text_ar: string;
  header_cta_text_fr: string;
  /** 0 = unlimited wrapped lines; 1–12 = CSS line-clamp. */
  header_bar_max_lines: number;
  /** Optional promo strip font size (px); null uses responsive defaults on the landing header. */
  header_bar_font_size_px: number | null;
  description_ar: string;
  description_fr: string;
  cta_text_ar: string;
  cta_text_fr: string;
  features_title_ar: string;
  features_title_fr: string;
  testimonials_title_ar: string;
  testimonials_title_fr: string;
  media_caption_ar: string;
  media_caption_fr: string;
  faq_title_ar: string;
  faq_title_fr: string;
  /** Technical specifications table heading (optional; landing uses a default when empty). */
  specs_title_ar: string;
  specs_title_fr: string;
  /** Stats band heading (optional; landing uses defaults when empty). */
  stats_section_title_ar: string;
  stats_section_title_fr: string;
  /** Pill line under testimonials title (optional). */
  testimonials_badge_ar: string;
  testimonials_badge_fr: string;
  /** Footer copyright / note line (optional). */
  footer_note_ar: string;
  footer_note_fr: string;
  /** Solid banner fill (hex). Empty = theme gradient when no image. */
  cta_banner_background_color: string;
  cta_banner_background_image_url: string;
  /** 0–1 darkness overlay when a banner image is set. */
  cta_banner_image_overlay: number;
  /** Sticky footer countdown target (UTC). Null = no countdown / hide timer segment when disabled. */
  sticky_footer_offer_ends_at: string | null;
  sticky_footer_timer_label_ar: string;
  sticky_footer_timer_label_fr: string;
  /** Optional; empty = derive from price − discount when discounted. */
  sticky_footer_savings_badge_ar: string;
  sticky_footer_savings_badge_fr: string;
  sticky_footer_bar_bg_color: string;
  sticky_footer_badge_bg_color: string;
  sticky_footer_timer_box_bg_color: string;
  sticky_footer_timer_digit_color: string;
  sticky_footer_cta_bg_color: string;
  sticky_footer_cta_text_color: string;
  sticky_footer_show_timer: boolean;
  contact_title_ar: string;
  contact_title_fr: string;
  whatsapp_message_template: string | null;
  slug: string;
  old_slugs: string[];
  price: number;
  discount_price: number | null;
  /** Display-only label shown next to the price on the landing/order-success pages (e.g. "أوقية", "UM"). Null/empty = fall back to the product's country ISO currency. Never affects orders.currency, Meta events, or profit/analytics. */
  display_currency: string | null;
  media_type: "image" | "video";
  media_url: string;
  secondary_media_type: "image" | "video";
  secondary_media_url: string;
  tertiary_media_type: "image" | "video";
  tertiary_media_url: string;
  features_ar: string[];
  features_fr: string[];
  gallery: string[];
  testimonials_ar: Testimonial[];
  testimonials_fr: Testimonial[];
  faqs_ar: FAQ[];
  faqs_fr: FAQ[];
  /** Technical specs table. Empty on either side = section hidden on the landing page. */
  specs_ar: Spec[];
  specs_fr: Spec[];
  stats_ar: string[];
  stats_fr: string[];
  contact_lines_ar: string[];
  contact_lines_fr: string[];
  test_status: ProductTestingStatus;
  /** landing_page (public page, shown once complete) or whatsapp (no public page; URL redirects home). */
  sales_channel: ProductSalesChannel;
  created_at: string;
  /** Market this product belongs to. Mauritania for every owned product; admin-selected for affiliate. */
  country_id: string;
  /** owned (default, MRU/COD) or affiliate (COD Partner fulfills; we only market). */
  fulfillment_type: FulfillmentType;
  /**
   * Target country (e.g. "Kuwait"). Kept public (unlike the other affiliate_*
   * fields below) because the storefront checkout form
   * (AffiliateOrderFormModal) reads it directly to default the phone-number
   * country and to submit the order's country — it is market info, not a
   * financial secret.
   */
  affiliate_country: string | null;
};

/**
 * Admin/internal-only product fields — cost basis, sourcing, and affiliate
 * commission terms. Never sent to the storefront: `public.products_public`
 * (see supabase/migrations/057_products_public_view.sql) omits every column
 * below, and `src/lib/products.ts`'s public readers only ever return
 * `ProductRow`. Only admin routes reading the base `products` table via an
 * authenticated/service-role client should use this type.
 */
export type ProductAdminRow = ProductRow & {
  /** LEGACY — not used for Meta event routing (unified env pixel only). */
  meta_pixel_id: string | null;
  sourcing_type: ProductSourcingType | null;
  sourcing_link: string;
  cost_price: number | null;
  /** Optional inclusive cutoff for profit analytics (YYYY-MM-DD). Null = life-to-date. */
  profit_calculation_start_date: string | null;
  affiliate_commission_type: AffiliateCommissionType | null;
  /** COD Partner SKU. Required for affiliate products; written to their Google Sheet. */
  affiliate_sku: string | null;
  /** e.g. "KWD". Written to the sheet and used for this product's own profit totals. */
  affiliate_currency: string | null;
  /** Google Sheet URL affiliate orders for this product are appended to. */
  affiliate_sheet_url: string | null;
  /** Per shipped order, when affiliate_commission_type = 'fixed'. */
  affiliate_fixed_commission: number | null;
  /** Price charged to the customer, when affiliate_commission_type = 'set_price'. */
  affiliate_sell_price: number | null;
};

/**
 * A market the store sells into — see supabase/migrations/051_countries.sql.
 * Public/storefront + general staff shape, backed by `public.countries_public`
 * (supabase/migrations/059_countries_public_view.sql). Never carries the
 * server-side CAPI pixel — see `CountryAdminRow` for that.
 */
export type CountryRow = {
  id: string;
  name_ar: string;
  name_fr: string;
  /** Alpha-2 ISO code; compatible with react-phone-number-input's Country type. */
  iso_code: string;
  /** ISO 4217 code used for this market's own order/profit totals. */
  currency: string;
  meta_pixel_id_public: string | null;
  is_active: boolean;
  created_at: string;
  /** We hold stock and cash in this market ourselves (Mauritania only — DB-enforced, migration 067). Read it through `hasLocalOperations()`. */
  has_local_operations: boolean;
};

/** Owner-only shape (base `countries` table) — adds the server-side Meta CAPI pixel. */
export type CountryAdminRow = CountryRow & {
  meta_pixel_id_server: string | null;
};

/**
 * Landing sections that may be empty while a product is in research.
 * Filled in from the landing setup page.
 */
export type ProductLandingContentFields = {
  description_ar?: string;
  description_fr?: string;
  hero_subtitle_ar?: string;
  features_ar?: string[];
  features_fr?: string[];
  testimonials_ar?: Testimonial[];
  testimonials_fr?: Testimonial[];
  faqs_ar?: FAQ[];
  faqs_fr?: FAQ[];
  specs_ar?: Spec[];
  specs_fr?: Spec[];
  stats_ar?: string[];
  stats_fr?: string[];
  contact_lines_ar?: string[];
  contact_lines_fr?: string[];
  gallery?: string[];
};

/** Resolved strings for the current storefront locale (Arabic or French with Arabic fallback). */
export type LocalizedProductCopy = {
  brandColor: string;
  logoUrl: string;
  name: string;
  heroSubtitle: string;
  headerBarText: string;
  headerCtaText: string;
  ctaText: string;
  featuresTitle: string;
  testimonialsTitle: string;
  mediaCaption: string;
  faqTitle: string;
  specsTitle: string;
  statsSectionTitle: string;
  testimonialsBadge: string;
  footerNote: string;
  contactTitle: string;
  description: string;
  features: string[];
  testimonials: Testimonial[];
  faqs: FAQ[];
  specs: Spec[];
  stats: string[];
  contactLines: string[];
};

export type OrderStatus =
  | "pending"
  | "confirmed"
  | "shipped"
  | "cancelled"
  | "requires_human_intervention"
  | "internal_return"
  /** 153: «مؤجل من الزبون» — before confirmation, one WhatsApp reminder, no stock, no agent, no Meta event. */
  | "customer_postponed"
  /** 153: «مغلق: لم يكتمل» — not cancelled (no CancelledLead, not in agents' cancel rate); can be reopened. */
  | "closed_incomplete";

export type OrderRow = {
  id: string;
  product_id: string;
  /** Market of the order, fixed at creation; always equals the product's country at insert time (migration 068). */
  country_id: string;
  customer_name: string | null;
  phone: string | null;
  total_price: number;
  /** ISO 4217 code (DB-enforced): MRU for owned orders, the product's country currency for affiliate orders. */
  currency: string;
  status: OrderStatus;
  completion_token: string;
  /** Immutable row-insert timestamp — audit/Meta CAPI/dispatch logs only. Never edited; use ordered_at for business reporting. */
  created_at: string;
  /** Business date of the sale, editable by admins. Every report, filter, grouping and sort uses this, not created_at. */
  ordered_at: string;
  /** Units of product_id in this order line; total_price already reflects unit_price * quantity. */
  quantity: number;
  /** storefront = customer checkout (default); manual = admin-entered offline sale. */
  source: "storefront" | "manual";
  /** Shared id across order rows created from the same admin manual-sale submission. */
  manual_sale_group_id: string | null;
  /** Set when soft-deleted from admin; row is retained for auditing. */
  deleted_at?: string | null;
  /** Affiliate order fields (null for owned orders). */
  affiliate_address?: string | null;
  affiliate_country?: string | null;
  affiliate_city?: string | null;
  /** Extra costs COD Partner reports after the sale, for set_price affiliate orders. */
  affiliate_other_costs?: number | null;
  /** set_price affiliate profit only counts once this is true, even if status is already shipped. */
  affiliate_costs_finalized?: boolean;
  /** Selling price per single unit at order creation (total_price / quantity). Snapshot only, for display/audit. */
  unit_price?: number | null;
  /** products.cost_price snapshot at order creation. Preferred by profit analytics over the product's current cost_price. */
  unit_cost_price?: number | null;
  /** products.affiliate_commission_type snapshot at order creation. */
  affiliate_commission_type_at_order?: AffiliateCommissionType | null;
  /** products.affiliate_fixed_commission snapshot at order creation. */
  affiliate_fixed_commission_at_order?: number | null;
  /** products.affiliate_sell_price snapshot at order creation. */
  affiliate_sell_price_at_order?: number | null;
};

export type OrderStatusHistoryRow = {
  id: string;
  order_id: string;
  old_status: OrderStatus;
  new_status: OrderStatus;
  changed_by: string | null;
  created_at: string;
};

export type PaymentMethodRow = {
  id: string;
  label: string;
  account_number: string;
  payment_logo_url: string | null;
  sort_order: number;
  active: boolean;
  created_at: string;
};
