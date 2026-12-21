/**
 * 123: per-agent cancellation rate, computed in the database by
 * delivery_agent_cancel_stats(p_period). This file only shapes it for display.
 * rate = (cancelled + returned) / (delivered + returned + cancelled) × 100
 */

export type CancelPeriod = "all" | "month" | "30d";
export const CANCEL_PERIODS: Array<{ key: CancelPeriod; label: string }> = [
  { key: "all", label: "الكل" },
  { key: "month", label: "هذا الشهر" },
  { key: "30d", label: "آخر 30 يومًا" },
];
export function parseCancelPeriod(v: unknown): CancelPeriod {
  return v === "month" || v === "30d" ? v : "all";
}

export type CancelSource = "agent" | "customer" | "admin";
export type AgentCancelStats = {
  agent_id: string;
  delivered: number;
  returned: number;
  cancelled: number;
  cancelled_by_agent: number;
  cancelled_by_customer: number;
  cancelled_by_admin: number;
  reasons: Array<{ source: CancelSource; reason: string | null; count: number }>;
};

export const CANCEL_SOURCE_TITLE: Record<CancelSource, string> = {
  agent: "ألغاه المندوب",
  customer: "ألغاه الزبون",
  admin: "ألغته الإدارة أو غير محدد",
};

export const CANCEL_REASON_AR: Record<string, string> = {
  refused: "رفض الاستلام",
  price: "السعر",
  changed_mind: "غيّر رأيه",
  unreachable: "لا يرد نهائياً",
  wrong_number: "رقم خاطئ",
  other: "أخرى",
};
export function cancelReasonAr(reason: string | null): string {
  if (!reason) return "بدون سبب مسجّل";
  return CANCEL_REASON_AR[reason] ?? reason;
}

/** Below this many finished orders the rate shows in grey with «عدد قليل». */
export const FEW_ORDERS = 10;

export type CancelRateView =
  | { kind: "empty" }
  | { kind: "rate"; rate: number; bad: number; finished: number; few: boolean; hue: "emerald" | "amber" | "red" | "slate" };

export function cancelRateView(s: Pick<AgentCancelStats, "delivered" | "returned" | "cancelled"> | null | undefined): CancelRateView {
  const delivered = s?.delivered ?? 0;
  const returned = s?.returned ?? 0;
  const cancelled = s?.cancelled ?? 0;
  const finished = delivered + returned + cancelled;
  if (finished === 0) return { kind: "empty" };
  const bad = cancelled + returned;
  const rate = Math.round((bad / finished) * 1000) / 10;
  const few = finished < FEW_ORDERS;
  const hue = few ? "slate" : rate < 10 ? "emerald" : rate <= 20 ? "amber" : "red";
  return { kind: "rate", rate, bad, finished, few, hue };
}
