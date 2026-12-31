import type { FulfillmentType, ProductSalesChannel, ProductTestingStatus } from "@/types";
import { storeWhatsAppUrl } from "@/lib/site-branding";
import { isLandingVisible } from "@/lib/product-test-status";
import { isLandingPageComplete, type LandingCompletenessInput } from "@/lib/landing-completeness";

/**
 * How a product is sold (migration 094):
 *  - landing_page: its public product page (storefront order form), shown
 *    only once the page is complete.
 *  - whatsapp: WhatsApp only. No public page (URL redirects home), not listed
 *    on the storefront, storefront orders refused. Landing content is kept.
 * Manual sales, the WhatsApp bot, stock, treasury, CAPI and analytics ignore this.
 */
export const PRODUCT_SALES_CHANNELS: readonly ProductSalesChannel[] = ["landing_page", "whatsapp"];

export function isProductSalesChannel(value: unknown): value is ProductSalesChannel {
  return typeof value === "string" && (PRODUCT_SALES_CHANNELS as readonly string[]).includes(value);
}

/** Reads a channel from a database row; anything unexpected counts as landing_page. */
export function parseProductSalesChannel(raw: unknown): ProductSalesChannel {
  return isProductSalesChannel(raw) ? raw : "landing_page";
}

/**
 * The channel actually saved. Affiliate (COD Partner) products sell through
 * the storefront form, so they always keep their landing page (the database
 * refuses anything else, constraint products_sales_channel_whatsapp_owned_check).
 */
export function resolveSalesChannel(requested: unknown, fulfillmentType: FulfillmentType): ProductSalesChannel {
  if (fulfillmentType !== "owned") return "landing_page";
  return parseProductSalesChannel(requested);
}

/**
 * Default for a NEW product: WhatsApp when it is an owned product in the
 * local-operations market (countries.has_local_operations, today Mauritania);
 * a landing page everywhere else.
 */
export function defaultSalesChannel(params: {
  hasLocalOperations: boolean;
  fulfillmentType: FulfillmentType;
}): ProductSalesChannel {
  return params.hasLocalOperations && params.fulfillmentType === "owned" ? "whatsapp" : "landing_page";
}

/** Prefilled WhatsApp message for a product: «السلام عليكم، أريد طلب {name}». */
export function productWhatsAppMessage(productName: string): string {
  const name = productName.trim();
  return name ? `السلام عليكم، أريد طلب ${name}` : "السلام عليكم";
}

/** wa.me link to the store's WhatsApp with the product's prefilled message. */
export function productWhatsAppUrl(productName: string): string {
  return storeWhatsAppUrl(productWhatsAppMessage(productName));
}

/**
 * The public page of a product is published: landing_page channel, not
 * failed, and the page is complete. Never publish an incomplete page.
 */
export function isProductPagePublished(
  product: LandingCompletenessInput & { test_status: ProductTestingStatus; sales_channel: ProductSalesChannel },
): boolean {
  return (
    product.sales_channel === "landing_page" &&
    isLandingVisible(product.test_status) &&
    isLandingPageComplete(product)
  );
}

export type ProductPageOutcome =
  | { kind: "render" }
  | { kind: "not_found" }
  /** Temporary (307) redirect to the homepage, so switching back works at once. */
  | { kind: "home" }
  /** 156: a WhatsApp-only product's URL (current or old slug) goes to its wa.me link (temporary redirect). */
  | { kind: "whatsapp"; url: string };

/**
 * What the public URL of a product does (current slug or an old one):
 * failed -> 404 (unchanged); WhatsApp product -> its wa.me link (156);
 * incomplete landing page -> homepage; otherwise the landing page.
 */
export function productPageOutcome(
  product: LandingCompletenessInput & {
    test_status: ProductTestingStatus;
    sales_channel: ProductSalesChannel;
    name_ar?: string | null;
    name_fr?: string | null;
  },
): ProductPageOutcome {
  if (!isLandingVisible(product.test_status)) return { kind: "not_found" };
  // 156 (ad_destination whatsapp_only): the page of a product switched to WhatsApp sends
  // visitors to the store's WhatsApp with the product's name in the message.
  if (product.sales_channel === "whatsapp") {
    const name = (product.name_ar || product.name_fr || "").trim();
    return { kind: "whatsapp", url: productWhatsAppUrl(name) };
  }
  if (!isProductPagePublished(product)) return { kind: "home" };
  return { kind: "render" };
}
