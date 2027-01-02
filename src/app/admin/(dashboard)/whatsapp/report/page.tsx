import Link from "next/link";
import type { ReactNode } from "react";
import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { AdminCard, AdminKpiTile, AdminPageHeader } from "@/components/admin/ui";
import { CANCEL_REASONS } from "@/lib/automation/logic";
import { WhatsAppTabs } from "../WhatsAppTabs";
import { WaLinkButtons } from "../WaLinkButtons";
import { enforceAdminRoute } from "@/lib/auth/route-guard";
import { todayReportCached } from "@/lib/reports/daily-report-cache";

export const dynamic = "force-dynamic";

/** automation_daily_report_v2 (105). Section 10 of the owner brief, in its order. */
type Row = Record<string, unknown> & { id?: string; code?: string | null; product?: string | null; conversation_id?: string | null };
type Report = {
  day: string;
  thresholds: { reply_min: number; unassigned_min: number; pending_h: number; cash_days: number; stale_h: number };
  summary: { orders: number; confirmed: number; confirmation_rate: number | null; delivered: number; delivery_rate: number | null; cancelled: number; sales: number; profit: number };
  problems: Record<"needs_attention" | "voice" | "call_list" | "unaccepted" | "overdue_postponed" | "awaiting_payment" | "old_pending", Row[]> &
    Partial<Record<"no_answer" | "postponed", Row[]>> & { total: number };
  staff: Record<
    "slow_replies" | "waiting_now" | "unassigned" | "price_edits" | "cancels_without_reason" | "shipped_incomplete" | "stock_negative" | "stock_missing" | "agent_cash_late" | "stale",
    Row[]
  >;
  agents: Array<{ id: string; name: string; accepted: number; delivered: number; cancelled: number; no_answer: number; postponed: number; cash_due: number; fees_due: number }>;
  cancellations: { by_reason: Record<string, number>; list: Row[] };
  negotiation: Array<{ product_id: string; product_name: string; orders: number; avg_discount: number }>;
  video?: Array<{ product_name: string; with_video: number; with_video_confirmed: number; with_video_delivered: number; without_video: number; without_video_confirmed: number; without_video_delivered: number }>;
};

const REASON: Record<string, string> = { ...Object.fromEntries(CANCEL_REASONS.map((r) => [r.code, r.title])), unknown: "غير محدد" };
const SOURCE: Record<string, string> = { customer: "الزبون", agent: "المندوب", staff: "الفريق", auto: "تلقائي" };
const STATUS: Record<string, string> = { pending: "قيد الانتظار", no_answer: "لا يرد", customer_postponed: "مؤجل", confirmed: "مؤكد" };
const pct = (v: number | null) => (v === null || v === undefined ? "—" : `${v}%`);
const money = (v: unknown) => `${Number(v ?? 0).toLocaleString("en-US")} أوقية`;
const when = (v: unknown) => {
  if (typeof v !== "string") return "";
  const d = new Date(v);
  return `${d.getUTCDate()}/${d.getUTCMonth() + 1} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
};
const orderHref = (id: unknown) => `/admin/orders?open=${String(id)}`;
const chatHref = (id: unknown) => `/admin/whatsapp/${String(id)}`;
const code = (r: Row) => (r.code ? `#${r.code}` : r.id ? `#${String(r.id).slice(0, 6).toUpperCase()}` : "");

function Section({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <AdminCard>
      <h2 className="admin-section-title mb-3 flex items-center gap-2.5">
        <span aria-hidden className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-brand-soft text-[13px] font-bold text-brand tabular-nums">
          {n}
        </span>
        {title}
      </h2>
      <div className="space-y-4">{children}</div>
    </AdminCard>
  );
}

/** Conversation id → wa_id, for the «فتح في واتساب» buttons. */
type WaIds = Record<string, string | null>;

/** One list of rows; each opens the order (or the chat). Empty lists are hidden unless `always`. With `wa`, each row also gets «فتح في واتساب» (and «اتصال» with `call`). */
function Items({ title, rows, render, chat, always, wa, call }: { title: string; rows: Row[]; render: (r: Row) => ReactNode; chat?: boolean; always?: boolean; wa?: WaIds; call?: boolean }) {
  if (!rows?.length && !always) return null;
  return (
    <div>
      <h3 className="mb-1 text-sm font-semibold">
        {title} <span className="text-muted">({rows?.length ?? 0})</span>
      </h3>
      {rows?.length ? (
        <ul className="space-y-1 text-sm">
          {rows.map((r, i) => {
            const href = chat || (!r.id && r.conversation_id) ? (r.conversation_id ? chatHref(r.conversation_id) : null) : r.id ? orderHref(r.id) : null;
            const waId = wa && r.conversation_id ? wa[r.conversation_id] : null;
            return (
              <li key={`${String(r.id ?? r.conversation_id ?? "")}-${i}`} className="flex flex-wrap items-center gap-2 rounded-xl bg-fill px-3 py-2">
                <div className="min-w-0 flex-1">
                  {href ? (
                    <Link href={href} className="block hover:underline">
                      {render(r)}
                    </Link>
                  ) : (
                    render(r)
                  )}
                </div>
                {waId ? <WaLinkButtons waId={waId} call={call} /> : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-sm text-muted">لا شيء.</p>
      )}
    </div>
  );
}

async function loadReport(day: string, today: string): Promise<{ data: unknown; error: { message: string } | null }> {
  if (day !== today) {
    const { data, error } = await createServiceClient().rpc("automation_daily_report_v2", { p_day: day });
    return { data, error: error ? { message: error.message } : null };
  }
  try {
    return { data: await todayReportCached(day), error: null };
  } catch (e) {
    return { data: null, error: { message: e instanceof Error ? e.message : String(e) } };
  }
}

export default async function DailyReportPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await enforceAdminRoute();
  await assertPermission(PERMISSIONS.view_orders);
  const sp = await searchParams;
  const today = new Date().toISOString().slice(0, 10);
  const day = typeof sp.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(sp.day) ? sp.day : today;
  const supabase = createServiceClient();
  const [{ data, error }, video] = await Promise.all([
    loadReport(day, today),
    // 106 (section 7); before 106 the section says there is no data.
    supabase.rpc("automation_report_video", { p_day: day }),
  ]);
  const r = data ? ({ ...(data as Report), video: video.error ? [] : ((video.data ?? []) as Report["video"]) } as Report) : null;
  // The open chats' numbers, for «فتح في واتساب» (the report itself carries only names).
  const wa: WaIds = {};
  const convIds = r?.problems
    ? [...new Set([...(r.problems.needs_attention ?? []), ...(r.problems.voice ?? []), ...(r.problems.call_list ?? []), ...(r.problems.no_answer ?? [])].map((x) => x.conversation_id).filter((x): x is string => typeof x === "string"))]
    : [];
  if (convIds.length) {
    const { data: convs } = await supabase.from("wa_conversations").select("id, wa_id").in("id", convIds);
    for (const c of (convs ?? []) as Array<{ id: string; wa_id: string | null }>) wa[c.id] = c.wa_id;
  }

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="التقرير اليومي"
        subtitle="ملخص اليوم، المشاكل المفتوحة، أخطاء الفريق، المندوبون، الإلغاءات، التفاوض (توقيت نواكشوط). كل سطر يفتح طلبه أو محادثته. حدود التأخير تُعدَّل في صفحة الأتمتة."
      />
      <WhatsAppTabs active="report" />
      <form className="flex flex-wrap items-end gap-2">
        <label className="block space-y-1 text-xs font-semibold">
          اليوم
          <input type="date" name="day" defaultValue={day} max={today} dir="ltr" className="admin-input" />
        </label>
        <button type="submit" className="admin-btn-primary">
          عرض
        </button>
      </form>
      {error || !r?.summary ? (
        <AdminCard>
          <p className="admin-alert-error">تعذّر تحميل التقرير{error ? `: ${error.message}` : ""}.</p>
        </AdminCard>
      ) : (
        <ReportBody r={r} wa={wa} />
      )}
    </div>
  );
}

function ReportBody({ r, wa }: { r: Report; wa: WaIds }) {
  const s = r.summary;
  const p = r.problems;
  const st = r.staff;
  const t = r.thresholds;
  return (
    <>
      <Section n={1} title="الملخص">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7">
          <AdminKpiTile label="طلبات جديدة" value={String(s.orders)} />
          <AdminKpiTile label="نسبة التأكيد" value={pct(s.confirmation_rate)} hint={`${s.confirmed} مؤكدة`} />
          <AdminKpiTile label="مسلّمة" value={String(s.delivered)} />
          <AdminKpiTile label="نسبة التسليم" value={pct(s.delivery_rate)} />
          <AdminKpiTile label="ملغاة" value={String(s.cancelled)} />
          <AdminKpiTile label="المبيعات" value={money(s.sales)} emphasize />
          <AdminKpiTile label="الربح التقريبي" value={money(s.profit)} />
        </div>
      </Section>

      <Section n={2} title={`المشاكل المفتوحة (${p.total})`}>
        {p.total === 0 ? <p className="text-sm text-muted">لا مشاكل مفتوحة.</p> : null}
        <Items title="محادثات تنتظر شخصاً" rows={p.needs_attention} chat wa={wa} render={(x) => <>{String(x.name ?? "")} — {String(x.reason ?? "")} · {when(x.since)}</>} />
        <Items title="رسائل صوتية بلا رد" rows={p.voice} chat wa={wa} render={(x) => <>{String(x.name ?? "")} · {when(x.since)}</>} />
        <Items title="قائمة الاتصال (لم يُتصل بهم)" rows={p.call_list} wa={wa} call render={(x) => <>{code(x)} {x.product} — {String(x.customer ?? "")} · {when(x.since)}</>} />
        <Items
          title="لا يرد"
          rows={p.no_answer ?? []}
          wa={wa}
          call
          render={(x) => (
            <>
              {code(x)} {x.product} — {String(x.customer ?? "")} · {x.confirmed ? "مؤكد · " : ""}محاولات {String(x.attempts ?? 1)}
              {x.auto_cancel_at ? ` · يُلغى ${when(x.auto_cancel_at)}` : ""}
            </>
          )}
        />
        <Items
          title="مؤجل"
          rows={p.postponed ?? []}
          render={(x) => (
            <>
              {code(x)} {x.product} — {String(x.customer ?? "")} · {x.confirmed ? "مؤكد · " : ""}
              {x.reminder_failed ? "لم يصل التذكير" : x.remind_at ? `التذكير ${when(x.remind_at)}` : x.until ? `الموعد ${when(x.until)}` : ""}
              {x.auto_cancel_at ? ` · يُلغى ${when(x.auto_cancel_at)}` : ""}
            </>
          )}
        />
        <Items title="مؤكدة بلا مندوب" rows={p.unaccepted} render={(x) => <>{code(x)} {x.product} — {String(x.area ?? "")} · {when(x.confirmed_at)}</>} />
        <Items title="مؤجلة فات موعدها" rows={p.overdue_postponed} render={(x) => <>{code(x)} {x.product} — {when(x.until)} · {String(x.agent ?? "بلا مندوب")}</>} />
        <Items title="دفع الداخل لم يُؤكَّد" rows={p.awaiting_payment} render={(x) => <>{code(x)} {x.product} — {money(x.total)} · {String(x.area ?? "")}</>} />
        <Items title={`قيد الانتظار أكثر من ${t.pending_h} ساعة`} rows={p.old_pending} render={(x) => <>{code(x)} {x.product} — {String(x.customer ?? "")} · {when(x.ordered_at)}</>} />
      </Section>

      <Section n={3} title="أخطاء الفريق وتأخيراته">
        <Items title={`رد بشري بعد أكثر من ${t.reply_min} دقيقة`} rows={st.slow_replies} chat render={(x) => <>{String(x.name ?? "")} — {String(x.minutes)} دقيقة · {when(x.replied_at)}</>} />
        <Items title="محادثات تنتظر الآن" rows={st.waiting_now} chat render={(x) => <>{String(x.name ?? "")} — منذ {String(x.minutes)} دقيقة</>} />
        <Items title={`مؤكد دون تعيين أكثر من ${t.unassigned_min} دقيقة`} rows={st.unassigned} render={(x) => <>{code(x)} {x.product} — {String(x.minutes)} دقيقة · أكّده {String(x.confirmed_by ?? "—")}</>} />
        <Items title="تعديلات السعر" rows={st.price_edits} render={(x) => <>{code(x)} {x.product} — {money(x.old_total)} ← {money(x.new_total)} · {String(x.by ?? "—")}</>} />
        <Items title="إلغاء بلا سبب ولا ملاحظة" rows={st.cancels_without_reason} render={(x) => <>{code(x)} {x.product} · {String(x.by ?? "—")}</>} />
        <Items
          title="شحن بلا مندوب أو بلا تكلفة"
          rows={st.shipped_incomplete}
          render={(x) => <>{code(x)} {x.product} — {[x.no_agent ? "بلا مندوب" : "", x.no_cost ? "بلا تكلفة" : ""].filter(Boolean).join("، ")} · {String(x.by ?? "—")}</>}
        />
        <Items title="مخزون سالب" rows={st.stock_negative} render={(x) => <>{x.product} — {String(x.on_hand)}</>} />
        <Items title="شُحن دون خصم من المخزون" rows={st.stock_missing} render={(x) => <>{code(x)} {x.product}</>} />
        <Items title={`نقد عند المندوب أكثر من ${t.cash_days} يوم`} rows={st.agent_cash_late} render={(x) => <>{String(x.agent ?? "")} — {money(x.amount)} ({String(x.orders)} طلب) · منذ {when(x.oldest)}</>} />
        <Items title={`بلا تحديث أكثر من ${t.stale_h} ساعة`} rows={st.stale} render={(x) => <>{code(x)} {x.product} — {STATUS[String(x.status)] ?? String(x.status)} · {String(x.hours)} ساعة</>} />
        {Object.values(st).every((v) => !v?.length) ? <p className="text-sm text-muted">لا أخطاء ولا تأخيرات.</p> : null}
      </Section>

      <Section n={4} title="المندوبون">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <thead className="admin-eyebrow">
              <tr>
                {["المندوب", "قبل", "سلّم", "ألغى", "لا يرد", "أجّل", "النقد المستحق عليه", "رسومه"].map((h) => (
                  <th key={h} className="p-2 text-start">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {r.agents.map((a) => (
                <tr key={a.id} className="border-t border-line">
                  <td className="p-2">{a.name}</td>
                  {[a.accepted, a.delivered, a.cancelled, a.no_answer, a.postponed].map((v, i) => (
                    <td key={i} className="p-2 tabular-nums">
                      {v}
                    </td>
                  ))}
                  <td className="p-2 tabular-nums">{money(a.cash_due)}</td>
                  <td className="p-2 tabular-nums">{money(a.fees_due)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section n={5} title="الإلغاءات حسب السبب">
        {Object.keys(r.cancellations.by_reason ?? {}).length === 0 ? (
          <p className="text-sm text-muted">لا إلغاءات.</p>
        ) : (
          <ul className="flex flex-wrap gap-2 text-sm">
            {Object.entries(r.cancellations.by_reason).map(([k, n]) => (
              <li key={k} className="rounded-full bg-fill px-3 py-1.5 font-medium">
                {REASON[k] ?? k}: <span className="tabular-nums">{n}</span>
              </li>
            ))}
          </ul>
        )}
        <Items
          title="التفاصيل والملاحظات"
          rows={r.cancellations.list}
          render={(x) => (
            <>
              {code(x)} {x.product} — {REASON[String(x.reason)] ?? String(x.reason)}
              {x.source ? ` · ${SOURCE[String(x.source)] ?? String(x.source)}` : ""}
              {x.agent ? ` · ${String(x.agent)}` : ""}
              {x.note ? <span className="block text-muted">«{String(x.note)}»</span> : <span className="block text-danger">بلا ملاحظة</span>}
            </>
          )}
        />
      </Section>

      <Section n={6} title="التفاوض">
        {r.negotiation.length === 0 ? (
          <p className="text-sm text-muted">لا طلبات مخفّضة.</p>
        ) : (
          <ul className="space-y-1 text-sm">
            {r.negotiation.map((d) => (
              <li key={d.product_id} className="flex justify-between gap-2">
                <span>{d.product_name}</span>
                <span className="tabular-nums">
                  {d.orders} طلب · خصم متوسط {money(d.avg_discount)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section n={7} title="مقارنة فيديو الاستخدام">
        {!r.video?.length ? (
          <p className="text-sm text-muted">لا بيانات (يعمل بعد تفعيل مفتاح فيديو الاستخدام).</p>
        ) : (
          <ul className="space-y-1 text-sm">
            {r.video.map((v) => (
              <li key={v.product_name} className="flex flex-wrap justify-between gap-2">
                <span>{v.product_name}</span>
                <span className="tabular-nums">
                  مع الفيديو: {v.with_video} طلب، {v.with_video_confirmed} مؤكدة، {v.with_video_delivered} مسلّمة · بدونه: {v.without_video} طلب، {v.without_video_confirmed} مؤكدة،{" "}
                  {v.without_video_delivered} مسلّمة
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}
