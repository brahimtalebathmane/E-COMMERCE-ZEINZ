import type { OrderStatus } from "@/types";

/**
 * 160: the status the team sees. Seven statuses only: قيد الانتظار، لا يرد،
 * مؤجل، مؤكد، تم التسليم، مرتجع، ملغى. After confirmation «لا يرد» / «مؤجل» are
 * marks on a confirmed order (its status stays confirmed): the badge shows the
 * mark with a green «مؤكد» badge next to it. Mirror of the SQL
 * order_display_status() used by the list filters and the counters.
 */
export type StatusFields = {
  status: OrderStatus | string;
  postponed_until?: string | null;
  delivery_state?: string | null;
  delivery_agent_id?: string | null;
  call_outcome?: string | null;
};

export type ShownStatus = { status: OrderStatus; confirmed: boolean };

export function displayStatus(o: StatusFields): ShownStatus {
  const status = o.status as OrderStatus;
  if (status !== "confirmed") return { status, confirmed: false };
  if (o.call_outcome === "no_answer" || o.delivery_state === "no_answer") return { status: "no_answer", confirmed: true };
  if (
    o.delivery_state === "postponed" ||
    (o.postponed_until && !o.delivery_agent_id && !["delivered", "cancelled"].includes(o.delivery_state ?? ""))
  ) {
    return { status: "customer_postponed", confirmed: true };
  }
  return { status, confirmed: false };
}

/** "31 ساعة" / "45 دقيقة" / "يومين". */
export function durationAr(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} دقيقة`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} ساعة`;
  return `${Math.round(hours / 24)} أيام`;
}

const WHEN = new Intl.DateTimeFormat("ar", { weekday: "short", day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Africa/Nouakchott" });

export function whenAr(iso: string): string {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? WHEN.format(new Date(t)) : "";
}

/**
 * The small line under the status: the automatic-cancel countdown, or the
 * reminder time, or the postponement date. Null when there is nothing to say.
 */
export function statusSubline(
  o: StatusFields & { auto_cancel_at?: string | null; remind_at?: string | null },
  nowMs: number = Date.now(),
): string | null {
  const shown = displayStatus(o).status;
  if (o.auto_cancel_at) {
    const left = Date.parse(o.auto_cancel_at) - nowMs;
    if (Number.isFinite(left)) return left > 0 ? `يُلغى تلقائياً بعد ${durationAr(left)}` : "يُلغى تلقائياً الآن";
  }
  if (shown === "customer_postponed") {
    if (o.remind_at) return `التذكير: ${whenAr(o.remind_at)}`;
    if (o.postponed_until) return `الموعد: ${whenAr(o.postponed_until)}`;
  }
  return null;
}
