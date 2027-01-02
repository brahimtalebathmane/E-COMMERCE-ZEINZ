/**
 * 160: every cancellation has a reason. Staff pick one of these (one click +
 * an optional note); the server refuses a staff cancel without it. Automatic
 * cancellations use unreachable («لا يرد») or no_reply_after_reminder.
 */
export const STAFF_CANCEL_REASONS = ["refused", "price", "changed_mind", "unreachable", "wrong_number", "other"] as const;
export type StaffCancelReason = (typeof STAFF_CANCEL_REASONS)[number];

export const CANCEL_REASON_LABELS: Record<string, string> = {
  refused: "رفض الطلب",
  price: "السعر",
  changed_mind: "غيّر رأيه",
  unreachable: "لا يرد",
  wrong_number: "رقم خاطئ",
  other: "سبب آخر",
  no_reply_after_reminder: "لم يرد بعد التذكير",
};

export const CANCEL_SOURCE_LABELS: Record<string, string> = {
  customer: "الزبون عبر واتساب",
  agent: "المندوب",
  staff: "موظف",
  auto: "تلقائي",
};

export function isStaffCancelReason(v: unknown): v is StaffCancelReason {
  return typeof v === "string" && (STAFF_CANCEL_REASONS as readonly string[]).includes(v);
}

export function cleanCancelNote(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.replace(/\s+/g, " ").trim();
  return t ? t.slice(0, 500) : null;
}
