"use client";

import { useMemo } from "react";
import { adminAr as a } from "@/locales/admin-ar";
import { dayKey } from "@/lib/analytics/daily-profit";
import { monthKeyOf, previousMonth, type Period } from "@/lib/analytics/period";

const MONTH_LABEL_FORMATTER = new Intl.DateTimeFormat("ar", { month: "long", year: "numeric" });

function monthLabel(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return MONTH_LABEL_FORMATTER.format(new Date(Date.UTC(y, m - 1, 1)));
}

type Props = {
  period: Period;
  /** YYYY-MM keys that actually have data, newest first — only these populate the free-form picker. */
  monthsWithData: string[];
  onChange: (period: Period) => void;
  syncing: boolean;
};

export function PeriodFilterBar({ period, monthsWithData, onChange, syncing }: Props) {
  const thisMonthKey = useMemo(() => monthKeyOf(dayKey(new Date())), []);
  const lastMonthKey = useMemo(() => previousMonth(thisMonthKey), [thisMonthKey]);

  const isAll = period.kind === "all";
  const isThisMonth = period.kind === "month" && period.month === thisMonthKey;
  const isLastMonth = period.kind === "month" && period.month === lastMonthKey;
  const pickedMonth = period.kind === "month" ? period.month : "";


  return (
    <section>
      <div className="admin-chip-strip items-center">
          <button type="button" className="admin-chip" data-active={isAll ? "true" : undefined} onClick={() => onChange({ kind: "all" })}>
            {a.analytics.periodAll}
          </button>
          <button
            type="button"
            className="admin-chip"
            data-active={isThisMonth ? "true" : undefined}
            onClick={() => onChange({ kind: "month", month: thisMonthKey })}
          >
            {a.analytics.periodThisMonth}
          </button>
          <button
            type="button"
            className="admin-chip"
            data-active={isLastMonth ? "true" : undefined}
            onClick={() => onChange({ kind: "month", month: lastMonthKey })}
          >
            {a.analytics.periodLastMonth}
          </button>

        {monthsWithData.length > 0 ? (
          <select
            value={pickedMonth}
            onChange={(e) => {
              const value = e.target.value;
              if (value) onChange({ kind: "month", month: value });
              else onChange({ kind: "all" });
            }}
            className="admin-chip !min-h-[38px] !w-auto appearance-none border-0 pe-8 outline-none"
            data-active={pickedMonth && !isThisMonth && !isLastMonth ? "true" : undefined}
            aria-label={a.analytics.periodPickMonth}
          >
            <option value="">{a.analytics.periodPickMonth}</option>
            {monthsWithData.map((month) => (
              <option key={month} value={month}>
                {monthLabel(month)}
              </option>
            ))}
          </select>
        ) : null}

        {syncing ? (
          <span className="shrink-0 text-xs text-muted">{a.analytics.periodSyncing}</span>
        ) : null}
      </div>
    </section>
  );
}

export { monthLabel };
