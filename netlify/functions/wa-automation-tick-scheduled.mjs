/**
 * (Phase 3, 2026-12-25: calls wa-automation, a second deployment of the wa-bot code
 * used only for scheduled work, so ticks never share isolates with customer replies.)
 * Netlify scheduled function — runs every minute.
 * Asks the `wa-bot` Supabase Edge Function for the automation tick (track 1:
 * confirmation reminders and the call list, agent offers and timeouts,
 * postponed deliveries, the agents' midnight reset, the owner's daily report).
 * There is no pg_cron on the database. With every automation switch off the
 * tick only reads automation_settings and returns.
 */
import { heartbeat } from "../lib/heartbeat.mjs";
import { replayBotHandoffs } from "../lib/jobs.mjs";

export default async function handler() {
  const base = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim().replace(/^['"]|['"]$/g, "").replace(/\/$/, "");
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim().replace(/^['"]|['"]$/g, "");

  if (!base || !key) {
    console.error("[wa-automation-tick] Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: "missing_config" }) };
  }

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

export const schedule = "* * * * *";
