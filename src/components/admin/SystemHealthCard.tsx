import { createServiceClient } from "@/lib/supabase/service";

/**
 * Owner-only health card on the admin home (migration 133). Shows nothing while
 * everything runs; otherwise one line per problem: a scheduled job that stopped
 * or keeps failing, WhatsApp events waiting unprocessed, bot replies that failed.
 */
type Job = {
  job: string;
  late: boolean;
  failing: boolean;
  last_ok_at: string | null;
  last_error: string | null;
};
type Health = {
  jobs: Job[];
  unprocessed_events: number;
  failed_bot_runs_1h: number;
  dead_jobs_24h?: number;
  waiting_jobs?: number;
  treasury_issues?: { unbalanced_transfers: number; broken_reversals: number; journal_imbalance: number };
  status_violations_24h?: number;
  tracking_started: boolean;
};

const JOB_NAMES: Record<string, string> = {
  "wa-automation-tick": "أتمتة الطلبات والمندوبين (كل دقيقة)",
  "wa-campaign-tick": "حملات واتساب (كل دقيقة)",
  "wa-bot-followups": "متابعات البوت (كل 10 دقائق)",
  "meta-stuck-events": "أحداث Meta العالقة (كل 30 دقيقة)",
  "wa-webhook-cleanup": "تنظيف أحداث واتساب (كل ليلة)",
};

function since(iso: string | null): string {
  if (!iso) return "لم يعمل بعد";
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (minutes < 60) return `آخر نجاح قبل ${minutes} دقيقة`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `آخر نجاح قبل ${hours} ساعة` : `آخر نجاح قبل ${Math.round(hours / 24)} يوم`;
}

export async function SystemHealthCard() {
  let health: Health | null = null;
  try {
    const { data } = await createServiceClient().rpc("system_health");
    health = (data as Health | null) ?? null;
  } catch {
    return null;
  }
  if (!health) return null;

  const problems: string[] = [];
  // Before the first heartbeat (just after the deploy) a late job only means "not tracked yet".
  if (health.tracking_started) {
    for (const j of health.jobs) {
      if (j.failing) problems.push(`${JOB_NAMES[j.job] ?? j.job}: يفشل الآن${j.last_error ? ` (${j.last_error.slice(0, 80)})` : ""}`);
      else if (j.late) problems.push(`${JOB_NAMES[j.job] ?? j.job}: متوقف، ${since(j.last_ok_at)}`);
    }
  }
  if (health.unprocessed_events > 0) problems.push(`${health.unprocessed_events} حدث واتساب لم يعالج منذ أكثر من 10 دقائق`);
  if (health.failed_bot_runs_1h >= 3) problems.push(`${health.failed_bot_runs_1h} رد للبوت فشل في آخر ساعة`);
  if ((health.dead_jobs_24h ?? 0) > 0) problems.push(`${health.dead_jobs_24h} مهمة خلفية فشلت نهائيا في آخر 24 ساعة (رسائل لم تصل للبوت)`);
  if ((health.waiting_jobs ?? 0) > 0) problems.push(`${health.waiting_jobs} مهمة خلفية تنتظر منذ أكثر من 10 دقائق`);
  const t = health.treasury_issues;
  if (t && (t.unbalanced_transfers > 0 || t.broken_reversals > 0 || Number(t.journal_imbalance) !== 0)) {
    problems.push(`الخزينة: ${t.unbalanced_transfers} تحويل غير متوازن، ${t.broken_reversals} عكس لا يلغي أصله`);
  }
  if ((health.status_violations_24h ?? 0) > 0) problems.push(`${health.status_violations_24h} تغيير حالة طلب خارج القواعد في آخر 24 ساعة`);
  if (problems.length === 0) return null;

  return (
    <div className="admin-alert-error mb-4" role="alert">
      <p className="font-semibold">صحة النظام: {problems.length === 1 ? "مشكلة تحتاج انتباهك" : `${problems.length} مشاكل تحتاج انتباهك`}</p>
      <ul className="mt-1.5 list-disc space-y-0.5 ps-5 text-[14px]">
        {problems.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
    </div>
  );
}
