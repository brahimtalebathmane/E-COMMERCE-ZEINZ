"use client";

import Link from "next/link";
import { useMemo, useState, useTransition } from "react";
import { toast } from "sonner";
import { AdminCard } from "@/components/admin/ui";
import { FAMILY_LABELS, RULE_LABELS } from "@/lib/ads-engine/text";
import { addFxPurchaseAction, decideRecommendationAction } from "./actions";
import type { RecRow } from "./load";

type Props = {
  recs: RecRow[];
  productNames: Record<string, string>;
  canChangeStatus: boolean;
  isOwner: boolean;
  priors: Record<string, unknown> | null;
  products: Record<string, unknown>[];
  fx: { id: number; purchased_on: string; usd_amount: number; mru_paid: number; note: string | null }[];
  runDate: string | null;
};

const n = (v: unknown) => (typeof v === "number" ? v : Number(v));
const mru = (v: unknown) => `${Math.round(n(v) || 0).toLocaleString("en-US")} أوقية`;

function RecCard({ r, productNames, canChangeStatus }: { r: RecRow; productNames: Record<string, string>; canChangeStatus: boolean }) {
  const [pending, start] = useTransition();
  const [state, setState] = useState(r.status);
  const decide = (d: "approved" | "rejected") =>
    start(async () => {
      const res = await decideRecommendationAction(r.id, d);
      if (res.ok) {
        setState(d);
        toast.success(d === "approved" ? (res.applied ? "تمت الموافقة وتغيّرت حالة المنتج" : "تمت الموافقة") : "رُفضت التوصية");
      } else toast.error(res.error);
    });
  const reasonPairs = Object.entries(r.reason ?? {}).filter(([k, v]) => v != null && k !== "product" && k !== "ad" && k !== "adset");
  const needsStatus = !!r.status_transition;
  return (
    <article className="admin-card space-y-2 p-4">
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
        <span className="rounded-full bg-fill px-2 py-0.5">{FAMILY_LABELS[r.rule_family] ?? r.rule_family}</span>
        <span>{RULE_LABELS[r.rule] ?? r.rule}</span>
        {r.product_id ? (
          <Link className="underline" href={`/admin/ads-engine/products/${r.product_id}`}>
            {productNames[r.product_id] ?? "منتج"}
          </Link>
        ) : null}
      </div>
      <h3 className="text-[15px] font-semibold text-ink">{r.action}</h3>
      {r.text_ar ? <p className="text-[14px] text-ink">{r.text_ar}</p> : null}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-[12px] sm:grid-cols-4">
        <div>
          <dt className="text-muted">الأثر المقدّر</dt>
          <dd className="font-semibold">{mru(r.impact_mru_day)} / يوم</dd>
        </div>
        <div>
          <dt className="text-muted">الثقة</dt>
          <dd className="font-semibold">{r.confidence != null ? `${Math.round(r.confidence * 100)}٪` : "—"}</dd>
        </div>
        <div>
          <dt className="text-muted">موعد المراجعة</dt>
          <dd className="font-semibold">{r.review_date ?? "—"}</dd>
        </div>
        <div>
          <dt className="text-muted">ما يغيّر الحكم</dt>
          <dd>{r.would_change ?? "—"}</dd>
        </div>
      </dl>
      <details className="text-[12px] text-muted">
        <summary className="cursor-pointer">الأرقام</summary>
        <ul className="mt-1 grid grid-cols-2 gap-x-4 sm:grid-cols-3">
          {reasonPairs.map(([k, v]) => (
            <li key={k}>
              <span className="text-muted">{k}:</span> <span className="text-ink">{String(v)}</span>
            </li>
          ))}
        </ul>
      </details>
      {state === "open" || state === "info" ? (
        <div className="flex flex-wrap gap-2 pt-1">
          <button type="button" className="admin-btn-primary" disabled={pending || (needsStatus && !canChangeStatus)} onClick={() => decide("approved")}>
            {needsStatus ? "موافقة وتغيير الحالة" : "موافقة"}
          </button>
          <button type="button" className="admin-btn-secondary" disabled={pending} onClick={() => decide("rejected")}>
            رفض
          </button>
        </div>
      ) : (
        <p className="text-[12px] font-semibold text-muted">{state === "approved" ? "تمت الموافقة" : state === "rejected" ? "مرفوضة" : state}</p>
      )}
    </article>
  );
}

function PreLaunchCheck({ priors }: { priors: Record<string, unknown> | null }) {
  const [price, setPrice] = useState("");
  const [cost, setCost] = useState("");
  const out = useMemo(() => {
    if (!priors) return null;
    const cpo = n(priors.account_cost_per_order_28d);
    const pc = n((priors.p_confirm as { mean?: number })?.mean);
    const pd = n((priors.p_deliver as { mean?: number })?.mean);
    const fee = n(priors.median_delivery_fee) || 0;
    if (!(cpo > 0) || !(pc > 0) || !(pd > 0)) return null;
    const breakEven = cpo / (pc * pd) + fee;
    const p = Number(price);
    const c = Number(cost);
    const margin = p > 0 && c >= 0 ? p - c : null;
    return { breakEven, margin, cpo, pc, pd, fee };
  }, [priors, price, cost]);
  return (
    <AdminCard title="فحص ما قبل الإطلاق">
      <p className="mb-3 text-[13px] text-muted">أدخل سعر البيع والتكلفة لمنتج جديد لترى هل يغطي الهامش تكلفة الإعلان الحالية للحساب.</p>
      <div className="flex flex-wrap gap-3">
        <label className="text-[13px]">
          السعر (أوقية)
          <input className="admin-input mt-1 block w-36" inputMode="numeric" value={price} onChange={(e) => setPrice(e.target.value)} />
        </label>
        <label className="text-[13px]">
          التكلفة (أوقية)
          <input className="admin-input mt-1 block w-36" inputMode="numeric" value={cost} onChange={(e) => setCost(e.target.value)} />
        </label>
      </div>
      {out ? (
        <div className="mt-3 space-y-1 text-[13px]">
          <p>
            أقل هامش (السعر − التكلفة) لا يخسر: <strong>{mru(out.breakEven)}</strong>
          </p>
          <p className="text-muted">
            محسوب من تكلفة الطلب الحالية {mru(out.cpo)}، والتأكيد {Math.round(out.pc * 100)}٪، والتسليم {Math.round(out.pd * 100)}٪، ورسوم توصيل {mru(out.fee)}.
          </p>
          {out.margin != null ? (
            <p className={out.margin >= out.breakEven ? "font-semibold text-emerald-700" : "font-semibold text-red-700"}>
              هامشك {mru(out.margin)}: {out.margin >= out.breakEven ? "يغطي تكلفة الإعلان" : "لا يغطي تكلفة الإعلان الحالية"}
            </p>
          ) : null}
        </div>
      ) : (
        <p className="mt-3 text-[13px] text-muted">تظهر الحسبة بعد أول دورة تحليل.</p>
      )}
    </AdminCard>
  );
}

function FxPurchases({ fx, isOwner }: { fx: Props["fx"]; isOwner: boolean }) {
  const [pending, start] = useTransition();
  const [day, setDay] = useState("");
  const [usd, setUsd] = useState("");
  const [mruPaid, setMruPaid] = useState("");
  return (
    <AdminCard title="شراء الدولار للإعلانات">
      <p className="mb-2 text-[13px] text-muted">يحوّل المحرك صرف الإعلانات بسعر شرائك الفعلي للدولار عند وجود عمليات، وإلا بسعر ثابت من إعدادات العملة.</p>
      <ul className="mb-3 space-y-1 text-[13px]">
        {fx.length === 0 ? <li className="text-muted">لا عمليات بعد.</li> : null}
        {fx.map((f) => (
          <li key={f.id}>
            {f.purchased_on}: {f.usd_amount} دولار بـ{mru(f.mru_paid)} ({(f.mru_paid / f.usd_amount).toFixed(2)} للدولار)
          </li>
        ))}
      </ul>
      {isOwner ? (
        <div className="flex flex-wrap items-end gap-2">
          <input className="admin-input w-40" type="date" value={day} onChange={(e) => setDay(e.target.value)} />
          <input className="admin-input w-28" placeholder="دولار" inputMode="decimal" value={usd} onChange={(e) => setUsd(e.target.value)} />
          <input className="admin-input w-32" placeholder="أوقية مدفوعة" inputMode="decimal" value={mruPaid} onChange={(e) => setMruPaid(e.target.value)} />
          <button
            type="button"
            className="admin-btn-secondary"
            disabled={pending}
            onClick={() =>
              start(async () => {
                const r = await addFxPurchaseAction({ purchased_on: day, usd_amount: Number(usd), mru_paid: Number(mruPaid) });
                if (r.ok) {
                  toast.success("سُجلت العملية");
                  setUsd("");
                  setMruPaid("");
                } else toast.error(r.error ?? "تعذر الحفظ");
              })
            }
          >
            إضافة
          </button>
        </div>
      ) : null}
    </AdminCard>
  );
}

export function RecommendationsView({ recs, productNames, canChangeStatus, isOwner, priors, products, fx, runDate }: Props) {
  const actionable = recs.filter((r) => r.status === "open" || r.status === "approved" || r.status === "rejected");
  const info = recs.filter((r) => r.status === "info");
  return (
    <div className="space-y-4">
      <AdminCard title={`توصيات اليوم${runDate ? ` (${runDate})` : ""}`}>
        {actionable.length === 0 ? (
          <p className="text-[13px] text-muted">لا توصيات تحتاج قرارًا الآن.</p>
        ) : (
          <div className="space-y-3">
            {actionable.map((r) => (
              <RecCard key={r.id} r={r} productNames={productNames} canChangeStatus={canChangeStatus} />
            ))}
          </div>
        )}
      </AdminCard>

      {info.length ? (
        <AdminCard title="للعلم (لا تحتاج قرارًا)">
          <ul className="space-y-1.5 text-[13px]">
            {info.map((r) => (
              <li key={r.id}>
                <span className="font-semibold">{r.action}</span>
                {r.text_ar ? <span className="text-muted"> — {r.text_ar}</span> : null}
              </li>
            ))}
          </ul>
        </AdminCard>
      ) : null}

      {products.length ? (
        <AdminCard title="المنتجات المعلن عنها (آخر 14 يومًا)" noPadding>
          <div className="overflow-x-auto">
            <table className="w-full text-[12px]">
              <thead className="text-muted">
                <tr className="border-b border-line text-right">
                  <th className="p-2">المنتج</th>
                  <th className="p-2">الصرف</th>
                  <th className="p-2">محادثات</th>
                  <th className="p-2">طلبات</th>
                  <th className="p-2">تأكيد</th>
                  <th className="p-2">تسليم</th>
                  <th className="p-2">أقصى تكلفة للطلب</th>
                  <th className="p-2">هامش التعادل</th>
                  <th className="p-2">احتمال الربح</th>
                </tr>
              </thead>
              <tbody>
                {products.map((p) => (
                  <tr key={String(p.product_id)} className="border-b border-line">
                    <td className="p-2">
                      <Link className="underline" href={`/admin/ads-engine/products/${String(p.product_id)}`}>
                        {String(p.name)}
                      </Link>
                    </td>
                    <td className="p-2">{mru(p.spend_14d)}</td>
                    <td className="p-2">{String(p.conversations_14d)}</td>
                    <td className="p-2">{String(p.orders_14d)}</td>
                    <td className="p-2">{String(p.p_confirm)}٪</td>
                    <td className="p-2">{String(p.p_deliver)}٪</td>
                    <td className="p-2">{mru(p.cpa_max)}</td>
                    <td className="p-2">{p.break_even_margin != null ? mru(p.break_even_margin) : "—"}</td>
                    <td className="p-2">{String(p.prob_profit)}٪</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </AdminCard>
      ) : null}

      <PreLaunchCheck priors={priors} />
      <FxPurchases fx={fx} isOwner={isOwner} />
    </div>
  );
}
