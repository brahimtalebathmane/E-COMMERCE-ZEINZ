"use client";

import { Fragment, forwardRef, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { toast } from "sonner";
import type { OrderStatus } from "@/types";
import type { AdminOrderRow } from "./types";
import dynamic from "next/dynamic";

// Loaded on demand (own chunks): the detail sheet on the first tap on an order
// (its chunk is warmed on pointerdown, order-prefetch.ts), the WhatsApp sale
// form when it is opened.
const OrderDetailModal = dynamic(() => import("./OrderDetailModal").then((m) => m.OrderDetailModal), { ssr: false });
const WhatsAppSaleForm = dynamic(() => import("./WhatsAppSaleForm").then((m) => m.WhatsAppSaleForm), { ssr: false });
import { adminAr as a } from "@/locales/admin-ar";
import {
  deleteOrderAction,
  deleteOrdersAction,
  updateOrderNoteAction,
  updateOrdersStatusBulkAction,
} from "./actions";
import { useAdminAccess, useHasPermission } from "@/components/admin/AdminPermissionsContext";
import { canChangeOrderStatus, hasPermission, permissionForOrderStatus, PERMISSIONS } from "@/lib/auth/permissions";
import { fetchOrderById, useOrdersRealtime } from "@/hooks/useOrdersRealtime";
import { fetchMatchingOrderIdsAction, fetchOrdersPageAction, fetchOrdersSummaryAction } from "./list-actions";
import type { OrdersCursor, OrdersListQuery, OrdersSummary } from "./list-data";
import { sortOrdersNewestFirst } from "./queries";
import { ZeinaLoader } from "@/components/ZeinaLoader";
import { prefetchOrderDetails } from "./order-prefetch";
import { sanitizePhoneForMetaE164 } from "@/lib/meta-user-data";
import { ConfirmDialog } from "@/components/admin/ConfirmDialog";
import { formatMoney } from "@/lib/currency";
import {
  chunkIds,
  hasServerFilters,
  matchesOrderListFilters,
  serializeOrderListFilters,
  type OrderDateBounds,
  type OrderListFilters,
} from "@/lib/orders/list-filters";
import { OrderFiltersBar } from "./OrderFiltersBar";
import { ChatIcon, PhoneIcon, SearchIcon } from "@/components/admin/AdminIcons";
import { CustomerLanguageBadge, DELIVERY_STATE_LABEL } from "./OrderAutomationPanel";
import { orderLanguage } from "@/lib/automation/logic";
import { canResendToAgents, ResendToAgentsButton } from "./ResendToAgentsButton";
import { DeliveryQueues } from "./DeliveryQueues";
import { canCollect, CollectButton, CollectionDialog } from "./CollectionDialog";
import { EMPTY_QUEUES, type DeliveryQueues as Queues } from "@/lib/orders/delivery-queues";
import {
  AdminBadge,
  AdminButton,
  AdminInput,
  AdminMetricPill,
  AdminPageHeader,
  AdminSelect,
  orderStatusHue,
} from "@/components/admin/ui";


/**
 * Mauritania operates on Africa/Nouakchott (UTC+0, no DST). All day-boundary
 * calculations are pinned to this zone so the "Today / Yesterday" dividers
 * reflect the local operational day regardless of the admin's browser zone.
 */
const OPS_TIME_ZONE = "Africa/Nouakchott";

const DAY_KEY_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: OPS_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const DAY_LABEL_FORMATTER = new Intl.DateTimeFormat("ar", {
  timeZone: OPS_TIME_ZONE,
  dateStyle: "full",
});

const TIME_FORMATTER = new Intl.DateTimeFormat("ar", {
  timeZone: OPS_TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
});

/**
 * Parse a DB timestamp into a valid `Date`, or `null` when it is missing or
 * unparseable. Centralizing this keeps `Intl` formatters from throwing
 * `RangeError: Invalid time value` mid-render — a throw there crashes the whole
 * orders panel and leaves it stuck on the loading skeleton.
 */
function safeDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Stable YYYY-MM-DD key for a date, evaluated in the operational time zone. */
function dayKey(date: Date): string {
  return DAY_KEY_FORMATTER.format(date);
}

const SHORT_DAY_FORMATTER = new Intl.DateTimeFormat("ar", {
  timeZone: OPS_TIME_ZONE,
  day: "numeric",
  month: "numeric",
});

/** Delivery time for a badge: "14:32", or "10/12 14:32" when delivered on another day than ordered. */
function deliveredTimeLabel(shippedAt: string | null | undefined, orderedAt: string | null | undefined): string | null {
  const shipped = safeDate(shippedAt);
  if (!shipped) return null;
  const ordered = safeDate(orderedAt);
  const time = TIME_FORMATTER.format(shipped);
  return ordered && dayKey(ordered) === dayKey(shipped) ? time : `${SHORT_DAY_FORMATTER.format(shipped)} ${time}`;
}

const UNKNOWN_DAY_KEY = "__unknown__";

/** `dayKey` for a raw DB value, with a safe bucket for invalid dates. */
function rowDayKey(value: string | null | undefined): string {
  const date = safeDate(value);
  return date ? dayKey(date) : UNKNOWN_DAY_KEY;
}

/** Format a row time for display, never throwing on bad input. */
function formatRowTime(value: string | null | undefined): string {
  const date = safeDate(value);
  return date ? TIME_FORMATTER.format(date) : "—";
}

/** Strips everything but digits — used for loose phone-number search matching. */
function digitsOnly(value: string): string {
  return value.replace(/\D/g, "");
}

const ALL_PRODUCTS = "__all__";

/** Orders per server call in a bulk action, so each call stays well inside the function time limit. */
const BULK_STATUS_CHUNK = 20;
const BULK_DELETE_CHUNK = 100;

const BULK_STATUS_OPTIONS: OrderStatus[] = [
  "pending",
  "confirmed",
  "shipped",
  "cancelled",
  "requires_human_intervention",
  "internal_return",
];

type ProductTab = {
  id: string;
  name: string;
  total: number;
  pending: number;
  confirmed: number;
  shipped: number;
  cancelled: number;
  needsAttention: number;
  internalReturn: number;
};

type DayGroup = {
  key: string;
  label: string;
  rows: AdminOrderRow[];
};

function emptyCounts() {
  return {
    total: 0,
    pending: 0,
    confirmed: 0,
    shipped: 0,
    cancelled: 0,
    needsAttention: 0,
    internalReturn: 0,
  };
}

const OrderStatusBadge = memo(function OrderStatusBadge({
  status,
}: {
  status: OrderStatus;
}) {
  return (
    <AdminBadge hue={orderStatusHue(status)}>
      {a.orderStatus[status]}
    </AdminBadge>
  );
});

/** Automation F: the delivery agent progress, with the agent who holds the order. */
const DeliveryBadge = memo(function DeliveryBadge({
  state,
  agent,
  deliveredAt,
}: {
  state?: string | null;
  agent: string | null;
  /** Shown as "· 14:32" on a delivered order (or alone when the order is shipped without an agent state). */
  deliveredAt?: string | null;
}) {
  if (!state) {
    return deliveredAt ? (
      <AdminBadge hue="emerald" size="sm">
        <span dir="ltr">🕒 {deliveredAt}</span>
      </AdminBadge>
    ) : null;
  }
  const label = DELIVERY_STATE_LABEL[state] ?? state;
  const hue = state === "delivered" ? "emerald" : state === "cancelled" ? "red" : state === "offered" ? "amber" : "sky";
  return (
    <AdminBadge hue={hue} size="sm">
      🛵 {label}
      {agent ? ` — ${agent}` : ""}
      {state === "delivered" && deliveredAt ? <span dir="ltr">{` · ${deliveredAt}`}</span> : null}
    </AdminBadge>
  );
});

const NewOrderBadge = memo(function NewOrderBadge() {
  return (
    <AdminBadge hue="emerald" size="sm">
      {a.orders.newOrderBadge}
    </AdminBadge>
  );
});

const ManualSaleBadge = memo(function ManualSaleBadge() {
  return (
    <AdminBadge hue="violet" size="sm">
      {a.orders.manualSaleBadge}
    </AdminBadge>
  );
});

/** Compact metric pill used in the per-segment summary strip. */
function MetricPill({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone:
    | "pending"
    | "confirmed"
    | "shipped"
    | "cancelled"
    | "attention"
    | "return";
}) {
  const hueMap = {
    pending: "amber",
    confirmed: "sky",
    shipped: "emerald",
    cancelled: "slate",
    attention: "red",
    return: "violet",
  } as const;
  return <AdminMetricPill label={label} value={value} hue={hueMap[tone]} />;
}

/** Call + WhatsApp icon buttons for a phone number, disabled (not hidden) when invalid/missing. */
function PhoneActions({ phone }: { phone: string | null }) {
  const digits = phone ? sanitizePhoneForMetaE164(phone) : null;
  const telHref = digits ? `tel:+${digits}` : null;
  const waHref = digits ? `https://wa.me/${digits}` : null;

  const baseClass =
    "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition";
  const enabledClass =
    "border-[var(--admin-border-strong)] bg-[var(--fill)] text-[var(--foreground)] hover:bg-[var(--fill-strong)]";
  const disabledClass =
    "cursor-not-allowed border-[var(--admin-border)] text-[var(--muted)] opacity-40";

  return (
    <span className="inline-flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
      {telHref ? (
        <a
          href={telHref}
          title={a.orders.callTitle}
          aria-label={a.orders.callTitle}
          className={`${baseClass} ${enabledClass}`}
        >
          <PhoneIcon size={16} />
        </a>
      ) : (
        <span
          aria-disabled="true"
          title={a.orders.phoneUnavailable}
          aria-label={a.orders.phoneUnavailable}
          className={`${baseClass} ${disabledClass}`}
        >
          <PhoneIcon size={16} />
        </span>
      )}
      {waHref ? (
        <a
          href={waHref}
          target="_blank"
          rel="noopener noreferrer"
          title={a.orders.whatsappTitle}
          aria-label={a.orders.whatsappTitle}
          className={`${baseClass} ${enabledClass}`}
        >
          <ChatIcon size={16} />
        </a>
      ) : (
        <span
          aria-disabled="true"
          title={a.orders.phoneUnavailable}
          aria-label={a.orders.phoneUnavailable}
          className={`${baseClass} ${disabledClass}`}
        >
          <ChatIcon size={16} />
        </span>
      )}
    </span>
  );
}

/**
 * Click-to-edit order note, always visible on the row/card (never hidden
 * behind the detail modal). Saves on blur and via an explicit small save
 * button; Escape reverts the draft without saving.
 */
function NoteEditor({
  order,
  onSaved,
}: {
  order: AdminOrderRow;
  onSaved: (note: string | null) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(order.note ?? "");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(order.note ?? "");
  }, [order.id, order.note]);

  async function save() {
    if (saving) return;
    const trimmed = draft.trim();
    if (trimmed === (order.note ?? "")) {
      setEditing(false);
      return;
    }
    // Optimistic: the note shows at once and is saved in the background; on
    // failure it goes back to what it was and the editor reopens with the draft.
    const previous = order.note ?? null;
    onSaved(trimmed === "" ? null : trimmed);
    setEditing(false);
    setSaving(true);
    try {
      const res = await updateOrderNoteAction(order.id, trimmed === "" ? null : trimmed);
      if (!res.ok) throw new Error(res.error);
      onSaved(res.note);
      toast.success(a.orders.noteSaved);
    } catch (error) {
      onSaved(previous);
      setEditing(true);
      // After the note effect above has reset the draft to the old note.
      window.setTimeout(() => setDraft(trimmed), 0);
      toast.error(error instanceof Error ? error.message : a.orders.noteSaveFailed);
    } finally {
      setSaving(false);
    }
  }

  if (!editing) {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setEditing(true);
        }}
        className="block w-full text-start text-xs leading-relaxed text-[var(--muted)] hover:text-[var(--foreground)]"
      >
        {order.note ? (
          <span className="line-clamp-2 break-words">{order.note}</span>
        ) : (
          <span className="italic">{a.orders.noteAdd}</span>
        )}
      </button>
    );
  }

  return (
    // Typing must never reach the mobile card (role="button"): its Enter / Space handler
    // called preventDefault and opened the order, so a space could not be typed on phones.
    <div
      className="flex flex-col gap-2 sm:flex-row sm:items-start"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <textarea
        autoFocus
        rows={3}
        dir="auto"
        enterKeyHint="done"
        onFocus={(e) => {
          // Keep the field above the phone keyboard.
          const el = e.currentTarget;
          window.setTimeout(() => el.scrollIntoView({ block: "center", behavior: "smooth" }), 250);
        }}
        disabled={saving}
        value={draft}
        placeholder={a.orders.notePlaceholder}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => void save()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            setDraft(order.note ?? "");
            setEditing(false);
          }
        }}
        // 16px (admin-input): a smaller font makes iOS Safari zoom into the field on focus.
        className="admin-input min-h-[88px] w-full flex-1 resize-y"
      />
      <AdminButton
        type="button"
        variant="primary"
        disabled={saving}
        className="!min-h-[44px] w-full !px-3 !py-2 !text-sm sm:w-auto"
        // Touch: keep the focus in the field so blur does not save twice before the tap.
        onPointerDown={(e) => e.preventDefault()}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => void save()}
      >
        {saving ? a.analytics.saving : a.analytics.save}
      </AdminButton>
    </div>
  );
}

type ConfirmState = {
  title: string;
  message: string;
  confirmLabel?: string;
  tone?: "danger" | "default";
  onConfirm: () => void;
};

type Props = {
  /** First page of the list (filters + search applied on the server, newest first). */
  orders: AdminOrderRow[];
  /** Keyset cursor of the next page, or null when `orders` is the whole list. */
  nextCursor: OrdersCursor | null;
  /** Every count of the page (admin_orders_summary, 121). */
  summary: OrdersSummary;
  /** ?open=<id> when that order is not on the first page. */
  openOrder?: AdminOrderRow | null;
  selectedCountryId: string;
  /** Soft-deleted order count for the selected country — 0 (and the link
   *  hidden) when the admin lacks cancel_orders or there are none. */
  deletedCount: number;
  /** WhatsApp sales are recorded only in the local-operations market (owned products). */
  canRecordWhatsAppSale: boolean;
  /** URL filters; already applied on the server to `orders` and `summary`. */
  filters: OrderListFilters;
  dateBounds: OrderDateBounds;
  /** Products of the selected country, for the product filter. */
  products: { id: string; name: string }[];
  /** «المؤكدة» / «المؤجلة» (section 7b). */
  queues?: Queues;
  /** 118: orders with a customer complaint after delivery (country-wide). */
  problemCount?: number;
  /** ?open=<order id> (a push): the order opens on arrival. */
  openOrderId?: string | null;
};

export function OrdersAdminView({
  orders,
  nextCursor,
  summary: initialSummary,
  openOrder = null,
  selectedCountryId,
  deletedCount,
  canRecordWhatsAppSale,
  filters,
  dateBounds,
  products,
  queues = EMPTY_QUEUES,
  problemCount = 0,
  openOrderId = null,
}: Props) {
  const router = useRouter();
  const access = useAdminAccess();
  const canDeleteOrders = useHasPermission(PERMISSIONS.cancel_orders);
  const canCreateManualSale =
    useHasPermission(PERMISSIONS.confirm_orders) && canRecordWhatsAppSale;
  // 116: «تم التسليم / تسجيل التحصيل» (the local market, where the treasury is).
  const mayCollect = canRecordWhatsAppSale && canChangeOrderStatus(access, "shipped");
  const [collectingId, setCollectingId] = useState<string | null>(null);
  const closeCollection = useCallback(() => setCollectingId(null), []);
  const [manualSaleOpen, setManualSaleOpen] = useState(false);
  const [rows, setRows] = useState<AdminOrderRow[]>(orders);
  const [active, setActive] = useState<AdminOrderRow | null>(() =>
    openOrderId ? (orders.find((o) => o.id === openOrderId) ?? openOrder ?? null) : null,
  );
  // Paging state: the server sends 50 rows; more arrive on scroll.
  const [summary, setSummary] = useState<OrdersSummary>(initialSummary);
  const [cursor, setCursor] = useState<OrdersCursor | null>(nextCursor);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listLoading, setListLoading] = useState(false);
  const [selectingAll, setSelectingAll] = useState(false);
  const listRequestRef = useRef(0);
  const summaryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const selectAllRef = useRef<HTMLInputElement>(null);
  const [selectedProduct, setSelectedProduct] = useState<string>(ALL_PRODUCTS);
  const [search, setSearch] = useState(filters.q);
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null);
  const filtersActive = hasServerFilters(filters);
  const [bulkStatusValue, setBulkStatusValue] = useState<OrderStatus | "">("");
  const [bulkStatusApplying, setBulkStatusApplying] = useState(false);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  // The search is sent to the server 300ms after the last key stroke.
  const [appliedSearch, setAppliedSearch] = useState(filters.q);
  const listQuery = useMemo<OrdersListQuery>(
    () => ({
      filters,
      bounds: dateBounds,
      tab: selectedProduct === ALL_PRODUCTS ? null : selectedProduct,
      q: appliedSearch,
    }),
    [filters, dateBounds, selectedProduct, appliedSearch],
  );
  const listQueryRef = useRef(listQuery);
  listQueryRef.current = listQuery;

  // Counts come from the server (admin_orders_summary); after a change seen
  // here (Realtime, a status change, a delete) they are re-read once things
  // settle, instead of being recounted from rows the browser no longer holds.
  const scheduleSummaryRefresh = useCallback(() => {
    if (summaryTimerRef.current) clearTimeout(summaryTimerRef.current);
    summaryTimerRef.current = setTimeout(() => {
      const query = listQueryRef.current;
      void fetchOrdersSummaryAction(query)
        .then((next) => {
          if (next && query === listQueryRef.current) setSummary(next);
        })
        .catch(() => {});
    }, 1500);
  }, []);
  useEffect(
    () => () => {
      if (summaryTimerRef.current) clearTimeout(summaryTimerRef.current);
    },
    [],
  );
  const setRowsFromRealtime = useCallback<typeof setRows>(
    (value) => {
      setRows(value);
      scheduleSummaryRefresh();
    },
    [scheduleSummaryRefresh],
  );

  const { highlightedIds, trackRows } = useOrdersRealtime({
    setRows: setRowsFromRealtime,
    setActive,
    countryId: selectedCountryId,
  });

  useEffect(() => {
    trackRows(rows);
  }, [rows, trackRows]);

  const showCheckboxes = selectionMode && canDeleteOrders;

  // The server already applied the filters; this re-checks rows that changed
  // or arrived through Realtime afterwards (e.g. a status change that takes an
  // order out of a status filter).
  const matchingRows = useMemo(
    () => (filtersActive ? rows.filter((r) => matchesOrderListFilters(r, filters, dateBounds)) : rows),
    [rows, filters, dateBounds, filtersActive],
  );

  // Keep the text search in the URL too, and send it to the server.
  useEffect(() => {
    const id = setTimeout(() => {
      setAppliedSearch(search.trim());
      const qs = serializeOrderListFilters({ ...filters, q: search });
      const url = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
      if (url !== `${window.location.pathname}${window.location.search}`) {
        window.history.replaceState(window.history.state, "", url);
      }
    }, 300);
    return () => clearTimeout(id);
  }, [search, filters]);

  // Product tabs and their status counts: the whole filtered list (server
  // summary), in order of each product's latest order, as before.
  const productTabs = useMemo<ProductTab[]>(
    () => summary.tabs.map((t) => ({ ...t, name: t.name ?? a.orders.productUnknown })),
    [summary.tabs],
  );
  /** Orders matching the URL filters (all products, no search) — the old `matchingRows.length`. */
  const baseCount = useMemo(() => productTabs.reduce((n, t) => n + t.total, 0), [productTabs]);

  // A new product tab or search: the first page and the counts again, from the server.
  const firstListRef = useRef(true);
  useEffect(() => {
    if (firstListRef.current) {
      firstListRef.current = false;
      return;
    }
    const request = ++listRequestRef.current;
    setListLoading(true);
    fetchOrdersPageAction(listQueryRef.current, null, true)
      .then((res) => {
        if (request !== listRequestRef.current) return;
        if (res.error) {
          toast.error(a.orders.listLoadFailed);
          return;
        }
        setRows(res.rows);
        setCursor(res.next);
        if (res.summary) setSummary(res.summary);
      })
      .catch(() => {
        if (request === listRequestRef.current) toast.error(a.orders.listLoadFailed);
      })
      .finally(() => {
        if (request === listRequestRef.current) setListLoading(false);
      });
  }, [selectedProduct, appliedSearch]);

  const loadMore = useCallback(async () => {
    if (!cursor || loadingMore || listLoading) return;
    const request = listRequestRef.current;
    setLoadingMore(true);
    try {
      const res = await fetchOrdersPageAction(listQueryRef.current, cursor, false);
      if (request !== listRequestRef.current) return;
      if (res.error) {
        toast.error(a.orders.listLoadFailed);
        return;
      }
      setRows((prev) => {
        const seen = new Set(prev.map((r) => r.id));
        return sortOrdersNewestFirst([...prev, ...res.rows.filter((r) => !seen.has(r.id))]);
      });
      setCursor(res.next);
    } catch {
      toast.error(a.orders.listLoadFailed);
    } finally {
      setLoadingMore(false);
    }
  }, [cursor, loadingMore, listLoading]);

  // Automatic «تحميل المزيد» when the end of the list comes near.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !cursor) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadMore();
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [cursor, loadMore]);

  // If the selected product disappears (e.g. last order deleted), fall back.
  useEffect(() => {
    if (
      selectedProduct !== ALL_PRODUCTS &&
      !productTabs.some((t) => t.id === selectedProduct)
    ) {
      setSelectedProduct(ALL_PRODUCTS);
    }
  }, [productTabs, selectedProduct]);

  const filteredRows = useMemo(() => {
    let list =
      selectedProduct === ALL_PRODUCTS
        ? matchingRows
        : matchingRows.filter((r) => r.product_id === selectedProduct);

    const term = search.trim();
    if (term) {
      const nameQuery = term.toLocaleLowerCase();
      const digitsQuery = digitsOnly(term);
      list = list.filter((r) => {
        const nameMatch = (r.customer_name ?? "").toLocaleLowerCase().includes(nameQuery);
        const phoneMatch = digitsQuery.length > 0 && digitsOnly(r.phone ?? "").includes(digitsQuery);
        // Same rule as the server search (admin_orders_filtered): the short code too.
        const codeMatch = (r.short_code ?? "").toLocaleLowerCase().includes(nameQuery);
        return nameMatch || phoneMatch || codeMatch;
      });
    }
    return list;
  }, [matchingRows, selectedProduct, search]);

  const matchingSummary = { count: summary.matchingCount, totals: summary.matchingTotals };

  const segmentCounts = useMemo(() => {
    if (selectedProduct === ALL_PRODUCTS) {
      const counts = emptyCounts();
      for (const tab of productTabs) {
        counts.total += tab.total;
        counts.pending += tab.pending;
        counts.confirmed += tab.confirmed;
        counts.shipped += tab.shipped;
        counts.cancelled += tab.cancelled;
        counts.needsAttention += tab.needsAttention;
        counts.internalReturn += tab.internalReturn;
      }
      return counts;
    }
    const tab = productTabs.find((t) => t.id === selectedProduct);
    return tab ?? emptyCounts();
  }, [productTabs, selectedProduct]);

  const selectedCount = selectedIds.size;
  const allFilteredSelected =
    filteredRows.length > 0 && filteredRows.every((row) => selectedIds.has(row.id));
  const someFilteredSelected = filteredRows.some((row) => selectedIds.has(row.id));
  const deleteBusy = deletingId !== null || bulkDeleting;

  // Statuses the current user is allowed to bulk-apply.
  const allowedBulkStatuses = useMemo(
    () =>
      BULK_STATUS_OPTIONS.filter((status) => {
        const required = permissionForOrderStatus(status);
        return required ? hasPermission(access, required) : false;
      }),
    [access],
  );

  useEffect(() => {
    setSelectedIds(new Set());
  }, [selectedProduct]);

  useEffect(() => {
    const el = selectAllRef.current;
    if (el) el.indeterminate = someFilteredSelected && !allFilteredSelected;
  }, [someFilteredSelected, allFilteredSelected]);

  // The server sends 50 rows at a time: all of them are rendered.
  const visibleRows = filteredRows;

  // Group the visible (already newest-first) rows by operational day. Insertion
  // order is preserved, so day sections and the rows inside them stay sorted
  // latest-first without any extra sort pass.
  const dayGroups = useMemo<DayGroup[]>(() => {
    const todayKey = dayKey(new Date());
    const yesterdayKey = dayKey(new Date(Date.now() - 86_400_000));
    const map = new Map<string, AdminOrderRow[]>();
    for (const row of visibleRows) {
      const key = rowDayKey(row.ordered_at);
      const bucket = map.get(key);
      if (bucket) bucket.push(row);
      else map.set(key, [row]);
    }
    return Array.from(map.entries()).map(([key, groupRows]) => {
      if (key === UNKNOWN_DAY_KEY) {
        return { key, label: a.common.invalidDate, rows: groupRows };
      }
      const groupDate = safeDate(groupRows[0].ordered_at);
      const dateLabel = groupDate ? DAY_LABEL_FORMATTER.format(groupDate) : a.common.invalidDate;
      let label = dateLabel;
      if (key === todayKey) label = `${a.orders.today} — ${dateLabel}`;
      else if (key === yesterdayKey) label = `${a.orders.yesterday} — ${dateLabel}`;
      return { key, label, rows: groupRows };
    });
  }, [visibleRows]);

  function patchOrder(
    orderId: string,
    patch: Partial<
      Pick<
        AdminOrderRow,
        | "status"
        | "meta_lead_sent"
        | "meta_purchase_sent"
        | "meta_cancel_sent"
        | "delivery_cost"
        | "note"
        | "quantity"
        | "total_price"
        | "ordered_at"
        | "delivery_state"
        | "delivery_agent_id"
        | "treasury_parties"
        | "customer_language"
        | "uncollected"
      >
    >,
  ) {
    setRows((prev) => prev.map((row) => (row.id === orderId ? { ...row, ...patch } : row)));
    setActive((prev) => (prev && prev.id === orderId ? { ...prev, ...patch } : prev));
    scheduleSummaryRefresh();
  }

  function toggleSelectionMode() {
    setSelectionMode((cur) => !cur);
    setSelectedIds(new Set());
  }

  function toggleSelected(orderId: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(orderId)) next.delete(orderId);
      else next.add(orderId);
      return next;
    });
  }

  function toggleSelectAllFiltered() {
    if (allFilteredSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const row of filteredRows) next.delete(row.id);
        return next;
      });
      return;
    }
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const row of filteredRows) next.add(row.id);
      return next;
    });
  }

  async function onDelete(orderId: string) {
    if (deleteBusy) return;
    setDeletingId(orderId);
    const prev = rows;
    setRows((r) => r.filter((x) => x.id !== orderId));
    setActive((cur) => (cur?.id === orderId ? null : cur));
    setSelectedIds((prev) => {
      if (!prev.has(orderId)) return prev;
      const next = new Set(prev);
      next.delete(orderId);
      return next;
    });
    try {
      await deleteOrderAction(orderId);
      scheduleSummaryRefresh();
      // The deleted-orders counter beside the search box is a server prop, and
      // /admin/orders/deleted is a server component. Without this they both keep
      // showing the pre-delete state, which reads as "the order was not moved to
      // the trash at all".
      router.refresh();
    } catch (e) {
      setRows(prev);
      // Production hides a server action's thrown message; the Arabic text is always shown.
      console.error("[orders] delete failed", e);
      toast.error(a.orders.deleteFailed);
    } finally {
      setDeletingId(null);
    }
  }

  function requestDelete(orderId: string) {
    if (deleteBusy) return;
    setConfirmState({
      title: a.orders.confirmTitle,
      message: a.orders.deleteConfirm,
      tone: "danger",
      onConfirm: () => {
        setConfirmState(null);
        void onDelete(orderId).catch(() => {});
      },
    });
  }

  async function onDeleteSelected(ids: string[]) {
    if (deleteBusy || ids.length === 0) return;
    setBulkDeleting(true);
    const prev = rows;
    const idSet = new Set(ids);
    setRows((r) => r.filter((x) => !idSet.has(x.id)));
    setActive((cur) => (cur && idSet.has(cur.id) ? null : cur));
    setSelectedIds(new Set());
    try {
      for (const chunk of chunkIds(ids, BULK_DELETE_CHUNK)) await deleteOrdersAction(chunk);
      scheduleSummaryRefresh();
      router.refresh();
    } catch (e) {
      setRows(prev);
      // Production hides a server action's thrown message; the Arabic text is always shown.
      console.error("[orders] delete failed", e);
      toast.error(a.orders.deleteFailed);
    } finally {
      setBulkDeleting(false);
    }
  }

  function requestDeleteSelected() {
    if (deleteBusy || selectedCount === 0) return;
    const ids = [...selectedIds];
    setConfirmState({
      title: a.orders.confirmTitle,
      message: a.orders.deleteBulkConfirm.replace("{count}", String(ids.length)),
      tone: "danger",
      onConfirm: () => {
        setConfirmState(null);
        void onDeleteSelected(ids);
      },
    });
  }

  async function onBulkStatusChange(ids: string[], nextStatus: OrderStatus) {
    setBulkStatusApplying(true);
    // Same server action and rules as before (Meta events, stock, permissions),
    // sent in small chunks so a large "all matching" selection never runs into
    // the server time limit. Progress is shown between chunks.
    const res = { succeededIds: [] as string[], failedIds: [] as string[] };
    setBulkProgress({ done: 0, total: ids.length });
    try {
      for (const chunk of chunkIds(ids, BULK_STATUS_CHUNK)) {
        const part = await updateOrdersStatusBulkAction(chunk, nextStatus);
        if (!part.ok) {
          toast.error(part.error);
          if (res.succeededIds.length === 0) return;
          res.failedIds.push(...chunk);
          continue;
        }
        for (const id of part.succeededIds) patchOrder(id, { status: nextStatus, uncollected: nextStatus === "shipped" });
        res.succeededIds.push(...part.succeededIds);
        res.failedIds.push(...part.failedIds);
        setBulkProgress({ done: res.succeededIds.length + res.failedIds.length, total: ids.length });
      }
      setSelectedIds(new Set());
      setBulkStatusValue("");
      if (res.failedIds.length > 0) {
        toast.warning(
          a.orders.bulkStatusResult
            .replace("{okCount}", String(res.succeededIds.length))
            .replace("{failCount}", String(res.failedIds.length)),
        );
      } else {
        toast.success(a.orders.bulkStatusAllOk.replace("{okCount}", String(res.succeededIds.length)));
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : a.orders.bulkStatusFailed);
    } finally {
      setBulkStatusApplying(false);
      setBulkProgress(null);
    }
  }

  function requestBulkStatusChange() {
    if (!bulkStatusValue || selectedCount === 0 || bulkStatusApplying) return;
    const ids = [...selectedIds];
    const nextStatus = bulkStatusValue;
    setConfirmState({
      title: a.orders.confirmTitle,
      message:
        a.orders.bulkStatusConfirm
          .replace("{count}", String(ids.length))
          .replace("{status}", a.orderStatus[nextStatus]) +
        (nextStatus === "internal_return" ? ` ${a.orders.bulkReturnResellableNote}` : ""),
      tone: "default",
      onConfirm: () => {
        setConfirmState(null);
        void onBulkStatusChange(ids, nextStatus);
      },
    });
  }

  async function selectAllMatching() {
    if (selectingAll) return;
    setSelectingAll(true);
    try {
      const res = await fetchMatchingOrderIdsAction(listQueryRef.current);
      if (res.error) toast.error(a.orders.listLoadFailed);
      else setSelectedIds(new Set(res.ids));
    } catch {
      toast.error(a.orders.listLoadFailed);
    } finally {
      setSelectingAll(false);
    }
  }

  return (
    <>
      <AdminPageHeader
        title={a.orders.title}
        subtitle={a.orders.subtitle}
        actions={
          canCreateManualSale ? (
            <AdminButton type="button" onClick={() => setManualSaleOpen(true)}>
              {a.orders.addManualSale}
            </AdminButton>
          ) : null
        }
      />

      {baseCount === 0 && !filtersActive ? (
        <p className="text-sm text-[var(--muted)]">{a.orders.noOrdersHint}</p>
      ) : null}

      {baseCount > 0 || filtersActive ? (
        <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="relative min-w-0 flex-1">
            <SearchIcon
              size={16}
              className="pointer-events-none absolute start-3.5 top-1/2 -translate-y-1/2 text-[var(--muted)]"
            />
            <AdminInput
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={a.orders.searchPlaceholder}
              className="ps-10"
            />
          </div>
          {canDeleteOrders ? (
            <AdminButton type="button" variant="ghost" onClick={toggleSelectionMode}>
              {selectionMode ? a.orders.selectionModeExit : a.orders.selectionModeEnter}
            </AdminButton>
          ) : null}
          {canDeleteOrders ? (
            <Link
              href="/admin/orders/deleted"
              className="shrink-0 text-xs font-semibold text-[var(--muted)] underline-offset-2 hover:text-[var(--foreground)] hover:underline"
            >
              {a.orders.deletedLink.replace("{count}", String(deletedCount))}
            </Link>
          ) : null}
        </div>
      ) : null}

      {baseCount > 0 || filtersActive ? (
        <OrderFiltersBar filters={filters} search={search} products={products} problemCount={problemCount} />
      ) : null}

      {filtersActive || search.trim() ? (
        <p className="mt-3 text-sm font-semibold text-[var(--foreground)]">
          {a.orders.filters.matching.replace("{count}", String(matchingSummary.count))}
          {matchingSummary.totals.length > 0 ? (
            <span className="ms-2 font-normal text-[var(--muted)]">
              {a.orders.filters.matchingTotal.replace(
                "{amount}",
                matchingSummary.totals.map((t) => formatMoney(t.amount, t.currency)).join(" + "),
              )}
            </span>
          ) : null}
        </p>
      ) : null}

      {filtersActive && baseCount === 0 ? (
        <p className="mt-6 text-sm text-[var(--muted)]">{a.orders.filters.noMatches}</p>
      ) : null}

      <DeliveryQueues
        queues={queues}
        onOpen={(id) => {
          const hit = rows.find((r) => r.id === id);
          if (hit) {
            setActive(hit);
            return;
          }
          // Not on the loaded pages: read that one order.
          void fetchOrderById(id, selectedCountryId)
            .then((order) => {
              if (order) setActive(order);
              else toast.error(a.orders.orderOutsideList);
            })
            .catch(() => toast.error(a.orders.orderOutsideList));
        }}
      />

      {/* Product isolation tabs */}
      {baseCount > 0 ? (
      <div className="mt-4">
        <div className="admin-scroll-fade relative -mx-1">
          <div className="flex gap-2 overflow-x-auto scroll-smooth px-1 pb-2 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <ProductTabButton
              label={a.orders.allProducts}
              count={baseCount}
              active={selectedProduct === ALL_PRODUCTS}
              onClick={() => setSelectedProduct(ALL_PRODUCTS)}
            />
            {productTabs.map((tab) => (
              <ProductTabButton
                key={tab.id}
                label={tab.name}
                count={tab.total}
                active={selectedProduct === tab.id}
                onClick={() => setSelectedProduct(tab.id)}
              />
            ))}
          </div>
        </div>

        {/* Aggregate metrics for the active segment */}
        <div className="admin-card mt-3 flex flex-wrap items-center gap-2 px-3 py-3">
          <span className="me-1 text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
            {a.orders.segmentSummaryTitle}
          </span>
          <MetricPill label={a.orders.metricPending} value={segmentCounts.pending} tone="pending" />
          <MetricPill
            label={a.orders.metricConfirmed}
            value={segmentCounts.confirmed}
            tone="confirmed"
          />
          <MetricPill label={a.orders.metricShipped} value={segmentCounts.shipped} tone="shipped" />
          <MetricPill
            label={a.orders.metricCancelled}
            value={segmentCounts.cancelled}
            tone="cancelled"
          />
          {segmentCounts.needsAttention > 0 ? (
            <MetricPill
              label={a.orders.metricNeedsAttention}
              value={segmentCounts.needsAttention}
              tone="attention"
            />
          ) : null}
          {segmentCounts.internalReturn > 0 ? (
            <MetricPill
              label={a.orders.metricInternalReturn}
              value={segmentCounts.internalReturn}
              tone="return"
            />
          ) : null}
        </div>
      </div>
      ) : null}

      {showCheckboxes && baseCount > 0 ? (
        <div className="sticky top-14 z-20 mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--accent-muted)] bg-[var(--card)] px-4 py-3 shadow-lg">
          <div className="flex flex-wrap items-center gap-3">
            <OrderSelectCheckbox
              ref={selectAllRef}
              checked={allFilteredSelected}
              disabled={deleteBusy || filteredRows.length === 0}
              ariaLabel={allFilteredSelected ? a.orders.deselectAll : a.orders.selectAll}
              onChange={toggleSelectAllFiltered}
            />
            <span className="text-sm font-semibold text-[var(--foreground)]">
              {selectedCount > 0
                ? a.orders.selectedCountLabel.replace("{count}", String(selectedCount))
                : a.orders.selectAll}
            </span>
            {selectedCount < summary.matchingCount && summary.matchingCount > 0 ? (
              <button
                type="button"
                disabled={deleteBusy || bulkStatusApplying || selectingAll}
                className="min-h-[40px] rounded-lg border border-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-[var(--foreground)] transition hover:bg-[var(--fill-strong)] disabled:opacity-60"
                onClick={() => void selectAllMatching()}
              >
                {selectingAll
                  ? a.orders.selectingAllMatching
                  : a.orders.filters.selectAllMatching.replace("{count}", String(summary.matchingCount))}
              </button>
            ) : null}
            {bulkProgress ? (
              <span className="text-xs text-[var(--muted)]" aria-live="polite">
                {a.orders.filters.bulkProgress
                  .replace("{done}", String(bulkProgress.done))
                  .replace("{total}", String(bulkProgress.total))}
              </span>
            ) : null}
          </div>
          {selectedCount > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={deleteBusy}
                className="min-h-[40px] rounded-lg border border-[var(--admin-border-strong)] px-3 py-1.5 text-xs font-semibold text-[var(--foreground)] transition hover:bg-[var(--fill-strong)] disabled:opacity-60"
                onClick={() => setSelectedIds(new Set())}
              >
                {a.orders.deselectAll}
              </button>
              {allowedBulkStatuses.length > 0 ? (
                <div className="flex items-center gap-2">
                  <AdminSelect
                    value={bulkStatusValue}
                    disabled={bulkStatusApplying}
                    onChange={(e) => setBulkStatusValue(e.target.value as OrderStatus | "")}
                    className="!min-h-[40px] !py-1.5 !text-xs"
                  >
                    <option value="">{a.orders.bulkStatusPlaceholder}</option>
                    {allowedBulkStatuses.map((status) => (
                      <option key={status} value={status}>
                        {a.orderStatus[status]}
                      </option>
                    ))}
                  </AdminSelect>
                  <button
                    type="button"
                    disabled={!bulkStatusValue || bulkStatusApplying}
                    className="min-h-[40px] rounded-lg border border-[var(--accent)] bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                    onClick={requestBulkStatusChange}
                  >
                    {bulkStatusApplying ? a.orders.bulkStatusApplying : a.orders.bulkStatusApply}
                  </button>
                </div>
              ) : null}
              <button
                type="button"
                disabled={deleteBusy}
                className="min-h-[40px] rounded-lg border border-red-400/40 bg-red-400/10 px-3 py-1.5 text-xs font-semibold text-[var(--danger)] transition hover:bg-red-400/20 disabled:opacity-60"
                onClick={requestDeleteSelected}
              >
                {bulkDeleting ? a.orders.deletingBulk : a.orders.deleteSelected}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Day-by-day chronological sections */}
      {listLoading && filteredRows.length === 0 ? <ZeinaLoader size="sm" /> : null}

      {baseCount > 0 && filteredRows.length === 0 && !listLoading ? (
        <p className="mt-6 text-sm text-[var(--muted)]">{a.orders.searchNoResults}</p>
      ) : null}

      {filteredRows.length > 0 ? (
      <div className={`mt-6 space-y-8 transition-opacity${listLoading ? " opacity-60" : ""}`} aria-busy={listLoading}>
        {dayGroups.map((group) => (
          <section key={group.key}>
            <div className="sticky top-14 z-10 -mx-1 mb-3 flex items-center gap-3 bg-[var(--background)] px-1 py-1 md:bg-[var(--background)]/95 md:backdrop-blur">
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-[var(--accent)]" />
                <h2 className="text-sm font-semibold text-[var(--foreground)]">
                  {group.label}
                </h2>
              </div>
              <span className="text-xs text-[var(--muted)]">
                {summary.days[group.key] ?? group.rows.length} {a.orders.ordersCountLabel}
              </span>
              <span className="h-px flex-1 bg-[var(--accent-muted)]" />
            </div>

            {/* Mobile cards */}
            <div className="space-y-3 md:hidden">
              {group.rows.map((o) => {
                const isNew = highlightedIds.has(o.id);
                return (
                <div
                  key={o.id}
                  role="button"
                  tabIndex={0}
                  data-cv=""
                  onPointerDown={() => prefetchOrderDetails(o.id)}
                  onClick={() => setActive(o)}
                  onKeyDown={(e) => {
                    // Only the card itself: keys typed in a field inside it (the note) are text.
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setActive(o);
                    }
                  }}
                  className={`admin-card w-full cursor-pointer p-4 text-start transition hover:bg-[var(--fill)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]${isNew ? " admin-order-row-new" : ""}`}
                >
                  <div className="flex gap-4">
                    {showCheckboxes ? (
                      <div
                        className="flex shrink-0 items-start pt-1"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <OrderSelectCheckbox
                          checked={selectedIds.has(o.id)}
                          disabled={deleteBusy}
                          ariaLabel={a.orders.selectAll}
                          onChange={() => toggleSelected(o.id)}
                        />
                      </div>
                    ) : null}
                    <div className="min-w-0 flex-1 space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-[10px] font-semibold uppercase tracking-wide text-[var(--muted)]">
                            {a.orders.phone}
                          </p>
                          <div className="mt-0.5 flex flex-wrap items-center gap-2">
                            <span className="break-all font-mono text-sm" dir="ltr">
                              {o.phone ?? "—"}
                            </span>
                            <PhoneActions phone={o.phone} />
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {isNew ? <NewOrderBadge /> : null}
                          <span className="font-mono text-[11px] text-[var(--muted)]" dir="ltr">
                            {formatRowTime(o.ordered_at)}
                          </span>
                        </div>
                      </div>

                      <NoteEditor order={o} onSaved={(note) => patchOrder(o.id, { note })} />

                      {mayCollect && canCollect(o) ? (
                        <CollectButton status={o.status} onClick={() => setCollectingId(o.id)} />
                      ) : null}

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <OrderStatusBadge status={o.status} />
                          {o.source === "manual" ? <ManualSaleBadge /> : null}
                          <DeliveryBadge
                            state={o.delivery_state}
                            agent={o.treasury_parties?.name ?? null}
                            deliveredAt={o.status === "shipped" ? deliveredTimeLabel(o.shipped_at, o.ordered_at) : null}
                          />
                          {o.status === "confirmed" ? <CustomerLanguageBadge language={orderLanguage(o)} /> : null}
                          {o.feedback_status === "problem" ? <AdminBadge hue="red">شكوى</AdminBadge> : null}
                          {canResendToAgents(o.status, o.delivery_state) ? (
                            <ResendToAgentsButton
                              compact
                              orderId={o.id}
                              agentId={o.delivery_agent_id ?? null}
                              agentName={o.treasury_parties?.name ?? null}
                              language={orderLanguage(o)}
                              onResent={() => patchOrder(o.id, { delivery_state: "offered", delivery_agent_id: null, treasury_parties: null })}
                            />
                          ) : null}
                        </div>
                        <div className="flex items-center gap-3">
                          <span className="text-xs font-medium text-[var(--accent)]">
                            {a.orders.tapForDetails}
                          </span>
                          {canDeleteOrders ? (
                          <button
                            type="button"
                            disabled={deleteBusy && deletingId === o.id}
                            className="min-h-[40px] rounded-lg border border-red-400/40 bg-red-400/5 px-3 py-1.5 text-xs font-semibold text-[var(--danger)] transition hover:bg-red-400/15 disabled:opacity-60"
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              requestDelete(o.id);
                            }}
                          >
                            {deletingId === o.id ? a.orders.deleting : a.orderActions.delete}
                          </button>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              );
              })}
            </div>

            {/* Desktop table */}
            <div className="admin-card hidden overflow-hidden md:block">
              <table className="w-full table-fixed border-collapse text-sm">
                <thead className="bg-[var(--fill)] text-[11px] font-semibold uppercase tracking-wide text-[var(--muted)]">
                  <tr>
                    {showCheckboxes ? <th className="w-[4%] px-3 py-3" aria-hidden /> : null}
                    <th className="w-[30%] px-4 py-3 text-start">{a.orders.phone}</th>
                    <th className="w-[38%] px-4 py-3 text-start">{a.orders.status}</th>
                    <th className="w-[12%] px-4 py-3 text-start">{a.orders.orderDate}</th>
                    <th className="w-[16%] px-4 py-3 text-start">{a.orders.actions}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--admin-border)]">
                  {group.rows.map((o) => {
                    const isNew = highlightedIds.has(o.id);
                    const colCount = showCheckboxes ? 5 : 4;
                    return (
                    <Fragment key={o.id}>
                    <tr
                      tabIndex={0}
                      className={`cursor-pointer transition-colors hover:bg-[var(--fill)] focus-visible:bg-[var(--fill)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]${isNew ? " admin-order-row-new" : ""}`}
                      onPointerDown={() => prefetchOrderDetails(o.id)}
                      onClick={() => setActive(o)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setActive(o);
                        }
                      }}
                    >
                      {showCheckboxes ? (
                        <td
                          className="px-3 py-4 align-middle text-center"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <OrderSelectCheckbox
                            checked={selectedIds.has(o.id)}
                            disabled={deleteBusy}
                            ariaLabel={a.orders.selectAll}
                            onChange={() => toggleSelected(o.id)}
                          />
                        </td>
                      ) : null}
                      <td className="px-4 py-4 align-middle">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="break-all font-mono text-sm" dir="ltr">
                            {o.phone ?? "—"}
                          </span>
                          <PhoneActions phone={o.phone} />
                          {isNew ? <NewOrderBadge /> : null}
                        </div>
                      </td>
                      <td className="px-4 py-4 align-middle">
                        <div className="flex flex-wrap items-center gap-2">
                          <OrderStatusBadge status={o.status} />
                          {o.source === "manual" ? <ManualSaleBadge /> : null}
                          <DeliveryBadge
                            state={o.delivery_state}
                            agent={o.treasury_parties?.name ?? null}
                            deliveredAt={o.status === "shipped" ? deliveredTimeLabel(o.shipped_at, o.ordered_at) : null}
                          />
                          {o.status === "confirmed" ? <CustomerLanguageBadge language={orderLanguage(o)} /> : null}
                          {o.feedback_status === "problem" ? <AdminBadge hue="red">شكوى</AdminBadge> : null}
                          {canResendToAgents(o.status, o.delivery_state) ? (
                            <ResendToAgentsButton
                              compact
                              orderId={o.id}
                              agentId={o.delivery_agent_id ?? null}
                              agentName={o.treasury_parties?.name ?? null}
                              language={orderLanguage(o)}
                              onResent={() => patchOrder(o.id, { delivery_state: "offered", delivery_agent_id: null, treasury_parties: null })}
                            />
                          ) : null}
                          <span className="text-xs text-[var(--muted)]">
                            {a.orders.openDetailHint}
                          </span>
                        </div>
                      </td>
                      <td className="px-4 py-4 align-middle">
                        <span className="font-mono text-xs text-[var(--muted)]" dir="ltr">
                          {formatRowTime(o.ordered_at)}
                        </span>
                      </td>
                      <td className="px-4 py-4 align-middle">
                        <div className="flex flex-wrap items-center gap-2">
                        {mayCollect && canCollect(o) ? (
                          <CollectButton compact status={o.status} onClick={() => setCollectingId(o.id)} />
                        ) : null}
                        {canDeleteOrders ? (
                        <button
                          type="button"
                          disabled={deleteBusy && deletingId === o.id}
                          className="min-h-[40px] rounded-xl border border-red-400/40 bg-red-400/5 px-3 py-2 text-xs font-semibold text-[var(--danger)] transition hover:bg-red-400/15 disabled:opacity-60"
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            requestDelete(o.id);
                          }}
                        >
                          {deletingId === o.id ? a.orders.deleting : a.orderActions.delete}
                        </button>
                        ) : mayCollect && canCollect(o) ? null : (
                          <span className="text-xs text-[var(--muted)]">—</span>
                        )}
                        </div>
                      </td>
                    </tr>
                    <tr className="border-none">
                      <td colSpan={colCount} className="bg-[var(--fill)] px-4 pb-3 pt-0">
                        <NoteEditor order={o} onSaved={(note) => patchOrder(o.id, { note })} />
                      </td>
                    </tr>
                    </Fragment>
                  );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        ))}
      </div>
      ) : null}

      {cursor && filteredRows.length > 0 ? (
        <div ref={sentinelRef} className="mt-6 flex flex-col items-center gap-3">
          {loadingMore ? <ZeinaLoader size="sm" block={false} delayMs={0} /> : null}
          <AdminButton type="button" variant="ghost" disabled={loadingMore || listLoading} onClick={() => void loadMore()}>
            {loadingMore ? a.orders.loadingMore : a.orders.loadMore}
          </AdminButton>
        </div>
      ) : null}

      {active !== null ? (
      <OrderDetailModal
        order={active}
        open
        onClose={() => setActive(null)}
        onDeleted={(orderId) => requestDelete(orderId)}
        onOrderUpdated={patchOrder}
        onCollect={mayCollect ? setCollectingId : undefined}
      />
      ) : null}

      <CollectionDialog
        orderId={collectingId}
        onClose={closeCollection}
        onRecorded={(id) => {
          const row = rows.find((r) => r.id === id);
          patchOrder(id, {
            status: "shipped",
            uncollected: false,
            ...(row?.delivery_state ? { delivery_state: "delivered" } : {}),
          });
        }}
      />

      {manualSaleOpen ? <WhatsAppSaleForm open onClose={() => setManualSaleOpen(false)} /> : null}

      <ConfirmDialog
        open={confirmState !== null}
        title={confirmState?.title ?? ""}
        message={confirmState?.message ?? ""}
        confirmLabel={confirmState?.confirmLabel ?? a.orders.confirm}
        cancelLabel={a.orders.cancel}
        tone={confirmState?.tone}
        onConfirm={() => confirmState?.onConfirm()}
        onCancel={() => setConfirmState(null)}
      />
    </>
  );
}

const OrderSelectCheckbox = memo(
  forwardRef<
    HTMLInputElement,
    {
      checked: boolean;
      disabled?: boolean;
      ariaLabel: string;
      onChange: () => void;
    }
  >(function OrderSelectCheckbox({ checked, disabled, ariaLabel, onChange }, ref) {
    return (
      <label className="inline-flex min-h-[44px] min-w-[44px] touch-manipulation cursor-pointer items-center justify-center">
        <input
          ref={ref}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-label={ariaLabel}
          className="h-5 w-5 shrink-0 cursor-pointer rounded border-[var(--admin-border-strong)] accent-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-60"
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => {
            e.stopPropagation();
            onChange();
          }}
        />
      </label>
    );
  }),
);

function ProductTabButton({
  label,
  count,
  active,
  onClick,
}: {
  label: string;
  count: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`admin-tab-pill ${active ? "" : ""}`}
      data-active={active}
    >
      <span className="max-w-[14rem] truncate">{label}</span>
      <span
        className={`inline-flex min-w-5 items-center justify-center rounded-full px-1.5 text-xs tabular-nums ${
          active ? "bg-white/20 text-white" : "bg-[var(--fill-strong)] text-[var(--muted)]"
        }`}
        dir="ltr"
      >
        {count}
      </span>
    </button>
  );
}
