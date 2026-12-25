/**
 * (Phase 3, 2026-12-25: calls wa-automation, a second deployment of the wa-bot code
 * used only for scheduled work, so ticks never share isolates with customer replies.)
 * Netlify scheduled function — runs every minute.
 * Asks the `wa-bot` Supabase Edge Function for the automation tick (track 1:
 * confirmation reminders and the call list, agent offers and timeouts,
 * postponed deliveries, the agents' midnight reset, the owner's daily report).
 * There is no pg_cron on the database. With every automation switch off the
 * tick only reads automation_settings and returns.
 *
 * 139: the same minute also sends the Meta Purchase of delivered orders
 * (POST /api/cron/meta-purchase, jobs of kind meta_purchase). It runs in
 * parallel with the tick and on its own: a failure of either never stops the
 * other, and both stay inside the scheduled function's 30 s limit.
 */
import { heartbeat } from "../lib/heartbeat.mjs";
import { replayBotHandoffs } from "../lib/jobs.mjs";

async function automationTick(base, key) {
  try {
    const res = await fetch(`${base}/functions/v1/wa-automation`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "automation_tick" }),
      signal: AbortSignal.timeout(25_000),
    });
    const body = await res.text();
    await heartbeat("wa-automation-tick", res.ok, res.status, res.ok ? null : body.slice(0, 300));
    // 134: customer messages whose hand-off to wa-bot failed are answered now.
    await replayBotHandoffs(base, key);
    if (!res.ok) console.error("[wa-automation-tick]", res.status, body.slice(0, 300));
    return { statusCode: res.status, body };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await heartbeat("wa-automation-tick", false, null, message);
    console.error("[wa-automation-tick]", message);
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: message }) };
  }
}

/**
 * 139: Purchase on delivery. Never throws. Authenticates with the service-role
 * key (always present here: the tick itself needs it); the site URL falls back
 * to the production domain, because URL is not always set at run time.
 */
async function metaPurchase(key) {
  const siteUrl = (process.env.URL || process.env.NEXT_PUBLIC_SITE_URL || "https://zeinee.com")
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .replace(/\/$/, "");
  if (!key) {
    console.error("[meta-purchase] Missing SUPABASE_SERVICE_ROLE_KEY");
    await heartbeat("meta-purchase", false, null, "missing_config");
    return;
  }
  try {
    const res = await fetch(`${siteUrl}/api/cron/meta-purchase`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(20_000),
    });
    const body = await res.text();
    await heartbeat("meta-purchase", res.ok, res.status, res.ok ? null : body.slice(0, 300));
    if (!res.ok) console.error("[meta-purchase]", res.status, body.slice(0, 300));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await heartbeat("meta-purchase", false, null, message);
    console.error("[meta-purchase]", message);
  }
}

export default async function handler() {
  const base = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim().replace(/^['"]|['"]$/g, "").replace(/\/$/, "");
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim().replace(/^['"]|['"]$/g, "");

  const purchase = metaPurchase(key);
  if (!base || !key) {
    console.error("[wa-automation-tick] Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
    await purchase;
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: "missing_config" }) };
  }

  const [tick] = await Promise.all([automationTick(base, key), purchase]);
  return tick;
}

export const schedule = "* * * * *";
