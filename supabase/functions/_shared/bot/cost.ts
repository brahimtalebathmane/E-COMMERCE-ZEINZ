/**
 * Estimated cost of one bot run from the API's usage counts (USD per million
 * tokens, Anthropic first-party prices, 2026-11). Cache reads are billed at a
 * tenth of the input price on Haiku, cache writes (5-minute TTL) at 1.25×.
 */
export type UsageCounts = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
};

type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };

const HAIKU: Rates = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 };
/** Haiku 5.5 prompts over 100K tokens. */
const HAIKU_LONG: Rates = { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 };
const HAIKU_LONG_THRESHOLD = 100_000;
const SONNET: Rates = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };

export function emptyUsage(): UsageCounts {
  return { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
}

export function readUsage(u: Partial<Record<keyof UsageCounts, number | null>> | null | undefined): UsageCounts {
  return {
    input_tokens: u?.input_tokens ?? 0,
    output_tokens: u?.output_tokens ?? 0,
    cache_read_input_tokens: u?.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: u?.cache_creation_input_tokens ?? 0,
  };
}

/** Cost of ONE model call (the long-prompt price is decided per request). */
export function callCostUsd(model: string, u: UsageCounts): number {
  let rates: Rates;
  if (model.startsWith("claude-sonnet")) rates = SONNET;
  else {
    const prompt = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens;
    rates = prompt > HAIKU_LONG_THRESHOLD ? HAIKU_LONG : HAIKU;
  }
  const usd =
    (u.input_tokens * rates.input +
      u.output_tokens * rates.output +
      u.cache_read_input_tokens * rates.cacheRead +
      u.cache_creation_input_tokens * rates.cacheWrite) /
    1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}

export function addUsage(total: UsageCounts, u: UsageCounts): UsageCounts {
  return {
    input_tokens: total.input_tokens + u.input_tokens,
    output_tokens: total.output_tokens + u.output_tokens,
    cache_read_input_tokens: total.cache_read_input_tokens + u.cache_read_input_tokens,
    cache_creation_input_tokens: total.cache_creation_input_tokens + u.cache_creation_input_tokens,
  };
}
