/**
 * (Phase 3, 2026-12-25: calls wa-automation, a second deployment of the wa-bot code
 * used only for scheduled work, so ticks never share isolates with customer replies.)
 * Netlify scheduled function — runs every 10 minutes.
 * Asks the `wa-bot` Supabase Edge Function to send the due automatic
 * follow-ups (v6 phase 3; there is no pg_cron on the database). Does nothing
 * while bot_settings.followups_enabled is false, at night (22:00–07:59
 * Nouakchott), or when no chat is due.
 */
import { heartbeat } from "../lib/heartbeat.mjs";

export default async function handler() {
  const base = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim().replace(/^['"]|['"]$/g, "").replace(/\/$/, "");
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim().replace(/^['"]|['"]$/g, "");

  if (!base || !key) {
    console.error("[wa-bot-followups] Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: "missing_config" }) };
  }

  try {
    const res = await fetch(`${base}/functions/v1/wa-automation`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "followups_tick" }),
      signal: AbortSignal.timeout(25_000),
    });
    const body = await res.text();
    await heartbeat("wa-bot-followups", res.ok, res.status, res.ok ? null : body.slice(0, 300));
    if (!res.ok) console.error("[wa-bot-followups]", res.status, body.slice(0, 300));
    return { statusCode: res.status, body };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await heartbeat("wa-bot-followups", false, null, message);
    console.error("[wa-bot-followups]", message);
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: message }) };
  }
}

export const schedule = "*/10 * * * *";
