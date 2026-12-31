import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * USD → MRU for ad spend. The actual purchase rate (ad_fx_purchases: USD
 * bought for MRU) when rows exist — the weighted rate of purchases in the 60
 * days up to the day, else the last purchase before it — otherwise the fixed
 * rate in currency_rates (flagged fx_fixed).
 */
export type FxTable = { purchases: { day: string; usd: number; mru: number }[]; fixed: number | null };

export async function loadFx(db: SupabaseClient, currency = "USD"): Promise<FxTable> {
  const [p, r] = await Promise.all([
    db.from("ad_fx_purchases").select("purchased_on, usd_amount, mru_paid").order("purchased_on"),
    db.from("currency_rates").select("mru_per_unit").eq("code", currency).maybeSingle(),
  ]);
  return {
    purchases: (p.data ?? []).map((x) => ({ day: String(x.purchased_on), usd: Number(x.usd_amount), mru: Number(x.mru_paid) })),
    fixed: r.data?.mru_per_unit != null ? Number(r.data.mru_per_unit) : null,
  };
}

export function fxRate(fx: FxTable, day: string): { rate: number | null; fixed: boolean } {
  const t = Date.parse(`${day}T00:00:00Z`);
  const from = t - 60 * 86_400_000;
  let usd = 0;
  let mru = 0;
  let last: { usd: number; mru: number } | null = null;
  for (const p of fx.purchases) {
    const pt = Date.parse(`${p.day}T00:00:00Z`);
    if (pt > t) break;
    last = p;
    if (pt >= from) {
      usd += p.usd;
      mru += p.mru;
    }
  }
  if (usd > 0) return { rate: mru / usd, fixed: false };
  if (last) return { rate: last.mru / last.usd, fixed: false };
  return { rate: fx.fixed, fixed: true };
}
