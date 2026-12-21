import { AdminBadge } from "@/components/admin/ui";
import {
  CANCEL_SOURCE_TITLE,
  cancelRateView,
  cancelReasonAr,
  type AgentCancelStats,
  type CancelSource,
} from "@/lib/automation/cancel-rate";

const SOURCES: CancelSource[] = ["agent", "customer", "admin"];

/** 123: cancellation rate of one agent, with a tap-to-open breakdown. */
export function AgentCancelRate({ stats }: { stats: AgentCancelStats | null }) {
  const view = cancelRateView(stats);
  if (view.kind === "empty" || !stats) {
    return <p className="mt-3 rounded-xl bg-[var(--fill)] px-3 py-2 text-sm text-[var(--muted)]">معدل الإلغاء: لا توجد بيانات</p>;
  }
  const bySource: Record<CancelSource, number> = {
    agent: stats.cancelled_by_agent,
    customer: stats.cancelled_by_customer,
    admin: stats.cancelled_by_admin,
  };
  return (
    <details className="mt-3 rounded-xl bg-[var(--fill)] px-3 py-2 text-sm">
      <summary className="cursor-pointer list-none">
        <div className="flex flex-wrap items-center gap-2">
          <AdminBadge hue={view.hue}>
            معدل الإلغاء <span dir="ltr">{view.rate}%</span> ({view.bad} من {view.finished})
          </AdminBadge>
          {view.few ? <span className="text-xs text-[var(--muted)]">عدد قليل</span> : null}
          <span className="text-xs text-[var(--muted)]">▾ التفاصيل</span>
        </div>
        <p className="mt-1 text-xs text-[var(--muted)]">
          {stats.cancelled} ملغاة + {stats.returned} مرتجعة · {stats.delivered} مسلَّمة
        </p>
      </summary>
      <div className="mt-3 space-y-2 border-t border-[var(--accent-muted)] pt-2">
        <p>
          <span className="font-semibold">المرتجعة:</span> {stats.returned}
        </p>
        <div>
          <p className="font-semibold">الملغاة: {stats.cancelled}</p>
          <ul className="mt-1 space-y-1">
            {SOURCES.map((src) => {
              const reasons = stats.reasons.filter((r) => r.source === src);
              return (
                <li key={src}>
                  <span>
                    {CANCEL_SOURCE_TITLE[src]}: {bySource[src]}
                  </span>
                  {reasons.length ? (
                    <span className="block text-xs text-[var(--muted)]">
                      {reasons.map((r) => `${cancelReasonAr(r.reason)} (${r.count})`).join("، ")}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </details>
  );
}
