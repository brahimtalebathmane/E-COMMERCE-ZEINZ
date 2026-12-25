/**
 * Replays queued wa_bot_post jobs (134): WhatsApp messages whose hand-off from
 * ycloud-webhook to wa-bot failed even after its retries. Called by the minute
 * automation tick. A 2xx/202 from wa-bot completes the job; anything else sends
 * it back to the queue with a growing wait (dead after its attempts).
 */
export async function replayBotHandoffs(base, key, log = console.log) {
  const headers = { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "application/json" };
  const rpc = async (fn, args) => {
    const res = await fetch(`${base}/rest/v1/rpc/${fn}`, { method: "POST", headers, body: JSON.stringify(args), signal: AbortSignal.timeout(8_000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${fn}: ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
  let jobs;
  try {
    jobs = (await rpc("jobs_claim", { p_kind: "wa_bot_post", p_limit: 3, p_lease_seconds: 120 })) ?? [];
  } catch (e) {
    log("[jobs] claim failed", e instanceof Error ? e.message : String(e));
    return { claimed: 0, done: 0 };
  }
  let done = 0;
  for (const job of jobs) {
    try {
      const res = await fetch(`${base}/functions/v1/wa-bot`, { method: "POST", headers, body: JSON.stringify(job.payload), signal: AbortSignal.timeout(10_000) });
      await res.body?.cancel();
      if (res.ok) {
        await rpc("jobs_complete", { p_id: job.id });
        done++;
      } else {
        await rpc("jobs_fail", { p_id: job.id, p_error: `wa-bot ${res.status}` });
      }
    } catch (e) {
      await rpc("jobs_fail", { p_id: job.id, p_error: e instanceof Error ? e.message : String(e) }).catch(() => {});
    }
  }
  if (jobs.length) log("[jobs] wa_bot_post replayed", { claimed: jobs.length, done });
  return { claimed: jobs.length, done };
}
