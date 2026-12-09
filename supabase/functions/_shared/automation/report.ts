/**
 * Automation G — the owner's daily WhatsApp summary at daily_report_hour
 * (default 22:00 Nouakchott), once per day, only while daily_report_enabled.
 * The panel page reads the same automation_daily_report().
 */
import type { CreateTemplateResult, TemplateDefinition, TemplateInfo, TemplateMessage } from "../provider/types.ts";
import type { AppClient } from "../bot/types.ts";
import { dayKey, fmtAmount, phoneKey, type AutomationSettings } from "./logic.ts";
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
    cancelled: number; sales: number;
    /** The day's ad spend is already subtracted (live function, catch-up 114). */
    profit: number;
    /** ad_account_spend_daily of the day (114). */
    ad_spend?: number;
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
    `المبيعات: ${fmtAmount(Number(s.sales))} — الإعلانات: ${fmtAmount(Number(s.ad_spend ?? 0))} — الربح التقريبي: ${fmtAmount(Number(s.profit))}`,
    Number(r.problems?.total) > 0 ? `⚠️ مشاكل مفتوحة: ${r.problems.total}` : "✅ لا مشاكل مفتوحة",
  ];
  if (staffErrors > 0) lines.push(`أخطاء وتأخيرات الفريق: ${staffErrors}`);
  if (siteUrl) lines.push(`التفاصيل: ${siteUrl.replace(/\/$/, "")}/admin/whatsapp/report?day=${r.day}`);
  return lines.join("\n");
}

/**
 * The owner's report when his 24 h window is closed (WhatsApp 131047): the
 * approved Utility template «zeina_daily_report» with the day's numbers and one
 * quick reply «عرض التقرير»; its tap brings the full text (handleOwnerMessage).
 */
export const REPORT_TEMPLATE = "zeina_daily_report";
export const REPORT_BUTTON = "عرض التقرير";
export const REPORT_TEMPLATE_BODY =
  "📊 تقرير زينة ليوم {{1}} جاهز: {{2}} طلبات، {{3}} مؤكدة، {{4}} مسلّمة، الربح التقريبي {{5}} أوقية.";
export const REPORT_TEMPLATE_EXAMPLES = ["2026-12-09", "25", "17", "13", "4481"];
/** Older than this since the owner's last message: the template, not the text (the window is 24 h). */
export const OWNER_WINDOW_MS = 23 * 60 * 60 * 1000;
const PAYLOAD = /^report:(\d{4}-\d{2}-\d{2})$/;

export const reportPayload = (day: string) => `report:${day}`;

export function reportTemplate(
  day: string,
  s: { orders: number; confirmed: number; delivered: number; profit?: number | null },
): TemplateMessage {
  const p = Number(s.profit);
  const profit = s.profit === undefined || s.profit === null || !Number.isFinite(p) ? "—" : String(Math.round(p));
  return {
    name: REPORT_TEMPLATE,
    language: "ar",
    bodyParams: [day, String(s.orders ?? 0), String(s.confirmed ?? 0), String(s.delivered ?? 0), profit],
    quickReplyPayloads: [reportPayload(day)],
  };
}

/** The day a tap asks for: the button's payload, else (the button text typed) the last report's day. */
export function reportDayFromTap(payload: string | null, text: string | null, lastReportOn: string | null): string | null {
  const m = payload ? PAYLOAD.exec(payload.trim()) : null;
  if (m) return m[1];
  if ((text ?? "").trim() === REPORT_BUTTON) return lastReportOn;
  return null;
}

/** supabase-js, for the reads that have no RPC (the owner's chat). */
// deno-lint-ignore no-explicit-any
type QueryDb = { from(table: string): { select(cols: string): any } };

/** When the owner last wrote to the business number (ISO), or null. */
export async function ownerLastInboundAt(db: unknown, phone: string): Promise<string | null> {
  const q = db as QueryDb;
  const key = phoneKey(phone);
  if (!key) return null;
  const { data: convs, error } = await q.from("wa_conversations").select("id").eq("wa_id", key);
  if (error) throw new Error(`owner chat: ${error.message}`);
  const ids = ((convs ?? []) as Array<{ id: string }>).map((c) => c.id);
  if (!ids.length) return null;
  const { data, error: e2 } = await q
    .from("wa_messages")
    .select("sent_at, created_at")
    .in("conversation_id", ids)
    .eq("direction", "in")
    .eq("is_history", false)
    .order("created_at", { ascending: false })
    .limit(1);
  if (e2) throw new Error(`owner last message: ${e2.message}`);
  const row = ((data ?? []) as Array<{ sent_at: string | null; created_at: string }>)[0];
  return row ? row.sent_at ?? row.created_at : null;
}

export type ReportDeps = SendDeps & {
  store: AutomationStore;
  siteUrl?: string;
  /** The raw database (supabase-js): the owner's last message, the tapped message. */
  db?: unknown;
  /** Next.js /api/cron/ad-spend-sync: fresh ad spend for the day before the report. */
  app?: Partial<Pick<AppClient, "syncAdSpend">>;
};

/** Is this number the owner's report number? */
export function isOwnerPhone(settings: Pick<AutomationSettings, "owner_report_phone">, waId: string | null | undefined): boolean {
  const owner = phoneKey(settings.owner_report_phone ?? null);
  return !!owner && phoneKey(waId ?? null) === owner;
}

async function buildReport(day: string, deps: ReportDeps): Promise<{ text: string; v2: DailyReportV2 | null; r: DailyReport | null }> {
  const v2 = (await deps.store.dailyReportV2?.(day)) as unknown as DailyReportV2 | null;
  if (v2?.summary) return { text: reportTextV2(v2, deps.siteUrl), v2, r: null };
  const r = (await deps.store.dailyReport!(day)) as unknown as DailyReport;
  return { text: reportText(r), v2: null, r };
}

/** Tick part: at the hour, once per day. */
export async function runReportTick(settings: AutomationSettings, deps: ReportDeps): Promise<Record<string, unknown>> {
  if (!settings.daily_report_enabled || !settings.owner_report_phone) return { state: "off" };
  const now = deps.now();
  const day = dayKey(now);
  if (new Date(now).getUTCHours() < settings.daily_report_hour) return { state: "not_yet" };
  if (settings.last_report_on && settings.last_report_on >= day) return { state: "done" };
  if (!deps.store.dailyReport || !deps.store.markReportSent) return { state: "unsupported" };
  if (!(await deps.store.markReportSent(day))) return { state: "done" };

  // Fresh ad spend first (otherwise only the analytics page syncs it); a failure never stops the report.
  let adSpendSync = "skipped";
  if (deps.app?.syncAdSpend) {
    try {
      const r = await deps.app.syncAdSpend(day);
      adSpendSync = r.ok ? "ok" : `failed: ${r.error ?? "unknown"}`;
    } catch (e) {
      adSpendSync = `failed: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (adSpendSync !== "ok") deps.log("report: ad spend sync failed, report built anyway", { day, result: adSpendSync });
  }

  const { text, v2, r } = await buildReport(day, deps);
  const template = reportTemplate(day, v2?.summary ?? { orders: r!.orders, confirmed: r!.confirmed, delivered: r!.delivered });

  // The owner's window: the template when his last message is older than 23 h (or there is none).
  let lastIn: string | null = null;
  let windowOpen = false;
  try {
    lastIn = deps.db ? await ownerLastInboundAt(deps.db, settings.owner_report_phone) : null;
    windowOpen = !!lastIn && now - Date.parse(lastIn) < OWNER_WINDOW_MS;
  } catch (e) {
    // Unknown: try the text; a 131047 still brings the template.
    windowOpen = true;
    deps.log("report: owner window unreadable, text first", { error: e instanceof Error ? e.message : String(e) });
  }

  const sent = await autoSend(
    {
      to: { phone: settings.owner_report_phone, userId: null },
      text,
      purpose: "daily_report",
      externalId: `report-${day}`,
      template,
      templateFirst: !windowOpen,
      extraRaw: { report_day: day },
    },
    settings,
    deps,
  );
  deps.log("report: done", { day, ok: sent.ok, via: sent.ok ? sent.via : null, reason: sent.ok ? null : sent.reason, windowOpen, lastIn, adSpendSync });
  return { state: sent.ok ? "sent" : sent.reason, via: sent.ok ? sent.via : null, adSpendSync, ...(sent.ok ? {} : { error: sent.error ?? null }) };
}

/**
 * A message from the owner's number: never the sales bot. A tap on «عرض التقرير»
 * (or that text typed) gets the full report of that day; anything else stays
 * in the inbox untouched.
 */
export async function handleOwnerMessage(
  input: { conversationId: string; messageId: string | null },
  settings: AutomationSettings,
  deps: ReportDeps,
): Promise<string> {
  if (!input.messageId || !deps.db || !settings.owner_report_phone) return "ignored";
  const { data, error } = await (deps.db as QueryDb).from("wa_messages").select("text, raw, direction").eq("id", input.messageId).limit(1);
  if (error) throw new Error(`owner message: ${error.message}`);
  const row = ((data ?? []) as Array<{ text: string | null; raw: Record<string, unknown> | null; direction: string }>)[0];
  if (!row || row.direction !== "in") return "ignored";
  const button = row.raw && typeof row.raw.button === "object" && row.raw.button ? (row.raw.button as Record<string, unknown>) : null;
  const payload = button && typeof button.payload === "string" ? button.payload : null;
  const day = reportDayFromTap(payload, row.text, settings.last_report_on ?? null);
  if (!day) return "not_a_report_tap";
  if (!deps.store.dailyReport) return "unsupported";
  const { text } = await buildReport(day, deps);
  const sent = await autoSend(
    {
      to: { phone: settings.owner_report_phone, userId: null },
      text,
      purpose: "daily_report",
      externalId: `report-view-${day}-${input.messageId}`,
      extraRaw: { report_day: day, on_tap: true },
    },
    settings,
    deps,
  );
  deps.log("report: full text on tap", { day, ok: sent.ok, reason: sent.ok ? null : sent.reason });
  return sent.ok ? "report_sent" : `report_${sent.reason}`;
}

/** wa-bot action report_template: the status of «zeina_daily_report» (ar); create submits it once. */
export async function ensureReportTemplate(
  provider: { listTemplates: () => Promise<TemplateInfo[]>; createTemplate: (def: TemplateDefinition) => Promise<CreateTemplateResult> },
  create: boolean,
): Promise<{ templates: Array<Pick<TemplateInfo, "language" | "status" | "category" | "body" | "buttons">>; created: CreateTemplateResult | null }> {
  const list = async () =>
    (await provider.listTemplates())
      .filter((t) => t.name === REPORT_TEMPLATE)
      .map((t) => ({ language: t.language, status: t.status, category: t.category, body: t.body, buttons: t.buttons }));
  let templates = await list();
  let created: CreateTemplateResult | null = null;
  if (create && !templates.some((t) => t.language === "ar")) {
    created = await provider.createTemplate({
      name: REPORT_TEMPLATE,
      language: "ar",
      category: "UTILITY",
      body: REPORT_TEMPLATE_BODY,
      bodyExamples: REPORT_TEMPLATE_EXAMPLES,
      quickReplies: [REPORT_BUTTON],
    });
    templates = await list();
  }
  return { templates, created };
}
