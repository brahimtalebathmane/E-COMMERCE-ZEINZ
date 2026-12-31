import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { EngineOutput } from "./engine";
import { addDays } from "./settings";

/** Outcomes of recommendations at 3, 7 and 14 days: the entity's realized money after vs before, and the Brier term at 14 days. */
type MeasureFn = EngineOutput["measure"];

export async function evaluateOutcomesPublic(db: SupabaseClient, measure: MeasureFn, asOf: string, since: string, runKind: "live" | "backtest"): Promise<number> {
  const { data } = await db
    .from("engine_recommendations")
    .select("id, rec_date, scope, ad_id, adset_id, product_id, forecast_prob, outcome_3d, outcome_7d, outcome_14d, rule")
    .eq("run_kind", runKind)
    .is("outcome_14d", null)
    .gte("rec_date", addDays(since, 14))
    .lte("rec_date", addDays(asOf, -3))
    .limit(3000);
  let n = 0;
  for (const r of data ?? []) {
    const entityType = String(r.scope);
    const entityId = entityType === "ad" ? r.ad_id : entityType === "adset" ? r.adset_id : entityType === "product" ? r.product_id : "account";
    if (!entityId) continue;
    const patch: Record<string, unknown> = {};
    for (const days of [3, 7, 14] as const) {
      const col = `outcome_${days}d` as const;
      if (r[col] != null || addDays(String(r.rec_date), days) > asOf) continue;
      const before = measure(entityType, String(entityId), addDays(String(r.rec_date), -days + 1), String(r.rec_date));
      const after = measure(entityType, String(entityId), addDays(String(r.rec_date), 1), addDays(String(r.rec_date), days));
      const value: Record<string, unknown> = { before, after, delta_profit_per_day: Math.round((after.profit - before.profit) / days) };
      if (days === 14 && r.forecast_prob != null) {
        const event = after.profit > 0 ? 1 : 0;
        value.event_profitable = event;
        value.brier = Math.round((Number(r.forecast_prob) - event) ** 2 * 10000) / 10000;
        patch.outcome_hit = (Number(r.forecast_prob) >= 0.5 ? 1 : 0) === event;
      }
      patch[col] = value;
    }
    if (Object.keys(patch).length) {
      await db.from("engine_recommendations").update(patch).eq("id", r.id);
      n++;
    }
  }
  return n;
}
