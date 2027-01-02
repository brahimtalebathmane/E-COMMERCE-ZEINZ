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
import { META_DELIVERY_TIMING_SINCE } from "@/lib/meta/delivery-timing";
import { canCollect, CollectButton } from "./CollectionDialog";
import { AdminBadge } from "@/components/admin/ui";
import { WaChatLink } from "@/components/admin/WaChatLink";
import { OrderStatusBadge } from "@/components/admin/OrderStatusBadge";
import { CancelReasonPicker } from "@/components/admin/CancelReasonPicker";
import type { StaffCancelReason } from "@/lib/orders/cancel-reasons";
import { markNoAnswerAction } from "./call-actions";
import { postponeOrderAction } from "./automation-actions";
import { OrderPostponePanel, PostponeForm } from "../postponed/PostponeControls";
import { tomorrowPicker } from "@/lib/orders/postponed";
import { extraLinesCount, orderLines } from "@/lib/orders/order-lines";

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
  const [cancelReason, setCancelReason] = useState<{ reason: StaffCancelReason; note: string | null } | null>(null);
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
    setCancelReason(null);
    setSaving(false);
  }, [order]);

  if (!open || !order || !mounted) return null;
  const currentOrder = order;
  const hasChanges = draftStatus !== order.status;

  async function onSaveChanges() {
    if (saveLockRef.current || saving || !hasChanges) return;
    // 160: a cancel always carries its reason (picked under the list).
    if (draftStatus === "cancelled" && !cancelReason) {
      toast.error("اختر سبب الإلغاء.");
      return;
    }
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
            : draftStatus === "cancelled" && cancelReason
              ? { status: draftStatus, cancel_reason: cancelReason.reason, cancel_note: cancelReason.note }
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
      // No Purchase message on a status change: Purchase is sent after
      // delivery by the job queue (migration 139).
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
      className="admin-shell fixed inset-0 z-[100] flex items-end justify-center p-0 md:items-stretch md:justify-end"
      dir="rtl"
      lang="ar"
    >
      <button
        type="button"
        className="admin-overlay absolute inset-0 bg-[var(--overlay)] md:backdrop-blur-[3px]"
        aria-label={a.orders.closeDetail}
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="admin-sheet-panel admin-drawer relative z-10 flex max-h-[min(92dvh,900px)] w-full flex-col overflow-hidden rounded-t-[24px] bg-canvas shadow-[var(--admin-shadow-lg)] md:h-dvh md:max-h-none md:max-w-[540px] md:rounded-none md:rounded-e-none md:rounded-s-[20px]"
      >
        <div className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-[var(--admin-border-strong)] md:hidden" aria-hidden />
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-line px-4 pb-3 pt-2 md:px-5 md:pt-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={titleId} className="text-[18px] font-bold leading-snug">
                {a.orders.orderDetailTitle}
              </h2>
              {order.source === "manual" ? (
                <AdminBadge hue="violet" size="sm">
                  {a.orders.manualSaleBadge}
                </AdminBadge>
              ) : null}
            </div>
            <p className="mt-1 break-all font-mono text-[11px] text-muted" dir="ltr">
              {order.id}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={a.orders.closeDetail}
            title={a.orders.closeDetail}
            className="admin-icon-btn -me-1 mt-1"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden>
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-[max(env(safe-area-inset-bottom),1rem)] pt-3 md:px-4">
          <ErrorBoundary
            resetKeys={[currentOrder.id]}
            fallback={({ reset }) => (
              <div
                role="alert"
                className="flex flex-col items-center gap-3 rounded-xl border border-transparent bg-[var(--hue-red-bg)] px-4 py-8 text-center"
              >
                <p className="text-sm font-semibold text-ink">
                  {a.common.errorTitle}
                </p>
                <p className="max-w-sm text-xs text-muted">{a.common.errorBody}</p>
                <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={reset}
                    className="min-h-[40px] rounded-xl border border-line bg-surface px-4 py-2 text-sm font-semibold text-ink transition hover:bg-fill"
                  >
                    {a.common.retry}
                  </button>
                  <button
                    type="button"
                    onClick={onClose}
                    className="min-h-[40px] rounded-xl border border-line bg-surface px-4 py-2 text-sm font-semibold text-ink transition hover:bg-fill"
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
              cancelReason={cancelReason}
              onCancelReasonChange={setCancelReason}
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
  cancelReason: { reason: StaffCancelReason; note: string | null } | null;
  onCancelReasonChange: (value: { reason: StaffCancelReason; note: string | null } | null) => void;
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
  cancelReason,
  onCancelReasonChange,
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
  // 139: a return before delivery (never shipped) owes a CancelledLead like a
  // cancelled order — only for returns since the rule went live; a return
  // after delivery keeps its Purchase and shows no CancelledLead at all.
  const returnedAfterDelivery = order.status === "internal_return" && Boolean(order.shipped_at);
  const returnedBeforeDelivery =
    order.status === "internal_return" &&
    !order.shipped_at &&
    Date.parse(order.updated_at ?? "") >= Date.parse(META_DELIVERY_TIMING_SINCE);
  const cancelLeadOwed = order.status === "cancelled" || returnedBeforeDelivery;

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
    <div className="space-y-3 [&>section]:rounded-2xl [&>section]:bg-surface [&>section]:p-4">
      {/* Summary: who, what, how much, and the two ways to reach the customer. */}
      <section className="!bg-transparent !p-0">
        <div className="rounded-2xl bg-surface p-4">
          <div className="flex flex-wrap items-center gap-1.5">
            <OrderStatusBadge order={order} size="md" />
            {order.short_code ? (
              <span className="rounded-full bg-fill px-2 py-0.5 font-mono text-[12px] text-muted" dir="ltr">#{order.short_code}</span>
            ) : null}
            <span className="ms-auto text-[12px] text-muted">{dateStr}</span>
          </div>
          <div className="mt-3 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="break-words text-[19px] font-bold leading-snug">{order.customer_name?.trim() || a.orders.customer}</p>
              <p className="mt-0.5 text-[14px] text-muted">
                {product?.name_ar ?? a.orders.productUnknown}
                {order.quantity > 1 ? <span dir="ltr">{` × ${order.quantity}`}</span> : null}
                {extraLinesCount(order.upsell_items) > 0 ? <span dir="ltr">{` +${extraLinesCount(order.upsell_items)}`}</span> : null}
              </p>
            </div>
            <p className="shrink-0 text-[20px] font-bold tabular-nums" dir="ltr">
              {formatMoney(toFiniteNumber(order?.total_price), order?.currency ?? "MRU")}
            </p>
          </div>
          {order.phone ? (
            <div className="mt-3 grid grid-cols-2 gap-2">
              <a href={`tel:${order.phone}`} className="admin-btn-secondary !min-h-[42px] !text-brand">
                اتصال
              </a>
              <WaChatLink
                phone={order.wa_conversations?.wa_id ?? order.phone}
                className="admin-btn-secondary !min-h-[42px] !text-brand"
              >
                واتساب
              </WaChatLink>
            </div>
          ) : null}
          {order.location_url && /^https:\/\//.test(order.location_url) ? (
            <a
              href={order.location_url}
              target="_blank"
              rel="noopener noreferrer"
              className="admin-btn-secondary mt-2 flex !min-h-[42px] w-full items-center justify-center !text-brand"
            >
              📍 فتح الموقع{order.location_name?.trim() ? ` (${order.location_name.trim()})` : ""}
            </a>
          ) : null}
        </div>
      </section>

      {canEditStatus ? (
      <section>
        <h3 className="admin-eyebrow">
          {a.orders.sectionActions}
        </h3>
        <div className="mt-3 flex flex-col gap-3">
          {onCollect && canCollect({ ...order, products: product }) ? (
            <CollectButton status={order.status} onClick={() => onCollect(order.id)} />
          ) : null}
          <select
            disabled={saving}
            className="admin-input"
            value={draftStatus}
            onChange={(e) => onDraftStatusChange(e.target.value as OrderStatus)}
          >
            {(["pending", "no_answer", "customer_postponed", "confirmed", "shipped", "internal_return", "cancelled"] as OrderStatus[]).map((value) => {
              // 160: «مؤجل» (a time) and «لا يرد» (a call attempt) have their own buttons, never this list.
              if ((value === "customer_postponed" || value === "no_answer") && value !== order?.status) return null;
              if (!canChangeOrderStatus(access, value) && value !== order?.status) return null;
              return (
                <option key={value} value={value}>
                  {a.orderStatus[value]}
                </option>
              );
            })}
          </select>
          {draftStatus === "cancelled" && order.status !== "cancelled" ? (
            cancelReason ? (
              <p className="rounded-xl bg-fill p-3 text-sm">
                سبب الإلغاء: {CANCEL_LABEL[cancelReason.reason] ?? cancelReason.reason}
                {cancelReason.note ? ` — ${cancelReason.note}` : ""}{" "}
                <button type="button" className="text-brand underline" onClick={() => onCancelReasonChange(null)}>
                  تغيير
                </button>
              </p>
            ) : (
              <CancelReasonPicker
                busy={saving}
                label="اعتماد السبب"
                onCancel={(reason, note) => onCancelReasonChange({ reason, note })}
              />
            )
          ) : null}
          {(order.status === "pending" || order.status === "no_answer" || order.status === "customer_postponed" ||
            (order.status === "confirmed" && order.delivery_state !== "delivered")) &&
          canChangeOrderStatus(access, "confirmed") ? (
            <>
              <NoAnswerButton order={order} onOrderUpdated={onOrderUpdated} />
              <PostponeButton order={order} onOrderUpdated={onOrderUpdated} />
            </>
          ) : null}
          {draftStatus === "internal_return" &&
          order.status === "shipped" &&
          order.products?.fulfillment_type !== "affiliate" ? (
            <fieldset className="rounded-xl bg-fill p-3">
              <legend className="px-1 text-xs font-semibold text-ink">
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
            className={`w-full ${hasChanges ? "admin-btn-primary" : "admin-btn-secondary"}`}
          >
            {saving ? a.orders.savingChanges : a.orders.saveChanges}
          </button>
        </div>
        <div className="mt-3 border-t border-line pt-3">
          <label className="admin-eyebrow">
            {a.orders.orderDateEdit}
          </label>
          <div className="mt-2">
            <OrderDateEditor order={order} onOrderUpdated={onOrderUpdated} />
          </div>
        </div>
        <div className="mt-3 border-t border-line pt-3">
          <label className="admin-eyebrow">
            {a.orders.quantity}
            {extraLinesCount(order.upsell_items) > 0 ? ` — ${product?.name_ar ?? a.orders.productUnknown}` : ""}
          </label>
          <div className="mt-2">
            <QuantityEditor order={order} onOrderUpdated={onOrderUpdated} />
          </div>
        </div>
        <div className="mt-3 border-t border-line pt-3">
          <label className="admin-eyebrow">
            {a.orders.deliveryCost}
          </label>
          <div className="mt-2">
            <DeliveryCostEditor order={order} onOrderUpdated={onOrderUpdated} />
          </div>
        </div>
        <div className="mt-3 border-t border-line pt-3">
          <OrderAutomationPanel
            // Reloads after a delivery / collection (payment and delivery state).
            key={`${order.id}-${order.status}-${order.uncollected === true}-${editVersion}`}
            orderId={order.id}
            onPriceSaved={(total) => onOrderUpdated(order.id, { total_price: total })}
            onResent={() => onOrderUpdated(order.id, { delivery_state: "offered", delivery_agent_id: null, treasury_parties: null })}
            onLanguageChanged={(language) => onOrderUpdated(order.id, { customer_language: language })}
            onStatusChanged={(status) => onOrderUpdated(order.id, { status: status as OrderStatus })}
          />
        </div>
        {canDeleteOrders ? (
        <div className="mt-3 border-t border-line pt-3">
          <button
            type="button"
            disabled={saving}
            className="min-h-[44px] w-full rounded-xl border border-transparent bg-[var(--hue-red-bg)] px-4 py-2 text-sm font-semibold text-danger transition hover:brightness-110"
            onClick={() => onDeleted(order.id)}
          >
            {a.orders.delete}
          </button>
        </div>
        ) : null}
      </section>
      ) : null}
      {canEditOrder ? (
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="admin-btn-secondary w-full !text-brand"
        >
          تعديل الطلب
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
        <h3 className="admin-eyebrow">
          {a.orders.sectionMeta}
        </h3>
        <dl className="mt-3 space-y-2 text-sm">
          <div className="flex items-baseline justify-between gap-4 [&>dd]:min-w-0 [&>dd]:text-end">
            <dt className="text-muted">{a.orders.orderDate}</dt>
            <dd className="break-words">{dateStr}</dd>
          </div>
          {order?.status === "shipped" && order?.shipped_at ? (
            <div className="flex items-baseline justify-between gap-4 [&>dd]:min-w-0 [&>dd]:text-end">
              <dt className="text-muted">{a.orders.deliveredAt}</dt>
              <dd className="break-words">{formatDetailDate(order.shipped_at)}</dd>
            </div>
          ) : null}
          <div className="flex items-baseline justify-between gap-4 [&>dd]:min-w-0 [&>dd]:text-end">
            <dt className="text-muted">{a.orders.customer}</dt>
            <dd className="break-words">{order?.customer_name ?? "—"}</dd>
          </div>
          <div className="flex items-baseline justify-between gap-4 [&>dd]:min-w-0 [&>dd]:text-end">
            <dt className="text-muted">{a.orders.phone}</dt>
            <dd className="break-all" dir="ltr">
              {order?.phone ?? "—"}
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-4 [&>dd]:min-w-0 [&>dd]:text-end">
            <dt className="text-muted">مندوب التوصيل</dt>
            <dd className="break-words">{order?.treasury_parties?.name ?? "بدون مندوب"}</dd>
          </div>
        </dl>
      </section>

      <section>
        <h3 className="admin-eyebrow">
          {a.orders.sectionProduct}
        </h3>
        {product ? (
          <div className="mt-3 space-y-2 text-sm">
            <p className="font-medium text-ink">
              {product?.name_ar ?? a.orders.productUnknown}
              {order.quantity > 1 ? (
                <span className="text-muted"> × {order.quantity}</span>
              ) : null}
            </p>
            {product?.slug ? (
              <p className="text-muted">
                <Link
                  href={`/${product.slug}`}
                  className="text-brand underline underline-offset-2 hover:opacity-90"
                >
                  {a.orders.viewStoreProduct}
                </Link>
              </p>
            ) : null}
            <dl className="mt-2 space-y-1.5 text-sm">
              <div className="flex flex-wrap justify-between gap-2">
                <dt className="text-muted">{a.orders.productPrice}</dt>
                <dd dir="ltr">{formatMoney(toFiniteNumber(product?.price), order?.currency ?? "MRU")}</dd>
              </div>
              {product?.discount_price != null ? (
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="text-muted">{a.orders.productDiscount}</dt>
                  <dd dir="ltr">{formatMoney(toFiniteNumber(product.discount_price), order?.currency ?? "MRU")}</dd>
                </div>
              ) : null}
            </dl>
          </div>
        ) : (
          <p className="mt-2 text-sm text-muted">—</p>
        )}
        <OrderLinesList order={order} mainName={product?.name_ar ?? a.orders.productUnknown} />
      </section>

      <section>
        <h3 className="admin-eyebrow">
          {a.orders.sectionTotal}
        </h3>
        <dl className="mt-3 space-y-2 text-sm">
          <div className="flex items-baseline justify-between gap-4 [&>dd]:min-w-0 [&>dd]:text-end">
            <dt className="text-muted">{a.orders.total}</dt>
            <dd dir="ltr">
              {formatMoney(toFiniteNumber(order?.total_price), order?.currency ?? "MRU")}
            </dd>
          </div>
        </dl>
      </section>

      <section>
        <h3 className="admin-eyebrow">
          {a.orders.metaTrackingTitle}
        </h3>
        <ul className="mt-3 space-y-2 text-sm">
          <li className="flex flex-wrap items-center justify-between gap-2">
            <span className={metaFlagSent(order.meta_lead_sent) ? "text-success" : "text-warning"}>
              {metaFlagSent(order.meta_lead_sent) ? a.orders.metaLeadSent : a.orders.metaLeadNotSent}
            </span>
            {!metaFlagSent(order.meta_lead_sent) ? (
              <button
                type="button"
                disabled={Boolean(metaRetrying) || saving}
                onClick={() => void onMetaRetry("lead")}
                className="admin-btn-secondary !min-h-[36px] !px-3 !text-[13px]"
              >
                {metaRetrying === "lead" ? a.orders.metaRetrying : a.orders.metaRetryLead}
              </button>
            ) : null}
          </li>
          {/* 139: Purchase is owed once the order is delivered (shipped). */}
          {order.status === "confirmed" && !metaFlagSent(order.meta_purchase_sent) ? (
            <li className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-muted">{a.orders.metaPurchaseAfterDelivery}</span>
            </li>
          ) : null}
          {order.status === "shipped" || metaFlagSent(order.meta_purchase_sent) ? (
            <li className="flex flex-wrap items-center justify-between gap-2">
              <span className={metaFlagSent(order.meta_purchase_sent) ? "text-success" : "text-warning"}>
                {metaFlagSent(order.meta_purchase_sent)
                  ? a.orders.metaPurchaseSent
                  : a.orders.metaPurchaseNotSent}
              </span>
              {order.status === "shipped" && !metaFlagSent(order.meta_purchase_sent) ? (
                <button
                  type="button"
                  disabled={Boolean(metaRetrying) || saving}
                  onClick={() => void onMetaRetry("purchase")}
                  className="admin-btn-secondary !min-h-[36px] !px-3 !text-[13px]"
                >
                  {metaRetrying === "purchase" ? a.orders.metaRetrying : a.orders.metaRetryPurchase}
                </button>
              ) : null}
            </li>
          ) : null}
          {/* CancelledLead: cancelled, or returned before delivery (since 139); never a return after delivery. */}
          {cancelLeadOwed || (metaFlagSent(order.meta_cancel_sent) && !returnedAfterDelivery) ? (
            <li className="flex flex-wrap items-center justify-between gap-2">
              <span className={metaFlagSent(order.meta_cancel_sent) ? "text-success" : "text-warning"}>
                {metaFlagSent(order.meta_cancel_sent)
                  ? a.orders.metaCancelSent
                  : a.orders.metaCancelNotSent}
              </span>
              {cancelLeadOwed && !metaFlagSent(order.meta_cancel_sent) ? (
                <button
                  type="button"
                  disabled={Boolean(metaRetrying) || saving}
                  onClick={() => void onMetaRetry("cancel")}
                  className="admin-btn-secondary !min-h-[36px] !px-3 !text-[13px]"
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

    </div>
  );
}

/** 140: every product of the order with its quantity and price (shown only when there is more than one). */
function OrderLinesList({ order, mainName }: { order: AdminOrderRow; mainName: string }) {
  if (extraLinesCount(order.upsell_items) === 0) return null;
  const lines = orderLines(order, (id) => (id === order.product_id ? mainName : null));
  const currency = order.currency ?? "MRU";
  return (
    <div className="mt-3 border-t border-line pt-3">
      <p className="admin-eyebrow">منتجات الطلب ({lines.length})</p>
      <ul className="mt-2 space-y-1.5 text-sm">
        {lines.map((l) => (
          <li key={l.lineNo} className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="min-w-0 break-words">
              {l.lineNo === 0 ? mainName : l.name}
              <span className="text-muted" dir="ltr">{` × ${l.quantity}`}</span>
              {l.kind === "upsell" ? <span className="text-muted"> (عرض إضافي)</span> : null}
            </span>
            <span className="tabular-nums" dir="ltr">
              {l.quantity > 1 ? `${formatMoney(l.unitPrice, currency)} × ${l.quantity} = ` : ""}
              {formatMoney(l.lineTotal, currency)}
            </span>
          </li>
        ))}
      </ul>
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
        className="admin-input max-w-[10rem] !min-h-[40px] tabular-nums disabled:opacity-60"
      />
      <button
        type="button"
        disabled={saving}
        onClick={() => void onSave()}
        className="min-h-[40px] shrink-0 rounded-xl border border-[var(--accent)] bg-brand px-3 py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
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
        className="admin-input max-w-[10rem] !min-h-[40px] tabular-nums disabled:opacity-60"
      />
      <button
        type="button"
        disabled={saving}
        onClick={() => void onSave()}
        className="min-h-[40px] shrink-0 rounded-xl border border-[var(--accent)] bg-brand px-3 py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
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
        className="admin-input max-w-[10rem] !min-h-[40px] tabular-nums disabled:opacity-60"
      />
      <button
        type="button"
        disabled={saving}
        onClick={() => void onSave()}
        className="min-h-[40px] shrink-0 rounded-xl border border-[var(--accent)] bg-brand px-3 py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {saving ? a.analytics.saving : a.analytics.save}
      </button>
    </div>
  );
}

const CANCEL_LABEL: Record<string, string> = {
  refused: "رفض الطلب",
  price: "السعر",
  changed_mind: "غيّر رأيه",
  unreachable: "لا يرد",
  wrong_number: "رقم خاطئ",
  other: "سبب آخر",
};

/**
 * 160: «لا يرد» in one click: counts the attempt, sends the customer the one
 * «حاولنا الاتصال بكم» message of this order, starts the 48 h automatic cancel
 * at the first mark. A confirmed order stays confirmed (the mark shows next to «مؤكد»).
 */
function NoAnswerButton({ order, onOrderUpdated }: { order: AdminOrderRow; onOrderUpdated: (orderId: string, patch: Partial<AdminOrderRow>) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      className="admin-btn-secondary w-full"
      onClick={async () => {
        setBusy(true);
        const r = await markNoAnswerAction(order.id);
        setBusy(false);
        if (!r.ok) {
          toast.error(r.error);
          return;
        }
        toast.success(r.notice ?? "سُجّل «لا يرد».");
        onOrderUpdated(
          order.id,
          order.status === "confirmed"
            ? { call_outcome: "no_answer", call_attempts: (order.call_attempts ?? 0) + 1 }
            : { status: "no_answer", call_attempts: (order.call_attempts ?? 0) + 1 },
        );
      }}
    >
      {busy ? "…" : `لا يرد${order.call_attempts ? ` (محاولات: ${order.call_attempts})` : ""}`}
    </button>
  );
}

/**
 * «مؤجل», always right under «لا يرد» (same orders, same permission).
 * Before confirmation: the reason and the time, one reminder to the customer.
 * A postponed order: its reminder and actions. A confirmed order: the time only,
 * the order stays confirmed and the agent (or the team) gets one alert then.
 */
function PostponeButton({ order, onOrderUpdated }: { order: AdminOrderRow; onOrderUpdated: (orderId: string, patch: Partial<AdminOrderRow>) => void }) {
  const [open, setOpen] = useState(false);
  const [when, setWhen] = useState(() => tomorrowPicker(9));
  const [busy, setBusy] = useState(false);

  if (order.status === "pending" || order.status === "no_answer") {
    return (
      <PostponeForm
        orderId={order.id}
        closedButtonClass="admin-btn-secondary w-full"
        onDone={() => onOrderUpdated(order.id, { status: "customer_postponed" })}
      />
    );
  }
  if (!open) {
    return (
      <button type="button" className="admin-btn-secondary w-full" onClick={() => setOpen(true)}>
        {order.status === "customer_postponed" ? "مؤجل: التذكير والإجراءات" : "مؤجل"}
      </button>
    );
  }
  if (order.status === "customer_postponed") {
    return (
      <div className="rounded-xl bg-fill p-3">
        <OrderPostponePanel
          orderId={order.id}
          status={order.status}
          mayEdit
          onStatusChanged={(status) => onOrderUpdated(order.id, { status: status as OrderStatus })}
        />
      </div>
    );
  }
  return (
    <div className="rounded-xl bg-fill p-3 text-sm">
      {order.postponed_until ? (
        <p className="text-xs text-muted">مؤجل حالياً إلى {order.postponed_until.slice(0, 16).replace("T", " ")}</p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          type="datetime-local"
          dir="ltr"
          value={when}
          disabled={busy}
          onChange={(e) => setWhen(e.target.value)}
          className="admin-input !min-h-[40px]"
        />
        <button
          type="button"
          disabled={busy}
          className="admin-btn-primary"
          onClick={async () => {
            if (!when) {
              toast.error("اختر التاريخ والوقت.");
              return;
            }
            setBusy(true);
            const r = await postponeOrderAction(order.id, when);
            setBusy(false);
            if (!r.ok) {
              toast.error(r.error);
              return;
            }
            toast.success("تم التأجيل، يصل تنبيه واحد في موعده.");
            onOrderUpdated(order.id, { postponed_until: r.data.until });
            setOpen(false);
          }}
        >
          {busy ? "…" : "تأجيل"}
        </button>
        <button type="button" disabled={busy} className="text-sm text-muted underline" onClick={() => setOpen(false)}>
          إغلاق
        </button>
      </div>
      <p className="mt-1 text-xs text-muted">بتوقيت نواكشوط. يبقى الطلب مؤكداً، ولا يُرسل للزبون شيء.</p>
    </div>
  );
}
