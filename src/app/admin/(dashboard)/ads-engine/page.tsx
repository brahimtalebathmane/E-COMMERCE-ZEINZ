import Link from "next/link";
import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS, hasPermission } from "@/lib/auth/permissions";
import { enforceAdminRoute } from "@/lib/auth/route-guard";
import { AdminPageHeader } from "@/components/admin/ui";
import { HEALTH_LABELS } from "@/lib/ads-engine/text";
import { loadEngineOverview } from "./load";
import { RecommendationsView } from "./RecommendationsView";

export const dynamic = "force-dynamic";

const STATUS_DOT: Record<string, string> = { green: "bg-emerald-500", yellow: "bg-amber-500", red: "bg-red-500", unknown: "bg-gray-400" };

/**
 * «التوصيات» — the ads engine's daily recommendations, sorted by impact, with
 * the health gate bar and the engine heartbeat. The engine only reads Meta;
 * approving here records the decision (and applies a product status change in
 * the app when the recommendation carries one).
 */
export default async function AdsEnginePage() {
  await enforceAdminRoute();
  const session = await assertPermission(PERMISSIONS.view_analytics);
  const o = await loadEngineOverview();
  const lastOk = o.heartbeat?.last_ok_at ? new Date(String(o.heartbeat.last_ok_at)) : null;
  const stale = !lastOk || Date.now() - lastOk.getTime() > 26 * 3_600_000;
  const priors = (((o.lastDone?.stats as { priors?: Record<string, unknown> } | null)?.priors) ?? o.settings.priors ?? null) as Record<string, unknown> | null;
  const latest = (o.settings.latest_products ?? null) as { products?: Record<string, unknown>[] } | null;
  const switches = (o.settings.switches ?? {}) as Record<string, boolean>;
  const accountHealth = o.health.filter((h) => h.scope === "account");
  const tokenKind = o.run?.token_kind ?? null;

  return (
    <div className="space-y-4">
      <AdminPageHeader
        title="توصيات الإعلانات"
        subtitle="محرك يقرأ حساب Meta وطلبات واتساب يوميًا ويقترح ما تفعله. لا يغيّر أي إعلان أو ميزانية بنفسه."
        actions={
          <Link href="/admin/ads-engine/performance" className="admin-btn-secondary">
            أداء المحرك
          </Link>
        }
      />

      <section className="admin-card flex flex-wrap items-center gap-x-5 gap-y-2 p-4 text-[13px]">
        <span className="flex items-center gap-2">
          <span className={`h-2.5 w-2.5 rounded-full ${stale ? "bg-red-500" : "bg-emerald-500"}`} />
          آخر تشغيل ناجح: {lastOk ? lastOk.toLocaleString("ar", { timeZone: "Africa/Nouakchott" }) : "لم يكتمل بعد"}
        </span>
        {accountHealth.map((h) => (
          <span key={h.check_key} className="flex items-center gap-1.5" title={JSON.stringify(h.detail ?? {})}>
            <span className={`h-2 w-2 rounded-full ${STATUS_DOT[h.status] ?? STATUS_DOT.unknown}`} />
            {HEALTH_LABELS[h.check_key] ?? h.check_key}
            {h.value != null ? <span className="text-muted">({h.value})</span> : null}
          </span>
        ))}
        {tokenKind === "marketing_get_only" ? <span className="text-amber-700">يقرأ بمفتاح التسويق (قراءة فقط)</span> : null}
        {!switches.analysis ? <span className="text-amber-700">التحليل متوقف في الإعدادات</span> : null}
      </section>

      <RecommendationsView
        recs={o.recs}
        productNames={o.productNames}
        canChangeStatus={hasPermission(session.access, PERMISSIONS.manage_products)}
        isOwner={session.access.isOwner}
        priors={priors}
        products={latest?.products ?? []}
        fx={o.fx.map((f) => ({ id: Number(f.id), purchased_on: String(f.purchased_on), usd_amount: Number(f.usd_amount), mru_paid: Number(f.mru_paid), note: f.note ? String(f.note) : null }))}
        runDate={o.lastDone?.run_date ? String(o.lastDone.run_date) : null}
      />
    </div>
  );
}
