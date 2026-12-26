/**
 * The lines of an order (migration 140): the main product (orders.product_id /
 * quantity / unit_price) and every extra product of orders.upsell_items. The
 * database gives them ready as `items` (public.order_lines) in
 * automation_order_brief, automation_agent_order, automation_agent_open_orders,
 * automation_customer_order and agent_portal_view. linesOf() rebuilds them from
 * the older fields when `items` is missing (an older database body), so a
 * message never loses a product.
 */
import { t, type Lang } from "./texts.ts";

export type OrderLine = {
  line_no: number;
  kind: string;
  product_id: string | null;
  name_ar: string | null;
  name_fr?: string | null;
  quantity: number;
  unit_price: number | null;
  unit_cost?: number | null;
  line_total?: number | null;
};

export type UpsellItemLike = { product_id?: string | null; name_ar?: string | null; quantity?: number | null; unit_price?: number | null };

type LinesSource = {
  items?: OrderLine[] | null;
  product_id?: string | null;
  product_name: string;
  product_name_fr?: string | null;
  quantity: number;
  unit_price?: number | null;
  total_price?: number | null;
  upsell_items?: UpsellItemLike[] | null;
};

const num = (v: unknown, d = 0): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

/** The lines of an order, main product first. */
export function linesOf(o: LinesSource): OrderLine[] {
  if (Array.isArray(o.items) && o.items.length) {
    return [...o.items]
      .map((l) => ({ ...l, quantity: Math.max(1, num(l.quantity, 1)), unit_price: l.unit_price == null ? null : num(l.unit_price) }))
      .sort((a, b) => num(a.line_no) - num(b.line_no));
  }
  const extras = (o.upsell_items ?? []).filter((i) => i && (i.name_ar || i.product_id));
  const extrasTotal = extras.reduce((s, i) => s + num(i.unit_price) * Math.max(1, num(i.quantity, 1)), 0);
  const qty = Math.max(1, num(o.quantity, 1));
  const mainUnit = o.unit_price != null ? num(o.unit_price) : o.total_price != null ? (num(o.total_price) - extrasTotal) / qty : null;
  return [
    {
      line_no: 0,
      kind: "main",
      product_id: o.product_id ?? null,
      name_ar: o.product_name,
      name_fr: o.product_name_fr ?? null,
      quantity: qty,
      unit_price: mainUnit,
    },
    ...extras.map((i, n) => ({
      line_no: n + 1,
      kind: "item",
      product_id: i.product_id ?? null,
      name_ar: i.name_ar ?? null,
      quantity: Math.max(1, num(i.quantity, 1)),
      unit_price: i.unit_price == null ? null : num(i.unit_price),
    })),
  ];
}

/** The product name in the reader's language (French when known). */
export function lineName(l: OrderLine, lang: Lang = "ar"): string {
  if (lang === "fr" && l.name_fr?.trim()) return l.name_fr.trim();
  return l.name_ar?.trim() || "—";
}

/** Total pieces of the order. */
export function piecesOf(lines: OrderLine[]): number {
  return lines.reduce((s, l) => s + Math.max(1, num(l.quantity, 1)), 0);
}

/** "اسم المنتج +2": the main product and how many other products the order has. */
export function linesLabel(lines: OrderLine[], lang: Lang = "ar"): string {
  if (!lines.length) return "—";
  const main = lineName(lines[0], lang);
  return lines.length > 1 ? `${main} +${lines.length - 1}` : main;
}

/** Same form as logic.ts fmtAmount (the summary's total): "1150", "1150.50". */
function amount(n: number): string {
  const c = Math.round(n * 100) / 100;
  return Number.isInteger(c) ? String(c) : c.toFixed(2);
}

/**
 * One text line per product: "📦 name × 2 — 1000 أوقية". `prices` adds each
 * line's amount (quantity × unit price); a one-line order without prices keeps
 * the old "📦 name × 2" form. The first line uses 📦, the others ➕.
 */
export function linesText(lines: OrderLine[], lang: Lang = "ar", opts: { prices?: boolean; alwaysQuantity?: boolean } = {}): string[] {
  const cur = t(lang).currency;
  return lines.map((l, i) => {
    const q = Math.max(1, num(l.quantity, 1));
    const qty = q > 1 || opts.alwaysQuantity ? ` × ${q}` : "";
    const price = opts.prices && l.unit_price != null ? ` — ${amount(num(l.unit_price) * q)} ${cur}` : "";
    return `${i === 0 ? "📦" : "➕"} ${lineName(l, lang)}${qty}${price}`;
  });
}

/** True when the two orders' lines differ (product, quantity or price): used to tell an agent once. */
export function linesChanged(a: OrderLine[], b: OrderLine[]): boolean {
  const key = (ls: OrderLine[]) => ls.map((l) => `${l.product_id ?? l.name_ar}:${num(l.quantity, 1)}:${num(l.unit_price)}`).sort().join("|");
  return key(a) !== key(b);
}
