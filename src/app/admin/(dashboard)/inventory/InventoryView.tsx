"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import { formatDateAr, formatDateTimeAr } from "@/lib/format-date";
import {
  AdminBadge,
  AdminCard,
  AdminEmptyState,
  AdminLinkButton,
  AdminPageHeader,
  AdminSortTh,
  AdminTable,
  AdminTableBody,
  AdminTableHead,
  AdminTableRow,
  AdminTd,
  AdminTh,
} from "@/components/admin/ui";
import type { PurchaseRow, StockRow } from "@/lib/inventory/data";

type Filter = "all" | "low" | "negative";
type SortKey = "movement" | "name" | "onHand" | "reserved" | "available";

function availableClass(level: StockRow["level"]): string {
  if (level === "negative") return "font-bold text-danger";
  if (level === "low") return "font-bold text-warning";
  return "text-ink";
}

export function InventoryView({
  rows,
  goLiveAt,
  purchases,
  isOwner = false,
  showDeletedPurchases = false,
}: {
  rows: StockRow[];
  goLiveAt: string | null;
  purchases: PurchaseRow[];
  isOwner?: boolean;
  showDeletedPurchases?: boolean;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const lowCount = rows.filter((r) => r.level === "low").length;
  const negativeCount = rows.filter((r) => r.level === "negative").length;

  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: "movement", dir: "desc" });
  const visible = useMemo(() => {
    const list =
      filter === "low"
        ? rows.filter((r) => r.level === "low")
        : filter === "negative"
          ? rows.filter((r) => r.level === "negative")
          : rows;
    const sign = sort.dir === "asc" ? 1 : -1;
    // 148: default = most movement first; equal values keep the name order.
    return [...list].sort((x, y) =>
      sort.key === "name"
        ? sign * x.name.localeCompare(y.name, "ar")
        : sign * ((x[sort.key] ?? 0) - (y[sort.key] ?? 0)) || x.name.localeCompare(y.name, "ar"),
    );
  }, [rows, filter, sort]);
  const sortBy = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: key === "name" ? "asc" : "desc" }));
  const dirOf = (key: SortKey) => (sort.key === key ? sort.dir : null);

  return (
    <div className="space-y-5">
      <AdminPageHeader
        title={a.inventory.title}
        subtitle={goLiveAt ? a.inventory.liveSince.replace("{date}", formatDateTimeAr(goLiveAt)) : a.inventory.subtitle}
        actions={
          goLiveAt ? (
            <AdminLinkButton href="/admin/inventory/restock">{a.inventory.restock}</AdminLinkButton>
          ) : null
        }
      />

      {!goLiveAt ? (
        <AdminCard title={a.inventory.notLiveTitle}>
          <p className="text-sm text-muted">{a.inventory.notLiveBody}</p>
          {isOwner ? (
          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            <AdminLinkButton href="/admin/inventory/count-sheet" variant="ghost">
              {a.inventory.printCountSheet}
            </AdminLinkButton>
            <AdminLinkButton href="/admin/inventory/opening">{a.inventory.enterOpeningCount}</AdminLinkButton>
          </div>
          ) : null}
        </AdminCard>
      ) : null}

      {negativeCount > 0 ? (
        <p className="admin-alert-error">{a.inventory.negativeCount.replace("{count}", String(negativeCount))}</p>
      ) : null}
      {lowCount > 0 ? (
        <p className="text-sm font-semibold text-warning">
          {a.inventory.lowCount.replace("{count}", String(lowCount))}
        </p>
      ) : null}

      <div className="admin-chip-strip" role="tablist">
        {(
          [
            ["all", a.inventory.filterAll, rows.length],
            ["low", a.inventory.filterLow, lowCount],
            ["negative", a.inventory.filterNegative, negativeCount],
          ] as const
        ).map(([id, label, count]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={filter === id}
            onClick={() => setFilter(id)}
            className="admin-chip"
            data-active={filter === id}
          >
            {label}
            <span className="admin-chip-count" dir="ltr">{count}</span>
          </button>
        ))}
      </div>

      {rows.length === 0 ? (
        <div className="admin-card"><AdminEmptyState title={a.inventory.noProducts} /></div>
      ) : visible.length === 0 ? (
        <div className="admin-card"><AdminEmptyState title={a.inventory.noneInFilter} /></div>
      ) : (
        <>
          {/* Phone: one row per product, the available stock large */}
          <div className="admin-list md:hidden">
            {visible.map((row) => (
              <Link key={row.productId} href={`/admin/inventory/${row.productId}`} className="admin-list-row">
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2 text-[15px] font-semibold text-ink">
                    <span className="min-w-0 truncate">{row.name}</span>
                    {row.archived ? (
                      <AdminBadge hue="neutral" size="sm" dot={false}>
                        {a.inventory.archived}
                      </AdminBadge>
                    ) : null}
                  </p>
                  <p className="mt-0.5 text-[12px] text-muted">
                    {a.inventory.colOnHand} <span className="font-mono tabular-nums" dir="ltr">{row.onHand}</span>
                    {" · "}
                    {a.inventory.colReserved} <span className="font-mono tabular-nums" dir="ltr">{row.reserved}</span>
                    {" · "}
                    {a.inventory.colMovement} <span className="font-mono tabular-nums" dir="ltr">{row.movement}</span>
                    {row.threshold != null ? (
                      <>
                        {" · "}
                        {a.inventory.colThreshold} <span className="font-mono tabular-nums" dir="ltr">{row.threshold}</span>
                      </>
                    ) : null}
                  </p>
                </div>
                <div className="shrink-0 text-end">
                  <p className={`font-mono text-[20px] leading-tight tabular-nums ${availableClass(row.level)}`} dir="ltr">
                    {row.available}
                  </p>
                  <p className="text-[11px] text-muted">{a.inventory.colAvailable}</p>
                </div>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-muted opacity-60" aria-hidden>
                  <path d="m15 18-6-6 6-6" />
                </svg>
              </Link>
            ))}
          </div>

          {/* Computer: full table */}
          <div className="admin-card hidden overflow-hidden md:block">
            <AdminTable>
              <AdminTableHead>
                <tr>
                  <AdminSortTh dir={dirOf("name")} onSort={() => sortBy("name")}>{a.inventory.colProduct}</AdminSortTh>
                  <AdminSortTh align="end" dir={dirOf("onHand")} onSort={() => sortBy("onHand")}>{a.inventory.colOnHand}</AdminSortTh>
                  <AdminSortTh align="end" dir={dirOf("reserved")} onSort={() => sortBy("reserved")}>{a.inventory.colReserved}</AdminSortTh>
                  <AdminSortTh align="end" dir={dirOf("available")} onSort={() => sortBy("available")}>{a.inventory.colAvailable}</AdminSortTh>
                  <AdminSortTh align="end" dir={dirOf("movement")} onSort={() => sortBy("movement")}>{a.inventory.colMovement}</AdminSortTh>
                  <AdminTh align="end">{a.inventory.colThreshold}</AdminTh>
                  <AdminTh align="end">{a.inventory.colHistory}</AdminTh>
                </tr>
              </AdminTableHead>
              <AdminTableBody>
                {visible.map((row) => (
                  <AdminTableRow key={row.productId}>
                    <AdminTd>
                      <span className="font-semibold">{row.name}</span>
                      {row.archived ? (
                        <span className="ms-2">
                          <AdminBadge hue="neutral" size="sm">
                            {a.inventory.archived}
                          </AdminBadge>
                        </span>
                      ) : null}
                    </AdminTd>
                    <AdminTd align="end" mono>
                      {row.onHand}
                    </AdminTd>
                    <AdminTd align="end" mono>
                      {row.reserved}
                    </AdminTd>
                    <AdminTd align="end" mono>
                      <span className={availableClass(row.level)}>{row.available}</span>
                    </AdminTd>
                    <AdminTd align="end" mono>
                      {row.movement}
                    </AdminTd>
                    <AdminTd align="end" mono>
                      {row.threshold ?? "—"}
                    </AdminTd>
                    <AdminTd align="end">
                      <Link
                        href={`/admin/inventory/${row.productId}`}
                        className="text-[13px] font-semibold text-brand underline-offset-2 hover:underline"
                      >
                        {a.inventory.viewHistory}
                      </Link>
                    </AdminTd>
                  </AdminTableRow>
                ))}
              </AdminTableBody>
            </AdminTable>
          </div>
        </>
      )}
      <p className="text-xs text-muted">{a.inventory.reservedHint}</p>

      {goLiveAt ? (
        <AdminCard
          title={showDeletedPurchases ? `${a.inventory.recentPurchases} · ${a.owner.deletedBadge}` : a.inventory.recentPurchases}
          action={
            isOwner ? (
              <Link
                href={showDeletedPurchases ? "/admin/inventory" : "/admin/inventory?purchases=deleted"}
                className="inline-flex min-h-[44px] items-center text-[15px] font-semibold text-brand"
              >
                {showDeletedPurchases ? a.owner.hideDeleted : a.owner.showDeleted}
              </Link>
            ) : undefined
          }
        >
          {purchases.length === 0 ? (
            <p className="text-sm text-muted">{a.inventory.noPurchases}</p>
          ) : (
            <ul className="space-y-3">
              {purchases.map((p) => (
                <li key={p.id} className="rounded-xl bg-fill p-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold">{p.supplier || "—"}</span>
                    <span className="text-xs text-muted">{formatDateAr(p.purchasedOn)}</span>
                  </div>
                  <ul className="mt-2 space-y-1 text-xs">
                    {p.lines.map((l, i) => (
                      <li key={i} className="flex flex-wrap justify-between gap-2">
                        <span>
                          {l.productName} × <span dir="ltr">{l.quantity}</span>
                        </span>
                        <span className="text-muted" dir="ltr">
                          {formatMoney(l.unitCost, "MRU")} → {formatMoney(l.landedUnitCost, "MRU")}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {p.extraCosts > 0 ? (
                    <p className="mt-1 text-xs text-muted">
                      {a.inventory.extraCosts}: <span dir="ltr">{formatMoney(p.extraCosts, "MRU")}</span>
                    </p>
                  ) : null}
                  {isOwner ? (
                    <Link
                      href={`/admin/inventory/restock/${p.id}`}
                      className="mt-1 inline-flex min-h-[44px] items-center text-[15px] font-semibold text-brand"
                    >
                      {p.deletedAt ? a.owner.restore : a.owner.editRestock}
                    </Link>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </AdminCard>
      ) : null}
    </div>
  );
}
