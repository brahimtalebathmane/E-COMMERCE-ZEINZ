/**
 * Netlify scheduled function — runs every minute.
 * Asks the `wa-send` Supabase Edge Function to send the next campaign batch
 * (up to 20 template messages, within the daily cap). Replaces the Railway
 * marketing worker's polling loop. Does nothing when no campaign is sending.
 */
import { heartbeat } from "../lib/heartbeat.mjs";

export default async function handler() {
  const base = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim().replace(/^['"]|['"]$/g, "").replace(/\/$/, "");
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim().replace(/^['"]|['"]$/g, "");

  if (!base || !key) {
    console.error("[wa-campaign-tick] Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: "missing_config" }) };
  }

  try {
    const res = await fetch(`${base}/functions/v1/wa-send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "campaign_tick" }),
      signal: AbortSignal.timeout(25_000),
    });
    const body = await res.text();
    await heartbeat("wa-campaign-tick", res.ok, res.status, res.ok ? null : body.slice(0, 300));
    if (!res.ok) console.error("[wa-campaign-tick]", res.status, body.slice(0, 300));
    return { statusCode: res.status, body };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await heartbeat("wa-campaign-tick", false, null, message);
    console.error("[wa-campaign-tick]", message);
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: message }) };
  }
}

export const schedule = "* * * * *";
