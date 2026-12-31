import { notFound } from "next/navigation";
import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { enforceAdminRoute } from "@/lib/auth/route-guard";
import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import { createServiceClient } from "@/lib/supabase/service";
import { RULE_LABELS } from "@/lib/ads-engine/text";
import { OBJECTION_LABELS } from "@/lib/ads-engine/objections";

export const dynamic = "force-dynamic";

const mru = (v: unknown) => `${Math.round(Number(v) || 0).toLocaleString("en-US")} أوقية`;

/** A product seen by the engine: break-even margin, funnel, cross-product orders, learning status, objections, recommendations. */
export default async function EngineProductPage({ params }: { params: Promise<{ id: string }> }) {
  await enforceAdminRoute();
  await assertPermission(PERMISSIONS.view_analytics);
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const db = createServiceClient();
  const [{ data: product }, { data: latest }, { data: ads }, { data: recs }, { data: obj }] = await Promise.all([
    db.from("products").select("id, name_ar, name_fr, test_status, price, discount_price, cost_price, ad_destination").eq("id", id).maybeSingle(),
    db.from("engine_settings").select("value").eq("key", "latest_products").maybeSingle(),
    db.from("meta_ads").select("ad_id, name, adset_id, effective_status, format, concept_key").eq("product_id", id),
    db.from("engine_recommendations").select("id, rec_date, rule, action, text_ar, status, impact_mru_day").eq("product_id", id).eq("run_kind", "live").order("rec_date", { ascending: false }).limit(15),
    db.from("engine_objections").select("counts, main_objection, sample_size, source, period_start, period_end").eq("product_id", id).order("created_at", { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (!product) notFound();
  const summary = ((latest?.value as { products?: Record<string, unknown>[] } | null)?.products ?? []).find((p) => p.product_id === id) ?? null;
  const adsetIds = [...new Set((ads ?? []).map((a) => a.adset_id).filter(Boolean))] as string[];
  const { data: snaps } = adsetIds.length
    ? await db.from("meta_adset_snapshots").select("adset_id, name, snapshot_date, effective_status, learning_stage_info, optimization_goal, daily_budget_usd").in("adset_id", adsetIds).order("snapshot_date", { ascending: false }).limit(200)
    : { data: [] };
  const latestSnap = new Map<string, Record<string, unknown>>();
  for (const s of snaps ?? []) if (!latestSnap.has(String(s.adset_id))) latestSnap.set(String(s.adset_id), s);
  const name = String(product.name_ar || product.name_fr || "منتج");
  const margin = (Number(product.discount_price) || Number(product.price) || 0) - (Number(product.cost_price) || 0);

  return (
    <div className="space-y-4">
      <AdminPageHeader title={name} subtitle={product.ad_destination === "whatsapp_only" ? "إعلانات واتساب فقط" : "صفحة هبوط"} back={{ href: "/admin/ads-engine", label: "توصيات الإعلانات" }} />
      <AdminCard title="هامش التعادل">
        {summary?.break_even_margin != null ? (
          <p className="text-[14px]">
            أقل هامش لا يخسر بتكلفة الطلب الحالية للحساب: <strong>{mru(summary.break_even_margin)}</strong>. هامشك الحالي {mru(margin)}
            {margin >= Number(summary.break_even_margin) ? " يغطيه." : " لا يغطيه."}
          </p>
        ) : (
          <p className="text-[13px] text-muted">يظهر بعد أول دورة تحليل يكون فيها المنتج معلنًا عنه.</p>
        )}
      </AdminCard>
      {summary ? (
        <AdminCard title="القمع (آخر 14 يومًا)">
          <div className="grid grid-cols-2 gap-3 text-[13px] sm:grid-cols-5">
            <div><p className="text-muted">محادثات</p><p className="text-lg font-semibold">{String(summary.conversations_14d)}</p></div>
            <div><p className="text-muted">طلبات مسجلة</p><p className="text-lg font-semibold">{String(summary.orders_14d)}</p></div>
            <div><p className="text-muted">مؤكدة</p><p className="text-lg font-semibold">{String(summary.confirmed_14d)}</p></div>
            <div><p className="text-muted">مسلّمة</p><p className="text-lg font-semibold">{String(summary.delivered_14d)}</p></div>
            <div><p className="text-muted">إيراد منتجات أخرى</p><p className="text-lg font-semibold">{mru(summary.cross_revenue_14d)}</p></div>
          </div>
          <p className="mt-3 text-[12px] text-muted">
            معدل التأكيد {String(summary.p_confirm)}٪ · التسليم {String(summary.p_deliver)}٪ · طلب لكل محادثة {String(summary.orders_per_conversation)}٪ · أقصى تكلفة للطلب {mru(summary.cpa_max)} · احتمال الربح {String(summary.prob_profit)}٪
          </p>
        </AdminCard>
      ) : null}
      <AdminCard title="المجموعات الإعلانية وحالة التعلم">
        {latestSnap.size === 0 ? (
          <p className="text-[13px] text-muted">لا مجموعات مرتبطة بعد.</p>
        ) : (
          <ul className="space-y-1 text-[13px]">
            {[...latestSnap.values()].map((s) => (
              <li key={String(s.adset_id)}>
                {String(s.name ?? s.adset_id)} — {String((s.learning_stage_info as { status?: string } | null)?.status ?? "—")} · {String(s.optimization_goal ?? "")} · {String(s.effective_status ?? "")}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-[12px] text-muted">حالة التعلم للعلم فقط ولا تمنع التوصيات.</p>
      </AdminCard>
      {obj ? (
        <AdminCard title="اعتراض الزبائن الرئيسي">
          <p className="text-[14px]">
            {OBJECTION_LABELS[String(obj.main_objection)] ?? String(obj.main_objection)} ({String(obj.sample_size)} محادثة لم تصل للتأكيد، {String(obj.period_start)} إلى {String(obj.period_end)})
          </p>
          <p className="mt-1 text-[12px] text-muted">
            {Object.entries((obj.counts ?? {}) as Record<string, number>)
              .filter(([, v]) => v > 0)
              .map(([k, v]) => `${OBJECTION_LABELS[k] ?? k}: ${v}`)
              .join(" · ")}
          </p>
        </AdminCard>
      ) : null}
      <AdminCard title="آخر التوصيات">
        <ul className="space-y-1.5 text-[13px]">
          {(recs ?? []).length === 0 ? <li className="text-muted">لا توصيات بعد.</li> : null}
          {(recs ?? []).map((r) => (
            <li key={String(r.id)}>
              <span className="text-muted">{String(r.rec_date)} · {RULE_LABELS[String(r.rule)] ?? String(r.rule)} · </span>
              <span className="font-semibold">{String(r.action)}</span> <span className="text-muted">({String(r.status)})</span>
            </li>
          ))}
        </ul>
      </AdminCard>
    </div>
  );
}
