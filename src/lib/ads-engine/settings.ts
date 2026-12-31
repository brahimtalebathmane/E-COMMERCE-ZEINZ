import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

export type EngineSwitches = {
  sync: boolean;
  analysis: boolean;
  holdout: boolean;
  digest: boolean;
  phrasing: boolean;
  objections: boolean;
};

export type EngineThresholds = {
  verdict_loss_mru: number;
  verdict_loss_share: number;
  freeze_days: number;
  budget_change_significant: number;
  stop_loss_cpa_multiple: number;
  fair_test_concepts: number;
  fair_test_impressions: number;
  fair_test_cpa_multiple: number;
  stop_prob: number;
  scale_prob: number;
  scale_step: number;
  fatigue_prob: number;
  fatigue_ratio: number;
  prior_cap_product: number;
  prior_cap_fatigue: number;
  half_life_fatigue: number;
  half_life_product: number;
  draws: number;
  holdout_share: number;
  cpm_multiple: number;
  underdelivery_share: number;
  mapping_red_share: number;
  temporal_red_share: number;
  attribution_window_days: number;
};

export const DEFAULT_THRESHOLDS: EngineThresholds = {
  verdict_loss_mru: 40,
  verdict_loss_share: 0.1,
  freeze_days: 5,
  budget_change_significant: 0.2,
  stop_loss_cpa_multiple: 3,
  fair_test_concepts: 3,
  fair_test_impressions: 3000,
  fair_test_cpa_multiple: 2,
  stop_prob: 0.1,
  scale_prob: 0.9,
  scale_step: 0.2,
  fatigue_prob: 0.9,
  fatigue_ratio: 0.75,
  prior_cap_product: 100,
  prior_cap_fatigue: 20,
  half_life_fatigue: 7,
  half_life_product: 21,
  draws: 10000,
  holdout_share: 0.1,
  cpm_multiple: 1.5,
  underdelivery_share: 0.8,
  mapping_red_share: 0.05,
  temporal_red_share: 0.02,
  attribution_window_days: 7,
};

export type AccountInfo = { timezone_name: string; currency: string; name?: string | null; read_at?: string };

export type EngineConfig = {
  switches: EngineSwitches;
  schedule: { cycle_hour: number; digest_hour: number };
  thresholds: EngineThresholds;
  account: AccountInfo | null;
  priors: Record<string, unknown> | null;
  state: Record<string, unknown>;
};

const DEFAULT_SWITCHES: EngineSwitches = { sync: false, analysis: false, holdout: false, digest: false, phrasing: true, objections: true };

export async function loadEngineConfig(db: SupabaseClient): Promise<EngineConfig> {
  const { data, error } = await db.from("engine_settings").select("key, value");
  if (error) throw new Error(`engine_settings: ${error.message}`);
  const map = new Map((data ?? []).map((r) => [String(r.key), r.value as Record<string, unknown>]));
  return {
    switches: { ...DEFAULT_SWITCHES, ...((map.get("switches") as Partial<EngineSwitches>) ?? {}) },
    schedule: { cycle_hour: 5, digest_hour: 8, ...((map.get("schedule") as object) ?? {}) },
    thresholds: { ...DEFAULT_THRESHOLDS, ...((map.get("thresholds") as Partial<EngineThresholds>) ?? {}) },
    account: (map.get("account") as AccountInfo | undefined) ?? null,
    priors: (map.get("priors") as Record<string, unknown> | undefined) ?? null,
    state: (map.get("state") as Record<string, unknown> | undefined) ?? {},
  };
}

export async function saveSetting(db: SupabaseClient, key: string, value: unknown): Promise<void> {
  const { error } = await db.from("engine_settings").upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) throw new Error(`engine_settings ${key}: ${error.message}`);
}

/** Merges keys into the 'state' setting (last digest day, last cycle day, backfill progress…). */
export async function patchState(db: SupabaseClient, patch: Record<string, unknown>): Promise<void> {
  const { data } = await db.from("engine_settings").select("value").eq("key", "state").maybeSingle();
  const value = { ...((data?.value as Record<string, unknown>) ?? {}), ...patch };
  await saveSetting(db, "state", value);
}

/** The account timezone, Mauritania's when Meta has not been read yet. */
export function accountTz(cfg: EngineConfig): string {
  return cfg.account?.timezone_name || "Africa/Nouakchott";
}

/** Today's date (YYYY-MM-DD) and hour in a timezone. */
export function localNow(tz: string, now = new Date()): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
    .formatToParts(now)
    .reduce<Record<string, string>>((acc, p) => ((acc[p.type] = p.value), acc), {});
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}
