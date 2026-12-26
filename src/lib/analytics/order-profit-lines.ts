import { parseExtraItems } from "@/lib/orders/order-lines";

/**
 * Money of one order split by product (migration 140), for profit reports.
 *
 * - Each extra line (upsell_items with a product_id) counts for its own
 *   product: unit_price × quantity revenue, unit_cost × quantity cost (the
 *   product's current cost_price when the snapshot is missing).
 * - The main product gets total_price minus those extra lines, so any gap
 *   between total_price and the lines (station fee, transport fee, rounding)
 *   stays on the main line and the order total is counted exactly once.
 * - Free-text extra lines (no product_id) stay on the main line: their price
 *   is already inside the main remainder, their cost (if any) is added there.
 * A one-product order gives exactly the old numbers (total_price, cost × qty).
 */

/** The fields of an extra line the profit builders read (trimmed for the client). */
export type ProfitExtraLine = {
  product_id: string | null;
  name_ar: string | null;
  quantity: number;
  unit_price: number;
  unit_cost: number | null;
};

export type ProfitExtraLineMoney = {
  productId: string;
  name: string | null;
  quantity: number;
  revenue: number;
  cogs: number;
};

export type OrderProfitSplit = {
  /** Revenue of the main product: total_price − extra product lines. */
  mainRevenue: number;
  /** Cost of the main product (+ free-text extra lines' cost). */
  mainCogs: number;
  extras: ProfitExtraLineMoney[];
};

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** upsell_items → the trimmed lines the profit builders need (null when none). */
export function toProfitExtraLines(raw: unknown): ProfitExtraLine[] | null {
  const items = parseExtraItems(raw);
  if (items.length === 0) return null;
  return items.map((i) => ({
    product_id: i.product_id ? String(i.product_id) : null,
    name_ar: i.name_ar ? String(i.name_ar) : null,
    quantity: Math.max(1, num(i.quantity) ?? 1),
    unit_price: num(i.unit_price) ?? 0,
    unit_cost: num(i.unit_cost),
  }));
}

export function splitOrderProfit(params: {
  totalPrice: number;
  mainQuantity: number;
  mainUnitCost: number;
  extraLines: unknown;
  /** Current cost_price of a product (fallback when a line has no snapshot). */
  costOf: (productId: string) => number | null | undefined;
}): OrderProfitSplit {
  const { totalPrice, mainQuantity, mainUnitCost, extraLines, costOf } = params;
  let mainCogs = mainUnitCost * mainQuantity;
  let extrasRevenue = 0;
  const extras: ProfitExtraLineMoney[] = [];
  for (const i of parseExtraItems(extraLines)) {
    const qty = Math.max(1, num(i.quantity) ?? 1);
    const pid = i.product_id ? String(i.product_id) : null;
    if (!pid) {
      mainCogs += (num(i.unit_cost) ?? 0) * qty;
      continue;
    }
    const revenue = (num(i.unit_price) ?? 0) * qty;
    const cost = num(i.unit_cost) ?? num(costOf(pid)) ?? 0;
    extrasRevenue += revenue;
    extras.push({
      productId: pid,
      name: i.name_ar ? String(i.name_ar) : null,
      quantity: qty,
      revenue,
      cogs: cost * qty,
    });
  }
  return { mainRevenue: totalPrice - extrasRevenue, mainCogs, extras };
}
