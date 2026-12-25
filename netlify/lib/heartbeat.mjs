/**
 * Records one run of a scheduled function in public.system_heartbeats (133),
 * read by system_health() for the owner's health card on the admin home.
 * Never throws and never delays the job by more than 5 s.
 */
export async function heartbeat(job, ok, status, error) {
  const base = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim().replace(/^['"]|['"]$/g, "").replace(/\/$/, "");
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim().replace(/^['"]|['"]$/g, "");
  if (!base || !key) return;
  try {
    const res = await fetch(`${base}/rest/v1/rpc/system_heartbeat`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "application/json" },
      body: JSON.stringify({ p_job: job, p_ok: !!ok, p_status: status ?? null, p_error: error ? String(error).slice(0, 500) : null }),
      signal: AbortSignal.timeout(5_000),
    });
    await res.body?.cancel();
  } catch (e) {
    console.error(`[heartbeat] ${job}`, e instanceof Error ? e.message : String(e));
  }
}
