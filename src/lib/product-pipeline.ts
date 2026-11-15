import type { ProductTestingStatus, ProductSourcingType } from "@/types";
import { adminAr } from "@/locales/admin-ar";

/** Selling price used for COD margin (discount when set). */
export function effectiveSellingPrice(
  price: number,
  discountPrice: number | null | undefined,
): number {
  if (
    discountPrice != null &&
    Number.isFinite(discountPrice) &&
    discountPrice > 0
  ) {
    return discountPrice;
  }
  return price;
}

/** Expected COD margin %: ((price - cost) / price) * 100 */
export function codMarginPercent(
  price: number,
  discountPrice: number | null | undefined,
  costPrice: number | null | undefined,
): number | null {
  const sell = effectiveSellingPrice(price, discountPrice);
  if (
    !Number.isFinite(sell) ||
    sell <= 0 ||
    costPrice == null ||
    !Number.isFinite(costPrice)
  ) {
    return null;
  }
  return ((sell - costPrice) / sell) * 100;
}

export function sourcingTypeLabel(
  type: ProductSourcingType | null | undefined,
): string {
  if (type === "local") return "محلي";
  if (type === "import") return "استيراد";
  return "—";
}

/** One tab per pipeline status (migration 080). */
export const PIPELINE_TABS = [
  { id: "research" as const, label: adminAr.productStatus.research },
  { id: "winner" as const, label: adminAr.productStatus.winner },
  { id: "failed" as const, label: adminAr.productStatus.failed },
] satisfies { id: ProductTestingStatus; label: string }[];

export type PipelineTabId = (typeof PIPELINE_TABS)[number]["id"];

export function filterProductsByTab<T extends { test_status: ProductTestingStatus }>(
  rows: T[],
  tab: PipelineTabId,
): T[] {
  return rows.filter((p) => p.test_status === tab);
}
