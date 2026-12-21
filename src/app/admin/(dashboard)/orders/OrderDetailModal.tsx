"use client";

import Link from "next/link";
import { createPortal } from "react-dom";
import { useEffect, useId, useRef, useState } from "react";
import type { AdminOrderRow } from "./types";
import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import type { OrderStatus } from "@/types";
import { toast } from "sonner";
import { ErrorBoundary } from "@/components/admin/ErrorBoundary";
import { useAdminAccess, useHasPermission } from "@/components/admin/AdminPermissionsContext";
import {
  canChangeOrderStatus,
  canEditOrderDetails,
  canEditWholeOrder,
  PERMISSIONS,
} from "@/lib/auth/permissions";
import {
  updateOrderDateAction,
  updateOrderDeliveryCostAction,
  updateOrderQuantityAction,
} from "./actions";
import { OrderAutomationPanel } from "./OrderAutomationPanel";
import { OrderInvoicePanel } from "./OrderInvoicePanel";
import { OrderEditDialog } from "./OrderEditDialog";
import { OrderHistoryPanel } from "./OrderHistoryPanel";
import { canCollect, CollectButton } from "./CollectionDialog";
import { AdminBadge } from "@/components/admin/ui";
import { WaLinkButtons } from "../whatsapp/WaLinkButtons";

type Props = {
  order: AdminOrderRow | null;
  open: boolean;
  onClose: () => void;
  onDeleted: (orderId: string) => void;
  onOrderUpdated: (
    orderId: string,
    patch: Partial<AdminOrderRow>,
  ) => void;
  /** 116: opens the collection dialog (absent: no permission, or not the local market). */
  onCollect?: (orderId: string) => void;
};

const DETAIL_DATE_FORMATTER = new Intl.DateTimeFormat("ar", {
  dateStyle: "full",
  timeStyle: "short",
});

/**
 * `Intl.DateTimeFormat.format` throws `RangeError: Invalid time value` when the
 * underlying date is invalid (e.g. a null/garbled `created_at`). A throw here
 * happens mid-render and crashes the modal, which surfaces as a frozen/blank
 * "Order Details" panel. Guard it so the modal always renders.
 */
function formatDetailDate(value: string | null | undefined): string {
  if (!value) return a.common.invalidDate;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return a.common.invalidDate;
  try {
    return DETAIL_DATE_FORMATTER.format(date);
  } catch {
    return a.common.invalidDate;
  }
}

/** Coerce a possibly-missing/string numeric DB field into a finite number. */
function toFiniteNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Supabase relational selects can hydrate a to-one relation as either an object
 * or a single-element array depending on FK detection. Normalize to one product
 * (or null) so field access never lands on `undefined`.
 */
function normalizeProduct(
  products: AdminOrderRow["products"] | AdminOrderRow["products"][],
): AdminOrderRow["products"] {
  if (Array.isArray(products)) return products[0] ?? null;
  return products ?? null;
}

function metaFlagSent(value: boolean | null | undefined): boolean {
  return value === true;
}

type MetaRetryKind = "lead" | "purchase" | "cancel";

async function retryMetaEvent(
  kind: MetaRetryKind,
  orderId: string,
): Promise<{
  state: "sent" | "skipped" | "failed" | "error";
  reason?: string;
}> {
  const path =
    kind === "lead"
      ? "/api/meta/lead"
      : kind === "purchase"
        ? "/api/meta/purchase"
        : "/api/meta/cancel";
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ order_id: orderId }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    lead?: { state: string; reason?: string };
    sent?: boolean;
    skipped?: boolean;
    reason?: string;
    error?: string;
  };
  if (!res.ok) {
    return { state: "error", reason: json.error ?? `http_${res.status}` };
  }

  if (kind === "lead") {
    const payload = json.lead;
    if (!payload?.state) return { state: "error", reason: "invalid_response" };
    return payload as { state: "sent" | "skipped" | "failed" | "error"; reason?: string };
  }

  if (json.sent) return { state: "sent" };
  if (json.skipped) {
    return { state: "skipped", reason: json.reason ?? "skipped" };
  }
  return { state: "failed", reason: json.reason ?? "capi_failed" };
}

function toastMetaRetryResult(
  kind: MetaRetryKind,
  result: { state: string; reason?: string },
): void {
  if (result.state === "sent") {
    if (kind === "lead") toast.success(a.orders.metaLeadCapiOk);
    else if (kind === "purchase") toast.success(a.orders.metaPurchaseCapiOk);
    else toast.success(a.orders.metaCancelCapiOk);
    return;
  }
  if (result.state === "failed") {
    if (kind === "lead") toast.error(a.orders.metaLeadCapiFailed);
    else if (kind === "purchase") toast.error(a.orders.metaPurchaseCapiFailed);
    else toast.error(a.orders.metaCancelCapiFailed);
    return;
  }
  if (result.state === "skipped" && result.reason === "missing_meta_data") {
    if (kind === "lead") toast.warning(a.orders.metaLeadCapiMissingMeta);
    else if (kind === "purchase") toast.warning(a.orders.metaPurchaseCapiMissingMeta);
    else toast.warning(a.orders.metaCancelCapiMissingMeta);
  }
}

export function OrderDetailModal({ order, open, onClose, onDeleted, onOrderUpdated, onCollect }: Props) {
  const titleId = useId();
  const [draftStatus, setDraftStatus] = useState<OrderStatus>("pending");
  const [returnDisposition, setReturnDisposition] = useState<"resellable" | "damaged">("resellable");
  const [saving, setSaving] = useState(false);
  const [mounted, setMounted] = useState(false);
  const saveLockRef = useRef(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!order) return;
    setDraftStatus(order.status);
    setReturnDisposition("resellable");
    setSaving(false);
  }, [order]);

  if (!open || !order || !mounted) return null;
  const currentOrder = order;
  const hasChanges = draftStatus !== order.status;

  async function onSaveChanges() {
    if (saveLockRef.current || saving || !hasChanges) return;
    // «تم التسليم» always asks where the money went: status and treasury change together.
    if (draftStatus === "shipped" && onCollect && canCollect(currentOrder)) {
      onCollect(currentOrder.id);
      return;
    }
    saveLockRef.current = true;
    const prevStatus = currentOrder.status;

    onOrderUpdated(currentOrder.id, { status: draftStatus });
    setSaving(true);

    try {
      const res = await fetch(`/api/orders/${currentOrder.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(
          draftStatus === "internal_return" && prevStatus === "shipped"
            ? { status: draftStatus, return_disposition: returnDisposition }
            : { status: draftStatus },
        ),
      });
      const json = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        order?: { status?: OrderStatus };
        error?: string;
        meta?: {
          purchase?: {
            state: "sent" | "skipped" | "failed";
            reason?: string;
          };
          cancel?: {
            state: "sent" | "skipped" | "failed";
            reason?: string;
          };
        };
      };
      if (!res.ok || !json.success) {
        throw new Error(json.error || a.orders.saveFailed);
      }
      if (json.order?.status) {
        setDraftStatus(json.order.status);
        onOrderUpdated(currentOrder.id, { status: json.order.status });
      }
      const purchaseMeta = json.meta?.purchase;
      if (purchaseMeta?.state === "sent") {
        toast.success(a.orders.metaPurchaseCapiOk);
        onOrderUpdated(currentOrder.id, { meta_purchase_sent: true });
      } else if (purchaseMeta?.state === "failed") {
        toast.error(a.orders.metaPurchaseCapiFailed);
      } else if (
        purchaseMeta?.state === "skipped" &&
        purchaseMeta.reason === "missing_meta_data"
      ) {
        toast.warning(a.orders.metaPurchaseCapiMissingMeta);
      } else if (
        purchaseMeta?.state === "skipped" &&
        purchaseMeta.reason === "already_sent"
      ) {
        onOrderUpdated(currentOrder.id, { meta_purchase_sent: true });
      }

      const cancelMeta = json.meta?.cancel;
      if (cancelMeta?.state === "sent") {
        toast.success(a.orders.metaCancelCapiOk);
        onOrderUpdated(currentOrder.id, { meta_cancel_sent: true });
      } else if (cancelMeta?.state === "failed") {
        toast.error(a.orders.metaCancelCapiFailed);
      } else if (
        cancelMeta?.state === "skipped" &&
        cancelMeta.reason === "missing_meta_data"
      ) {
        toast.warning(a.orders.metaCancelCapiMissingMeta);
      } else if (
        cancelMeta?.state === "skipped" &&
        cancelMeta.reason === "already_sent"
      ) {
        onOrderUpdated(currentOrder.id, { meta_cancel_sent: true });
      }
    } catch (error) {
      onOrderUpdated(currentOrder.id, { status: prevStatus });
      setDraftStatus(prevStatus);
      toast.error(error instanceof Error ? error.message : a.orders.saveFailed);
    } finally {
      saveLockRef.current = false;
      setSaving(false);
    }
  }

  return createPortal(
    <div
      className="admin-shell fixed inset-0 z-[100] flex items-end justify-center p-0 sm:items-center sm:p-4"
      dir="rtl"
      lang="ar"
    >
      <button
        type="button"
        className="absolute inset-0 bg-[var(--overlay)] md:backdrop-blur-[2px]"
        aria-label={a.orders.closeDetail}
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative z-10 flex max-h-[min(92dvh,900px)] w-full max-w-lg flex-col rounded-t-2xl border border-[var(--admin-border-strong)] bg-[var(--admin-elevated)] shadow-[0_24px_60px_-24px_rgba(0,0,0,0.85)] sm:max-h-[90vh] sm:rounded-2xl"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--accent-muted)] px-4 py-4 sm:px-5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={titleId} className="text-lg font-semibold leading-snug">
                {a.orders.orderDetailTitle}
              </h2>
              {order.source === "manual" ? (
                <AdminBadge hue="violet" size="sm">
                  {a.orders.manualSaleBadge}
                </AdminBadge>
              ) : null}
            </div>
            <p className="mt-1 break-all font-mono text-[11px] text-[var(--muted)]" dir="ltr">
              {order.id}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl border border-[var(--accent-muted)] bg-[var(--card)] text-sm font-medium text-[var(--foreground)] transition hover:bg-[var(--accent-muted)]/20"
          >
            {a.orders.closeDetail}
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">
          <ErrorBoundary
            resetKeys={[currentOrder.id]}
            fallback={({ reset }) => (
              <div
                role="alert"
                className="flex flex-col items-center gap-3 rounded-xl border border-red-400/30 bg-red-400/5 px-4 py-8 text-center"
              >
                <p className="text-sm font-semibold text-[var(--foreground)]">
                  {a.common.errorTitle}
                </p>
                <p className="max-w-sm text-xs text-[var(--muted)]">{a.common.errorBody}</p>
                <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={reset}
                    className="min-h-[40px] rounded-xl border border-[var(--accent-muted)] bg-[var(--card)] px-4 py-2 text-sm font-semibold text-[var(--foreground)] transition hover:bg-[var(--accent-muted)]/20"
                  >
                    {a.common.retry}
                  </button>
                  <button
                    type="button"
                    onClick={onClose}
                    className="min-h-[40px] rounded-xl border border-[var(--accent-muted)] bg-[var(--card)] px-4 py-2 text-sm font-semibold text-[var(--foreground)] transition hover:bg-[var(--accent-muted)]/20"
                  >
                    {a.orders.closeDetail}
                  </button>
                </div>
              </div>
            )}
          >
            <OrderDetailSections
              order={currentOrder}
              draftStatus={draftStatus}
              onDraftStatusChange={setDraftStatus}
              returnDisposition={returnDisposition}
              onReturnDispositionChange={setReturnDisposition}
              saving={saving}
              hasChanges={hasChanges}
              onSaveChanges={() => void onSaveChanges()}
              onDeleted={onDeleted}
              onOrderUpdated={onOrderUpdated}
              onCollect={onCollect}
            />
          </ErrorBoundary>
        </div>
      </div>
    </div>,
    document.body,
  );
}

type SectionsProps = {
  order: AdminOrderRow;
  draftStatus: OrderStatus;
  onDraftStatusChange: (status: OrderStatus) => void;
  /** Shipped owned order → internal_return: does the item go back into stock? */
  returnDisposition: "resellable" | "damaged";
  onReturnDispositionChange: (value: "resellable" | "damaged") => void;
  saving: boolean;
  hasChanges: boolean;
  onSaveChanges: () => void;
  onDeleted: (orderId: string) => void;
  onOrderUpdated: (
    orderId: string,
    patch: Partial<AdminOrderRow>,
  ) => void;
  onCollect?: (orderId: string) => void;
};

/**
 * Pure presentation of a single order's details. Kept as a separate component
 * (rather than inline JSX) so that any throw while deriving/displaying order
 * fields is caught by the surrounding `ErrorBoundary` instead of crashing the
 * whole modal and leaving the dashboard stuck behind a frozen backdrop.
 */
function OrderDetailSections({
  order,
  draftStatus,
  onDraftStatusChange,
  returnDisposition,
  onReturnDispositionChange,
  saving,
  hasChanges,
  onSaveChanges,
  onDeleted,
  onOrderUpdated,
  onCollect,
}: SectionsProps) {
  const access = useAdminAccess();
  const canDeleteOrders = useHasPermission(PERMISSIONS.cancel_orders);
  const canEditStatus = canEditOrderDetails(access);
  const canEditOrder = canEditWholeOrder(access);
  const [editing, setEditing] = useState(false);
  // Remounts the history (and the automation panel) after an edit so they reload.
  const [editVersion, setEditVersion] = useState(0);
  const product = normalizeProduct(order?.products);
  const dateStr = formatDetailDate(order?.ordered_at);
  const [metaRetrying, setMetaRetrying] = useState<MetaRetryKind | null>(null);

  async function onMetaRetry(kind: MetaRetryKind) {
    if (metaRetrying) return;
    setMetaRetrying(kind);
    try {
      const result = await retryMetaEvent(kind, order.id);
      toastMetaRetryResult(kind, result);
      if (result.state === "sent" || result.state === "skipped") {
        const patch =
          kind === "lead"
            ? { meta_lead_sent: true }
            : kind === "purchase"
              ? { meta_purchase_sent: true }
              : { meta_cancel_sent: true };
        onOrderUpdated(order.id, patch);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : a.orders.saveFailed);
    } finally {
      setMetaRetrying(null);
    }
  }

  return (
    <div className="space-y-6">
      {canEditOrder ? (
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="min-h-[44px] w-full rounded-xl border border-[var(--accent)] bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-white transition hover:opacity-90"
        >
          ✏️ تعديل الطلب
        </button>
      ) : null}
      {editing ? (
        <OrderEditDialog
          orderId={order.id}
          onClose={() => setEditing(false)}
          onSaved={(row, groupOrderIds) => {
            if (row) {
              onOrderUpdated(order.id, { ...row, wa_conversations: order.wa_conversations, uncollected: order.uncollected });
              for (const id of groupOrderIds) {
                onOrderUpdated(id, { customer_name: row.customer_name, phone: row.phone, customer_language: row.customer_language });
              }
            }
            setEditVersion((v) => v + 1);
          }}
        />
      ) : null}
      <section>
        <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
          {a.orders.sectionMeta}
        </h3>
        <dl className="mt-3 space-y-2 text-sm">
          <div className="flex flex-col gap-0.5 sm:flex-row sm:justify-between sm:gap-4">
            <dt className="text-[var(--muted)]">{a.orders.orderDate}</dt>
            <dd className="break-words">{dateStr}</dd>
          </div>
          {order?.status === "shipped" && order?.shipped_at ? (
            <div className="flex flex-col gap-0.5 sm:flex-row sm:justify-between sm:gap-4">
              <dt className="text-[var(--muted)]">{a.orders.deliveredAt}</dt>
              <dd className="break-words">{formatDetailDate(order.shipped_at)}</dd>
            </div>
          ) : null}
          <div className="flex flex-col gap-0.5 sm:flex-row sm:justify-between sm:gap-4">
            <dt className="text-[var(--muted)]">{a.orders.customer}</dt>
            <dd className="break-words">{order?.customer_name ?? "—"}</dd>
          </div>
          <div className="flex flex-col gap-0.5 sm:flex-row sm:justify-between sm:gap-4">
            <dt className="text-[var(--muted)]">{a.orders.phone}</dt>
            <dd className="break-all" dir="ltr">
              {order?.phone ?? "—"}
            </dd>
          </div>
          <div className="flex flex-col gap-0.5 sm:flex-row sm:justify-between sm:gap-4">
            <dt className="text-[var(--muted)]">مندوب التوصيل</dt>
            <dd className="break-words">{order?.treasury_parties?.name ?? "بدون مندوب"}</dd>
          </div>
          {order?.wa_conversations?.wa_id ? (
            <div className="flex justify-end">
              <WaLinkButtons waId={order.wa_conversations.wa_id} call />
            </div>
          ) : null}
        </dl>
      </section>

      <section>
        <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
          {a.orders.sectionProduct}
        </h3>
        {product ? (
          <div className="mt-3 space-y-2 text-sm">
            <p className="font-medium text-[var(--foreground)]">
              {product?.name_ar ?? a.orders.productUnknown}
              {order.quantity > 1 ? (
                <span className="text-[var(--muted)]"> × {order.quantity}</span>
              ) : null}
            </p>
            {product?.slug ? (
              <p className="text-[var(--muted)]">
                <Link
                  href={`/${product.slug}`}
                  className="text-[var(--accent)] underline underline-offset-2 hover:opacity-90"
                >
                  {a.orders.viewStoreProduct}
                </Link>
              </p>
            ) : null}
            <dl className="mt-2 space-y-1.5 text-sm">
              <div className="flex flex-wrap justify-between gap-2">
                <dt className="text-[var(--muted)]">{a.orders.productPrice}</dt>
                <dd dir="ltr">{formatMoney(toFiniteNumber(product?.price), order?.currency ?? "MRU")}</dd>
              </div>
              {product?.discount_price != null ? (
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="text-[var(--muted)]">{a.orders.productDiscount}</dt>
                  <dd dir="ltr">{formatMoney(toFiniteNumber(product.discount_price), order?.currency ?? "MRU")}</dd>
                </div>
              ) : null}
              {product?.media_url ? (
                <div className="text-xs text-[var(--muted)]">
                  {product.media_type === "video"
                    ? a.orders.mediaVideo
                    : a.orders.mediaImage}
                  :{" "}
                  <span className="break-all font-mono" dir="ltr">
                    {product.media_url}
                  </span>
                </div>
              ) : null}
            </dl>
          </div>
        ) : (
          <p className="mt-2 text-sm text-[var(--muted)]">—</p>
        )}
      </section>

      <section>
        <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
          {a.orders.sectionTotal}
        </h3>
        <dl className="mt-3 space-y-2 text-sm">
          <div className="flex flex-col gap-0.5 sm:flex-row sm:justify-between sm:gap-4">
            <dt className="text-[var(--muted)]">{a.orders.total}</dt>
            <dd dir="ltr">
              {formatMoney(toFiniteNumber(order?.total_price), order?.currency ?? "MRU")}
            </dd>
          </div>
        </dl>
      </section>

      <section>
        <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
          {a.orders.metaTrackingTitle}
        </h3>
        <ul className="mt-3 space-y-2 text-sm">
          <li className="flex flex-wrap items-center justify-between gap-2">
            <span className={metaFlagSent(order.meta_lead_sent) ? "text-[var(--success)]" : "text-[var(--warning)]"}>
              {metaFlagSent(order.meta_lead_sent) ? a.orders.metaLeadSent : a.orders.metaLeadNotSent}
            </span>
            {!metaFlagSent(order.meta_lead_sent) ? (
              <button
                type="button"
                disabled={Boolean(metaRetrying) || saving}
                onClick={() => void onMetaRetry("lead")}
                className="min-h-[44px] rounded-xl border border-[var(--accent-muted)] px-3 py-2 text-xs font-semibold disabled:opacity-60"
              >
                {metaRetrying === "lead" ? a.orders.metaRetrying : a.orders.metaRetryLead}
              </button>
            ) : null}
          </li>
          {order.status === "confirmed" || metaFlagSent(order.meta_purchase_sent) ? (
            <li className="flex flex-wrap items-center justify-between gap-2">
              <span className={metaFlagSent(order.meta_purchase_sent) ? "text-[var(--success)]" : "text-[var(--warning)]"}>
                {metaFlagSent(order.meta_purchase_sent)
                  ? a.orders.metaPurchaseSent
                  : a.orders.metaPurchaseNotSent}
              </span>
              {order.status === "confirmed" && !metaFlagSent(order.meta_purchase_sent) ? (
                <button
                  type="button"
                  disabled={Boolean(metaRetrying) || saving}
                  onClick={() => void onMetaRetry("purchase")}
                  className="min-h-[44px] rounded-xl border border-[var(--accent-muted)] px-3 py-2 text-xs font-semibold disabled:opacity-60"
                >
                  {metaRetrying === "purchase" ? a.orders.metaRetrying : a.orders.metaRetryPurchase}
                </button>
              ) : null}
            </li>
          ) : null}
          {order.status === "cancelled" || metaFlagSent(order.meta_cancel_sent) ? (
            <li className="flex flex-wrap items-center justify-between gap-2">
              <span className={metaFlagSent(order.meta_cancel_sent) ? "text-[var(--success)]" : "text-[var(--warning)]"}>
                {metaFlagSent(order.meta_cancel_sent)
                  ? a.orders.metaCancelSent
                  : a.orders.metaCancelNotSent}
              </span>
              {order.status === "cancelled" && !metaFlagSent(order.meta_cancel_sent) ? (
                <button
                  type="button"
                  disabled={Boolean(metaRetrying) || saving}
                  onClick={() => void onMetaRetry("cancel")}
                  className="min-h-[44px] rounded-xl border border-[var(--accent-muted)] px-3 py-2 text-xs font-semibold disabled:opacity-60"
                >
                  {metaRetrying === "cancel" ? a.orders.metaRetrying : a.orders.metaRetryCancel}
                </button>
              ) : null}
            </li>
          ) : null}
        </ul>
      </section>

      <OrderHistoryPanel key={`history-${order.id}-${order.status}-${editVersion}`} orderId={order.id} />

      {/* 118: hides itself where the invoice does not apply. Reloads when the status or the answer changes. */}
      <OrderInvoicePanel key={`invoice-${order.id}-${order.status}-${order.feedback_status ?? ""}`} orderId={order.id} />

      {canEditStatus ? (
      <section className="rounded-xl border border-[var(--accent-muted)] bg-[var(--card)]/40 p-4">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
          {a.orders.sectionActions}
        </h3>
        <div className="mt-3 flex flex-col gap-3">
          {onCollect && canCollect({ ...order, products: product }) ? (
            <CollectButton status={order.status} onClick={() => onCollect(order.id)} />
          ) : null}
          <select
            disabled={saving}
            className="min-h-[44px] w-full max-w-full rounded-xl border border-[var(--accent-muted)] bg-[var(--background)] px-3 py-2 text-sm disabled:opacity-60"
            value={draftStatus}
            onChange={(e) => onDraftStatusChange(e.target.value as OrderStatus)}
          >
            {(
              [
                "pending",
                "confirmed",
                "shipped",
                "cancelled",
                "requires_human_intervention",
                "internal_return",
              ] as OrderStatus[]
            ).map((value) => {
              if (!canChangeOrderStatus(access, value) && value !== order?.status) return null;
              return (
                <option key={value} value={value}>
                  {a.orderStatus[value]}
                </option>
              );
            })}
          </select>
          {draftStatus === "internal_return" &&
          order.status === "shipped" &&
          order.products?.fulfillment_type !== "affiliate" ? (
            <fieldset className="rounded-xl border border-[var(--accent-muted)] p-3">
              <legend className="px-1 text-xs font-semibold text-[var(--foreground)]">
                {a.orders.returnDispositionTitle}
              </legend>
              <div className="mt-1 flex flex-col gap-2 text-sm sm:flex-row sm:gap-4">
                {(["resellable", "damaged"] as const).map((value) => (
                  <label key={value} className="flex min-h-[40px] items-center gap-2">
                    <input
                      type="radio"
                      name="return-disposition"
                      value={value}
                      disabled={saving}
                      checked={returnDisposition === value}
                      onChange={() => onReturnDispositionChange(value)}
                    />
                    {value === "resellable" ? a.orders.returnResellable : a.orders.returnDamaged}
                  </label>
                ))}
              </div>
            </fieldset>
          ) : null}
          <button
            type="button"
            disabled={saving || !hasChanges || !canChangeOrderStatus(access, draftStatus)}
            onClick={onSaveChanges}
            className="min-h-[44px] w-full rounded-xl border border-[var(--accent-muted)] bg-[var(--card)] px-4 py-2 text-sm font-semibold text-[var(--foreground)] transition hover:bg-[var(--accent-muted)]/20 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {saving ? a.orders.savingChanges : a.orders.saveChanges}
          </button>
        </div>
        <div className="mt-3 border-t border-[var(--accent-muted)] pt-3">
          <label className="text-[11px] font-semibold uppercase tracking-wide text-[var(--muted)]">
            {a.orders.orderDateEdit}
          </label>
          <div className="mt-2">
            <OrderDateEditor order={order} onOrderUpdated={onOrderUpdated} />
          </div>
        </div>
        <div className="mt-3 border-t border-[var(--accent-muted)] pt-3">
          <label className="text-[11px] font-semibold uppercase tracking-wide text-[var(--muted)]">
            {a.orders.quantity}
          </label>
          <div className="mt-2">
            <QuantityEditor order={order} onOrderUpdated={onOrderUpdated} />
          </div>
        </div>
        <div className="mt-3 border-t border-[var(--accent-muted)] pt-3">
          <label className="text-[11px] font-semibold uppercase tracking-wide text-[var(--muted)]">
            {a.orders.deliveryCost}
          </label>
          <div className="mt-2">
            <DeliveryCostEditor order={order} onOrderUpdated={onOrderUpdated} />
          </div>
        </div>
        <div className="mt-3 border-t border-[var(--accent-muted)] pt-3">
          <OrderAutomationPanel
            // Reloads after a delivery / collection (payment and delivery state).
            key={`${order.id}-${order.status}-${order.uncollected === true}-${editVersion}`}
            orderId={order.id}
            onPriceSaved={(total) => onOrderUpdated(order.id, { total_price: total })}
            onResent={() => onOrderUpdated(order.id, { delivery_state: "offered", delivery_agent_id: null, treasury_parties: null })}
            onLanguageChanged={(language) => onOrderUpdated(order.id, { customer_language: language })}
          />
        </div>
        {canDeleteOrders ? (
        <div className="mt-3 border-t border-[var(--accent-muted)] pt-3">
          <button
            type="button"
            disabled={saving}
            className="min-h-[44px] w-full rounded-xl border border-red-400/40 bg-red-400/5 px-4 py-2 text-sm font-semibold text-[var(--danger)] transition hover:bg-red-400/15"
            onClick={() => onDeleted(order.id)}
          >
            {a.orders.delete}
          </button>
        </div>
        ) : null}
      </section>
      ) : null}
    </div>
  );
}

function QuantityEditor({
  order,
  onOrderUpdated,
}: {
  order: AdminOrderRow;
  onOrderUpdated: SectionsProps["onOrderUpdated"];
}) {
  const [draft, setDraft] = useState(() => String(order.quantity ?? 1));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(String(order.quantity ?? 1));
  }, [order.id, order.quantity]);

  async function onSave() {
    if (saving) return;
    const quantity = Number(draft.trim());
    if (!Number.isFinite(quantity) || !Number.isInteger(quantity) || quantity < 1) {
      toast.error(a.orders.quantityInvalid);
      return;
    }
    if (quantity === order.quantity) return;

    setSaving(true);
    try {
      const res = await updateOrderQuantityAction(order.id, quantity);
      if (!res.ok) {
        throw new Error(res.error);
      }
      setDraft(String(res.quantity));
      onOrderUpdated(order.id, { quantity: res.quantity, total_price: res.totalPrice });
      toast.success(a.orders.quantitySaved);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : a.orders.quantitySaveFailed);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex items-center gap-2">
      <input
        type="number"
        min={1}
        step={1}
        inputMode="numeric"
        dir="ltr"
        disabled={saving}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void onSave();
          }
        }}
        className="min-h-[40px] w-full max-w-[10rem] rounded-xl border border-[var(--accent-muted)] bg-[var(--background)] px-3 py-2 text-sm tabular-nums disabled:opacity-60"
      />
      <button
        type="button"
        disabled={saving}
        onClick={() => void onSave()}
        className="min-h-[40px] shrink-0 rounded-xl border border-[var(--accent)] bg-[var(--accent)] px-3 py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {saving ? a.analytics.saving : a.analytics.save}
      </button>
    </div>
  );
}

function OrderDateEditor({
  order,
  onOrderUpdated,
}: {
  order: AdminOrderRow;
  onOrderUpdated: SectionsProps["onOrderUpdated"];
}) {
  const [draft, setDraft] = useState(() => (order.ordered_at ?? "").slice(0, 10));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft((order.ordered_at ?? "").slice(0, 10));
  }, [order.id, order.ordered_at]);

  async function onSave() {
    if (saving) return;
    if (draft === (order.ordered_at ?? "").slice(0, 10)) return;

    setSaving(true);
    try {
      const res = await updateOrderDateAction(order.id, draft);
      if (!res.ok) {
        throw new Error(res.error);
      }
      setDraft(res.orderedAt.slice(0, 10));
      onOrderUpdated(order.id, { ordered_at: res.orderedAt });
      toast.success(a.orders.orderDateSaved);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : a.orders.orderDateSaveFailed);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex items-center gap-2">
      <input
        type="date"
        dir="ltr"
        disabled={saving}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        className="min-h-[40px] w-full max-w-[10rem] rounded-xl border border-[var(--accent-muted)] bg-[var(--background)] px-3 py-2 text-sm tabular-nums disabled:opacity-60"
      />
      <button
        type="button"
        disabled={saving}
        onClick={() => void onSave()}
        className="min-h-[40px] shrink-0 rounded-xl border border-[var(--accent)] bg-[var(--accent)] px-3 py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {saving ? a.analytics.saving : a.analytics.save}
      </button>
    </div>
  );
}

function DeliveryCostEditor({
  order,
  onOrderUpdated,
}: {
  order: AdminOrderRow;
  onOrderUpdated: SectionsProps["onOrderUpdated"];
}) {
  const [draft, setDraft] = useState(() => String(order.delivery_cost ?? ""));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(String(order.delivery_cost ?? ""));
  }, [order.id, order.delivery_cost]);

  async function onSave() {
    if (saving) return;
    const trimmed = draft.trim();
    const amount = trimmed === "" ? null : Number(trimmed);
    if (amount !== null && (!Number.isFinite(amount) || amount < 0)) {
      toast.error(a.orders.deliveryCostInvalid);
      return;
    }

    setSaving(true);
    try {
      const res = await updateOrderDeliveryCostAction(order.id, amount);
      if (!res.ok) {
        throw new Error(res.error);
      }
      setDraft(String(res.amount ?? ""));
      onOrderUpdated(order.id, { delivery_cost: res.amount });
      toast.success(a.orders.deliveryCostSaved);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : a.orders.deliveryCostSaveFailed);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex items-center gap-2">
      <input
        type="number"
        min={0}
        step="0.01"
        inputMode="decimal"
        dir="ltr"
        disabled={saving}
        value={draft}
        placeholder={a.orders.deliveryCostPlaceholder}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void onSave();
          }
        }}
        className="min-h-[40px] w-full max-w-[10rem] rounded-xl border border-[var(--accent-muted)] bg-[var(--background)] px-3 py-2 text-sm tabular-nums disabled:opacity-60"
      />
      <button
        type="button"
        disabled={saving}
        onClick={() => void onSave()}
        className="min-h-[40px] shrink-0 rounded-xl border border-[var(--accent)] bg-[var(--accent)] px-3 py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {saving ? a.analytics.saving : a.analytics.save}
      </button>
    </div>
  );
}
