"use client";

import { createPortal } from "react-dom";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { toast } from "sonner";
import { ZeinaLoader } from "@/components/ZeinaLoader";
import { AdminButton } from "@/components/admin/ui";
import {
  loadOrderEditAction,
  saveOrderEditAction,
  type OrderEditData,
  type OrderEditPatch,
  type OrderEditUpsell,
  type OrderEditValues,
} from "./edit-actions";
import type { AdminOrderRow } from "./types";

/** 124 — «تعديل الطلب»: every field of the order in one form, saved in one transaction. */

type Form = {
  customerName: string;
  phone: string;
  productId: string;
  quantity: string;
  upsell: Array<OrderEditUpsell & { key: string; unitText: string; qtyText: string }>;
  total: string;
  deliveryArea: string;
  deliveryAddress: string;
  isInterior: boolean;
  wilaya: string;
  moughataa: string;
  company: string;
  stationFee: string;
  deliveryCost: string;
  agentId: string;
  language: "ar" | "fr";
  note: string;
};

const input =
  "min-h-[44px] w-full rounded-xl border border-[var(--accent-muted)] bg-[var(--background)] px-3 py-2 text-sm disabled:opacity-60";
const label = "block space-y-1 text-xs font-semibold text-[var(--muted)]";

function toForm(v: OrderEditValues): Form {
  return {
    customerName: v.customerName,
    phone: v.phone,
    productId: v.productId,
    quantity: String(v.quantity),
    upsell: v.upsellItems.map((i, n) => ({ ...i, key: `u${n}`, unitText: String(i.unit_price), qtyText: String(i.quantity ?? 1) })),
    total: String(v.totalPrice),
    deliveryArea: v.isInterior ? "" : v.deliveryArea,
    deliveryAddress: v.isInterior ? "" : v.deliveryAddress,
    isInterior: v.isInterior,
    wilaya: v.wilaya,
    moughataa: v.moughataa,
    company: v.company,
    stationFee: v.stationFee === null ? "" : String(v.stationFee),
    deliveryCost: v.deliveryCost === null ? "" : String(v.deliveryCost),
    agentId: v.agentId ?? "",
    language: v.language,
    note: v.note,
  };
}

const n = (s: string): number | null => {
  const t = s.trim();
  if (t === "") return null;
  const v = Number(t);
  return Number.isFinite(v) ? v : NaN;
};

const round2 = (v: number) => Math.round(v * 100) / 100;

export function OrderEditDialog({
  orderId,
  onClose,
  onSaved,
}: {
  orderId: string;
  onClose: () => void;
  onSaved: (row: AdminOrderRow | null, groupOrderIds: string[]) => void;
}) {
  const titleId = useId();
  const [data, setData] = useState<OrderEditData | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);
  const [mounted, setMounted] = useState(false);

  const load = useCallback(() => {
    setData(null);
    setForm(null);
    setError(null);
    setStale(false);
    void loadOrderEditAction(orderId).then((r) => {
      if (r.ok) {
        setData(r.data);
        setForm(toForm(r.data.values));
      } else setError(r.error);
    });
  }, [orderId]);

  useEffect(() => {
    setMounted(true);
    load();
  }, [load]);

  const product = useMemo(() => data?.products.find((p) => p.id === form?.productId), [data, form?.productId]);

  /** Product (quantity offer or price × quantity) + add-ons + the transport fee the customer pays for the interior. */
  const suggestTotal = useCallback(
    (f: Form): number | null => {
      if (!data) return null;
      const p = data.products.find((x) => x.id === f.productId);
      const q = Number(f.quantity);
      if (!p || !Number.isInteger(q) || q < 1) return null;
      const base = data.quantityOffers[`${p.id}:${q}`] ?? p.price * q;
      const addons = f.upsell.reduce((s, i) => s + (Number(i.unitText) || 0) * (Number(i.qtyText) || 1), 0);
      // Same rule as orders_add_interior_transport_fee (the customer pays it): products under 700 pay at least 100.
      const transport = f.isInterior ? (p.price < 700 ? Math.max(p.interiorTransportFee, 100) : p.interiorTransportFee) : 0;
      return round2(base + addons + transport);
    },
    [data],
  );

  const suggestion = form ? suggestTotal(form) : null;

  const update = (patch: Partial<Form>, recompute = false) =>
    setForm((cur) => {
      if (!cur) return cur;
      const next = { ...cur, ...patch };
      if (recompute) {
        const s = suggestTotal(next);
        if (s !== null && s > 0) next.total = String(s);
      }
      return next;
    });

  const setInterior = (interior: boolean) =>
    setForm((cur) => {
      if (!cur || !data || cur.isInterior === interior) return cur;
      const orig = data.values;
      const next: Form = { ...cur, isInterior: interior };
      if (interior) {
        const fee = n(cur.stationFee);
        const station = fee && fee > 0 ? fee : 100;
        next.stationFee = String(station);
        if (!orig.isInterior) {
          // Once, as the station-cost trigger would: an empty cost becomes the fee, a delivered order gets it added.
          const cost = orig.deliveryCost;
          next.deliveryCost = String(cost === null ? station : data.status === "shipped" ? cost + station : cost);
        } else next.deliveryCost = orig.deliveryCost === null ? "" : String(orig.deliveryCost);
        if (!next.wilaya && orig.wilaya) next.wilaya = orig.wilaya;
      } else {
        const oldFee = orig.stationFee ?? 0;
        const cost = orig.deliveryCost;
        next.stationFee = "0";
        next.deliveryCost = cost === null ? "" : String(orig.isInterior && oldFee > 0 && cost >= oldFee ? cost - oldFee : cost);
        if (!next.deliveryArea) next.deliveryArea = orig.isInterior ? "" : orig.deliveryArea;
      }
      const s = suggestTotal(next);
      if (s !== null && s > 0) next.total = String(s);
      return next;
    });

  const wilayas = useMemo(() => [...new Set((data?.companies ?? []).map((c) => c.wilaya))], [data]);
  const wilayaCompanies = useMemo(
    () => (data?.companies ?? []).filter((c) => c.wilaya === form?.wilaya).map((c) => c.name),
    [data, form?.wilaya],
  );

  if (!mounted) return null;

  function buildPatch(f: Form, d: OrderEditData): OrderEditPatch | string {
    const o = d.values;
    const p: OrderEditPatch = {};
    if (f.customerName.trim() !== o.customerName.trim()) p.customer_name = f.customerName;
    if (f.phone.trim() !== o.phone.trim()) p.phone = f.phone;
    if (f.productId !== o.productId) p.product_id = f.productId;
    const q = Number(f.quantity);
    if (!Number.isInteger(q) || q < 1 || q > 1000) return "الكمية يجب أن تكون رقماً صحيحاً من 1 إلى 1000.";
    if (q !== o.quantity) p.quantity = q;
    const items: OrderEditUpsell[] = [];
    for (const i of f.upsell) {
      const name = String(i.name_ar ?? "").trim();
      const unit = Number(i.unitText);
      const qty = Number(i.qtyText || "1");
      if (!name && !i.unitText.trim()) continue;
      if (!name) return "اكتب اسم المنتج الإضافي.";
      if (!Number.isFinite(unit) || unit < 0) return "سعر المنتج الإضافي غير صالح.";
      if (!Number.isInteger(qty) || qty < 1) return "كمية المنتج الإضافي غير صالحة.";
      const { key: _k, unitText: _u, qtyText: _q, ...rest } = i;
      void _k;
      void _u;
      void _q;
      items.push({ ...rest, name_ar: name, unit_price: unit, quantity: qty });
    }
    const same =
      items.length === o.upsellItems.length &&
      items.every((x, k) => x.name_ar === o.upsellItems[k]?.name_ar && x.unit_price === Number(o.upsellItems[k]?.unit_price) && x.quantity === Number(o.upsellItems[k]?.quantity ?? 1));
    if (!same) p.upsell_items = items;
    const total = n(f.total);
    if (total === null || Number.isNaN(total) || total <= 0) return "السعر الإجمالي يجب أن يكون أكبر من صفر.";
    if (round2(total) !== round2(o.totalPrice)) p.total_price = round2(total);
    const station = n(f.stationFee);
    const cost = n(f.deliveryCost);
    if (Number.isNaN(station as number) || (station !== null && station < 0)) return "رسوم المحطة غير صالحة.";
    if (Number.isNaN(cost as number) || (cost !== null && cost < 0)) return "تكلفة التوصيل غير صالحة.";
    if (f.isInterior !== o.isInterior) p.is_interior = f.isInterior;
    if (f.isInterior) {
      if (f.wilaya.trim().length < 2) return "اختر الولاية.";
      if (f.moughataa.trim().length < 2) return "اكتب المقاطعة أو المدينة.";
      if (f.company.trim().length < 2) return "اختر شركة النقل.";
      if (f.isInterior !== o.isInterior || f.wilaya.trim() !== o.wilaya.trim()) p.delivery_wilaya = f.wilaya;
      if (f.isInterior !== o.isInterior || f.moughataa.trim() !== o.moughataa.trim()) p.delivery_moughataa = f.moughataa;
      if (f.isInterior !== o.isInterior || f.company.trim() !== o.company.trim()) p.transport_company = f.company;
      if (p.delivery_wilaya !== undefined || p.delivery_moughataa !== undefined || p.transport_company !== undefined) {
        p.delivery_wilaya = f.wilaya;
        p.delivery_moughataa = f.moughataa;
        p.transport_company = f.company;
      }
    } else {
      if (f.deliveryArea.trim().length < 2) return "اكتب المنطقة.";
      if (f.isInterior !== o.isInterior || f.deliveryArea.trim() !== o.deliveryArea.trim()) p.delivery_area = f.deliveryArea;
      if (f.isInterior !== o.isInterior || f.deliveryAddress.trim() !== o.deliveryAddress.trim()) p.delivery_address = f.deliveryAddress;
    }
    if (station !== o.stationFee && !(station === 0 && o.stationFee === null)) p.station_fee = station;
    if (cost !== o.deliveryCost) p.delivery_cost = cost;
    if ((f.agentId || null) !== o.agentId) p.delivery_agent_id = f.agentId || null;
    if (f.language !== o.language) p.customer_language = f.language;
    if (f.note.trim() !== o.note.trim()) p.note = f.note;
    return p;
  }

  async function save() {
    if (!form || !data || saving) return;
    const patch = buildPatch(form, data);
    if (typeof patch === "string") {
      toast.error(patch);
      return;
    }
    if (Object.keys(patch).length === 0) {
      toast.message("لا يوجد تغيير لحفظه.");
      return;
    }
    setSaving(true);
    try {
      const r = await saveOrderEditAction(orderId, data.updatedAt, patch);
      if (!r.ok) {
        if (r.error.startsWith("تغيّر الطلب")) setStale(true);
        toast.error(r.error);
        return;
      }
      toast.success("حُفظ تعديل الطلب.");
      for (const notice of r.data.notices) toast.message(notice, { duration: 8000 });
      onSaved(r.data.row, r.data.groupOrderIds);
      onClose();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "تعذّر حفظ التعديل.");
    } finally {
      setSaving(false);
    }
  }

  const agentChangeBlocked = !!data?.settled;

  return createPortal(
    <div className="admin-shell fixed inset-0 z-[120] flex items-end justify-center sm:items-center sm:p-4" dir="rtl" lang="ar">
      <button type="button" className="absolute inset-0 bg-[var(--overlay)]" aria-label="إغلاق" disabled={saving} onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative z-10 flex max-h-[94dvh] w-full max-w-lg flex-col rounded-t-2xl border border-[var(--admin-border-strong)] bg-[var(--admin-elevated)] shadow-[0_24px_60px_-24px_rgba(0,0,0,0.85)] sm:rounded-2xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--accent-muted)] px-4 py-3">
          <h2 id={titleId} className="text-base font-semibold">
            تعديل الطلب
          </h2>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="min-h-[40px] rounded-xl border border-[var(--accent-muted)] px-3 text-sm"
          >
            إغلاق
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4">
          {error ? (
            <p className="text-sm text-[var(--danger)]">{error}</p>
          ) : !form || !data ? (
            <ZeinaLoader size="sm" />
          ) : (
            <fieldset disabled={saving} className="space-y-4">
              {stale ? (
                <div className="rounded-xl border border-[var(--warning)] p-3 text-sm">
                  تغيّر الطلب منذ فتحت النموذج.{" "}
                  <button type="button" className="font-semibold underline" onClick={load}>
                    تحديث النموذج
                  </button>
                </div>
              ) : null}
              {data.groupCount > 1 ? (
                <p className="rounded-xl bg-[var(--fill)] p-3 text-xs">
                  هذا الطلب جزء من بيع فيه {data.groupCount} طلبات: اسم الزبون والهاتف واللغة والعنوان تُطبَّق على كل طلبات البيع، والمنتج والكمية والسعر على هذا الطلب فقط.
                </p>
              ) : null}
              {data.invoiceSent ? (
                <p className="rounded-xl bg-[var(--fill)] p-3 text-xs">أُرسلت الفاتورة للزبون سابقاً، ولن تُرسل من جديد تلقائياً بعد التعديل.</p>
              ) : null}

              <section className="space-y-3">
                <h3 className="text-sm font-semibold">الزبون</h3>
                <label className={label}>
                  اسم الزبون
                  <input className={input} value={form.customerName} onChange={(e) => update({ customerName: e.target.value })} />
                </label>
                <label className={label}>
                  الهاتف
                  <input className={input} dir="ltr" inputMode="tel" value={form.phone} onChange={(e) => update({ phone: e.target.value })} />
                </label>
                <label className={label}>
                  لغة الزبون
                  <select className={input} value={form.language} onChange={(e) => update({ language: e.target.value === "fr" ? "fr" : "ar" })}>
                    <option value="ar">العربية</option>
                    <option value="fr">الفرنسية</option>
                  </select>
                </label>
              </section>

              <section className="space-y-3 border-t border-[var(--accent-muted)] pt-4">
                <h3 className="text-sm font-semibold">المنتج والسعر</h3>
                <label className={label}>
                  المنتج
                  <select className={input} value={form.productId} onChange={(e) => update({ productId: e.target.value }, true)}>
                    {data.products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} — {p.price}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={label}>
                  الكمية
                  <input
                    className={input}
                    dir="ltr"
                    type="number"
                    min={1}
                    step={1}
                    inputMode="numeric"
                    value={form.quantity}
                    onChange={(e) => update({ quantity: e.target.value }, true)}
                  />
                </label>
                <div className="space-y-2">
                  <p className="text-xs font-semibold text-[var(--muted)]">المنتجات الإضافية</p>
                  {form.upsell.length === 0 ? <p className="text-xs text-[var(--muted)]">لا شيء.</p> : null}
                  {form.upsell.map((item, k) => (
                    <div key={item.key} className="grid grid-cols-[1fr_5.5rem_4rem_auto] items-center gap-2">
                      <input
                        className={input}
                        placeholder="الاسم"
                        value={String(item.name_ar ?? "")}
                        onChange={(e) => update({ upsell: form.upsell.map((x, j) => (j === k ? { ...x, name_ar: e.target.value } : x)) })}
                      />
                      <input
                        className={input}
                        dir="ltr"
                        inputMode="decimal"
                        placeholder="السعر"
                        value={item.unitText}
                        onChange={(e) => update({ upsell: form.upsell.map((x, j) => (j === k ? { ...x, unitText: e.target.value } : x)) }, true)}
                      />
                      <input
                        className={input}
                        dir="ltr"
                        inputMode="numeric"
                        placeholder="الكمية"
                        value={item.qtyText}
                        onChange={(e) => update({ upsell: form.upsell.map((x, j) => (j === k ? { ...x, qtyText: e.target.value } : x)) }, true)}
                      />
                      <button
                        type="button"
                        aria-label="حذف"
                        className="min-h-[44px] rounded-xl px-2 text-[var(--danger)]"
                        onClick={() => update({ upsell: form.upsell.filter((_, j) => j !== k) }, true)}
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                  <button
                    type="button"
                    className="text-xs font-semibold text-[var(--accent)]"
                    onClick={() => update({ upsell: [...form.upsell, { key: `n${Date.now()}`, name_ar: "", unit_price: 0, quantity: 1, unitText: "", qtyText: "1" }] })}
                  >
                    + إضافة منتج إضافي
                  </button>
                </div>
                <label className={label}>
                  السعر الإجمالي (أوقية)
                  <input className={input} dir="ltr" inputMode="decimal" value={form.total} onChange={(e) => update({ total: e.target.value })} />
                </label>
                {suggestion !== null && n(form.total) !== suggestion ? (
                  <p className="text-xs text-[var(--muted)]">
                    الإجمالي المقترح: {suggestion}
                    {product && form.isInterior ? " (مع رسوم النقل على الزبون)" : ""}{" "}
                    <button type="button" className="font-semibold text-[var(--accent)] underline" onClick={() => update({ total: String(suggestion) })}>
                      استخدامه
                    </button>
                  </p>
                ) : null}
                {data.settled ? <p className="text-xs text-[var(--warning)]">الطلب مسوّى في الخزينة: يمكن تعديل السعر، لكن التسوية السابقة لن تتغير.</p> : null}
                {!data.settled && data.collected ? (
                  <p className="text-xs text-[var(--muted)]">للطلب تحصيل مسجّل: إن تغيّر السعر أو المندوب يُصحَّح بقيد عكسي وقيد جديد.</p>
                ) : null}
              </section>

              <section className="space-y-3 border-t border-[var(--accent-muted)] pt-4">
                <h3 className="text-sm font-semibold">التوصيل</h3>
                <div className="flex gap-2">
                  {[
                    { v: false, t: "نواكشوط" },
                    { v: true, t: "الداخل" },
                  ].map((o) => (
                    <button
                      key={o.t}
                      type="button"
                      onClick={() => setInterior(o.v)}
                      aria-pressed={form.isInterior === o.v}
                      className={`min-h-[44px] flex-1 rounded-xl text-sm font-semibold ${form.isInterior === o.v ? "bg-[var(--foreground)] text-[var(--background)]" : "bg-[var(--fill)]"}`}
                    >
                      {o.t}
                    </button>
                  ))}
                </div>
                {form.isInterior ? (
                  <>
                    <label className={label}>
                      الولاية
                      <select className={input} value={form.wilaya} onChange={(e) => update({ wilaya: e.target.value, company: "" })}>
                        <option value="">اختر الولاية</option>
                        {[...new Set([...(form.wilaya && !wilayas.includes(form.wilaya) ? [form.wilaya] : []), ...wilayas])].map((w) => (
                          <option key={w} value={w}>
                            {w}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className={label}>
                      المقاطعة / المدينة
                      <input className={input} value={form.moughataa} onChange={(e) => update({ moughataa: e.target.value })} />
                    </label>
                    <label className={label}>
                      شركة النقل
                      <input className={input} list="order-edit-companies" value={form.company} onChange={(e) => update({ company: e.target.value })} />
                      <datalist id="order-edit-companies">
                        {wilayaCompanies.map((c) => (
                          <option key={c} value={c} />
                        ))}
                      </datalist>
                    </label>
                    <p className="text-xs text-[var(--muted)]">
                      العنوان: {form.wilaya || "…"} - {form.moughataa || "…"} - شركة النقل: {form.company || "…"}
                    </p>
                  </>
                ) : (
                  <>
                    <label className={label}>
                      المنطقة
                      <input className={input} value={form.deliveryArea} onChange={(e) => update({ deliveryArea: e.target.value })} />
                    </label>
                    <label className={label}>
                      العنوان
                      <input className={input} value={form.deliveryAddress} onChange={(e) => update({ deliveryAddress: e.target.value })} />
                    </label>
                  </>
                )}
                <div className="grid grid-cols-2 gap-3">
                  <label className={label}>
                    رسوم المحطة
                    <input
                      className={input}
                      dir="ltr"
                      inputMode="decimal"
                      value={form.stationFee}
                      disabled={!form.isInterior}
                      onChange={(e) => update({ stationFee: e.target.value })}
                    />
                  </label>
                  <label className={label}>
                    تكلفة التوصيل
                    <input className={input} dir="ltr" inputMode="decimal" value={form.deliveryCost} onChange={(e) => update({ deliveryCost: e.target.value })} />
                  </label>
                </div>
                <label className={label}>
                  المندوب
                  <select
                    className={input}
                    value={form.agentId}
                    disabled={agentChangeBlocked}
                    onChange={(e) => update({ agentId: e.target.value })}
                  >
                    <option value="">بدون مندوب</option>
                    {data.agents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                        {a.active ? "" : " (مؤرشف)"}
                      </option>
                    ))}
                  </select>
                </label>
                {agentChangeBlocked ? (
                  <p className="text-xs text-[var(--warning)]">لا يمكن تغيير المندوب: الطلب تمت تسويته في الخزينة مع المندوب الحالي.</p>
                ) : data.status === "confirmed" ? (
                  <p className="text-xs text-[var(--muted)]">عند تغيير المندوب يُبلَّغ القديم بسحب الطلب، ويصل الطلب كاملاً للجديد على واتساب.</p>
                ) : null}
              </section>

              <section className="space-y-3 border-t border-[var(--accent-muted)] pt-4">
                <label className={label}>
                  الملاحظة
                  <textarea className={`${input} min-h-[88px]`} value={form.note} onChange={(e) => update({ note: e.target.value })} />
                </label>
                <p className="text-xs text-[var(--muted)]">حالة الطلب تتغيّر من أزرارها في تفاصيل الطلب، وليست ضمن هذا النموذج.</p>
              </section>
            </fieldset>
          )}
        </div>

        {form && data ? (
          <div className="flex shrink-0 gap-2 border-t border-[var(--accent-muted)] px-4 py-3">
            <AdminButton onClick={() => void save()} disabled={saving || stale} className="min-h-[44px] flex-1">
              {saving ? "جارٍ الحفظ…" : "حفظ التعديل"}
            </AdminButton>
            <AdminButton variant="ghost" onClick={onClose} disabled={saving} className="min-h-[44px]">
              إلغاء
            </AdminButton>
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
