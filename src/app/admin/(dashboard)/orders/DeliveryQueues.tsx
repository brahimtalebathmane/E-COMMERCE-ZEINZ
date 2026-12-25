"use client";

import { useEffect, useState } from "react";
import { ageLabel, isOverdue, type DeliveryQueues as Queues, type QueueOrder } from "@/lib/orders/delivery-queues";
import { DELIVERY_STATE_LABEL } from "./OrderAutomationPanel";

const fmt = (iso: string) => {
  const d = new Date(iso);
  return `${d.getUTCDate()}/${d.getUTCMonth() + 1} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
};

/** «المؤكدة» / «المؤجلة» (always on). A row opens the order. */
export function DeliveryQueues({ queues, onOpen }: { queues: Queues; onOpen: (orderId: string) => void }) {
  const [tab, setTab] = useState<"confirmed" | "postponed" | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  const overdue = queues.postponed.filter((o) => isOverdue(o, now)).length;
  const list = tab === "confirmed" ? queues.confirmed : tab === "postponed" ? queues.postponed : [];

  const button = (key: "confirmed" | "postponed", label: string, count: number, alert = 0) => (
    <button
      type="button"
      onClick={() => setTab((t) => (t === key ? null : key))}
      aria-pressed={tab === key}
      className="admin-chip"
      data-active={tab === key}
    >
      {label} <span className="admin-chip-count" dir="ltr">{count}</span>
      {alert > 0 ? <span className="rounded-full bg-[var(--hue-red-dot)] px-1.5 text-[11px] font-semibold text-white">{alert} متأخر</span> : null}
    </button>
  );

  const row = (o: QueueOrder) => {
    const late = tab === "postponed" && isOverdue(o, now);
    return (
      <li key={o.id}>
        <button
          type="button"
          onClick={() => onOpen(o.id)}
          className={`flex w-full flex-col gap-1 rounded-xl px-3 py-2.5 text-start text-[14px] transition hover:bg-fill-strong ${
            late ? "bg-[var(--hue-red-bg)]" : "bg-fill"
          }`}
        >
          <span className="min-w-0">
            <span className="font-semibold">{o.shortCode ? `#${o.shortCode}` : `#${o.id.slice(0, 6).toUpperCase()}`}</span>{" "}
            {o.productName} — {o.customerName ?? "—"} — {o.area ?? "—"}
          </span>
          <span className="text-xs text-muted">
            {o.agentName ? `🛵 ${o.agentName}` : "بلا مندوب"} · {o.deliveryState ? (DELIVERY_STATE_LABEL[o.deliveryState] ?? o.deliveryState) : "لم يُرسل للمندوبين"} ·{" "}
            {tab === "postponed" && o.postponedUntil ? (
              <span className={late ? "font-semibold text-danger" : ""}>{late ? "⏰ " : ""}{fmt(o.postponedUntil)}</span>
            ) : (
              ageLabel(o.confirmedAt, now)
            )}
          </span>
        </button>
      </li>
    );
  };

  return (
    <div className="mt-3">
      <div className="flex flex-wrap gap-2">
        {button("confirmed", "المؤكدة", queues.confirmed.length)}
        {button("postponed", "المؤجلة", queues.postponed.length, overdue)}
      </div>
      {tab ? (
        list.length ? (
          <ul className="admin-card mt-2 max-h-[60vh] space-y-1.5 overflow-y-auto p-2">{list.map(row)}</ul>
        ) : (
          <p className="mt-2 text-sm text-muted">لا يوجد.</p>
        )
      ) : null}
    </div>
  );
}
