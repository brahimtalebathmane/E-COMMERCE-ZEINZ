import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Quantity offers (table product_quantity_prices: product_id, quantity,
 * total_price). When a row exists for the product and the quantity, its
 * total_price is the order total instead of unit price × quantity.
 * Key: `${productId}:${quantity}`. A read failure = no offers (the order is
 * never blocked, it falls back to unit price × quantity).
 */
export async function quantityTotals(
  supabase: SupabaseClient,
  lines: Array<{ productId: string; quantity: number }>,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const ids = [...new Set(lines.map((l) => l.productId))];
  if (!ids.length) return out;
  try {
    const { data, error } = await supabase
      .from("product_quantity_prices")
      .select("product_id, quantity, total_price")
      .in("product_id", ids);
    if (error) throw new Error(error.message);
    for (const r of data ?? []) {
      const total = Number(r.total_price);
      if (Number.isFinite(total) && total > 0) out.set(`${r.product_id}:${Number(r.quantity)}`, total);
    }
  } catch (error) {
    console.warn("[orders] quantity prices skipped", { error: error instanceof Error ? error.message : String(error) });
  }
  return out;
}

/** The order total for one line: the quantity offer if any, else unit price × quantity. */
export function lineTotal(totals: Map<string, number>, productId: string, quantity: number, unitPrice: number): number {
  const offer = totals.get(`${productId}:${quantity}`);
  if (offer !== undefined) return Math.round(offer * 100) / 100;
  return Math.round(unitPrice * quantity * 100) / 100;
}
