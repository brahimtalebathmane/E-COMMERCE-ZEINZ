"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AdminBadge,
  AdminButton,
  AdminCard,
  AdminEmptyState,
  AdminKpiTile,
  AdminLinkButton,
  AdminPageHeader,
  AdminSelect,
} from "@/components/admin/ui";
import type { ContactFilters, ContactRow, ContactsSummary } from "./data";
import { exportContactsCsvAction, listContactsAction } from "./actions";

const PAGE_SIZE = 50;
const DATE = new Intl.DateTimeFormat("ar", { dateStyle: "medium", timeStyle: "short" });
const fmt = (v: string | null) => {
  if (!v) return "—";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "—" : DATE.format(d);
};
const NUM = new Intl.NumberFormat("ar");

export function ContactsView({
  summary,
  initial,
  products,
  isOwner,
}: {
  summary: ContactsSummary;
  initial: { total: number; rows: ContactRow[] };
  products: Array<{ id: string; nameAr: string }>;
  isOwner: boolean;
}) {
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<ContactFilters>({});
  const [page, setPage] = useState(0);
  const [data, setData] = useState(initial);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    let cancelled = false;
    setLoading(true);
    const t = setTimeout(() => {
      listContactsAction(search, filters, page)
        .then((r) => {
          if (cancelled) return;
          if (r.ok) setData({ total: r.total, rows: r.rows });
          else toast.error(r.error);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [search, filters, page]);

  function setFilter<K extends keyof ContactFilters>(key: K, value: ContactFilters[K] | "") {
    setPage(0);
    setFilters((prev) => {
      const next = { ...prev };
      if (value === "" || value === null || value === undefined) delete next[key];
      else next[key] = value as ContactFilters[K];
      return next;
    });
  }

  const pages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  const productName = useMemo(() => new Map(products.map((p) => [p.id, p.nameAr])), [products]);

  // «إرسال حملة لهذه النتائج»: the marketing page opens with the all_contacts audience and these filters
  // (people who stopped promotions are always left out there).
  const campaignHref = useMemo(() => {
    const q = new URLSearchParams({ audience: "all_contacts" });
    if (filters.ordered) q.set("ordered", filters.ordered);
    if (filters.product_id) q.set("product", filters.product_id);
    if (filters.language) q.set("language", filters.language);
    if (filters.last_days) q.set("last_days", String(filters.last_days));
    return `/admin/marketing?${q.toString()}`;
  }, [filters]);

  async function onExport() {
    setExporting(true);
    try {
      const r = await exportContactsCsvAction(search, filters);
      if (!r.ok) return toast.error(r.error);
      const blob = new Blob([r.csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `whatsapp-contacts-${new Date().toISOString().slice(0, 10)}.csv`;
      link.click();
      URL.revokeObjectURL(url);
      toast.success(`تم تصدير ${NUM.format(r.count)} جهة اتصال.`);
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="space-y-5">
      <AdminPageHeader
        title="جهات الاتصال"
        subtitle="كل من راسلنا على واتساب ولو مرة واحدة. يُحفظ كل رقم جديد تلقائياً من أول رسالة."
        actions={
          <div className="flex flex-wrap gap-2">
            <AdminLinkButton href={campaignHref} variant="primary">
              إرسال حملة لهذه النتائج
            </AdminLinkButton>
            {isOwner ? (
              <AdminButton variant="ghost" disabled={exporting} onClick={() => void onExport()}>
                {exporting ? "جارٍ التصدير…" : "تصدير CSV"}
              </AdminButton>
            ) : null}
          </div>
        }
      />

      <div className="grid gap-3 sm:grid-cols-3">
        <AdminKpiTile label="العدد الكلي" value={NUM.format(summary.total)} />
        <AdminKpiTile label="جدد اليوم" value={NUM.format(summary.today)} />
        <AdminKpiTile label="جدد هذا الشهر" value={NUM.format(summary.month)} />
      </div>

      <AdminCard className="space-y-3">
        <input
          className="admin-input"
          placeholder="ابحث بالاسم أو الرقم"
          value={search}
          onChange={(e) => {
            setPage(0);
            setSearch(e.target.value);
          }}
        />
        <div className="grid gap-2 sm:grid-cols-5">
          <AdminSelect value={filters.ordered ?? ""} onChange={(e) => setFilter("ordered", e.target.value as ContactFilters["ordered"])}>
            <option value="">طلب أو لم يطلب</option>
            <option value="yes">طلب من قبل</option>
            <option value="no">لم يطلب</option>
          </AdminSelect>
          <AdminSelect value={filters.product_id ?? ""} onChange={(e) => setFilter("product_id", e.target.value)}>
            <option value="">كل المنتجات</option>
            {products.map((p) => (
              <option key={p.id} value={p.id}>
                {p.nameAr}
              </option>
            ))}
          </AdminSelect>
          <AdminSelect value={filters.language ?? ""} onChange={(e) => setFilter("language", e.target.value as ContactFilters["language"])}>
            <option value="">كل اللغات</option>
            <option value="ar">العربية</option>
            <option value="fr">الفرنسية</option>
          </AdminSelect>
          <AdminSelect
            value={filters.last_days ? String(filters.last_days) : ""}
            onChange={(e) => setFilter("last_days", e.target.value ? Number(e.target.value) : "")}
          >
            <option value="">آخر تواصل: الكل</option>
            <option value="7">آخر 7 أيام</option>
            <option value="30">آخر 30 يوماً</option>
            <option value="90">آخر 90 يوماً</option>
          </AdminSelect>
          <AdminSelect value={filters.promo ?? ""} onChange={(e) => setFilter("promo", e.target.value as ContactFilters["promo"])}>
            <option value="">حالة العروض: الكل</option>
            <option value="allowed">مسموح</option>
            <option value="stopped">موقوف</option>
          </AdminSelect>
        </div>
        <p className="text-xs text-muted">
          {loading ? "جارٍ التحميل…" : `${NUM.format(data.total)} نتيجة`}
          {filters.product_id ? " · المنتج: من سأل عنه أو طلبه" : ""}
          {search.trim() ? " · البحث لا يُنقل إلى الحملة، الفلاتر فقط" : ""}
        </p>
      </AdminCard>

      <AdminCard noPadding className="overflow-hidden">
        {data.rows.length === 0 ? (
          <AdminEmptyState title="لا توجد نتائج" />
        ) : (
          <ul className="divide-y divide-line">
            {data.rows.map((c) => (
              <li key={c.phone} className="grid gap-1 px-4 py-3 text-sm sm:grid-cols-[1.4fr_1fr_1fr_auto] sm:items-center">
                <div className="min-w-0">
                  <p className="truncate font-semibold text-ink">{c.name ?? "—"}</p>
                  <p className="text-xs text-muted" dir="ltr">
                    +{c.phone}
                  </p>
                </div>
                <div className="text-xs text-muted">
                  <p>أول تواصل: {fmt(c.first_at)}</p>
                  <p>آخر تواصل: {fmt(c.last_at)}</p>
                </div>
                <div className="text-xs">
                  <p>
                    الطلبات: <span className="font-semibold tabular-nums">{c.orders_count}</span>
                  </p>
                  <p className="truncate text-muted">
                    آخر منتج: {c.last_product_name ?? (c.asked_product_id ? `سأل عن ${productName.get(c.asked_product_id) ?? "منتج"}` : "—")}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                  <AdminBadge hue="slate" size="sm" dot={false}>
                    {c.language === "fr" ? "FR" : "AR"}
                  </AdminBadge>
                  <AdminBadge hue={c.stopped ? "red" : "emerald"} size="sm">
                    {c.stopped ? "العروض موقوفة" : "العروض مسموحة"}
                  </AdminBadge>
                  {c.conversation_id ? (
                    <Link href={`/admin/whatsapp/${c.conversation_id}`} className="text-xs font-semibold text-brand underline-offset-2 hover:underline">
                      فتح المحادثة
                    </Link>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className="flex items-center justify-between gap-2 border-t border-line px-4 py-3 text-sm">
          <AdminButton variant="sm-ghost" disabled={page === 0 || loading} onClick={() => setPage((p) => Math.max(0, p - 1))}>
            السابق
          </AdminButton>
          <span className="text-muted">
            صفحة {NUM.format(page + 1)} من {NUM.format(pages)}
          </span>
          <AdminButton variant="sm-ghost" disabled={page + 1 >= pages || loading} onClick={() => setPage((p) => p + 1)}>
            التالي
          </AdminButton>
        </div>
      </AdminCard>
    </div>
  );
}
