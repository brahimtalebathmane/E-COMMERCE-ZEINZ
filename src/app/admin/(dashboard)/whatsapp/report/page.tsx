import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { AdminCard, AdminKpiTile, AdminPageHeader } from "@/components/admin/ui";
import { CANCEL_REASONS } from "@/lib/automation/logic";
import { WhatsAppTabs } from "../WhatsAppTabs";

export const dynamic = "force-dynamic";

type Report = {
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
  discounted: Array<{ product_id: string; product_name: string; orders: number; avg_discount: number }>;
  agents: Array<{ id: string; name: string; cash_held: number; fees_due: number; delivered_today: number }>;
  cash_held_total: number;
  fees_due_total: number;
};

const REASON: Record<string, string> = { ...Object.fromEntries(CANCEL_REASONS.map((r) => [r.code, r.title])), unknown: "غير محدد" };
const pct = (v: number | null) => (v === null || v === undefined ? "—" : `${v}%`);
const money = (v: number) => `${Number(v).toLocaleString("en-US")} أوقية`;

export default async function DailyReportPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await assertPermission(PERMISSIONS.view_orders);
  const sp = await searchParams;
  const today = new Date().toISOString().slice(0, 10);
  const day = typeof sp.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(sp.day) ? sp.day : today;
  const { data, error } = await createServiceClient().rpc("automation_daily_report", { p_day: day });
  const r = data as Report | null;

  return (
    <div className="space-y-6">
      <AdminPageHeader title="التقرير اليومي" subtitle="التأكيد والتسليم والإلغاء والتوصيل ليوم واحد (توقيت نواكشوط). رسالة الملخص للمالك على واتساب تعمل فقط عند تفعيل مفتاحها." />
      <WhatsAppTabs active="report" />
      <form className="flex items-end gap-2">
        <label className="block space-y-1 text-xs font-semibold">
          اليوم
          <input type="date" name="day" defaultValue={day} max={today} dir="ltr" className="admin-input" />
        </label>
        <button type="submit" className="min-h-[40px] rounded-xl bg-[var(--foreground)] px-4 text-sm font-semibold text-[var(--background)]">
          عرض
        </button>
      </form>
      {error || !r ? (
        <AdminCard>
          <p className="text-sm text-[var(--danger)]">تعذّر تحميل التقرير{error ? `: ${error.message}` : ""}.</p>
        </AdminCard>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <AdminKpiTile label="الطلبات" value={String(r.orders)} />
            <AdminKpiTile label="نسبة التأكيد" value={pct(r.confirmation_rate)} hint={`${r.confirmed} مؤكدة`} />
            <AdminKpiTile label="نسبة التسليم" value={pct(r.delivery_rate)} hint={`${r.delivered} مسلّمة`} />
            <AdminKpiTile label="ملغاة" value={String(r.cancelled)} />
            <AdminKpiTile label="مؤجلة الآن" value={String(r.postponed)} />
            <AdminKpiTile label="لم يقبلها مندوب" value={String(r.unaccepted)} />
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <AdminCard>
              <h2 className="mb-2 font-semibold">الإلغاءات حسب السبب</h2>
              {Object.keys(r.cancellations_by_reason ?? {}).length === 0 ? (
                <p className="text-sm text-[var(--muted)]">لا إلغاءات.</p>
              ) : (
                <ul className="space-y-1 text-sm">
                  {Object.entries(r.cancellations_by_reason).map(([k, n]) => (
                    <li key={k} className="flex justify-between">
                      <span>{REASON[k] ?? k}</span>
                      <span className="tabular-nums">{n}</span>
                    </li>
                  ))}
                </ul>
              )}
            </AdminCard>

            <AdminCard>
              <h2 className="mb-2 font-semibold">الطلبات المخفّضة ومتوسط الخصم</h2>
              {(r.discounted ?? []).length === 0 ? (
                <p className="text-sm text-[var(--muted)]">لا طلبات مخفّضة.</p>
              ) : (
                <ul className="space-y-1 text-sm">
                  {r.discounted.map((d) => (
                    <li key={d.product_id} className="flex justify-between gap-2">
                      <span>{d.product_name}</span>
                      <span className="tabular-nums">
                        {d.orders} طلب · خصم متوسط {money(d.avg_discount)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </AdminCard>
          </div>

          <AdminCard>
            <h2 className="mb-2 font-semibold">المندوبون: النقد المستحق ورسوم التوصيل</h2>
            <table className="w-full text-sm">
              <thead className="text-xs text-[var(--muted)]">
                <tr>
                  <th className="p-2 text-start">المندوب</th>
                  <th className="p-2 text-start">سلّم اليوم</th>
                  <th className="p-2 text-start">النقد المستحق عليه</th>
                  <th className="p-2 text-start">رسوم التوصيل المستحقة له</th>
                </tr>
              </thead>
              <tbody>
                {(r.agents ?? []).map((a) => (
                  <tr key={a.id} className="border-t border-[var(--accent-muted)]">
                    <td className="p-2">{a.name}</td>
                    <td className="p-2 tabular-nums">{a.delivered_today}</td>
                    <td className="p-2 tabular-nums">{money(a.cash_held)}</td>
                    <td className="p-2 tabular-nums">{money(a.fees_due)}</td>
                  </tr>
                ))}
                <tr className="border-t border-[var(--accent-muted)] font-semibold">
                  <td className="p-2">المجموع</td>
                  <td className="p-2" />
                  <td className="p-2 tabular-nums">{money(r.cash_held_total)}</td>
                  <td className="p-2 tabular-nums">{money(r.fees_due_total)}</td>
                </tr>
              </tbody>
            </table>
          </AdminCard>
        </>
      )}
    </div>
  );
}
