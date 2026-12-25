/**
 * Netlify scheduled function — runs once a night (03:30 Nouakchott / UTC).
 * Deletes processed wa_webhook_events older than 14 days, in batches of 2000,
 * through public.wa_webhook_events_cleanup() (migration 125). Unprocessed
 * events are never deleted. There is no pg_cron on the database.
 */
import { heartbeat } from "../lib/heartbeat.mjs";

export default async function handler() {
  const base = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim().replace(/^['"]|['"]$/g, "").replace(/\/$/, "");
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim().replace(/^['"]|['"]$/g, "");

  if (!base || !key) {
    console.error("[wa-webhook-cleanup] Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: "missing_config" }) };
  }

  try {
    const res = await fetch(`${base}/rest/v1/rpc/wa_webhook_events_cleanup`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "application/json" },
      body: JSON.stringify({ p_batch: 2000, p_max_batches: 25 }),
      signal: AbortSignal.timeout(25_000),
    });
    const body = await res.text();
    await heartbeat("wa-webhook-cleanup", res.ok, res.status, res.ok ? null : body.slice(0, 300));
    if (!res.ok) console.error("[wa-webhook-cleanup]", res.status, body.slice(0, 300));
    else console.log("[wa-webhook-cleanup] deleted", body);
    return { statusCode: res.status, body };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await heartbeat("wa-webhook-cleanup", false, null, message);
    console.error("[wa-webhook-cleanup]", message);
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: message }) };
  }
}

export const schedule = "30 3 * * *";
