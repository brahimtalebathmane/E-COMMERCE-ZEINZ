"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, useTransition } from "react";
import { TASK_KIND_LABEL, type TeamTask } from "@/lib/tasks/team-tasks";
import { ChevronIcon, InboxIcon, OrdersIcon } from "@/components/admin/AdminIcons";

type Filter = "all" | "chat" | "order";

/** «5 د» / «3 س 10 د» / «2 ي». */
function waited(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 60) return `${min} د`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h} س ${min % 60} د` : `${h} س`;
  return `${Math.floor(h / 24)} ي`;
}

const REFRESH_MS = 60_000;

export function TasksView({ tasks, readAt }: { tasks: TeamTask[]; readAt: string }) {
  const router = useRouter();
  const [now, setNow] = useState(() => Date.now());
  const [filter, setFilter] = useState<Filter>("all");
  const [refreshing, startRefresh] = useTransition();

  // The wait counters move every 30 s; the list itself is read again every
  // minute while the page is on screen (and right away when it comes back).
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 30_000);
    const refresh = window.setInterval(() => {
      if (document.visibilityState === "visible") startRefresh(() => router.refresh());
    }, REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      setNow(Date.now());
      if (Date.now() - Date.parse(readAt) > REFRESH_MS) startRefresh(() => router.refresh());
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(tick);
      window.clearInterval(refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [router, readAt]);

  const counts = useMemo(
    () => ({ all: tasks.length, chat: tasks.filter((t) => t.group === "chat").length, order: tasks.filter((t) => t.group === "order").length }),
    [tasks],
  );
  const visible = filter === "all" ? tasks : tasks.filter((t) => t.group === filter);
  const late = tasks.filter((t) => t.since && now - Date.parse(t.since) > t.lateAfterMin * 60_000).length;

  const chips: Array<[Filter, string]> = [
    ["all", "الكل"],
    ["chat", "المحادثات"],
    ["order", "الطلبات"],
  ];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {chips.map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setFilter(key)}
            aria-pressed={filter === key}
            className={`min-h-[40px] touch-manipulation rounded-full px-4 text-[14px] font-semibold ${
              filter === key ? "bg-brand text-white" : "bg-fill text-ink"
            }`}
          >
            {label} <span className="tabular-nums" dir="ltr">{counts[key]}</span>
          </button>
        ))}
        <button
          type="button"
          onClick={() => startRefresh(() => router.refresh())}
          disabled={refreshing}
          className="ms-auto min-h-[40px] touch-manipulation rounded-full px-3 text-[13px] font-semibold text-brand disabled:opacity-60"
        >
          {refreshing ? "جارٍ التحديث…" : "تحديث"}
        </button>
      </div>

      <p className="text-[13px] text-muted">
        {tasks.length === 0
          ? "لا شيء ينتظر الفريق الآن."
          : late > 0
            ? `${late} من ${tasks.length} تجاوزت الوقت المحدد. الأقدم أولًا.`
            : "الأقدم أولًا، وكلها ضمن الوقت المحدد."}
        <span className="ms-1">آخر قراءة منذ {waited(now - Date.parse(readAt))}.</span>
      </p>

      {visible.length > 0 ? (
        <ul className="divide-y divide-line overflow-hidden rounded-[14px] bg-surface">
          {visible.map((t) => {
            const ms = t.since ? now - Date.parse(t.since) : null;
            const isLate = ms !== null && ms > t.lateAfterMin * 60_000;
            const Icon = t.group === "chat" ? InboxIcon : OrdersIcon;
            return (
              <li key={t.key}>
                <Link href={t.href} prefetch={false} className="flex min-h-[60px] items-center gap-3 px-4 py-2.5 active:bg-fill">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-fill text-muted" aria-hidden>
                    <Icon size={18} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[15px] font-semibold text-ink" dir="auto">{t.title}</span>
                    <span className="block truncate text-[13px] text-muted" dir="auto">
                      {TASK_KIND_LABEL[t.kind]}
                      {t.detail ? ` · ${t.detail}` : ""}
                    </span>
                  </span>
                  {ms !== null ? (
                    <span
                      className={`shrink-0 rounded-full px-2.5 py-1 text-[12px] font-bold tabular-nums ${
                        isLate ? "bg-[var(--hue-red-bg)] text-[var(--hue-red-fg)]" : "bg-fill text-muted"
                      }`}
                      title="مدة الانتظار"
                    >
                      {waited(ms)}
                    </span>
                  ) : null}
                  <ChevronIcon size={16} className="shrink-0 text-muted opacity-60 rtl:-scale-x-100" />
                </Link>
              </li>
            );
          })}
        </ul>
      ) : tasks.length > 0 ? (
        <p className="text-sm text-muted">لا شيء في هذا القسم.</p>
      ) : null}
    </div>
  );
}
