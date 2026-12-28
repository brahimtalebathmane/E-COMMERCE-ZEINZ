import "server-only";
import { unstable_cache } from "next/cache";
import { createServiceClient } from "@/lib/supabase/service";

/**
 * Today's automation_daily_report_v2 (105), cached for 5 minutes and shared by
 * every staff member (same key as before: the report page and the home page
 * read the same copy). An error is not cached. Past days are read fresh by the
 * report page.
 */
export const todayReportCached = unstable_cache(
  async (day: string) => {
    const { data, error } = await createServiceClient().rpc("automation_daily_report_v2", { p_day: day });
    if (error) throw new Error(error.message);
    return data as unknown;
  },
  ["automation_daily_report_v2"],
  { revalidate: 300 },
);

/** Strategy 2026-12-28: the report's own open-problems total, for the home page. Null on any error. */
export async function loadOpenTasksCount(): Promise<number | null> {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const data = (await todayReportCached(today)) as { problems?: { total?: unknown } } | null;
    const total = Number(data?.problems?.total);
    return Number.isFinite(total) ? total : null;
  } catch {
    return null;
  }
}
