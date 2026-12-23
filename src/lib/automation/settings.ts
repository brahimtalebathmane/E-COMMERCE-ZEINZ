import { NOTIFY_KINDS } from "./logic";

/** Report thresholds (105), editable in the automation page. */
export const REPORT_THRESHOLDS = [
  { key: "human_reply_minutes", label: "رد بشري متأخر بعد (دقائق)", def: 15, min: 1, max: 1440 },
  { key: "confirmed_unassigned_minutes", label: "مؤكد دون مندوب بعد (دقائق)", def: 30, min: 1, max: 2880 },
  { key: "pending_hours", label: "قيد الانتظار طويلاً بعد (ساعات)", def: 2, min: 1, max: 168 },
  { key: "agent_cash_days", label: "نقد غير مُسوّى عند المندوب بعد (أيام)", def: 1, min: 1, max: 60 },
  { key: "stale_hours", label: "طلب بلا تحديث بعد (ساعات)", def: 24, min: 1, max: 720 },
] as const;
export type ReportThresholdKey = (typeof REPORT_THRESHOLDS)[number]["key"];

/**
 * automation_settings (098) as the admin form edits it. Pure validation, so
 * it is unit-tested; the server action writes the row with the service role.
 */

export const AUTOMATION_SWITCHES = [
  { key: "confirm_buttons_enabled", label: "A — أزرار تأكيد الطلب", hint: "ملخص الطلب مع «تأكيد الطلب ✅» و«تعديل الطلب» بعد أن يسجّل البوت الطلب، و«هل نؤكد طلبك؟» بزرين." },
  { key: "confirm_reminders_enabled", label: "A — تذكير التأكيد", hint: "تذكير بعد 5 دقائق ثم بعد 30 دقيقة، ثم قائمة الاتصال." },
  { key: "area_list_enabled", label: "A — قائمة المقاطعات في المتابعات", hint: "«اختر مقاطعتك» بدل «أرسل اسم مقاطعتك» في رسائل المتابعة." },
  { key: "upsell_buttons_enabled", label: "A — أزرار العرض التكميلي", hint: "«نعم، أضفه لطلبي» و«لا شكراً» بدل «اكتب نعم»." },
  { key: "interior_fee_enabled", label: "D — طلبات الداخل (رسوم المحطة علينا)", hint: "طلبات الداخل: التوصيل مجاني والزبون يدفع سعر المنتج فقط للمحفظة (بانتظار الدفع). رسوم المحطة تكلفة علينا تُضاف إلى تكلفة التوصيل." },
  { key: "agents_dispatch_enabled", label: "E/F — إرسال الطلبات للمندوبين", hint: "عرض كل طلب مؤكد على المندوبين المتاحين على واتساب." },
  { key: "auto_reoffer_on_available", label: "F — إعادة العرض عند «بدء العمل»", hint: "عندما يضغط المندوب «بدء العمل» تصله كل الطلبات المؤكدة التي لم يأخذها أحد، الأقدم أولاً، في حدود طلباته المفتوحة (لا يصله طلب سُحب منه خلال الساعة الأخيرة)." },
  { key: "customer_cancel_enabled", label: "E — إلغاء الزبون عبر واتساب", hint: "زرّا «نعم، ألغِ طلبي» / «لا، أريده» عندما يطلب الزبون الإلغاء قبل التسليم؛ يُبلَّغ المندوب إن كان قبل الطلب." },
  { key: "bot_negotiation_enabled", label: "C — تفاوض البوت على السعر", hint: "حتى «آخر سعر» المحدد لكل منتج في صفحة منتجات البوت." },
  { key: "usage_video_enabled", label: "فيديو طريقة الاستخدام", hint: "فيديو المنتج («طريقة الاستخدام» / «Mode d'emploi») قبل ملخص الطلب، وعندما يطلب الزبون فيديو. يُرفع الفيديو من صفحة منتجات البوت (MP4 حتى 16 ميغابايت)." },
  { key: "invoice_feedback_enabled", label: "الفاتورة ورسالة المتابعة بعد التسليم", hint: "بعد «تم التسليم» تصل الزبون رسالة واحدة عبر القالب zeinz_order_invoice: الفاتورة PDF والنص والزران «راضٍ عن الخدمة» / «عندي مشكلة»، سواء كانت نافذة 24 ساعة مفتوحة أو مغلقة. فقط للطلبات التي تُسلَّم بعد أول تفعيل؛ الطلبات القديمة لا يصلها شيء." },
  { key: "daily_report_enabled", label: "G — رسالة التقرير اليومي للمالك", hint: "ملخص اليوم على واتساب في الساعة المحددة." },
] as const;

export type AutomationSwitch = (typeof AUTOMATION_SWITCHES)[number]["key"];

export type AutomationSettingsRow = {
  test_mode: boolean;
  confirm_reminder_1_minutes: number;
  confirm_reminder_2_minutes: number;
  confirm_call_list_minutes: number;
  confirm_voice_clip_id: string | null;
  interior_station_fee: number;
  dispatch_timeout_minutes: number;
  /** 117: minutes between the order's confirmation and the add-on offer (default 5). */
  upsell_delay_minutes?: number;
  /** 118; absent before. */
  invoice_enabled_at?: string | null;
  invoice_delay_minutes?: number;
  invoice_interior_delay_minutes?: number;
  invoice_template_status?: Record<string, string> | null;
  max_open_orders_per_agent: number | null;
  no_answer_voice_clip_id: string | null;
  daily_report_hour: number;
  owner_report_phone: string | null;
  agents_dispatch_enabled_at: string | null;
  /** 105; absent before 105. */
  notify_kinds?: Record<string, boolean> | null;
  report_thresholds?: Partial<Record<ReportThresholdKey, number>> | null;
  updated_at?: string;
} & Record<AutomationSwitch, boolean>;

export type AutomationSettingsInput = Partial<Record<AutomationSwitch | "test_mode", boolean>> & {
  confirm_reminder_1_minutes?: number;
  confirm_reminder_2_minutes?: number;
  confirm_call_list_minutes?: number;
  interior_station_fee?: number;
  dispatch_timeout_minutes?: number;
  upsell_delay_minutes?: number;
  invoice_delay_minutes?: number;
  invoice_interior_delay_minutes?: number;
  /** Empty / null = no limit. */
  max_open_orders_per_agent?: number | string | null;
  daily_report_hour?: number;
  owner_report_phone?: string | null;
  confirm_voice_clip_id?: string | null;
  no_answer_voice_clip_id?: string | null;
  /** Only known kinds; true / false each. */
  notify_kinds?: Record<string, unknown>;
  report_thresholds?: Record<string, unknown>;
};

function int(v: unknown, min: number, max: number, name: string): number | string {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) return `${name}: رقم صحيح من ${min} إلى ${max}.`;
  return n;
}

/** The row to write, or an error in Arabic. Only known keys pass. */
export function validateAutomationSettings(input: AutomationSettingsInput, current: Pick<AutomationSettingsRow, "agents_dispatch_enabled" | "agents_dispatch_enabled_at">, now = new Date()): Record<string, unknown> | string {
  const row: Record<string, unknown> = {};
  for (const s of AUTOMATION_SWITCHES) if (typeof input[s.key] === "boolean") row[s.key] = input[s.key];
  if (typeof input.test_mode === "boolean") row.test_mode = input.test_mode;

  const ints: Array<[keyof AutomationSettingsInput, number, number, string]> = [
    ["confirm_reminder_1_minutes", 1, 720, "التذكير الأول"],
    ["confirm_reminder_2_minutes", 2, 1440, "التذكير الثاني"],
    ["confirm_call_list_minutes", 3, 2880, "قائمة الاتصال"],
    ["dispatch_timeout_minutes", 1, 240, "مهلة قبول المندوب"],
    ["upsell_delay_minutes", 0, 1440, "تأخير العرض التكميلي"],
    ["invoice_delay_minutes", 0, 10080, "تأخير الفاتورة (نواكشوط)"],
    ["invoice_interior_delay_minutes", 0, 20160, "تأخير الفاتورة (الداخل)"],
    ["daily_report_hour", 0, 23, "ساعة التقرير"],
  ];
  for (const [key, min, max, name] of ints) {
    if (input[key] === undefined) continue;
    const v = int(input[key], min, max, name);
    if (typeof v === "string") return v;
    row[key] = v;
  }
  const r1 = Number(row.confirm_reminder_1_minutes ?? input.confirm_reminder_1_minutes ?? 5);
  const r2 = Number(row.confirm_reminder_2_minutes ?? input.confirm_reminder_2_minutes ?? 30);
  if (row.confirm_reminder_1_minutes !== undefined && row.confirm_reminder_2_minutes !== undefined && r2 <= r1) {
    return "التذكير الثاني يجب أن يكون بعد الأول.";
  }
  if (input.interior_station_fee !== undefined) {
    const fee = Number(input.interior_station_fee);
    if (!Number.isFinite(fee) || fee < 0 || fee > 100_000) return "رسوم المحطة: رقم من 0 فما فوق.";
    row.interior_station_fee = Math.round(fee * 100) / 100;
  }
  if (input.max_open_orders_per_agent !== undefined) {
    const raw = input.max_open_orders_per_agent;
    if (raw === null || String(raw).trim() === "") row.max_open_orders_per_agent = null;
    else {
      const v = int(String(raw).trim(), 1, 50, "حد الطلبات المفتوحة للمندوب");
      if (typeof v === "string") return v;
      row.max_open_orders_per_agent = v;
    }
  }
  if (input.owner_report_phone !== undefined) {
    const raw = (input.owner_report_phone ?? "").replace(/\D/g, "");
    if (raw && !/^[0-9]{8,15}$/.test(raw)) return "رقم المالك غير صالح.";
    row.owner_report_phone = raw ? (raw.length === 8 ? `222${raw}` : raw) : null;
  }
  for (const key of ["confirm_voice_clip_id", "no_answer_voice_clip_id"] as const) {
    if (input[key] !== undefined) row[key] = (input[key] ?? "").trim().slice(0, 200) || null;
  }
  if (input.notify_kinds !== undefined) {
    const out: Record<string, boolean> = {};
    for (const k of NOTIFY_KINDS) if (typeof input.notify_kinds?.[k.kind] === "boolean") out[k.kind] = input.notify_kinds[k.kind] as boolean;
    row.notify_kinds = out;
  }
  if (input.report_thresholds !== undefined) {
    const out: Record<string, number> = {};
    for (const t of REPORT_THRESHOLDS) {
      const raw = input.report_thresholds?.[t.key];
      if (raw === undefined || raw === null || String(raw).trim() === "") {
        out[t.key] = t.def;
        continue;
      }
      const v = int(String(raw).trim(), t.min, t.max, t.label);
      if (typeof v === "string") return v;
      out[t.key] = v;
    }
    row.report_thresholds = out;
  }
  // invoice_enabled_at is stamped by the database on the first switch-on (trigger, 118).
  // Agents dispatch starts from the moment it is switched on: older confirmed orders are never offered.
  if (row.agents_dispatch_enabled === true && !current.agents_dispatch_enabled) row.agents_dispatch_enabled_at = now.toISOString();
  return row;
}
