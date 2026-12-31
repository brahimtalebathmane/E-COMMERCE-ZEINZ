/**
 * Statistics for the ads engine: a seeded PRNG, Gamma / Beta sampling,
 * Empirical Bayes Beta priors, exponential evidence discounting. Pure, no I/O.
 */

/** 32-bit FNV-1a of a string — the seed of a draw (run date + entity). */
export function hashSeed(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32: fast seeded uniform PRNG in [0, 1). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function normal(u: () => number): number {
  let x = 0;
  while (x === 0) x = u();
  return Math.sqrt(-2 * Math.log(x)) * Math.cos(2 * Math.PI * u());
}

/** Gamma(shape, scale=1) — Marsaglia & Tsang (shape < 1 boosted). */
export function gamma(u: () => number, shape: number): number {
  if (!(shape > 0)) return 0;
  if (shape < 1) {
    const g = gamma(u, shape + 1);
    let v = 0;
    while (v === 0) v = u();
    return g * Math.pow(v, 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do {
      x = normal(u);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const w = u();
    if (w < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(w) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

export function beta(u: () => number, a: number, b: number): number {
  const x = gamma(u, Math.max(a, 1e-6));
  const y = gamma(u, Math.max(b, 1e-6));
  return x + y > 0 ? x / (x + y) : 0;
}

export function mean(xs: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < xs.length; i++) s += xs[i];
  return xs.length ? s / xs.length : 0;
}

export function quantile(sorted: ArrayLike<number>, q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function percentile(values: number[], q: number): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return v.length ? quantile(v, q) : null;
}

/** Weight of evidence that is `ageDays` old with the given half-life. */
export function decay(ageDays: number, halfLifeDays: number): number {
  return Math.pow(0.5, Math.max(0, ageDays) / halfLifeDays);
}

export type BetaPrior = { a: number; b: number; mean: number; strength: number };

/**
 * Empirical Bayes Beta prior from groups' (successes, trials), method of
 * moments on the groups' rates weighted by trials; strength (a + b) capped.
 * Falls back to the pooled rate with strength 2 when groups are too few.
 */
export function fitBetaPrior(groups: { s: number; n: number }[], cap: number): BetaPrior {
  const g = groups.filter((x) => x.n > 0);
  const S = g.reduce((t, x) => t + x.s, 0);
  const N = g.reduce((t, x) => t + x.n, 0);
  const pooled = N > 0 ? Math.min(Math.max(S / N, 0.001), 0.999) : 0.5;
  if (g.length < 3) return { a: pooled * 2, b: (1 - pooled) * 2, mean: pooled, strength: 2 };
  const m = pooled;
  let v = 0;
  for (const x of g) v += x.n * (x.s / x.n - m) ** 2;
  v /= N;
  const avgN = N / g.length;
  const between = Math.max(v - (m * (1 - m)) / avgN, 1e-6);
  let strength = (m * (1 - m)) / between - 1;
  if (!Number.isFinite(strength) || strength <= 0) strength = cap;
  strength = Math.min(Math.max(strength, 2), cap);
  return { a: m * strength, b: (1 - m) * strength, mean: m, strength };
}

/** Prior centered on `mean` with strength capped (the hierarchy: product prior from account, ad prior from product). */
export function centeredPrior(meanRate: number, strength: number, cap: number): BetaPrior {
  const m = Math.min(Math.max(meanRate, 0.001), 0.999);
  const s = Math.min(Math.max(strength, 2), cap);
  return { a: m * s, b: (1 - m) * s, mean: m, strength: s };
}

/** P(X < Y) for X ~ Beta(a1,b1) scaled by k, Y fixed — by draws. */
export function probBelow(u: () => number, a: number, b: number, threshold: number, draws = 4000): number {
  let below = 0;
  for (let i = 0; i < draws; i++) if (beta(u, a, b) < threshold) below++;
  return below / draws;
}
