import { NextResponse } from "next/server";
import { isServiceCaller } from "@/lib/auth/service-bearer";
import { syncAdSpendForDay } from "@/lib/analytics/ad-spend-sync";
import { createServiceClient, normalizeEnv } from "@/lib/supabase/service";

/**
 * POST /api/cron/ad-spend-sync { day: "YYYY-MM-DD" } — refreshes that day's ad
 * spend from Meta (products + ad_account_spend_daily), the same sync the
 * analytics page runs. Called by wa-bot's report tick right before the owner's
 * daily report. Auth: the service-role key as a Bearer token (ours, or the
 * Edge runtime's own — see isServiceCaller).
 */
export const dynamic = "force-dynamic";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export async function POST(request: Request) {
  const authorized = await isServiceCaller(
    request.headers.get("authorization"),
    normalizeEnv(process.env.SUPABASE_SERVICE_ROLE_KEY),
    normalizeEnv(process.env.NEXT_PUBLIC_SUPABASE_URL),
  );
  if (!authorized) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let day = "";
  try {
    const body = (await request.json()) as { day?: unknown };
    day = typeof body?.day === "string" ? body.day : "";
  } catch {
    // handled below
  }
  if (!DAY.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
    return NextResponse.json({ ok: false, error: "day (YYYY-MM-DD) required" }, { status: 400 });
  }

  try {
    const r = await syncAdSpendForDay(createServiceClient(), day);
    if (!r.ok) {
      console.error("[cron/ad-spend-sync]", day, r.error);
      return NextResponse.json({ ok: false, day, error: r.error }, { status: 502 });
    }
    return NextResponse.json({ ...r, day });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[cron/ad-spend-sync]", day, message);
    return NextResponse.json({ ok: false, day, error: message }, { status: 500 });
  }
}
