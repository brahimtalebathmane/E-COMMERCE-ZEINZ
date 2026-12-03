/**
 * Automation G — the owner's daily WhatsApp summary at daily_report_hour
 * (default 22:00 Nouakchott), once per day, only while daily_report_enabled.
 * The panel page reads the same automation_daily_report().
 */
import { dayKey, fmtAmount, type AutomationSettings } from "./logic.ts";
import { autoSend, type SendDeps } from "./send.ts";
import type { AutomationStore } from "./store.ts";

export type DailyReport = {
  day: string;
  orders: number;
  confirmed: number;
  delivered: number;
  cancelled: number;
  pending: number;
  confirmation_rate: number | null;
  delivery_rate: number | null;
  cancellations_by_reason: Record<string, number>;
  postponed: number;
  unaccepted: number;
  discounted: Array<{ product_name: string; orders: number; avg_discount: number }>;
  agents: Array<{ name: string; cash_held: number; fees_due: number; delivered_today: number }>;
  cash_held_total: number;
  fees_due_total: number;
};

export const REASON_LABEL: Record<string, string> = {
  refused: "رفض الاستلام",
  price: "السعر",
  changed_mind: "غيّر رأيه",
  unreachable: "لا يرد نهائياً",
  wrong_number: "رقم خاطئ",
  other: "أخرى",
  unknown: "غير محدد",
};

const pct = (v: number | null) => (v === null || v === undefined ? "—" : `${v}%`);

/** The WhatsApp text (short; the panel has the details). */
export function reportText(r: DailyReport): string {
  const lines = [
    `*ملخص اليوم ${r.day}* 📊`,
    `الطلبات: ${r.orders} — مؤكدة ${r.confirmed} (${pct(r.confirmation_rate)})`,
    `التسليم: ${r.delivered} (${pct(r.delivery_rate)} من المؤكدة)`,
    `ملغاة: ${r.cancelled}`,
  ];
  const reasons = Object.entries(r.cancellations_by_reason ?? {});
  if (reasons.length) lines.push(`أسباب الإلغاء: ${reasons.map(([k, n]) => `${REASON_LABEL[k] ?? k} ${n}`).join("، ")}`);
  lines.push(`مؤجلة: ${r.postponed} — لم يقبلها مندوب: ${r.unaccepted}`);
  for (const d of r.discounted ?? []) lines.push(`مخفّض: ${d.product_name} ×${d.orders} (متوسط الخصم ${fmtAmount(Number(d.avg_discount))})`);
  for (const a of r.agents ?? []) {
    if (Number(a.cash_held) || Number(a.fees_due)) lines.push(`🛵 ${a.name}: نقد مستحق ${fmtAmount(Number(a.cash_held))}، رسوم ${fmtAmount(Number(a.fees_due))}`);
  }
  lines.push(`المجموع: نقد عند المندوبين ${fmtAmount(Number(r.cash_held_total))}، رسوم توصيل ${fmtAmount(Number(r.fees_due_total))}`);
  return lines.join("\n");
}

/** 105: the rebuilt report (the panel shows every section; WhatsApp gets the summary). */
export type DailyReportV2 = {
  day: string;
  summary: {
    orders: number; confirmed: number; confirmation_rate: number | null; delivered: number; delivery_rate: number | null;
    cancelled: number; sales: number; profit: number;
  };
  problems: { total: number } & Record<string, unknown>;
  staff: Record<string, unknown[]>;
};

/** Section 10: the owner's WhatsApp text — a short summary, the open problems, the link. */
export function reportTextV2(r: DailyReportV2, siteUrl?: string | null): string {
  const s = r.summary;
  const staffErrors = Object.entries(r.staff ?? {}).filter(([k]) => k !== "waiting_now").reduce((n, [, v]) => n + (Array.isArray(v) ? v.length : 0), 0);
  const lines = [
    `*ملخص اليوم ${r.day}* 📊`,
    `الطلبات: ${s.orders} — مؤكدة ${s.confirmed} (${pct(s.confirmation_rate)})`,
    `التسليم: ${s.delivered} (${pct(s.delivery_rate)}) — ملغاة: ${s.cancelled}`,
    `المبيعات: ${fmtAmount(Number(s.sales))} — الربح التقريبي: ${fmtAmount(Number(s.profit))}`,
    Number(r.problems?.total) > 0 ? `⚠️ مشاكل مفتوحة: ${r.problems.total}` : "✅ لا مشاكل مفتوحة",
  ];
  if (staffErrors > 0) lines.push(`أخطاء وتأخيرات الفريق: ${staffErrors}`);
  if (siteUrl) lines.push(`التفاصيل: ${siteUrl.replace(/\/$/, "")}/admin/whatsapp/report?day=${r.day}`);
  return lines.join("\n");
}

/** Tick part: at the hour, once per day. */
export async function runReportTick(settings: AutomationSettings, deps: SendDeps & { store: AutomationStore; siteUrl?: string }): Promise<Record<string, unknown>> {
  if (!settings.daily_report_enabled || !settings.owner_report_phone) return { state: "off" };
  const now = deps.now();
  const day = dayKey(now);
  if (new Date(now).getUTCHours() < settings.daily_report_hour) return { state: "not_yet" };
  if (settings.last_report_on && settings.last_report_on >= day) return { state: "done" };
  if (!deps.store.dailyReport || !deps.store.markReportSent) return { state: "unsupported" };
  if (!(await deps.store.markReportSent(day))) return { state: "done" };
  const v2 = (await deps.store.dailyReportV2?.(day)) as unknown as DailyReportV2 | null;
  const r = v2?.summary
    ? { day, orders: v2.summary.orders, confirmed: v2.summary.confirmed, delivered: v2.summary.delivered, cancelled: v2.summary.cancelled }
    : ((await deps.store.dailyReport(day)) as unknown as DailyReport);
  const sent = await autoSend(
    {
      to: { phone: settings.owner_report_phone, userId: null },
      text: v2?.summary ? reportTextV2(v2, deps.siteUrl) : reportText(r as DailyReport),
      purpose: "daily_report",
      externalId: `report-${day}`,
      template: { name: "zeinz_daily_report", language: "ar", bodyParams: [day, String(r.orders), String(r.confirmed), String(r.delivered), String(r.cancelled)] },
    },
    settings,
    deps,
  );
  return { state: sent.ok ? "sent" : sent.reason };
}
