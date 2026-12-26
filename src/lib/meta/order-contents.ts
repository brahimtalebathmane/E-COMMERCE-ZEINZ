import { toMetaPixelPurchaseMoney } from "@/lib/currency";
import type { MetaProductCustomData } from "@/lib/meta-product-custom-data";
import { linesPieces, orderLines, type OrderLinesRow } from "@/lib/orders/order-lines";

/** A `contents` item of a multi-product order (Meta: id, quantity, item_price). */
export type MetaOrderContentItem = { id: string; quantity: number; item_price?: number };

export type MetaOrderCustomData = Omit<MetaProductCustomData, "contents"> & {
  value: number;
  currency: string;
  contents: MetaOrderContentItem[];
  num_items?: number;
};

/**
 * 140: an order with more than one product sends every product in
 * content_ids / contents (quantity + item_price) and num_items = total pieces.
 * value stays the order total. An order with one product (free-text extra
 * lines have no catalog id) returns `customData` itself, untouched, so its
 * payload is exactly the one sent before.
 */
export function withOrderLinesContents<T extends MetaOrderCustomData>(
  customData: T,
  order: Record<string, unknown>,
  orderCurrency: string,
): T {
  const row: OrderLinesRow = {
    product_id: (order.product_id as string | null) ?? null,
    quantity: order.quantity as number | null,
    unit_price: order.unit_price as number | null,
    total_price: order.total_price as number | null,
    upsell_items: order.upsell_items,
  };
  const lines = orderLines(row);
  if (!lines.slice(1).some((l) => l.productId)) return customData;

  // Same id mapping as the main product (products.id); main line first.
  const main = customData.contents[0];
  const priceOf = (unit: number) => toMetaPixelPurchaseMoney(unit, orderCurrency).value;
  const byId = new Map<string, MetaOrderContentItem>();
  lines.forEach((l, n) => {
    const id = n === 0 ? main?.id : l.productId?.trim();
    if (!id) return;
    const quantity = n === 0 && main ? main.quantity : Math.max(1, Math.floor(l.quantity));
    const prev = byId.get(id);
    // A product is never on two lines; merge defensively all the same.
    if (prev) prev.quantity += quantity;
    else byId.set(id, { id, quantity, item_price: priceOf(l.unitPrice) });
  });
  const contents = [...byId.values()];

  return {
    ...customData,
    content_ids: contents.map((c) => c.id),
    contents,
    num_items: linesPieces(lines),
  };
}
