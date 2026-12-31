import { NextResponse } from "next/server";
import { isServiceCaller } from "@/lib/auth/service-bearer";
import { createServiceClient, normalizeEnv } from "@/lib/supabase/service";
import { tick } from "@/lib/ads-engine/runner";

/**
 * POST /api/cron/ads-engine — the Meta Ads analysis engine's tick (brief
 * 2026-12-31). Called every 2 minutes by netlify/functions/ads-engine-tick-scheduled.mjs.
 * Starts the daily cycle and the digest at their hours (account time) and
 * processes queued 'ads_engine' jobs for about 20 s. Optional body
 * { force: "cycle" | "backfill" | "digest" } starts that now.
 * Auth: CRON_SECRET or the service-role key. The engine only reads Meta.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function authorize(request: Request): Promise<boolean> {
  const auth = request.headers.get("authorization")?.trim() ?? "";
  const secret = process.env.CRON_SECRET?.trim();
  if (secret && auth === `Bearer ${secret}`) return true;
  return isServiceCaller(auth, normalizeEnv(process.env.SUPABASE_SERVICE_ROLE_KEY), normalizeEnv(process.env.NEXT_PUBLIC_SUPABASE_URL));
}

export async function POST(request: Request) {
  if (!(await authorize(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  let force: "cycle" | "backfill" | "digest" | null = null;
  try {
    const body = (await request.json()) as { force?: unknown };
    if (body?.force === "cycle" || body?.force === "backfill" || body?.force === "digest") force = body.force;
  } catch {
    // no body
  }
  try {
    const result = await tick(createServiceClient(), { budgetMs: 20_000, force });
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[cron/ads-engine]", message);
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
