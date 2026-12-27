import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

/** Days of orders that count as a product's movement (148). */
export const MOVEMENT_DAYS = 30;

/**
 * 148: pieces ordered per product in the last MOVEMENT_DAYS days, on every
 * line of an order (main product + extra lines), cancelled and deleted orders
 * left out. A product absent from the map has no movement (0). On a read
 * error the map is empty, so lists fall back to the name order.
 */
export async function loadProductMovement(service: SupabaseClient, countryId: string): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  const { data, error } = await service.rpc("product_movement", { p_country: countryId, p_days: MOVEMENT_DAYS });
  if (error) return map;
  for (const r of (data ?? []) as Array<{ product_id: string | null; units: number | string | null }>) {
    if (r.product_id) map.set(String(r.product_id), Number(r.units) || 0);
  }
  return map;
}

/** Most movement first, then by Arabic name. */
export function compareByMovement(
  a: { id: string; name: string },
  b: { id: string; name: string },
  movement: Map<string, number>,
): number {
  return (movement.get(b.id) ?? 0) - (movement.get(a.id) ?? 0) || a.name.localeCompare(b.name, "ar");
}
