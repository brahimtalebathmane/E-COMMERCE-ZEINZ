"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { AdminActionMenu, AdminBadge, AdminButton, AdminCard, AdminEmptyState, AdminInput, AdminSelect, AdminTextarea } from "@/components/admin/ui";
import type { UpsellStats } from "@/lib/whatsapp/upsell-admin";
import { deleteUpsellOfferAction, saveUpsellOfferAction, setUpsellOfferActiveAction } from "./actions";

export type UpsellProduct = { id: string; name_ar: string; price: number; currency: string; image_url: string | null };

export type UpsellOfferView = {
  id: string;
  name: string;
  image_url: string | null;
  message: string;
  offer_product_id: string;
  special_price: number | null;
  trigger_product_ids: string[];
  is_active: boolean;
  stats: UpsellStats;
};

type Draft = {
  name: string;
  imageUrl: string;
  message: string;
  offerProductId: string;
  specialPrice: string;
  triggerProductIds: string[];
  isActive: boolean;
};

const EMPTY: Draft = { name: "", imageUrl: "", message: "", offerProductId: "", specialPrice: "", triggerProductIds: [], isActive: true };

function toDraft(o: UpsellOfferView): Draft {
  return {
    name: o.name,
    imageUrl: o.image_url ?? "",
    message: o.message,
    offerProductId: o.offer_product_id,
    specialPrice: o.special_price === null ? "" : String(o.special_price),
    triggerProductIds: o.trigger_product_ids,
    isActive: o.is_active,
  };
}

function OfferForm({
  id,
  initial,
  products,
  onDone,
}: {
  id: string | null;
  initial: Draft;
  products: UpsellProduct[];
  onDone: () => void;
}) {
  const router = useRouter();
  const [d, setD] = useState<Draft>(initial);
  const [pending, start] = useTransition();
  const [uploading, setUploading] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }));
  const offered = products.find((p) => p.id === d.offerProductId) ?? null;
  const shownImage = d.imageUrl.trim() || offered?.image_url || null;

  const upload = async (file: File) => {
    setUploading(true);
    setMsg(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("folder", "wa-upsells");
      const res = await fetch("/api/admin/upload-image", { method: "POST", body: fd });
      const json = (await res.json().catch(() => ({}))) as { url?: string; publicUrl?: string; error?: string };
      const url = json.url ?? json.publicUrl;
      if (!res.ok || !url) throw new Error(json.error ?? "تعذّر رفع الصورة.");
      set("imageUrl", url);
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "تعذّر رفع الصورة." });
    } finally {
      setUploading(false);
    }
  };

  const toggleTrigger = (pid: string) =>
    set("triggerProductIds", d.triggerProductIds.includes(pid) ? d.triggerProductIds.filter((x) => x !== pid) : [...d.triggerProductIds, pid]);

  const save = () =>
    start(async () => {
      const r = await saveUpsellOfferAction(id, d);
      if (!r.ok) {
        setMsg({ ok: false, text: r.error });
        return;
      }
      router.refresh();
      onDone();
    });

  return (
    <AdminCard>
      <div className="space-y-4">
        <h3 className="font-semibold">{id ? "تعديل العرض" : "عرض جديد"}</h3>
        <AdminInput label="اسم العرض (للفريق فقط)" value={d.name} onChange={(e) => set("name", e.target.value)} />
        <AdminSelect label="المنتج المعروض" value={d.offerProductId} onChange={(e) => set("offerProductId", e.target.value)}>
          <option value="">— اختر —</option>
          {products.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name_ar} ({p.price} {p.currency})
            </option>
          ))}
        </AdminSelect>
        <AdminInput
          label="السعر الخاص (اختياري)"
          hint={offered ? `فارغ = سعر المنتج ${offered.price} ${offered.currency}` : "فارغ = سعر المنتج"}
          inputMode="decimal"
          dir="ltr"
          value={d.specialPrice}
          onChange={(e) => set("specialPrice", e.target.value)}
        />
        <AdminTextarea
          label="نص الرسالة"
          hint="يضيف البوت بعده السعر، «التوصيل مجاني مع طلبك» وسؤال «هل نضيفه إلى طلبك؟»"
          value={d.message}
          onChange={(e) => set("message", e.target.value)}
        />
        <div className="space-y-2">
          <span className="text-sm font-semibold">الصورة</span>
          <div className="flex flex-wrap items-center gap-3">
            <div className="h-20 w-20 shrink-0 overflow-hidden rounded-xl bg-fill">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {shownImage ? <img src={shownImage} alt="" className="h-full w-full object-cover" /> : null}
            </div>
            <label className="admin-btn-ghost cursor-pointer">
              {uploading ? "جارٍ الرفع…" : "رفع صورة"}
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                className="hidden"
                disabled={uploading}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void upload(f);
                  e.target.value = "";
                }}
              />
            </label>
            {d.imageUrl ? (
              <AdminButton variant="sm-ghost" onClick={() => set("imageUrl", "")}>
                إزالة
              </AdminButton>
            ) : null}
          </div>
          <p className="text-xs text-muted">بدون صورة مرفوعة يرسل البوت صورة المنتج المعروض.</p>
        </div>
        <fieldset className="space-y-2">
          <legend className="text-sm font-semibold">يُرسل العرض بعد طلب أحد هذه المنتجات</legend>
          <div className="grid gap-1.5 sm:grid-cols-2">
            {products.map((p) => (
              <label
                key={p.id}
                className={`flex min-h-[44px] cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 text-sm transition ${
                  d.triggerProductIds.includes(p.id) ? "bg-brand-soft font-semibold" : "bg-fill hover:bg-fill-strong"
                }`}
              >
                <input type="checkbox" className="h-5 w-5 shrink-0" checked={d.triggerProductIds.includes(p.id)} onChange={() => toggleTrigger(p.id)} />
                {p.name_ar}
                {p.id === d.offerProductId ? <span className="text-xs text-muted">(المنتج المعروض نفسه)</span> : null}
              </label>
            ))}
          </div>
          <p className="text-xs text-muted">عرض قطعة إضافية: يُرسل فقط لمن طلب قطعة واحدة</p>
        </fieldset>
        <label className="flex min-h-[48px] cursor-pointer flex-row-reverse items-center justify-between gap-3 rounded-xl bg-fill px-3.5 text-sm font-semibold">
          <input type="checkbox" role="switch" className="admin-switch" checked={d.isActive} onChange={(e) => set("isActive", e.target.checked)} />
          العرض مفعّل
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <AdminButton onClick={save} disabled={pending || uploading}>
            {pending ? "جارٍ الحفظ…" : "حفظ"}
          </AdminButton>
          <AdminButton variant="ghost" onClick={onDone} disabled={pending}>
            إلغاء
          </AdminButton>
          {msg ? <span className={`text-sm ${msg.ok ? "text-muted" : "text-danger"}`}>{msg.text}</span> : null}
        </div>
      </div>
    </AdminCard>
  );
}

function OfferCard({ offer, products, onEdit }: { offer: UpsellOfferView; products: UpsellProduct[]; onEdit: () => void }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [err, setErr] = useState<string | null>(null);
  const name = (id: string) => products.find((p) => p.id === id)?.name_ar ?? "منتج غير مفعّل للبوت";
  const product = products.find((p) => p.id === offer.offer_product_id);
  const price = offer.special_price ?? product?.price ?? null;
  const image = offer.image_url || product?.image_url || null;
  const s = offer.stats;

  const run = (fn: () => Promise<{ ok: boolean; error?: string }>) =>
    start(async () => {
      const r = await fn();
      if (!r.ok) setErr(r.error ?? "تعذّر التنفيذ.");
      else router.refresh();
    });

  return (
    <AdminCard>
      <div className="flex flex-col gap-4 sm:flex-row">
        <div className="h-24 w-24 shrink-0 overflow-hidden rounded-xl bg-fill">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {image ? <img src={image} alt="" className="h-full w-full object-cover" /> : null}
        </div>
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold">{offer.name}</h3>
            <AdminBadge size="sm" hue={offer.is_active ? "emerald" : "slate"}>{offer.is_active ? "مفعّل" : "متوقف"}</AdminBadge>
          </div>
          <p className="text-sm">
            {name(offer.offer_product_id)}
            {price !== null ? ` — ${price} ${product?.currency ?? "MRU"}` : ""}
            {offer.special_price !== null && product && product.price > offer.special_price ? (
              <span className="ms-1 text-muted line-through">{product.price}</span>
            ) : null}
          </p>
          <p className="whitespace-pre-line text-sm text-muted">{offer.message}</p>
          <p className="text-xs text-muted">بعد طلب: {offer.trigger_product_ids.map(name).join("، ")}</p>
          {offer.trigger_product_ids.includes(offer.offer_product_id) ? (
            <p className="text-xs text-muted">عرض قطعة إضافية: يُرسل فقط لمن طلب قطعة واحدة</p>
          ) : null}
          <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-5">
            <Stat label="أُرسل" value={s.sent} />
            <Stat label="قُبل" value={s.accepted} />
            <Stat label="رُفض" value={s.declined} />
            <Stat label="التحويل" value={`${s.conversionPct}%`} />
            <Stat label="إيراد مضاف" value={`${s.addedRevenue} ${product?.currency ?? "MRU"}`} />
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <AdminButton variant="sm-ghost" onClick={onEdit} disabled={pending}>
              تعديل
            </AdminButton>
            <AdminButton variant="sm-ghost" onClick={() => run(() => setUpsellOfferActiveAction(offer.id, !offer.is_active))} disabled={pending}>
              {offer.is_active ? "إيقاف" : "تفعيل"}
            </AdminButton>
            <AdminActionMenu
              title={offer.name}
              items={[
                {
                  label: "حذف العرض",
                  tone: "danger",
                  disabled: pending,
                  onSelect: () => run(() => deleteUpsellOfferAction(offer.id)),
                  confirm: {
                    title: "حذف العرض",
                    message: `حذف العرض «${offer.name}» وإحصاءاته؟ لا يمكن التراجع.`,
                    confirmLabel: "حذف",
                  },
                },
              ]}
            />
            {err ? <span className="text-sm text-danger">{err}</span> : null}
          </div>
        </div>
      </div>
    </AdminCard>
  );
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded-xl bg-fill px-3 py-2">
      <div className="text-xs text-muted">{label}</div>
      <div className="font-semibold tabular-nums">{value}</div>
    </div>
  );
}

export function UpsellsView({ offers, products }: { offers: UpsellOfferView[]; products: UpsellProduct[] }) {
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const total = offers.reduce(
    (a, o) => ({ sent: a.sent + o.stats.sent, accepted: a.accepted + o.stats.accepted, revenue: a.revenue + o.stats.addedRevenue }),
    { sent: 0, accepted: 0, revenue: 0 },
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">
          {offers.length} عروض — أُرسل {total.sent}، قُبل {total.accepted}
          {total.sent ? ` (${Math.round((total.accepted / total.sent) * 1000) / 10}%)` : ""}، إيراد مضاف {Math.round(total.revenue * 100) / 100} MRU
        </p>
        {editing === null ? (
          <AdminButton onClick={() => setEditing("new")} disabled={!products.length}>
            عرض جديد
          </AdminButton>
        ) : null}
      </div>
      {!products.length ? (
        <AdminEmptyState title="لا توجد منتجات مفعّلة للبوت" description="فعّل المنتجات من صفحة «منتجات البوت» أولاً." />
      ) : null}
      {editing === "new" ? <OfferForm id={null} initial={EMPTY} products={products} onDone={() => setEditing(null)} /> : null}
      {!offers.length && editing === null && products.length ? (
        <AdminEmptyState title="لا توجد عروض بعد" description="أنشئ عرضاً يرسله البوت بعد تأكيد الطلب." />
      ) : null}
      {offers.map((o) =>
        editing === o.id ? (
          <OfferForm key={o.id} id={o.id} initial={toDraft(o)} products={products} onDone={() => setEditing(null)} />
        ) : (
          <OfferCard key={o.id} offer={o} products={products} onEdit={() => setEditing(o.id)} />
        ),
      )}
    </div>
  );
}
