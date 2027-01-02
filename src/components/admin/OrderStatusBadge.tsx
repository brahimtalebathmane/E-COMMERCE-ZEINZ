"use client";

import { AdminBadge } from "@/components/admin/ui";
import { orderStatusHue } from "@/components/admin/ui/status-colors";
import { adminAr as a } from "@/locales/admin-ar";
import { displayStatus, statusSubline, type StatusFields } from "@/lib/orders/display-status";

/**
 * 160: the order's status as the team sees it. «لا يرد» / «مؤجل» of a
 * confirmed order get a green «مؤكد» badge next to them; the small line
 * under it gives the reminder time or the automatic-cancel countdown.
 */
export function OrderStatusBadge({
  order,
  size = "sm",
  sub = true,
  className = "",
}: {
  order: StatusFields & { auto_cancel_at?: string | null; remind_at?: string | null };
  size?: "sm" | "md";
  sub?: boolean;
  className?: string;
}) {
  const shown = displayStatus(order);
  const line = sub ? statusSubline(order) : null;
  return (
    <span className={`inline-flex flex-col items-start gap-0.5 ${className}`}>
      <span className="inline-flex flex-wrap items-center gap-1">
        <AdminBadge size={size} hue={orderStatusHue(shown.status)}>
          {a.orderStatus[shown.status] ?? shown.status}
        </AdminBadge>
        {shown.confirmed ? (
          <AdminBadge size="sm" hue="emerald" dot={false}>
            مؤكد
          </AdminBadge>
        ) : null}
      </span>
      {line ? (
        <span className="text-[11px] leading-tight text-muted" suppressHydrationWarning>
          {line}
        </span>
      ) : null}
    </span>
  );
}
