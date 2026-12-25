import { NextResponse } from "next/server";
import { isServiceCaller } from "@/lib/auth/service-bearer";
import { dispatchMetaEvent } from "@/lib/meta/dispatch";
import { createServiceClient, normalizeEnv } from "@/lib/supabase/service";

/** CRON_SECRET (like meta-stuck-events) or the service-role key (the minute tick has it for sure). */
async function authorizeCron(request: Request): Promise<boolean> {
  const auth = request.headers.get("authorization")?.trim() ?? "";
  const secret = process.env.CRON_SECRET?.trim();
  if (secret && auth === `Bearer ${secret}`) return true;
  return isServiceCaller(
    auth,
    normalizeEnv(process.env.SUPABASE_SERVICE_ROLE_KEY),
    normalizeEnv(process.env.NEXT_PUBLIC_SUPABASE_URL),
  );
}

/** Jobs started per run at most, and the time after which no new one starts. */
const MAX_JOBS_PER_RUN = 10;
const TIME_BUDGET_MS = 7_000;
const LEASE_SECONDS = 120;

type JobRow = { id: number; payload: { order_id?: unknown } | null };

/**
 * POST /api/cron/meta-purchase — sends the Meta Purchase of delivered orders.
 *
 * The only automatic Purchase path (migration 139): when an order becomes
 * shipped, trg_orders_zz_meta_purchase_on_delivery queues one 'meta_purchase'
 * job; this route claims them one at a time (jobs_claim), sends with
 * dispatchMetaEvent(…, "purchase") — which checks the order is still shipped,
 * not already sent, and uses the delivery time as event_time — and then:
 *   sent or a final skip (already sent, returned, deleted, too old…) → jobs_complete
 *   a Meta or network failure, or an exception                       → jobs_fail (retried with backoff, dead after 10)
 * Called every minute by netlify/functions/wa-automation-tick-scheduled.mjs.
 * Secured with CRON_SECRET, like /api/cron/meta-stuck-events, or the
 * service-role key (what the tick sends).
 */
export async function POST(request: Request) {
  if (!(await authorizeCron(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const started = Date.now();
  const supabase = createServiceClient();
  const outcome = { claimed: 0, sent: 0, skipped: 0, failed: 0 };

  try {
    while (outcome.claimed < MAX_JOBS_PER_RUN && Date.now() - started < TIME_BUDGET_MS) {
      const { data, error } = await supabase.rpc("jobs_claim", {
        p_kind: "meta_purchase",
        p_limit: 1,
        p_lease_seconds: LEASE_SECONDS,
      });
      if (error) throw new Error(`jobs_claim: ${error.message}`);
      const job = ((data ?? []) as JobRow[])[0];
      if (!job) break;
      outcome.claimed += 1;

      const orderId = typeof job.payload?.order_id === "string" ? job.payload.order_id : null;
      if (!orderId) {
        await supabase.rpc("jobs_complete", { p_id: job.id });
        outcome.skipped += 1;
        continue;
      }

      try {
        const result = await dispatchMetaEvent(supabase, orderId, "purchase");
        if (result.sent || ("skipped" in result && result.skipped)) {
          await supabase.rpc("jobs_complete", { p_id: job.id });
          outcome[result.sent ? "sent" : "skipped"] += 1;
        } else {
          await supabase.rpc("jobs_fail", {
            p_id: job.id,
            p_error: "reason" in result ? result.reason : "capi_failed",
          });
          outcome.failed += 1;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("[cron/meta-purchase] dispatch threw", { orderId, error: message });
        await supabase.rpc("jobs_fail", { p_id: job.id, p_error: message });
        outcome.failed += 1;
      }
    }
    return NextResponse.json({ ok: true, ...outcome });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[cron/meta-purchase]", message);
    return NextResponse.json({ ok: false, error: message, ...outcome }, { status: 500 });
  }
}
