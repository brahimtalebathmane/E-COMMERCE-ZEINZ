/**
 * The lines of an order (migration 140). One order can carry several
 * products: the main product lives in orders.product_id / quantity /
 * unit_price / unit_cost_price (the first product), every other product is an
 * element of orders.upsell_items:
 *   { product_id, name_ar, quantity, unit_price, unit_cost, kind, offer_id? }
 * kind "item" = asked for by the customer, "upsell" = the add-on offer.
 * total_price stays the total of the whole order (station_fee as before).
 *
 * This file is the one place the app turns an order row into lines; the
 * database does the same in order_items_v / order_lines(). Old extra lines
 * without product_id (free text) are shown as they are.
 */

export type OrderLineKind = "main" | "item" | "upsell";

export type OrderLine = {
  lineNo: number;
  kind: OrderLineKind;
  productId: string | null;
  name: string;
  quantity: number;
  unitPrice: number;
  /** Snapshot of the product cost when the line was added (main: unit_cost_price). */
  unitCost: number | null;
  lineTotal: number;
  offerId: string | null;
};

export type ExtraItem = {
  product_id?: string | null;
  name_ar?: string | null;
  quantity?: number | string | null;
  unit_price?: number | string | null;
  unit_cost?: number | string | null;
  kind?: string | null;
  offer_id?: string | null;
};

export type OrderLinesRow = {
  product_id: string | null;
  quantity?: number | string | null;
  unit_price?: number | string | null;
  unit_cost_price?: number | string | null;
  total_price?: number | string | null;
  upsell_items?: unknown;
};

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The extra lines of an order (objects only), as stored. */
export function parseExtraItems(raw: unknown): ExtraItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((i): i is ExtraItem => !!i && typeof i === "object" && !Array.isArray(i));
}

/** Sum of the extra lines (quantity × unit price). */
export function extraItemsTotal(raw: unknown): number {
  return round2(
    parseExtraItems(raw).reduce((s, i) => s + (num(i.unit_price) ?? 0) * Math.max(1, num(i.quantity) ?? 1), 0),
  );
}

/** Cost of the extra lines (their snapshot, else the product's current cost). */
export function extraItemsCost(raw: unknown, costOf?: (productId: string) => number | null | undefined): number {
  return round2(
    parseExtraItems(raw).reduce((s, i) => {
      const cost = num(i.unit_cost) ?? (i.product_id && costOf ? num(costOf(i.product_id)) : null) ?? 0;
      return s + cost * Math.max(1, num(i.quantity) ?? 1);
    }, 0),
  );
}

/** Number of products beyond the main one. */
export function extraLinesCount(raw: unknown): number {
  return parseExtraItems(raw).length;
}

/** Unit price of the main line: unit_price, else (total − extra lines) / quantity. */
export function mainUnitPrice(row: OrderLinesRow): number {
  const unit = num(row.unit_price);
  if (unit !== null) return unit;
  const qty = Math.max(1, num(row.quantity) ?? 1);
  return round2(((num(row.total_price) ?? 0) - extraItemsTotal(row.upsell_items)) / qty);
}

/**
 * Every line of an order, main product first. `nameOf` gives a product's name
 * (the extra lines carry their own name_ar; it is the fallback for them).
 */
export function orderLines(
  row: OrderLinesRow,
  nameOf: (productId: string) => string | null | undefined = () => null,
): OrderLine[] {
  const qty = Math.max(1, num(row.quantity) ?? 1);
  const unit = mainUnitPrice(row);
  const main: OrderLine = {
    lineNo: 0,
    kind: "main",
    productId: row.product_id,
    name: (row.product_id ? nameOf(row.product_id) : null) || "—",
    quantity: qty,
    unitPrice: unit,
    unitCost: num(row.unit_cost_price),
    lineTotal: round2(unit * qty),
    offerId: null,
  };
  const extras = parseExtraItems(row.upsell_items).map((i, n): OrderLine => {
    const q = Math.max(1, num(i.quantity) ?? 1);
    const p = num(i.unit_price) ?? 0;
    const pid = i.product_id ? String(i.product_id) : null;
    return {
      lineNo: n + 1,
      kind: i.kind === "upsell" || (!i.kind && i.offer_id) ? "upsell" : "item",
      productId: pid,
      name: (i.name_ar ?? "").trim() || (pid ? nameOf(pid) : null) || "—",
      quantity: q,
      unitPrice: p,
      unitCost: num(i.unit_cost),
      lineTotal: round2(p * q),
      offerId: i.offer_id ? String(i.offer_id) : null,
    };
  });
  return [main, ...extras];
}

/** Every product id of an order (main first, no duplicates). */
export function orderProductIds(row: Pick<OrderLinesRow, "product_id" | "upsell_items">): string[] {
  const ids = [row.product_id, ...parseExtraItems(row.upsell_items).map((i) => (i.product_id ? String(i.product_id) : null))];
  return [...new Set(ids.filter((x): x is string => !!x))];
}

/** True when the product is on any line of the order. */
export function orderHasProduct(row: Pick<OrderLinesRow, "product_id" | "upsell_items">, productId: string): boolean {
  return orderProductIds(row).includes(productId);
}

/** "اسم المنتج +2" for a list. */
export function linesLabel(mainName: string, extraCount: number): string {
  return extraCount > 0 ? `${mainName} +${extraCount}` : mainName;
}

/** Total pieces of the order. */
export function linesPieces(lines: Pick<OrderLine, "quantity">[]): number {
  return lines.reduce((s, l) => s + Math.max(1, l.quantity), 0);
}
