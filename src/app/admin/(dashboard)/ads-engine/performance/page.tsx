import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { enforceAdminRoute } from "@/lib/auth/route-guard";
import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import { createServiceClient } from "@/lib/supabase/service";
import { RULE_LABELS } from "@/lib/ads-engine/text";

export const dynamic = "force-dynamic";

type Row = {
  rule: string;
  run_kind: string;
  status: string;
  holdout: boolean;
  forecast_prob: number | null;
  impact_mru_day: number | null;
  outcome_14d: { brier?: number; event_profitable?: number; delta_profit_per_day?: number } | null;
  outcome_7d: { delta_profit_per_day?: number } | null;
  outcome_hit: boolean | null;
};

/** «أداء المحرك»: accuracy per rule, Brier score and skill score, expected vs actual impact, heartbeat, runs. */
export default async function EnginePerformancePage() {
  await enforceAdminRoute();
  await assertPermission(PERMISSIONS.view_analytics);
  const db = createServiceClient();
  const rows: Row[] = [];
  for (let from = 0; from < 20000; from += 1000) {
    const { data } = await db
      .from("engine_recommendations")
      .select("rule, run_kind, status, holdout, forecast_prob, impact_mru_day, outcome_14d, outcome_7d, outcome_hit")
      .neq("status", "superseded")
      .range(from, from + 999);
    rows.push(...((data ?? []) as Row[]));
    if (!data || data.length < 1000) break;
  }
  const [{ data: hb }, { data: runs }] = await Promise.all([
    db.from("system_heartbeats").select("last_ok_at, last_error_at, last_error, runs, failures").eq("job", "ads-engine").maybeSingle(),
    db.from("engine_runs").select("id, kind, run_date, status, token_kind, started_at, finished_at, error").order("id", { ascending: false }).limit(15),
  ]);

  const kinds = ["live", "backtest"] as const;
  const tables = kinds.map((kind) => {
    const list = rows.filter((r) => r.run_kind === kind);
    const byRule = new Map<string, Row[]>();
    for (const r of list) byRule.set(r.rule, [...(byRule.get(r.rule) ?? []), r]);
    const scored = list.filter((r) => r.outcome_14d?.brier != null);
    const brier = scored.length ? scored.reduce((s, r) => s + Number(r.outcome_14d?.brier), 0) / scored.length : null;
    const base = scored.length ? scored.reduce((s, r) => s + Number(r.outcome_14d?.event_profitable ?? 0), 0) / scored.length : null;
    const ref = base != null ? base * (1 - base) : null;
    const bss = brier != null && ref ? 1 - brier / ref : null;
    return {
      kind,
      total: list.length,
      brier,
      bss,
      scored: scored.length,
      rules: [...byRule.entries()].map(([rule, rs]) => {
        const hits = rs.filter((r) => r.outcome_hit != null);
        const withOutcome = rs.filter((r) => r.outcome_7d?.delta_profit_per_day != null);
        return {
          rule,
          n: rs.length,
          approved: rs.filter((r) => r.status === "approved").length,
          rejected: rs.filter((r) => r.status === "rejected").length,
          withheld: rs.filter((r) => r.holdout).length,
          accuracy: hits.length ? hits.filter((r) => r.outcome_hit).length / hits.length : null,
          expected: rs.length ? rs.reduce((s, r) => s + Number(r.impact_mru_day ?? 0), 0) / rs.length : null,
          actual: withOutcome.length ? withOutcome.reduce((s, r) => s + Number(r.outcome_7d?.delta_profit_per_day ?? 0), 0) / withOutcome.length : null,
        };
      }),
    };
  });
  const lastOk = hb?.last_ok_at ? new Date(String(hb.last_ok_at)) : null;
  const stale = !lastOk || Date.now() - lastOk.getTime() > 26 * 3_600_000;
  const f = (v: number | null, d = 0) => (v == null ? "—" : v.toFixed(d));

  return (
    <div className="space-y-4">
      <AdminPageHeader title="أداء المحرك" back={{ href: "/admin/ads-engine", label: "توصيات الإعلانات" }} />
      <AdminCard title="نبض المحرك">
        <p className="flex items-center gap-2 text-[13px]">
          <span className={`h-2.5 w-2.5 rounded-full ${stale ? "bg-red-500" : "bg-emerald-500"}`} />
          آخر تشغيل يومي ناجح: {lastOk ? lastOk.toLocaleString("ar", { timeZone: "Africa/Nouakchott" }) : "لم يكتمل بعد"}
          {hb?.last_error ? <span className="text-red-700"> — آخر خطأ: {String(hb.last_error).slice(0, 120)}</span> : null}
        </p>
      </AdminCard>
      {tables.map((t) => (
        <AdminCard key={t.kind} title={t.kind === "live" ? "التوصيات الحية" : "الاختبار الرجعي (أرقام Meta النهائية)"} noPadding>
          <p className="px-4 pt-3 text-[13px] text-muted">
            {t.total} توصية · Brier {f(t.brier, 3)} · مهارة Brier {f(t.bss, 2)} ({t.scored} مقيّمة بعد 14 يومًا)
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-[12px]">
              <thead className="text-muted">
                <tr className="border-b border-line text-right">
                  <th className="p-2">القاعدة</th>
                  <th className="p-2">العدد</th>
                  <th className="p-2">موافقة / رفض</th>
                  <th className="p-2">محجوبة للمقارنة</th>
                  <th className="p-2">الدقة</th>
                  <th className="p-2">الأثر المتوقع/يوم</th>
                  <th className="p-2">الفرق الفعلي/يوم (7 أيام)</th>
                </tr>
              </thead>
              <tbody>
                {t.rules.map((r) => (
                  <tr key={r.rule} className="border-b border-line">
                    <td className="p-2">{RULE_LABELS[r.rule] ?? r.rule}</td>
                    <td className="p-2">{r.n}</td>
                    <td className="p-2">
                      {r.approved} / {r.rejected}
                    </td>
                    <td className="p-2">{r.withheld}</td>
                    <td className="p-2">{r.accuracy == null ? "—" : `${Math.round(r.accuracy * 100)}٪`}</td>
                    <td className="p-2">{f(r.expected)}</td>
                    <td className="p-2">{f(r.actual)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </AdminCard>
      ))}
      <AdminCard title="آخر التشغيلات" noPadding>
        <ul className="divide-y divide-line text-[12px]">
          {(runs ?? []).map((r) => (
            <li key={String(r.id)} className="flex flex-wrap gap-3 px-4 py-2">
              <span>#{String(r.id)}</span>
              <span>{String(r.kind)}</span>
              <span>{String(r.run_date)}</span>
              <span>{String(r.status)}</span>
              <span className="text-muted">{r.token_kind ? String(r.token_kind) : ""}</span>
              {r.error ? <span className="text-red-700">{String(r.error).slice(0, 120)}</span> : null}
            </li>
          ))}
        </ul>
      </AdminCard>
    </div>
  );
}
