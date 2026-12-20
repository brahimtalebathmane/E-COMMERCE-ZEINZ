"use client";

import Image from "next/image";
import { useRouter } from "next/navigation";
import { memo, useEffect, useMemo, useState, useTransition } from "react";
import { deleteProductAction, updateProductTestStatusAction } from "./actions";
import type { AdminProductPipelineRow } from "./types";
import { adminAr as a } from "@/locales/admin-ar";
import { PlusIcon } from "@/components/admin/AdminIcons";
import { formatMoney } from "@/lib/currency";
import {
  AdminBadge,
  AdminButton,
  AdminLinkButton,
  AdminPageHeader,
  productPipelineHue,
} from "@/components/admin/ui";
import {
  PIPELINE_TABS,
  codMarginPercent,
  filterProductsByTab,
  sourcingTypeLabel,
  type PipelineTabId,
} from "@/lib/product-pipeline";
import { isLandingVisible, nextProductTestStatuses } from "@/lib/product-test-status";
import { productWhatsAppUrl } from "@/lib/product-sales-channel";
import type { ProductTestingStatus } from "@/types";

type Props = {
  products: AdminProductPipelineRow[];
  /** This list is already scoped to one country (see products/page.tsx), so a single shared currency is correct here. */
  currency: string;
};

/**
 * Rows committed on first paint and per follow-up chunk. Keeps tab switching
 * instant even when a pipeline stage holds hundreds of products: the first
 * page renders synchronously, the remainder streams in idle frames.
 */
const INITIAL_RENDER = 40;
const RENDER_CHUNK = 40;

const MarginBadge = memo(function MarginBadge({
  row,
}: {
  row: AdminProductPipelineRow;
}) {
  const pct = codMarginPercent(row.price, row.discount_price, row.cost_price);
  if (pct == null) {
    return (
      <AdminBadge hue="neutral" size="sm" dot={false}>
        {a.pipeline.marginUnset}
      </AdminBadge>
    );
  }
  const rounded = Math.round(pct * 10) / 10;
  const good = rounded > 60;
  return (
    <AdminBadge hue={good ? "emerald" : "amber"} size="sm">
      <span dir="ltr">
        {a.pipeline.marginLabel}: {rounded}%
      </span>
    </AdminBadge>
  );
});

/** Hosts next.config.ts lets the image optimizer fetch (remotePatterns). Any
 *  other host stays unoptimized: next/image would refuse it. Supabase image
 *  transforms (/render/image) are not enabled on this project (403). */
const OPTIMIZABLE_IMAGE_HOSTS = new Set(
  [
    (() => {
      try {
        return new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").hostname;
      } catch {
        return "";
      }
    })(),
    "i.postimg.cc",
    "image.mux.com",
  ].filter(Boolean),
);

function canOptimizeImage(src: string): boolean {
  try {
    const url = new URL(src);
    return url.protocol === "https:" && OPTIMIZABLE_IMAGE_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

const ProductThumb = memo(function ProductThumb({
  row,
}: {
  row: AdminProductPipelineRow;
}) {
  if (row.media_type === "video" || !row.media_url.trim()) {
    return (
      <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl border border-[var(--admin-border)] bg-[var(--admin-surface)] text-xs text-[var(--muted)]">
        {row.media_type === "video" ? "▶" : "—"}
      </div>
    );
  }
  return (
    <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-xl border border-[var(--admin-border)]">
      <Image
        src={row.media_url}
        alt=""
        fill
        className="object-cover"
        sizes="56px"
        quality={70}
        loading="lazy"
        decoding="async"
        unoptimized={!canOptimizeImage(row.media_url)}
      />
    </div>
  );
});

function EditDeleteActions({
  row,
  busy,
  deletingId,
  onDelete,
}: {
  row: AdminProductPipelineRow;
  busy: boolean;
  deletingId: string | null;
  onDelete: (id: string) => void;
}) {
  const isDeleting = deletingId === row.id;
  return (
    <>
      <AdminLinkButton
        href={`/admin/products/${row.id}/edit`}
        variant="sm-ghost"
        className="flex-1 sm:flex-none"
      >
        {a.products.edit}
      </AdminLinkButton>
      <AdminButton
        type="button"
        variant="danger"
        disabled={busy || isDeleting}
        onClick={() => onDelete(row.id)}
        className="flex-1 sm:flex-none"
      >
        {isDeleting ? a.pipeline.deleting : a.pipeline.delete}
      </AdminButton>
    </>
  );
}

/** Sales channel badge (migration 094), plus a warning when the landing page is incomplete. */
function SalesChannelBadges({ row }: { row: AdminProductPipelineRow }) {
  if (row.sales_channel === "whatsapp") {
    return (
      <AdminBadge hue="emerald" size="sm">
        {a.pipeline.whatsappOnlyBadge}
      </AdminBadge>
    );
  }
  return (
    <span className="inline-flex flex-wrap gap-1">
      <AdminBadge hue="sky" size="sm">
        {a.pipeline.landingChannelBadge}
      </AdminBadge>
      {!row.landing_complete ? (
        <AdminBadge hue="amber" size="sm">
          {a.pipeline.landingIncompleteBadge}
        </AdminBadge>
      ) : null}
    </span>
  );
}

function PipelineActions({
  row,
  tab,
  busy,
  deletingId,
  onStatus,
  onDelete,
}: {
  row: AdminProductPipelineRow;
  tab: PipelineTabId;
  busy: boolean;
  deletingId: string | null;
  onStatus: (id: string, status: ProductTestingStatus) => void;
  onDelete: (id: string) => void;
}) {
  const canViewLanding = Boolean(row.slug) && row.page_published;
  const isWhatsAppOnly = row.sales_channel === "whatsapp";

  return (
    <div className="flex w-full flex-wrap items-stretch gap-2 sm:items-center sm:justify-end">
      {!isWhatsAppOnly && tab !== "failed" && (tab === "research" || !row.landing_complete) ? (
        <AdminLinkButton
          href={`/admin/products/${row.id}/landing-setup`}
          variant="primary"
          className="w-full !px-3 !text-xs sm:w-auto"
        >
          {a.pipeline.setupLanding}
        </AdminLinkButton>
      ) : null}
      {nextProductTestStatuses(row.test_status).map((next) =>
        next === "winner" ? (
          <AdminButton
            key={next}
            type="button"
            variant="sm-ghost"
            disabled={busy}
            onClick={() => onStatus(row.id, next)}
            className="flex-1 !border-emerald-400/40 !bg-emerald-400/10 !text-[var(--success)] hover:!bg-emerald-400/20 sm:flex-none"
          >
            {a.pipeline.markWinner}
          </AdminButton>
        ) : next === "failed" ? (
          <AdminButton
            key={next}
            type="button"
            variant="danger"
            disabled={busy}
            onClick={() => onStatus(row.id, next)}
            className="flex-1 sm:flex-none"
          >
            {a.pipeline.markFailed}
          </AdminButton>
        ) : (
          <AdminButton
            key={next}
            type="button"
            variant="sm-ghost"
            disabled={busy}
            onClick={() => onStatus(row.id, next)}
            className="flex-1 sm:flex-none"
          >
            {a.pipeline.backToResearch}
          </AdminButton>
        ),
      )}
      {canViewLanding ? (
        <AdminLinkButton
          href={`/${row.slug}`}
          variant="sm-ghost"
          className="flex-1 sm:flex-none"
          target="_blank"
          rel="noopener noreferrer"
        >
          {a.products.view}
        </AdminLinkButton>
      ) : null}
      {isWhatsAppOnly && isLandingVisible(row.test_status) ? (
        <AdminLinkButton
          href={productWhatsAppUrl(row.name_ar)}
          variant="sm-ghost"
          className="flex-1 sm:flex-none"
          target="_blank"
          rel="noopener noreferrer"
        >
          {a.pipeline.whatsappLink}
        </AdminLinkButton>
      ) : null}
      <EditDeleteActions row={row} busy={busy} deletingId={deletingId} onDelete={onDelete} />
    </div>
  );
}

export function ProductsAdminView({ products, currency }: Props) {
  const router = useRouter();
  const [tab, setTab] = useState<PipelineTabId>("research");
  const [pending, startTransition] = useTransition();
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const filtered = useMemo(
    () => filterProductsByTab(products, tab),
    [products, tab],
  );

  const [renderCount, setRenderCount] = useState(INITIAL_RENDER);

  useEffect(() => {
    setRenderCount(Math.min(INITIAL_RENDER, filtered.length));
  }, [filtered]);

  useEffect(() => {
    if (renderCount >= filtered.length) return;
    const id = requestAnimationFrame(() => {
      setRenderCount((c) => Math.min(filtered.length, c + RENDER_CHUNK));
    });
    return () => cancelAnimationFrame(id);
  }, [renderCount, filtered.length]);

  const visible =
    filtered.length <= renderCount ? filtered : filtered.slice(0, renderCount);

  const counts = useMemo(() => {
    const c: Record<PipelineTabId, number> = {
      research: 0,
      winner: 0,
      failed: 0,
    };
    for (const p of products) c[p.test_status] += 1;
    return c;
  }, [products]);

  function handleStatus(id: string, status: ProductTestingStatus) {
    setError(null);
    startTransition(async () => {
      try {
        await updateProductTestStatusAction(id, status);
        router.refresh();
      } catch (e) {
        setError(e instanceof Error ? e.message : a.pipeline.statusUpdateFailed);
      }
    });
  }

  function handleDelete(id: string) {
    if (deletingId) return;
    if (!confirm(a.pipeline.deleteConfirm)) return;
    setError(null);
    setDeletingId(id);
    startTransition(async () => {
      try {
        const result = await deleteProductAction(id);
        if (!result.ok) {
          setError(result.error);
          return;
        }
        router.refresh();
      } catch (e) {
        setError(e instanceof Error ? e.message : a.pipeline.deleteFailed);
      } finally {
        setDeletingId(null);
      }
    });
  }

  const price = (p: AdminProductPipelineRow) =>
    formatMoney(p.discount_price != null ? Number(p.discount_price) : Number(p.price), currency);

  return (
    <div>
      <AdminPageHeader
        title={a.products.title}
        actions={
          <AdminLinkButton href="/admin/products/new">
            <PlusIcon size={18} />
            {a.products.newProduct}
          </AdminLinkButton>
        }
      />

      <div className="relative -mx-1">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-y-0 start-0 z-10 w-6 bg-gradient-to-r from-[var(--admin-surface)] to-transparent sm:w-8"
        />
        <div
          aria-hidden
          className="pointer-events-none absolute inset-y-0 end-0 z-10 w-6 bg-gradient-to-l from-[var(--admin-surface)] to-transparent sm:w-8"
        />
        <div
          className="flex gap-2 overflow-x-auto scroll-smooth px-1 pb-2 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          role="tablist"
        >
          {PIPELINE_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => setTab(t.id)}
              className="admin-tab-pill"
              data-active={tab === t.id}
            >
              {t.label}
              <span
                className={`inline-flex min-w-5 items-center justify-center rounded-full px-1.5 text-xs tabular-nums ${
                  tab === t.id ? "bg-[var(--accent)]/25 text-[var(--foreground)]" : "bg-[var(--fill-strong)] text-[var(--muted)]"
                }`}
                dir="ltr"
              >
                {counts[t.id]}
              </span>
            </button>
          ))}
        </div>
      </div>

      {error ? (
        <p className="mt-4 text-sm text-[var(--danger)]" role="alert">
          {error}
        </p>
      ) : null}

      {filtered.length === 0 ? (
        <p className="mt-10 text-center text-sm text-[var(--muted)]">{a.pipeline.emptyTab}</p>
      ) : (
        <>
          {/* Mobile cards */}
          <div className="mt-5 grid gap-3 md:hidden">
            {visible.map((p) => (
              <div key={p.id} className="admin-card cv-row p-4">
                <div className="flex gap-3">
                  <ProductThumb row={p} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-semibold text-[var(--foreground)]">{p.name_ar}</p>
                    <div className="mt-0.5">
                      <SalesChannelBadges row={p} />
                    </div>
                    {tab === "research" ? (
                      <p className="mt-0.5 text-xs text-[var(--muted)]">
                        {sourcingTypeLabel(p.sourcing_type)}
                      </p>
                    ) : (
                      <p className="mt-0.5 truncate font-mono text-[11px] text-[var(--muted)]" dir="ltr">
                        {p.slug}
                      </p>
                    )}
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <span className="text-sm font-bold tabular-nums text-[var(--foreground)]" dir="ltr">
                        {price(p)}
                      </span>
                      {tab === "research" ? (
                        <MarginBadge row={p} />
                      ) : (
                        <AdminBadge hue={productPipelineHue(p.test_status)} size="sm">
                          {a.productStatus[p.test_status]}
                        </AdminBadge>
                      )}
                    </div>
                  </div>
                </div>
                <div className="mt-3 border-t border-[var(--admin-border)] pt-3">
                  <PipelineActions
                    row={p}
                    tab={tab}
                    busy={pending}
                    deletingId={deletingId}
                    onStatus={handleStatus}
                    onDelete={handleDelete}
                  />
                </div>
              </div>
            ))}
          </div>

          {/* Desktop table */}
          <div className="admin-card mt-5 hidden overflow-hidden md:block">
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-[var(--admin-border)] text-sm">
                <thead className="bg-[var(--fill)] text-start text-[11px] font-semibold uppercase tracking-wide text-[var(--muted)]">
                  <tr>
                    {tab === "research" ? (
                      <>
                        <th className="px-4 py-3 text-start">{a.pipeline.image}</th>
                        <th className="px-4 py-3 text-start">{a.products.name}</th>
                        <th className="px-4 py-3 text-start">{a.pipeline.priceColumn}</th>
                        <th className="px-4 py-3 text-start">{a.pipeline.sourcingType}</th>
                        <th className="px-4 py-3 text-start">{a.pipeline.codMargin}</th>
                        <th className="px-4 py-3" />
                      </>
                    ) : (
                      <>
                        <th className="px-4 py-3 text-start">{a.products.name}</th>
                        <th className="px-4 py-3 text-start">{a.products.slug}</th>
                        <th className="px-4 py-3 text-start">{a.products.price}</th>
                        <th className="px-4 py-3" />
                      </>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--admin-border)]">
                  {visible.map((p) =>
                    tab === "research" ? (
                      <tr key={p.id} className="transition hover:bg-[var(--fill)]">
                        <td className="px-4 py-3">
                          <ProductThumb row={p} />
                        </td>
                        <td className="px-4 py-3 font-medium">
                          {p.name_ar}
                          <span className="ms-2 align-middle">
                            <SalesChannelBadges row={p} />
                          </span>
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap tabular-nums" dir="ltr">
                          {price(p)}
                        </td>
                        <td className="px-4 py-3">{sourcingTypeLabel(p.sourcing_type)}</td>
                        <td className="px-4 py-3">
                          <MarginBadge row={p} />
                        </td>
                        <td className="px-4 py-3 text-end">
                          <PipelineActions
                            row={p}
                            tab={tab}
                            busy={pending}
                            deletingId={deletingId}
                            onStatus={handleStatus}
                            onDelete={handleDelete}
                          />
                        </td>
                      </tr>
                    ) : (
                      <tr key={p.id} className="transition hover:bg-[var(--fill)]">
                        <td className="px-4 py-3 font-medium">
                          {p.name_ar}
                          <span className="ms-2 align-middle">
                            <SalesChannelBadges row={p} />
                          </span>
                        </td>
                        <td className="px-4 py-3 font-mono text-xs text-[var(--muted)]" dir="ltr">
                          {p.slug}
                        </td>
                        <td className="px-4 py-3 tabular-nums" dir="ltr">
                          {price(p)}
                        </td>
                        <td className="px-4 py-3 text-end">
                          <PipelineActions
                            row={p}
                            tab={tab}
                            busy={pending}
                            deletingId={deletingId}
                            onStatus={handleStatus}
                            onDelete={handleDelete}
                          />
                        </td>
                      </tr>
                    ),
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
