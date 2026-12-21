"use client";

import { useState } from "react";
import { loadOrderHistoryAction, type OrderHistoryEntry } from "./edit-actions";

const AT = new Intl.DateTimeFormat("ar", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Nouakchott" });

function when(at: string): string {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? at : AT.format(d);
}

/** 124: «سجل الطلب» — status changes and every edit with old → new, loaded when opened. */
export function OrderHistoryPanel({ orderId }: { orderId: string }) {
  const [rows, setRows] = useState<OrderHistoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = () => {
    if (loading || rows) return;
    setLoading(true);
    void loadOrderHistoryAction(orderId)
      .then((r) => (r.ok ? setRows(r.data) : setError(r.error)))
      .finally(() => setLoading(false));
  };

  return (
    <details className="rounded-xl border border-[var(--accent-muted)] p-3" onToggle={(e) => (e.currentTarget.open ? load() : null)}>
      <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">سجل الطلب</summary>
      <div className="mt-3 space-y-3 text-sm">
        {error ? <p className="text-[var(--danger)]">{error}</p> : null}
        {loading ? <p className="text-[var(--muted)]">جارٍ التحميل…</p> : null}
        {rows && rows.length === 0 ? <p className="text-[var(--muted)]">لا يوجد سجل.</p> : null}
        {rows?.map((r, k) => (
          <div key={`${r.at}-${k}`} className="border-b border-[var(--accent-muted)] pb-2 last:border-0">
            <p className="font-semibold">{r.title}</p>
            <p className="text-xs text-[var(--muted)]">
              {when(r.at)}
              {r.by ? ` · ${r.by}` : ""}
            </p>
            {r.lines.length ? (
              <ul className="mt-1 space-y-0.5 text-xs">
                {r.lines.map((l, j) => (
                  <li key={j} className="break-words">
                    {l}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ))}
      </div>
    </details>
  );
}
