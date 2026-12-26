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

/**
 * One product line of the form (140). Line 0 is the main product. A line with
 * productId is picked from the product list; a line without one is an old
 * free-text line, kept as it was (price and quantity editable, or removed).
 */
type FormLine = {
  key: string;
  productId: string | null;
  /** Name of a free-text line (a product line shows the product's name). */
  name: string;
  kind: "item" | "upsell";
  unitText: string;
  qtyText: string;
  /** The price was filled from the catalog / quantity offer (it follows the quantity), not typed. */
  auto: boolean;
};

type Form = {
  customerName: string;
  phone: string;
  lines: FormLine[];
  total: string;
  /** The admin typed the total by hand (otherwise it follows the lines). */
  totalManual: boolean;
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
  "admin-input disabled:opacity-60";
const label = "block space-y-1 text-xs font-semibold text-muted";

function toForm(v: OrderEditValues): Form {
  return {
    customerName: v.customerName,
    phone: v.phone,
    lines: [
      { key: "main", productId: v.productId, name: "", kind: "item", unitText: String(v.unitPrice), qtyText: String(v.quantity), auto: false },
      ...v.upsellItems.map(
        (i, n): FormLine => ({
          key: `u${n}`,
          productId: i.product_id ?? null,
          name: String(i.name_ar ?? ""),
          kind: i.kind === "upsell" ? "upsell" : "item",
          unitText: String(i.unit_price),
          qtyText: String(i.quantity ?? 1),
          auto: false,
        }),
      ),
    ],
    total: String(v.totalPrice),
    totalManual: false,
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

/** Valid quantity of a line (1..1000), else null. */
const lineQty = (l: FormLine): number | null => {
  const q = Number(l.qtyText || "1");
  return Number.isInteger(q) && q >= 1 && q <= 1000 ? q : null;
};

/** Valid unit price of a line, else null. */
const lineUnit = (l: FormLine): number | null => {
  const u = n(l.unitText);
  // Rounded like the server stores it, so the live total matches the saved one.
  return u === null || Number.isNaN(u) || u < 0 ? null : round2(u);
};

/** Sum of the lines, or null while a line is not valid. */
function linesSum(lines: FormLine[]): number | null {
  let sum = 0;
  for (const l of lines) {
    const q = lineQty(l);
    const u = lineUnit(l);
    if (q === null || u === null) return null;
    sum += u * q;
  }
  return round2(sum);
}

/** The lines of the order as loaded (same formula as the server: main unit × quantity + extras). */
function originalLinesSum(v: OrderEditValues): number {
  return round2(v.unitPrice * v.quantity + v.upsellItems.reduce((s, i) => s + Number(i.unit_price) * Number(i.quantity ?? 1), 0));
}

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

  const mainProductId = form?.lines[0]?.productId ?? null;
  const product = useMemo(() => data?.products.find((p) => p.id === mainProductId), [data, mainProductId]);
  const productById = useMemo(() => new Map((data?.products ?? []).map((p) => [p.id, p])), [data]);

  /** The transport fee the customer pays for the interior (orders_add_interior_transport_fee): products under 700 pay at least 100. */
  const transportFee = useCallback(
    (productId: string | null | undefined): number => {
      const p = productId ? productById.get(productId) : undefined;
      if (!p) return 0;
      return p.price < 700 ? Math.max(p.interiorTransportFee, 100) : p.interiorTransportFee;
    },
    [productById],
  );

  /**
   * The total the lines give: old total − old lines + new lines (whatever else
   * the old total held, like the station fee, stays), plus the transport fee
   * when the order moves to / from the interior.
   */
  const computeTotal = useCallback(
    (f: Form): number | null => {
      if (!data) return null;
      const sum = linesSum(f.lines);
      if (sum === null) return null;
      const o = data.values;
      let total = o.totalPrice - originalLinesSum(o) + sum;
      if (f.isInterior && !o.isInterior) total += transportFee(f.lines[0]?.productId);
      if (!f.isInterior && o.isInterior) total -= transportFee(o.productId);
      return round2(total);
    },
    [data, transportFee],
  );

  const computed = form ? computeTotal(form) : null;

  /** Applies a change; the total follows the lines unless the admin typed it. */
  const update = (patch: Partial<Form>) =>
    setForm((cur) => {
      if (!cur) return cur;
      const next = { ...cur, ...patch };
      if (!next.totalManual && (patch.lines || patch.isInterior !== undefined)) {
        const c = computeTotal(next);
        if (c !== null && c > 0) next.total = String(c);
      }
      return next;
    });

  /** Catalog unit price of a product for a quantity: the quantity offer if any, else discount_price ?? price. */
  const catalogUnit = (productId: string, qty: number): number | null => {
    if (!data) return null;
    const offer = data.quantityOffers[`${productId}:${qty}`];
    if (offer !== undefined) return round2(offer / qty);
    const p = productById.get(productId);
    return p ? p.price : null;
  };

  const setLines = (fn: (lines: FormLine[]) => FormLine[]) => {
    if (!form) return;
    update({ lines: fn(form.lines) });
  };

  const pickProduct = (k: number, productId: string) =>
    setLines((lines) =>
      lines.map((l, j) => {
        if (j !== k) return l;
        const q = lineQty(l) ?? 1;
        const unit = catalogUnit(productId, q);
        return { ...l, productId, name: "", kind: "item", unitText: unit === null ? l.unitText : String(unit), auto: unit !== null };
      }),
    );

  const setLineQty = (k: number, qtyText: string) =>
    setLines((lines) =>
      lines.map((l, j) => {
        if (j !== k) return l;
        const next = { ...l, qtyText };
        const q = lineQty(next);
        if (!l.productId || q === null || !data) return next;
        // A quantity offer applies to the new quantity; an automatic price follows the catalog; a typed or historical price stays.
        const offer = data.quantityOffers[`${l.productId}:${q}`];
        if (offer !== undefined) return { ...next, unitText: String(round2(offer / q)), auto: true };
        if (l.auto) {
          const unit = catalogUnit(l.productId, q);
          if (unit !== null) return { ...next, unitText: String(unit) };
        }
        return next;
      }),
    );

  const setLineUnit = (k: number, unitText: string) =>
    setLines((lines) => lines.map((l, j) => (j === k ? { ...l, unitText, auto: false } : l)));

  const removeLine = (k: number) => {
    if (!form || form.lines.length <= 1) return;
    if (k === 0) {
      // The first other product of the list becomes the main one (a free-text line cannot).
      const next = form.lines.findIndex((l, j) => j > 0 && l.productId);
      if (next < 0) {
        toast.error("لا يمكن حذف المنتج الرئيسي: بقية المنتجات ليست من قائمة المنتجات.");
        return;
      }
      update({ lines: [form.lines[next], ...form.lines.filter((_, j) => j !== 0 && j !== next)] });
      return;
    }
    update({ lines: form.lines.filter((_, j) => j !== k) });
  };

  const addLine = (productId: string) => {
    if (!form || !productId) return;
    const existing = form.lines.findIndex((l) => l.productId === productId);
    if (existing >= 0) {
      // Already in the order: one more piece on its line instead of a second line.
      setLineQty(existing, String((lineQty(form.lines[existing]) ?? 1) + 1));
      return;
    }
    const unit = catalogUnit(productId, 1);
    update({
      lines: [
        ...form.lines,
        { key: `n${Date.now()}`, productId, name: "", kind: "item", unitText: unit === null ? "" : String(unit), qtyText: "1", auto: unit !== null },
      ],
    });
  };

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
      if (!next.totalManual) {
        const c = computeTotal(next);
        if (c !== null && c > 0) next.total = String(c);
      }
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
    // Lines (140): any change sends every line — main product, quantity and unit price, and the other lines.
    const main = f.lines[0];
    if (!main?.productId) return "اختر المنتج.";
    const ids = new Set<string>();
    for (const l of f.lines) {
      if (lineQty(l) === null) return "الكمية يجب أن تكون رقماً صحيحاً من 1 إلى 1000.";
      if (lineUnit(l) === null) return "سعر المنتج غير صالح.";
      if (l.productId) {
        if (ids.has(l.productId)) return "المنتج موجود في الطلب مرة واحدة فقط، غيّر الكمية";
        ids.add(l.productId);
      }
    }
    const items: OrderEditUpsell[] = f.lines.slice(1).map((l) =>
      l.productId
        ? { product_id: l.productId, quantity: lineQty(l)!, unit_price: lineUnit(l)!, kind: l.kind }
        : { name_ar: l.name, quantity: lineQty(l)!, unit_price: lineUnit(l)!, kind: l.kind },
    );
    const q = lineQty(main)!;
    const unit = round2(lineUnit(main)!);
    const linesChanged =
      main.productId !== o.productId ||
      q !== o.quantity ||
      unit !== round2(o.unitPrice) ||
      items.length !== o.upsellItems.length ||
      items.some((x, k) => {
        const old = o.upsellItems[k];
        return (
          !old ||
          (x.product_id ?? null) !== (old.product_id ?? null) ||
          (!x.product_id && x.name_ar !== old.name_ar) ||
          x.quantity !== Number(old.quantity ?? 1) ||
          round2(x.unit_price) !== round2(Number(old.unit_price))
        );
      });
    const total = n(f.total);
    if (total === null || Number.isNaN(total) || total <= 0) return "السعر الإجمالي يجب أن يكون أكبر من صفر.";
    if (linesChanged) {
      p.product_id = main.productId;
      p.quantity = q;
      p.unit_price = unit;
      p.upsell_items = items;
      // The server moves the total by what the lines moved; a different total is sent only when it was typed (or the transport fee moved).
      const sum = linesSum(f.lines)!;
      const expected = round2(o.totalPrice - originalLinesSum(o) + sum);
      if (round2(total) !== expected) p.total_price = round2(total);
    } else if (round2(total) !== round2(o.totalPrice)) p.total_price = round2(total);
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
      <button type="button" className="admin-overlay absolute inset-0 bg-[var(--overlay)]" aria-label="إغلاق" disabled={saving} onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative z-10 flex max-h-[94dvh] w-full max-w-lg flex-col admin-sheet-panel rounded-t-[24px] bg-[var(--admin-elevated)] shadow-[var(--admin-shadow-lg)] sm:rounded-2xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-3">
          <h2 id={titleId} className="text-base font-semibold">
            تعديل الطلب
          </h2>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="min-h-[40px] rounded-xl border border-line px-3 text-sm"
          >
            إغلاق
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4">
          {error ? (
            <p className="text-sm text-danger">{error}</p>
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
                <p className="rounded-xl bg-fill p-3 text-xs">
                  هذا الطلب جزء من بيع فيه {data.groupCount} طلبات: اسم الزبون والهاتف واللغة والعنوان تُطبَّق على كل طلبات البيع، والمنتج والكمية والسعر على هذا الطلب فقط.
                </p>
              ) : null}
              {data.invoiceSent ? (
                <p className="rounded-xl bg-fill p-3 text-xs">أُرسلت الفاتورة للزبون سابقاً، ولن تُرسل من جديد تلقائياً بعد التعديل.</p>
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

              <section className="space-y-3 border-t border-line pt-4">
                <h3 className="text-sm font-semibold">المنتج والسعر</h3>
                <div className="space-y-2">
                  {form.lines.map((line, k) => {
                    const taken = new Set(form.lines.filter((_, j) => j !== k).map((l) => l.productId).filter(Boolean));
                    const options = data.products.filter((x) => !taken.has(x.id) && (x.pickable || x.id === line.productId));
                    const q = lineQty(line);
                    const u = lineUnit(line);
                    return (
                      <div key={line.key} className="space-y-2 rounded-xl bg-fill p-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-muted">
                            {k === 0 ? "المنتج الرئيسي" : line.kind === "upsell" ? "عرض إضافي" : `منتج ${k + 1}`}
                          </span>
                          {form.lines.length > 1 ? (
                            <button
                              type="button"
                              aria-label="حذف المنتج"
                              className="min-h-[36px] rounded-xl px-2 text-xs font-semibold text-danger"
                              onClick={() => removeLine(k)}
                            >
                              حذف ✕
                            </button>
                          ) : null}
                        </div>
                        {line.productId ? (
                          <select className={input} value={line.productId} onChange={(e) => pickProduct(k, e.target.value)}>
                            {options.map((x) => (
                              <option key={x.id} value={x.id}>
                                {x.name} — {x.price}
                                {x.pickable ? "" : " (غير متاح للبيع)"}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <p className="text-sm">
                            {line.name || "—"} <span className="text-xs text-muted">(سطر قديم بدون منتج من القائمة)</span>
                          </p>
                        )}
                        <div className="grid grid-cols-[1fr_5.5rem] gap-2">
                          <label className={label}>
                            سعر القطعة
                            <input
                              className={input}
                              dir="ltr"
                              inputMode="decimal"
                              value={line.unitText}
                              onChange={(e) => setLineUnit(k, e.target.value)}
                            />
                          </label>
                          <label className={label}>
                            الكمية
                            <input
                              className={input}
                              dir="ltr"
                              type="number"
                              min={1}
                              max={1000}
                              step={1}
                              inputMode="numeric"
                              value={line.qtyText}
                              onChange={(e) => setLineQty(k, e.target.value)}
                            />
                          </label>
                        </div>
                        {q !== null && u !== null ? (
                          <p className="text-xs text-muted" dir="ltr">
                            {u} × {q} = {round2(u * q)}
                          </p>
                        ) : null}
                      </div>
                    );
                  })}
                  <select
                    className={input}
                    value=""
                    aria-label="إضافة منتج"
                    onChange={(e) => addLine(e.target.value)}
                  >
                    <option value="">+ إضافة منتج من القائمة</option>
                    {data.products
                      .filter((x) => x.pickable && !form.lines.some((l) => l.productId === x.id))
                      .map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name} — {x.price}
                        </option>
                      ))}
                  </select>
                </div>
                <label className={label}>
                  السعر الإجمالي (أوقية)
                  <input
                    className={input}
                    dir="ltr"
                    inputMode="decimal"
                    value={form.total}
                    onChange={(e) => update({ total: e.target.value, totalManual: true })}
                  />
                </label>
                {computed !== null && n(form.total) !== computed ? (
                  <p className="text-xs text-muted">
                    الإجمالي حسب المنتجات: {computed}
                    {product && form.isInterior !== data.values.isInterior ? " (مع تغيّر رسوم النقل على الزبون)" : ""}{" "}
                    <button
                      type="button"
                      className="font-semibold text-brand underline"
                      onClick={() => update({ total: String(computed), totalManual: false })}
                    >
                      استخدامه
                    </button>
                  </p>
                ) : null}
                {data.settled ? <p className="text-xs text-warning">الطلب مسوّى في الخزينة: يمكن تعديل السعر، لكن التسوية السابقة لن تتغير.</p> : null}
                {!data.settled && data.collected ? (
                  <p className="text-xs text-muted">للطلب تحصيل مسجّل: إن تغيّر السعر أو المندوب يُصحَّح بقيد عكسي وقيد جديد.</p>
                ) : null}
              </section>

              <section className="space-y-3 border-t border-line pt-4">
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
                      className={`min-h-[44px] flex-1 rounded-xl text-sm font-semibold ${form.isInterior === o.v ? "bg-[var(--foreground)] text-[var(--background)]" : "bg-fill"}`}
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
                    <p className="text-xs text-muted">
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
                  <p className="text-xs text-warning">لا يمكن تغيير المندوب: الطلب تمت تسويته في الخزينة مع المندوب الحالي.</p>
                ) : data.status === "confirmed" ? (
                  <p className="text-xs text-muted">عند تغيير المندوب يُبلَّغ القديم بسحب الطلب، ويصل الطلب كاملاً للجديد على واتساب.</p>
                ) : null}
              </section>

              <section className="space-y-3 border-t border-line pt-4">
                <label className={label}>
                  الملاحظة
                  <textarea className={`${input} min-h-[88px]`} value={form.note} onChange={(e) => update({ note: e.target.value })} />
                </label>
                <p className="text-xs text-muted">حالة الطلب تتغيّر من أزرارها في تفاصيل الطلب، وليست ضمن هذا النموذج.</p>
              </section>
            </fieldset>
          )}
        </div>

        {form && data ? (
          <div className="flex shrink-0 gap-2 border-t border-line px-4 py-3">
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
