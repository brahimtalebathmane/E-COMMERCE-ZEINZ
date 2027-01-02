/**
 * 153b / 160: «مؤجل» before confirmation — labels and types shared by the
 * order modal, the call list and «المؤجلات». Pure (no I/O). The reason is
 * optional (none = «other»); ONE reminder goes at the time, and the order is
 * cancelled automatically 48 h after that reminder if the customer never writes.
 */

export const POSTPONE_REASONS = [
  { key: "call_later", label: "سيتصل لاحقًا" },
  { key: "money_not_ready", label: "المال غير جاهز" },
  { key: "traveling", label: "مسافر" },
  { key: "consulting", label: "يستشير أحدًا" },
  { key: "other", label: "آخر" },
] as const;
export type PostponeReason = (typeof POSTPONE_REASONS)[number]["key"];

export const POSTPONE_DUE_KINDS = [
  { key: "tonight", label: "اليوم مساءً" },
  { key: "tomorrow", label: "غدًا" },
  { key: "in_3_days", label: "بعد 3 أيام" },
  { key: "in_week", label: "بعد أسبوع" },
  { key: "exact", label: "تاريخ محدد" },
  { key: "unset", label: "لم يحدد" },
] as const;
/** 160: the shortcuts offered to the team (unset is the bot's only). */
export const STAFF_DUE_KINDS = POSTPONE_DUE_KINDS.filter((k) => k.key !== "unset");
export type PostponeDueKind = (typeof POSTPONE_DUE_KINDS)[number]["key"];

export const REASON_LABEL: Record<string, string> = Object.fromEntries(POSTPONE_REASONS.map((r) => [r.key, r.label]));
export const DUE_KIND_LABEL: Record<string, string> = Object.fromEntries(POSTPONE_DUE_KINDS.map((r) => [r.key, r.label]));

export const REMINDER_STATUS_LABEL: Record<string, string> = {
  scheduled: "مجدول",
  sending: "يُرسل الآن",
  sent: "أُرسل (التذكير الوحيد)",
  waiting_template: "ينتظر اعتماد القالب",
  stopped: "أُوقف",
  cancelled: "أُلغي",
  skipped: "لم يصل التذكير",
  failed: "لم يصل التذكير",
  none: "بلا تذكير",
};

export const CANCEL_REASON_LABEL: Record<string, string> = {
  customer_wrote: "راسلنا الزبون قبل موعده",
  status_changed: "تغيرت حالة الطلب",
  replaced: "سُجّل تأجيل أحدث",
  staff: "أوقفه موظف",
};

export const RESPONSE_LABEL: Record<string, string> = {
  today: "اختار: اليوم",
  tomorrow: "اختار: غدًا",
  later: "اختار: لاحقًا (سُئل عن اليوم)",
  later_date: "حدد يومًا بعد «لاحقًا»",
  later_unknown: "قال: لا أعرف بعد",
  declined: "لم يعد يريده",
  wrote: "راسلنا",
};

export type OrderPostponementInfo = {
  id: string;
  reason: string;
  reason_note: string | null;
  due_kind: string;
  due_at: string | null;
  remind_at: string | null;
  reminder_status: string;
  reminder_channel: string | null;
  reminder_sent_at: string | null;
  reminder_error: string | null;
  reminder_cancel_reason: string | null;
  response: string | null;
  later_asked_at: string | null;
  close_at: string | null;
  ended_at: string | null;
  source: string;
  created_at: string;
};

/** datetime-local value (Nouakchott = UTC+0) for tomorrow at this hour. */
export function tomorrowPicker(hour = 9, nowMs = Date.now()): string {
  const d = new Date(nowMs + 24 * 60 * 60 * 1000);
  return `${d.toISOString().slice(0, 10)}T${String(hour).padStart(2, "0")}:00`;
}

const AT = new Intl.DateTimeFormat("ar", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Africa/Nouakchott" });

export function fmtAt(iso: string | null | undefined): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  return Number.isFinite(t) ? AT.format(new Date(t)) : "—";
}

/** One line on where the reminder stands. */
export function reminderLine(p: Pick<OrderPostponementInfo, "reminder_status" | "remind_at" | "reminder_sent_at" | "reminder_cancel_reason" | "close_at" | "response">): string {
  const s = REMINDER_STATUS_LABEL[p.reminder_status] ?? p.reminder_status;
  if (p.reminder_status === "scheduled" || p.reminder_status === "waiting_template") return `${s}: ${fmtAt(p.remind_at)}`;
  if (p.reminder_status === "sent") return `${s} ${fmtAt(p.reminder_sent_at)}`;
  if (p.reminder_status === "cancelled" && p.reminder_cancel_reason) return `${s}: ${CANCEL_REASON_LABEL[p.reminder_cancel_reason] ?? p.reminder_cancel_reason}`;
  return s;
}
