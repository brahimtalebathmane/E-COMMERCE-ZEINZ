/**
 * Netlify scheduled function — every 2 minutes.
 * Ads analysis engine (brief 2026-12-31): calls POST /api/cron/ads-engine,
 * which starts the daily cycle / digest at their hours and works through the
 * queued 'ads_engine' jobs (Meta sync in small pages, then the analysis).
 * The engine only reads Meta (GET); it never changes an ad or a budget.
 * Its daily heartbeat ('ads-engine') is written by the analysis itself.
 */
export default async function handler() {
  const siteUrl = (process.env.URL || process.env.NEXT_PUBLIC_SITE_URL || "https://zeinee.com")
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .replace(/\/$/, "");
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim().replace(/^['"]|['"]$/g, "");
  if (!key) {
    console.error("[ads-engine-tick] Missing SUPABASE_SERVICE_ROLE_KEY");
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: "missing_config" }) };
  }
  try {
    const res = await fetch(`${siteUrl}/api/cron/ads-engine`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(27_000),
    });
    const body = await res.text();
    if (!res.ok) console.error("[ads-engine-tick]", res.status, body.slice(0, 300));
    return { statusCode: res.status, body: body.slice(0, 2000) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[ads-engine-tick]", message);
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: message }) };
  }
}

export const schedule = "*/2 * * * *";
