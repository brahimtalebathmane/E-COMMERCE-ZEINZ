"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { AdminBadge, AdminButton, AdminCard, AdminEmptyState, AdminInput, AdminTextarea } from "@/components/admin/ui";
import { createClient } from "@/lib/supabase/client";
import { checkUsageVideoFile } from "@/lib/automation/usage-video";
import { createUsageVideoUploadAction, removeUsageVideoAction, saveBotLastPriceAction, saveBotProductAction, saveBotProductPricingAction, saveUsageVideoAction } from "../actions";

export type BotProductRow = {
  id: string;
  name_ar: string;
  price: number | string;
  discount_price: number | string | null;
  currency: string;
  description_ar: string | null;
  media_type: string | null;
  media_url: string | null;
  bot_enabled: boolean;
  bot_notes: string | null;
  bot_image_url: string | null;
  bot_sort_order: number;
  /** Automation C (100): lowest price the bot may agree to; null = no negotiation. */
  bot_last_price?: number | string | null;
  /** Section 12 (106): undefined before the migration. */
  usage_video_url?: string | null;
  usage_video_bytes?: number | string | null;
  /** 111: transport-company fee added to interior orders (0 = none). */
  interior_transport_fee?: number | null;
  /** 111: product_quantity_prices (quantity → order total). */
  quantity_prices?: Array<{ quantity: number; total_price: number }>;
};

/** Help text for the bot notes: every per-product detail the bot needs lives here, never in the rules. */
const NOTES_TEMPLATE = [
  "الاسم في الرسائل: ...",
  "الاسم بالفرنسية: ...",
  "أسماء أخرى يكتبها العملاء: ...",
  "✅ ...",
  "✅ ...",
  "جملة القيمة: ...",
  "معلومات إضافية: ...",
].join("\n");

type QtyRow = { quantity: string; total: string };
const qtyRowsOf = (row: BotProductRow): QtyRow[] =>
  (row.quantity_prices ?? []).map((q) => ({ quantity: String(q.quantity), total: String(Number(q.total_price)) }));
const qtyKey = (rows: QtyRow[]) =>
  JSON.stringify(rows.map((r) => [r.quantity.trim(), r.total.trim()]).filter(([q, t]) => q || t));

/** The usage video: MP4 ≤ 16 MB, uploaded straight to storage, measured again before it is saved. */
function UsageVideo({ row }: { row: BotProductRow }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  if (row.usage_video_url === undefined) return null;

  const upload = async (file: File) => {
    const bad = checkUsageVideoFile(file);
    if (bad) return setMsg({ ok: false, text: bad });
    setBusy(true);
    setMsg({ ok: true, text: "جارٍ الرفع…" });
    try {
      const prep = await createUsageVideoUploadAction(row.id, { size: file.size, type: file.type });
      if (!prep.ok) return setMsg({ ok: false, text: prep.error });
      const { error } = await createClient().storage.from("public-assets").uploadToSignedUrl(prep.path, prep.token, file, { contentType: file.type });
      if (error) return setMsg({ ok: false, text: error.message });
      const saved = await saveUsageVideoAction(row.id, prep.path);
      if (!saved.ok) return setMsg({ ok: false, text: saved.error });
      setMsg({ ok: true, text: "تم حفظ الفيديو." });
      router.refresh();
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    const r = await removeUsageVideoAction(row.id);
    setBusy(false);
    setMsg(r.ok ? { ok: true, text: "حُذف الفيديو." } : { ok: false, text: r.error });
    if (r.ok) router.refresh();
  };

  return (
    <div className="space-y-1 rounded-xl border border-[var(--border)] p-3 text-sm">
      <p className="font-semibold">فيديو طريقة الاستخدام</p>
      <p className="text-xs text-[var(--muted)]">
        MP4 حتى 16 ميغابايت. يُرسل قبل ملخص الطلب، وعند طلب الزبون فيديو، فقط عند تفعيل مفتاح «فيديو طريقة الاستخدام» في الأتمتة.
      </p>
      {row.usage_video_url ? (
        <div className="flex flex-wrap items-center gap-3">
          <a href={row.usage_video_url} target="_blank" rel="noreferrer" className="text-[var(--accent)] underline">
            مشاهدة الفيديو
          </a>
          {row.usage_video_bytes ? <span className="text-xs text-[var(--muted)]">{(Number(row.usage_video_bytes) / 1024 / 1024).toFixed(1)} ميغابايت</span> : null}
          <button type="button" onClick={remove} disabled={busy} className="text-xs text-[var(--danger)] underline">
            حذف
          </button>
        </div>
      ) : null}
      <input
        type="file"
        accept="video/mp4,video/3gpp"
        disabled={busy}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void upload(f);
        }}
        className="block text-xs"
      />
      {msg ? <p className={`text-xs ${msg.ok ? "text-[var(--muted)]" : "text-[var(--danger)]"}`}>{msg.text}</p> : null}
    </div>
  );
}

function ProductCard({ row }: { row: BotProductRow }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [enabled, setEnabled] = useState(row.bot_enabled);
  const [notes, setNotes] = useState(row.bot_notes ?? "");
  const [imageUrl, setImageUrl] = useState(row.bot_image_url ?? "");
  const [sort, setSort] = useState(row.bot_sort_order);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [lastPrice, setLastPrice] = useState(row.bot_last_price == null ? "" : String(Number(row.bot_last_price)));
  const lastDirty = lastPrice !== (row.bot_last_price == null ? "" : String(Number(row.bot_last_price)));
  const initialFee = String(Number(row.interior_transport_fee ?? 0) || 0);
  const [fee, setFee] = useState(initialFee);
  const [qty, setQty] = useState<QtyRow[]>(() => qtyRowsOf(row));
  const pricingDirty = (fee.trim() || "0") !== initialFee || qtyKey(qty) !== qtyKey(qtyRowsOf(row));

  const price = Number(row.discount_price ?? row.price);
  const oldPrice = row.discount_price != null && Number(row.discount_price) < Number(row.price) ? Number(row.price) : null;
  const fallbackImage = row.media_type === "image" && row.media_url ? row.media_url : null;
  const shownImage = imageUrl.trim() || fallbackImage;
  const dirty = enabled !== row.bot_enabled || notes !== (row.bot_notes ?? "") || imageUrl !== (row.bot_image_url ?? "") || sort !== row.bot_sort_order;

  const save = () =>
    start(async () => {
      if (dirty) {
        const r = await saveBotProductAction(row.id, { botEnabled: enabled, botNotes: notes, botImageUrl: imageUrl, botSortOrder: sort });
        if (!r.ok) {
          setMsg({ ok: false, text: r.error });
          return;
        }
      }
      if (pricingDirty) {
        const r = await saveBotProductPricingAction(row.id, { transportFee: fee, quantityPrices: qty });
        if (!r.ok) {
          setMsg({ ok: false, text: r.error });
          return;
        }
      }
      if (lastDirty) {
        const r = await saveBotLastPriceAction(row.id, lastPrice);
        if (!r.ok) {
          setMsg({ ok: false, text: r.error });
          return;
        }
      }
      setMsg({ ok: true, text: "تم الحفظ." });
      router.refresh();
    });

  return (
    <AdminCard>
      <div className="flex flex-col gap-4 sm:flex-row">
        <div className="h-24 w-24 shrink-0 overflow-hidden rounded-xl bg-[var(--fill)]">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {shownImage ? <img src={shownImage} alt="" className="h-full w-full object-cover" /> : null}
        </div>
        <div className="min-w-0 flex-1 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold">{row.name_ar}</h3>
            <span className="text-sm">
              {price} {row.currency}
              {oldPrice ? <span className="ms-1 text-[var(--muted)] line-through">{oldPrice}</span> : null}
            </span>
            <AdminBadge size="sm" hue={enabled ? "emerald" : "slate"}>{enabled ? "يعرضه البوت" : "لا يعرضه البوت"}</AdminBadge>
            <Link href={`/admin/products/${row.id}/edit`} className="text-sm text-[var(--accent)] underline">
              تعديل المنتج
            </Link>
          </div>
          {row.description_ar ? <p className="line-clamp-2 text-sm text-[var(--muted)]">{row.description_ar}</p> : null}
          <label className="flex items-center gap-2 text-sm font-semibold">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            يمكن للبوت عرض هذا المنتج وبيعه
          </label>
          <AdminTextarea
            label="ملاحظات للبوت (مميزات، الرد على الاعتراضات، طريقة الاستعمال)"
            hint="كل ما يخص هذا المنتج يُكتب هنا (الاسم بالفرنسية، الأسماء الأخرى، المميزات…) وليس في قواعد البوت."
            placeholder={NOTES_TEMPLATE}
            rows={9}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
          {!notes.trim() ? (
            <button type="button" onClick={() => setNotes(NOTES_TEMPLATE)} className="text-xs text-[var(--accent)] underline">
              إدراج القالب
            </button>
          ) : null}
          <div className="grid gap-3 sm:grid-cols-[1fr_120px]">
            <AdminInput
              label="رابط صورة يرسلها البوت (اختياري)"
              hint={fallbackImage ? "فارغ = صورة المنتج الرئيسية" : "المنتج بلا صورة رئيسية: أضف رابطاً ليرسل البوت صورة"}
              dir="ltr"
              value={imageUrl}
              onChange={(e) => setImageUrl(e.target.value)}
            />
            <AdminInput label="الترتيب" type="number" value={sort} onChange={(e) => setSort(Number(e.target.value))} />
          </div>
          <div className="flex items-end gap-2">
            <div className="flex-1">
              <AdminInput
                label="آخر سعر في التفاوض (عميل نواكشوط)"
                hint="فارغ = لا تخفيض على هذا المنتج. لا ينزل البوت تحته أبداً."
                dir="ltr"
                inputMode="decimal"
                value={lastPrice}
                onChange={(e) => setLastPrice(e.target.value)}
              />
            </div>
            <AdminButton type="button" variant="ghost" onClick={() => setLastPrice(String(price - 100))} disabled={!(price > 100)}>
              السعر - 100
            </AdminButton>
          </div>
          <AdminInput
            label="رسوم شركة النقل للداخل (تضاف على السعر)"
            hint="0 = لا رسوم. تضاف إلى مجموع الطلب عندما يكون الطلب للداخل، ويراها الزبون والمندوب."
            dir="ltr"
            inputMode="decimal"
            value={fee}
            onChange={(e) => setFee(e.target.value)}
          />
          <div className="space-y-2 rounded-xl border border-[var(--border)] p-3 text-sm">
            <p className="font-semibold">أسعار الكميات</p>
            <p className="text-xs text-[var(--muted)]">الكمية ← السعر الإجمالي للطلب. كمية بلا صف = سعر الوحدة × الكمية.</p>
            {qty.map((q, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2">
                <input
                  className="admin-input w-24"
                  dir="ltr"
                  inputMode="numeric"
                  placeholder="الكمية"
                  aria-label="الكمية"
                  value={q.quantity}
                  onChange={(e) => setQty(qty.map((r, j) => (j === i ? { ...r, quantity: e.target.value } : r)))}
                />
                <span aria-hidden>←</span>
                <input
                  className="admin-input w-32"
                  dir="ltr"
                  inputMode="decimal"
                  placeholder="السعر الإجمالي"
                  aria-label="السعر الإجمالي"
                  value={q.total}
                  onChange={(e) => setQty(qty.map((r, j) => (j === i ? { ...r, total: e.target.value } : r)))}
                />
                <span className="text-xs text-[var(--muted)]">{row.currency}</span>
                <button type="button" onClick={() => setQty(qty.filter((_, j) => j !== i))} className="text-xs text-[var(--danger)] underline">
                  حذف
                </button>
              </div>
            ))}
            <button
              type="button"
              onClick={() => setQty([...qty, { quantity: String((Number(qty[qty.length - 1]?.quantity) || 1) + 1), total: "" }])}
              className="text-xs text-[var(--accent)] underline"
            >
              + إضافة كمية
            </button>
          </div>
          <UsageVideo row={row} />
          <div className="flex items-center gap-3">
            <AdminButton onClick={save} disabled={pending || (!dirty && !lastDirty && !pricingDirty)}>
              {pending ? "جارٍ الحفظ…" : "حفظ"}
            </AdminButton>
            {msg ? <span className={`text-sm ${msg.ok ? "text-[var(--muted)]" : "text-[var(--danger)]"}`}>{msg.text}</span> : null}
          </div>
        </div>
      </div>
    </AdminCard>
  );
}

export function BotProductsView({ rows }: { rows: BotProductRow[] }) {
  if (!rows.length) {
    return <AdminEmptyState title="لا توجد منتجات" description="البوت يبيع منتجات موريتانيا المملوكة فقط." />;
  }
  const enabled = rows.filter((r) => r.bot_enabled).length;
  return (
    <div className="space-y-4">
      <p className="text-sm text-[var(--muted)]">
        {enabled} من {rows.length} منتجات يعرضها البوت.
      </p>
      {rows.map((row) => (
        <ProductCard key={row.id} row={row} />
      ))}
    </div>
  );
}
