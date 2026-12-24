"use client";

import { useId, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { adminAr as a } from "@/locales/admin-ar";
import { CloseIcon, FilterIcon } from "@/components/admin/AdminIcons";
import { AdminButton, AdminSheet, AdminSheetActions, useIsDesktop } from "@/components/admin/ui";
import {
  EMPTY_ORDER_FILTERS,
  FILTER_STATUSES,
  OLDER_THAN_PRESETS,
  hasServerFilters,
  serializeOrderListFilters,
  type OrderListFilters,
} from "@/lib/orders/list-filters";

const f = a.orders.filters;

/**
 * Status / date / product / source filters. Every change navigates to the new
 * URL, so the server re-reads all orders of the country with the filters
 * applied (and a refresh keeps them). The text search is carried along.
 *
 * Hidden behind one «فلترة» button: it opens below the button on a computer
 * and as a bottom sheet on the phone. Closing it keeps the chosen filters;
 * their count shows on the button with a × that clears them.
 */
export function OrderFiltersBar({
  filters,
  search,
  products,
  problemCount,
}: {
  filters: OrderListFilters;
  search: string;
  products: { id: string; name: string }[];
  /** 118: orders whose customer tapped «عندي مشكلة», in the whole country. */
  problemCount: number;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [open, setOpen] = useState(false);
  const desktop = useIsDesktop();
  const panelId = useId();
  const activeCount =
    filters.statuses.length +
    [filters.from, filters.to, filters.olderThanDays, filters.productId, filters.source, filters.delivery, filters.feedback].filter(Boolean)
      .length;

  function apply(patch: Partial<OrderListFilters>) {
    const next = { ...filters, ...patch, q: search };
    const qs = serializeOrderListFilters(next);
    startTransition(() => router.push(qs ? `/admin/orders?${qs}` : "/admin/orders", { scroll: false }));
  }

  function toggleStatus(status: OrderListFilters["statuses"][number]) {
    const statuses = filters.statuses.includes(status)
      ? filters.statuses.filter((s) => s !== status)
      : FILTER_STATUSES.filter((s) => s === status || filters.statuses.includes(s));
    apply({ statuses });
  }

  const clearAll = () => apply({ ...EMPTY_ORDER_FILTERS });

  const chip = (active: boolean) =>
    `min-h-[44px] rounded-full md:min-h-[36px] border px-3 py-1 text-xs font-semibold transition disabled:opacity-60 ${
      active
        ? "border-[var(--accent)] bg-[var(--accent-muted)]/30 text-[var(--foreground)]"
        : "border-[var(--admin-border)] text-[var(--muted)] hover:text-[var(--foreground)]"
    }`;

  const panel = (inSheet: boolean) => (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <span className="me-1 text-xs font-semibold text-[var(--muted)]">{f.status}</span>
        {FILTER_STATUSES.map((status) => (
          <button
            key={status}
            type="button"
            aria-pressed={filters.statuses.includes(status)}
            disabled={pending}
            className={chip(filters.statuses.includes(status))}
            onClick={() => toggleStatus(status)}
          >
            {a.orderStatus[status]}
          </button>
        ))}
        <button
          type="button"
          aria-pressed={filters.feedback === "problem"}
          disabled={pending}
          className={`${chip(filters.feedback === "problem")} ${problemCount > 0 ? "text-[var(--danger)]" : ""}`}
          onClick={() => apply({ feedback: filters.feedback === "problem" ? null : "problem" })}
        >
          شكاوى الزبائن ({problemCount})
        </button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label className="block space-y-1.5">
          <span className="text-xs font-semibold">{f.dateFrom}</span>
          <input
            type="date"
            dir="ltr"
            className="admin-input"
            value={filters.from ?? ""}
            max={filters.to ?? undefined}
            disabled={pending}
            onChange={(e) => apply({ from: e.target.value || null })}
          />
        </label>
        <label className="block space-y-1.5">
          <span className="text-xs font-semibold">{f.dateTo}</span>
          <input
            type="date"
            dir="ltr"
            className="admin-input"
            value={filters.to ?? ""}
            min={filters.from ?? undefined}
            disabled={pending}
            onChange={(e) => apply({ to: e.target.value || null })}
          />
        </label>
        <label className="block space-y-1.5">
          <span className="text-xs font-semibold">{f.product}</span>
          <select
            className="admin-input"
            value={filters.productId ?? ""}
            disabled={pending}
            onChange={(e) => apply({ productId: e.target.value || null })}
          >
            <option value="">{f.allProducts}</option>
            {products.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="block space-y-1.5">
          <span className="text-xs font-semibold">{f.source}</span>
          <select
            className="admin-input"
            value={filters.source ?? ""}
            disabled={pending}
            onChange={(e) => apply({ source: (e.target.value || null) as OrderListFilters["source"] })}
          >
            <option value="">{f.allSources}</option>
            <option value="manual">{f.sourceManual}</option>
            <option value="storefront">{f.sourceStorefront}</option>
          </select>
        </label>
        <label className="block space-y-1.5">
          <span className="text-xs font-semibold">التوصيل</span>
          <select
            className="admin-input"
            value={filters.delivery ?? ""}
            disabled={pending}
            onChange={(e) => apply({ delivery: (e.target.value || null) as OrderListFilters["delivery"] })}
          >
            <option value="">الكل</option>
            <option value="unaccepted">غير مقبول</option>
            <option value="postponed">مؤجل</option>
            <option value="no_answer">لم يرد</option>
          </select>
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {OLDER_THAN_PRESETS.map((days) => (
          <button
            key={days}
            type="button"
            aria-pressed={filters.olderThanDays === days}
            disabled={pending}
            className={chip(filters.olderThanDays === days)}
            onClick={() => apply({ olderThanDays: filters.olderThanDays === days ? null : days })}
          >
            {f.olderThan.replace("{days}", String(days))}
          </button>
        ))}
        {hasServerFilters(filters) && !inSheet ? (
          <button
            type="button"
            disabled={pending}
            className="ms-auto text-xs font-semibold text-[var(--muted)] underline-offset-2 hover:text-[var(--foreground)] hover:underline"
            onClick={clearAll}
          >
            {f.clear}
          </button>
        ) : null}
        {pending ? <span className="text-xs text-[var(--muted)]">{f.applying}</span> : null}
      </div>
    </>
  );

  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((v) => !v)}
          className={`inline-flex min-h-[44px] touch-manipulation items-center gap-2 rounded-xl border px-3 text-sm font-semibold transition md:min-h-[40px] ${
            open || activeCount > 0
              ? "border-[var(--accent)] bg-[var(--accent-muted)]/30 text-[var(--foreground)]"
              : "border-[var(--admin-border)] text-[var(--muted)] hover:text-[var(--foreground)]"
          }`}
        >
          <FilterIcon size={18} />
          <span>{f.toggle}</span>
          {activeCount > 0 ? (
            <span className="min-w-[1.25rem] rounded-full bg-[var(--accent)] px-1.5 text-center text-[11px] font-bold leading-5 text-[var(--accent-foreground)] tabular-nums">
              {activeCount}
            </span>
          ) : null}
        </button>
        {activeCount > 0 ? (
          <button
            type="button"
            aria-label={f.clearAria}
            title={f.clear}
            disabled={pending}
            onClick={clearAll}
            className="inline-flex h-11 w-11 touch-manipulation items-center justify-center rounded-full text-[var(--muted)] transition hover:bg-[var(--fill)] hover:text-[var(--foreground)] disabled:opacity-60 md:h-10 md:w-10"
          >
            <CloseIcon size={16} />
          </button>
        ) : null}
        {pending && !open ? <span className="text-xs text-[var(--muted)]">{f.applying}</span> : null}
      </div>

      {open && desktop ? (
        <div id={panelId} className="admin-card mt-2 space-y-3 px-3 py-3" aria-busy={pending}>
          {panel(false)}
        </div>
      ) : null}

      {open && !desktop ? (
        <AdminSheet
          title={f.title}
          onClose={() => setOpen(false)}
          footer={
            <AdminSheetActions>
              <AdminButton variant="ghost" disabled={pending || !hasServerFilters(filters)} onClick={clearAll}>
                {f.clear}
              </AdminButton>
              <AdminButton onClick={() => setOpen(false)}>{pending ? f.applying : f.showResults}</AdminButton>
            </AdminSheetActions>
          }
        >
          <div id={panelId} className="space-y-4" aria-busy={pending}>
            {panel(true)}
          </div>
        </AdminSheet>
      ) : null}
    </div>
  );
}
