import type { ProductSalesChannel, ProductTestingStatus } from "@/types";

/** Every product pipeline status, in display order (migration 080). */
export const PRODUCT_TEST_STATUSES: readonly ProductTestingStatus[] = ["research", "winner", "failed"];

export function isProductTestStatus(value: unknown): value is ProductTestingStatus {
  return typeof value === "string" && (PRODUCT_TEST_STATUSES as readonly string[]).includes(value);
}

/** Reads a status from a database row; anything unexpected counts as research. */
export function parseProductTestStatus(raw: unknown): ProductTestingStatus {
  return isProductTestStatus(raw) ? raw : "research";
}

/**
 * The only status changes allowed, all made by hand from the admin panel:
 * research -> winner, research -> failed, winner -> failed (became
 * unprofitable), failed -> research (retest with a new offer or price).
 */
export const PRODUCT_TEST_STATUS_TRANSITIONS: Readonly<Record<ProductTestingStatus, readonly ProductTestingStatus[]>> = {
  research: ["winner", "failed"],
  winner: ["failed"],
  failed: ["research"],
};

/** Statuses a product in `from` may move to (not including staying put). */
export function nextProductTestStatuses(from: ProductTestingStatus): readonly ProductTestingStatus[] {
  return PRODUCT_TEST_STATUS_TRANSITIONS[from] ?? [];
}

/** True when `from -> to` is allowed. Keeping the same status is always allowed (no change). */
export function canChangeProductTestStatus(from: ProductTestingStatus, to: ProductTestingStatus): boolean {
  if (from === to) return true;
  return nextProductTestStatuses(from).includes(to);
}

/** Public landing page shown for every status except failed. */
export function isLandingVisible(testStatus: ProductTestingStatus): boolean {
  return testStatus !== "failed";
}

/**
 * Storefront orders (POST /api/orders): research and winner, and only for a
 * product with a landing page. Research must accept them: the SA/KW affiliate
 * products are in research and sell only through the storefront form. A
 * WhatsApp product has no storefront form. Manual WhatsApp sales never
 * read this.
 */
export const STORE_ORDER_ELIGIBLE_STATUSES: readonly ProductTestingStatus[] = ["research", "winner"];

export function canAcceptStoreOrder(
  testStatus: ProductTestingStatus,
  salesChannel: ProductSalesChannel,
): boolean {
  return salesChannel === "landing_page" && STORE_ORDER_ELIGIBLE_STATUSES.includes(testStatus);
}
