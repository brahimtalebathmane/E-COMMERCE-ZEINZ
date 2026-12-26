/** 141: Meta's messaging tier and the real daily cap (shared by the page and the server). */
export type CapSettings = { dailyCap: number; reservePct: number; numberMessagingLimit: string | null };

/** TIER_250 → 250, TIER_1K → 1000; null = unknown or unlimited. */
export function tierLimit(limit: string | null | undefined): number | null {
  const m = /^TIER_(\d+)(K)?$/i.exec((limit ?? "").trim());
  if (!m) return null;
  return Number(m[1]) * (m[2] ? 1000 : 1);
}

/** The owner's cap, never above Meta's tier minus the reserve kept for order / invoice messages. */
export function effectiveDailyCap(s: CapSettings): number {
  const tier = tierLimit(s.numberMessagingLimit);
  if (!tier) return s.dailyCap;
  return Math.max(0, Math.min(s.dailyCap, tier - Math.ceil((tier * s.reservePct) / 100)));
}
