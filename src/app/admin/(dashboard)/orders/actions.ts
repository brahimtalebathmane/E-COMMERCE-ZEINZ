"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { assertAdminUser, assertPermission, AuthError } from "@/lib/auth/admin";
import { canEditOrderDetails, PERMISSIONS, permissionForOrderStatus } from "@/lib/auth/permissions";
import { requireCountryScope } from "@/lib/auth/country-scope";
import { createServiceClient } from "@/lib/supabase/service";
import { isStaffCancelReason } from "@/lib/orders/cancel-reasons";
import { updateOrderStatusWithEffects, type MetaSideEffect } from "@/lib/orders/update-status";
import { createOrderPhoneSchema } from "@/lib/validation/phone";
import { lineTotal, quantityTotals } from "@/lib/orders/quantity-prices";
import { mainUnitPrice } from "@/lib/orders/order-lines";
import { logOrderCommunicationEvent } from "@/lib/order-communication-log";
import { sanitizePhoneForMetaE164 } from "@/lib/meta-user-data";
import { dayKey } from "@/lib/analytics/daily-profit";
import { isValidOrderDateKey, resolveOrderedAtIso } from "@/lib/orders/ordered-at";
import { isCtwaClickAttributable } from "@/lib/meta/ctwa-window";
import { resolveWhatsAppSaleMetaSignals } from "@/lib/whatsapp/sale-meta-signals";
import { loadAvailableByProduct } from "@/lib/inventory/data";
import { compareByMovement, loadProductMovement } from "@/lib/products/movement";
import type { OrderStatus } from "@/types";

/** Soft-delete: hides the order from admin UI while preserving audit data. */
export async function deleteOrderAction(id: string) {
  await deleteOrdersAction([id]);
}

/** Soft-delete multiple orders in one round-trip. */
export async function deleteOrdersAction(ids: string[]) {
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  if (uniqueIds.length === 0) return;

  await assertPermission(PERMISSIONS.cancel_orders);

  // Service role bypasses RLS after the permission gate above — same pattern as
  // PATCH /api/orders/[id] status updates. The user-scoped client cannot soft-
  // delete because orders_update_admin WITH CHECK rejects rows once deleted_at
  // is set (037 regression until migration 040 is applied).
  const supabase = createServiceClient();
  const { data, error } = await supabase
    .from("orders")
    .update({ deleted_at: new Date().toISOString() })
    .in("id", uniqueIds)
    .is("deleted_at", null)
    .select("id");

  if (error) throw new Error(error.message);
  if ((data?.length ?? 0) !== uniqueIds.length) {
    throw new Error("Some orders could not be deleted");
  }
  revalidatePath("/admin/orders");
  revalidatePath("/admin/orders/deleted");
}

/**
 * Undo a soft delete. Service role for the same reason deleteOrdersAction uses
 * it: orders_select_admin/orders_update_admin filter on deleted_at, so a
 * user-scoped client cannot even see the row it needs to restore.
 *
 * Restoring never re-fires a Meta event: it only clears `deleted_at`.
 * `meta_purchase_sent` and friends keep whatever value they had, so a restored
 * order that already sent its Purchase does not send a second one, and one
 * that never sent will be picked up by the normal dispatch path.
 */
export async function restoreOrdersAction(ids: string[]): Promise<void> {
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  if (uniqueIds.length === 0) return;

  await assertPermission(PERMISSIONS.cancel_orders);

  const supabase = createServiceClient();
  const { data, error } = await supabase
    .from("orders")
    .update({ deleted_at: null })
    .in("id", uniqueIds)
    .not("deleted_at", "is", null)
    .select("id");

  if (error) throw new Error(error.message);
  if ((data?.length ?? 0) !== uniqueIds.length) {
    throw new Error("Some orders could not be restored");
  }
  revalidatePath("/admin/orders");
  revalidatePath("/admin/orders/deleted");
}

export type DeliveryCostActionResult =
  | { ok: true; amount: number | null }
  | { ok: false; error: string };

/** Per-order delivery cost, editable from the order detail view (feeds profit analytics). */
export async function updateOrderDeliveryCostAction(
  orderId: string,
  amount: number | null,
): Promise<DeliveryCostActionResult> {
  const id = orderId?.trim();
  if (!id) {
    return { ok: false, error: "order id is required." };
  }
  if (amount !== null && (!Number.isFinite(amount) || amount < 0)) {
    return { ok: false, error: "Delivery cost must be a number greater than or equal to zero." };
  }

  const rounded = amount === null ? null : Math.round(amount * 100) / 100;

  try {
    const session = await assertAdminUser();
    if (!canEditOrderDetails(session.access)) {
      throw new AuthError(403, "Forbidden");
    }

    const supabase = createServiceClient();
    const { error } = await supabase
      .from("orders")
      .update({ delivery_cost: rounded })
      .eq("id", id);

    if (error) {
      return { ok: false, error: error.message };
    }

    revalidatePath("/admin/orders");
    revalidatePath("/admin/analytics");
    return { ok: true, amount: rounded };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Failed to save delivery cost.",
    };
  }
}

export type OrderDateActionResult =
  | { ok: true; orderedAt: string }
  | { ok: false; error: string };

/**
 * Business date of the sale, editable from the order detail view. Distinct
 * from created_at (the immutable row-insert timestamp used by Meta CAPI/
 * dispatch/audit logs, never touched here) — this only ever updates
 * orders.ordered_at, so it never re-fires or suppresses a Meta/WhatsApp/
 * affiliate-sheet side effect (same reasoning as updateOrderDeliveryCostAction).
 */
export async function updateOrderDateAction(
  orderId: string,
  dateKey: string,
): Promise<OrderDateActionResult> {
  const id = orderId?.trim();
  if (!id) {
    return { ok: false, error: "order id is required." };
  }

  const todayKey = dayKey(new Date());
  if (!isValidOrderDateKey(dateKey, todayKey)) {
    return { ok: false, error: "التاريخ غير صالح." };
  }
  const orderedAt = resolveOrderedAtIso(dateKey, todayKey);

  try {
    const session = await assertAdminUser();
    if (!canEditOrderDetails(session.access)) {
      throw new AuthError(403, "Forbidden");
    }

    const supabase = createServiceClient();
    const { data: existing, error: fetchErr } = await supabase
      .from("orders")
      .select("ordered_at")
      .eq("id", id)
      .maybeSingle();

    if (fetchErr) {
      return { ok: false, error: fetchErr.message };
    }
    if (!existing) {
      return { ok: false, error: "Order not found" };
    }

    const { error } = await supabase.from("orders").update({ ordered_at: orderedAt }).eq("id", id);

    if (error) {
      return { ok: false, error: error.message };
    }

    await logOrderCommunicationEvent(
      supabase,
      id,
      "order_date_changed",
      `${existing.ordered_at} -> ${orderedAt}`,
    );

    revalidatePath("/admin/orders");
    revalidatePath("/admin/analytics");
    return { ok: true, orderedAt };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Failed to save order date.",
    };
  }
}

export type NoteActionResult = { ok: true; note: string | null } | { ok: false; error: string };

/** Free-text admin note, editable directly from the order row/card and the detail modal. */
export async function updateOrderNoteAction(
  orderId: string,
  note: string | null,
): Promise<NoteActionResult> {
  const id = orderId?.trim();
  if (!id) {
    return { ok: false, error: "order id is required." };
  }

  const trimmed = note?.trim() ?? "";
  const value = trimmed === "" ? null : trimmed;

  try {
    const session = await assertAdminUser();
    if (!canEditOrderDetails(session.access)) {
      throw new AuthError(403, "Forbidden");
    }

    const supabase = createServiceClient();
    const { error } = await supabase.from("orders").update({ note: value }).eq("id", id);

    if (error) {
      return { ok: false, error: error.message };
    }

    revalidatePath("/admin/orders");
    return { ok: true, note: value };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Failed to save note.",
    };
  }
}

export type BulkStatusActionResult =
  | { ok: true; succeededIds: string[]; failedIds: string[] }
  | { ok: false; error: string };

/**
 * Bulk status change for selected orders. Loops `updateOrderStatusWithEffects`
 * per order (not a raw bulk SQL UPDATE) so each order still gets state-machine
 * validation, `order_status_history` logging, and the Meta LeadSubmitted/
 * CancelledLead dispatch it would get from a single-order change (Purchase is
 * sent after delivery by the job queue, migration 139) —
 * skipping that per-order logic would silently break Meta tracking parity.
 * Returns per-order results (not just counts) so the client can patch exactly
 * the orders that actually changed rather than guessing.
 */
export async function updateOrdersStatusBulkAction(
  orderIds: string[],
  nextStatus: OrderStatus,
  cancelReason?: string | null,
  cancelNote?: string | null,
): Promise<BulkStatusActionResult> {
  const uniqueIds = [...new Set(orderIds.filter(Boolean))];
  if (uniqueIds.length === 0) {
    return { ok: false, error: "No orders selected." };
  }
  // 160: «لا يرد» / «مؤجل» have their own buttons (attempt count, reminder); a cancel needs its reason.
  if (nextStatus === "no_answer" || nextStatus === "customer_postponed") {
    return { ok: false, error: "استعمل زر «لا يرد» أو «تأجيل» في نافذة الطلب." };
  }
  if (nextStatus === "cancelled" && !isStaffCancelReason(cancelReason)) {
    return { ok: false, error: "اختر سبب الإلغاء." };
  }

  try {
    const requiredPermission = permissionForOrderStatus(nextStatus);
    if (!requiredPermission) {
      return { ok: false, error: "Invalid status." };
    }
    const session = await assertPermission(requiredPermission);
    const requestHeaders = await headers();
    const supabase = createServiceClient();

    const succeededIds: string[] = [];
    const failedIds: string[] = [];
    for (const orderId of uniqueIds) {
      const result = await updateOrderStatusWithEffects(supabase, orderId, nextStatus, {
        requestHeaders,
        changedBy: session.access.userId,
        cancelReason: nextStatus === "cancelled" ? cancelReason : null,
        cancelNote: nextStatus === "cancelled" ? cancelNote ?? null : null,
        cancelSource: nextStatus === "cancelled" ? "staff" : null,
      });
      if (result.ok) succeededIds.push(orderId);
      else failedIds.push(orderId);
    }

    revalidatePath("/admin/orders");
    return { ok: true, succeededIds, failedIds };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Failed to update status.",
    };
  }
}

export type QuantityActionResult =
  | { ok: true; quantity: number; totalPrice: number }
  | { ok: false; error: string };

/**
 * Per-order quantity (of the main line), editable from the order detail view.
 * Recomputes `total_price` from the order's OWN historical main-line unit price,
 * not the product's current catalog price — so editing an old order's quantity
 * never silently re-prices it against a since-changed product price. The other
 * lines (upsell_items) and whatever else the total holds stay as they are:
 * total = old total − old main line + new main line.
 */
export async function updateOrderQuantityAction(
  orderId: string,
  quantity: number,
): Promise<QuantityActionResult> {
  const id = orderId?.trim();
  if (!id) {
    return { ok: false, error: "order id is required." };
  }
  if (!Number.isFinite(quantity) || !Number.isInteger(quantity) || quantity < 1) {
    return { ok: false, error: "الكمية يجب أن تكون رقماً صحيحاً 1 أو أكثر." };
  }

  try {
    const session = await assertAdminUser();
    if (!canEditOrderDetails(session.access)) {
      throw new AuthError(403, "Forbidden");
    }

    const supabase = createServiceClient();
    const { data: existing, error: fetchErr } = await supabase
      .from("orders")
      .select("product_id, total_price, quantity, unit_price, upsell_items")
      .eq("id", id)
      .maybeSingle();

    if (fetchErr) {
      return { ok: false, error: fetchErr.message };
    }
    if (!existing) {
      return { ok: false, error: "Order not found" };
    }

    const currentQuantity = Number(existing.quantity) > 0 ? Number(existing.quantity) : 1;
    const unitPrice = mainUnitPrice(existing);
    const newTotal = Math.round((Number(existing.total_price) + unitPrice * (quantity - currentQuantity)) * 100) / 100;
    if (!(newTotal > 0)) {
      return { ok: false, error: "السعر الإجمالي يجب أن يكون أكبر من صفر." };
    }

    const { error } = await supabase
      .from("orders")
      .update({ quantity, total_price: newTotal })
      .eq("id", id);

    if (error) {
      return { ok: false, error: error.message };
    }

    revalidatePath("/admin/orders");
    revalidatePath("/admin/analytics");
    return { ok: true, quantity, totalPrice: newTotal };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Failed to save quantity.",
    };
  }
}

export type ManualSaleProductOption = {
  id: string;
  name: string;
  price: number;
  discountPrice: number | null;
  /** All products here belong to the same (currently selected) country, so this is one shared currency. */
  currency: string;
  /** Available stock (on hand − reserved), or null while inventory isn't live. Informational: never blocks a sale. */
  available: number | null;
};

/** WhatsApp (admin-entered) sales exist only where we fulfil orders ourselves. */
const WHATSAPP_SALE_LOCAL_ONLY_ERROR = "بيع واتساب متاح فقط في السوق المحلي (موريتانيا).";

/**
 * Active (non-archived) OWNED products for the manual-sale product picker,
 * scoped to the currently-selected country — this also guarantees every
 * option shares one currency, so the form's combined total is never a
 * meaningless sum across currencies. Affiliate products are excluded: the
 * COD Partner fulfils those from its Google Sheet, which a manual sale never
 * reaches. Empty for a market without local operations.
 */
export async function listActiveProductsForManualSaleAction(): Promise<ManualSaleProductOption[]> {
  await assertPermission(PERMISSIONS.confirm_orders);
  const scope = await requireCountryScope();
  if (!scope.hasLocalOperations) return [];
  const supabase = createServiceClient();
  const { data, error } = await supabase
    .from("products")
    .select("id, name_ar, price, discount_price")
    .eq("country_id", scope.countryId)
    .eq("fulfillment_type", "owned")
    .is("deleted_at", null)
    .order("name_ar", { ascending: true });

  if (error) throw new Error(error.message);

  const [availableByProduct, movement] = await Promise.all([
    loadAvailableByProduct(supabase, scope.countryId),
    // 148: most ordered (last 30 days, every line) first, then by name.
    loadProductMovement(supabase, scope.countryId),
  ]);
  const sorted = [...(data ?? [])].sort((x, y) =>
    compareByMovement({ id: String(x.id), name: String(x.name_ar ?? "") }, { id: String(y.id), name: String(y.name_ar ?? "") }, movement),
  );

  return sorted.map((p) => ({
    id: p.id,
    name: p.name_ar,
    price: Number(p.price),
    discountPrice: p.discount_price == null ? null : Number(p.discount_price),
    currency: scope.currency,
    available: availableByProduct ? availableByProduct.get(String(p.id)) ?? 0 : null,
  }));
}

export type ManualSaleLineInput = { productId: string; quantity: number };

export type WhatsAppConversation = {
  /** E.164 digits, no "+" — the primary key of whatsapp_contacts. */
  phone: string;
  displayName: string | null;
  lastInboundAt: string;
  inboundCount: number;
  adSourceId: string | null;
  adClickedAt: string | null;
  /** False when an ad click exists but has aged past Meta's 7-day window. */
  adAttributable: boolean;
};

/**
 * Strips everything PostgREST's `or()` mini-language treats as syntax before a
 * user string is embedded in a filter. `or()` is parsed from a STRING, so a
 * comma, parenthesis or quote in the search box would otherwise change the
 * meaning of the filter rather than being matched literally. `%` and `_` are
 * `ilike` wildcards and are dropped for the same reason.
 */
function sanitizeContactSearch(raw: string): string {
  return raw
    .replace(/[,()"'%_\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

/** Selected columns for a conversation row — one definition, two callers. */
const WHATSAPP_CONTACT_COLUMNS =
  "phone, display_name, last_inbound_at, inbound_count, last_ad_source_id, last_ad_clicked_at";

type WhatsAppContactRow = {
  phone: string;
  display_name: string | null;
  last_inbound_at: string;
  inbound_count: number | null;
  last_ad_source_id: string | null;
  last_ad_clicked_at: string | null;
};

function toConversation(row: WhatsAppContactRow, now: number): WhatsAppConversation {
  const adClickedAt = row.last_ad_clicked_at ?? null;
  return {
    phone: row.phone,
    displayName: (row.display_name ?? "").trim() || null,
    lastInboundAt: row.last_inbound_at,
    inboundCount: Number(row.inbound_count) || 0,
    adSourceId: (row.last_ad_source_id ?? "").trim() || null,
    adClickedAt,
    adAttributable: isCtwaClickAttributable(adClickedAt, now),
  };
}

/**
 * Conversations the admin can record a sale against, newest first.
 *
 * Sourced from `whatsapp_contacts`, which the WhatsApp worker writes on every
 * inbound message — so an organic chat with no ad behind it is listed too.
 *
 * `search` filters SERVER-side on purpose: the list is capped, so filtering the
 * already-loaded page would hide older conversations from the very search meant
 * to find them.
 */
export async function listWhatsAppConversationsAction(
  limit = 60,
  search?: string,
): Promise<WhatsAppConversation[]> {
  await assertPermission(PERMISSIONS.confirm_orders);

  const supabase = createServiceClient();
  let query = supabase
    .from("whatsapp_contacts")
    .select(WHATSAPP_CONTACT_COLUMNS)
    .order("last_inbound_at", { ascending: false })
    .limit(Math.min(Math.max(limit, 1), 200));

  const term = sanitizeContactSearch(search ?? "");
  if (term) {
    // Digits are matched anywhere in the stored E.164 form, so typing the local
    // 8-digit number finds the contact stored as 222XXXXXXXX. A term with any
    // non-digit is also matched against the WhatsApp profile name.
    const digits = term.replace(/\D/g, "");
    const filters: string[] = [];
    if (digits) filters.push(`phone.ilike.*${digits}*`);
    if (/\D/.test(term)) filters.push(`display_name.ilike.*${term}*`);
    if (filters.length > 0) query = query.or(filters.join(","));
  }

  const { data, error } = await query;
  if (error) throw new Error(error.message);

  const now = Date.now();
  return ((data ?? []) as WhatsAppContactRow[]).map((row) => toConversation(row, now));
}

/**
 * One conversation by phone, for the manual-entry mode of the sale form.
 *
 * The admin types a number that may or may not have chatted with us. Returning
 * the same shape as the picker lets the form show the SAME attribution card, so
 * a typed number is never silently less attributed than a picked one — it either
 * resolves to a real conversation (and its ad click) or the form says plainly
 * that no conversation exists.
 */
export async function lookupWhatsAppContactAction(
  phone: string,
): Promise<WhatsAppConversation | null> {
  await assertPermission(PERMISSIONS.confirm_orders);

  const normalized = sanitizePhoneForMetaE164(phone ?? "");
  if (!normalized) return null;

  const supabase = createServiceClient();
  const { data, error } = await supabase
    .from("whatsapp_contacts")
    .select(WHATSAPP_CONTACT_COLUMNS)
    .eq("phone", normalized)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data) return null;
  return toConversation(data as WhatsAppContactRow, Date.now());
}

/**
 * Every admin-entered sale now comes from a WhatsApp conversation. "phone_call"
 * and "other" remain in the DB check constraint for historical rows only.
 */
export type ManualSaleChannel = "whatsapp";

export type WhatsAppSaleInput = {
  customerName: string;
  /** E.164 digits of the picked conversation (whatsapp_contacts.phone). */
  conversationPhone: string;
  initialStatus: Extract<OrderStatus, "pending" | "confirmed">;
  lines: ManualSaleLineInput[];
  /** Business date of the sale (YYYY-MM-DD, Africa/Nouakchott). Defaults to today in the form; editable for backdated sales. */
  orderDate: string;
  /** Where the order goes: sent to the delivery agent like a bot order (optional for older callers). */
  delivery?: WhatsAppSaleDelivery;
  /** Another number the customer gave for the delivery call (goes to the order note). */
  deliveryPhone?: string;
};

export type WhatsAppSaleDelivery =
  | { kind: "nouakchott"; moughataa: string; landmark?: string }
  | { kind: "interior"; wilaya: string; moughataa: string; company: string };

export type TransportCompanyOption = { wilaya: string; name: string };

/** Transport companies per interior wilaya (table transport_companies), for the manual sale form. */
export async function listTransportCompaniesAction(): Promise<TransportCompanyOption[]> {
  await assertPermission(PERMISSIONS.confirm_orders);
  const supabase = createServiceClient();
  const { data, error } = await supabase
    .from("transport_companies")
    .select("wilaya, name_ar, sort_order")
    .eq("is_active", true)
    .order("wilaya", { ascending: true })
    .order("sort_order", { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => ({ wilaya: String(r.wilaya), name: String(r.name_ar) }));
}

/**
 * Delivery fields in the same format the WhatsApp bot writes, so the agent
 * message, the interior parsing trigger and the station/transport fees treat a
 * manual sale exactly like a bot order.
 */
function deliveryFields(
  d: WhatsAppSaleDelivery | undefined,
): { ok: true; fields: Record<string, unknown> } | { ok: false; error: string } {
  if (!d) return { ok: true, fields: {} };
  const clean = (v: string | undefined, max: number) => (v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  if (d.kind === "nouakchott") {
    const moughataa = clean(d.moughataa, 80);
    if (moughataa.length < 2) return { ok: false, error: "اكتب اسم المقاطعة." };
    const landmark = clean(d.landmark, 200);
    return {
      ok: true,
      fields: { delivery_area: moughataa, delivery_address: landmark ? `${moughataa} — ${landmark}` : moughataa },
    };
  }
  const wilaya = clean(d.wilaya, 80);
  const moughataa = clean(d.moughataa, 80);
  const company = clean(d.company, 80);
  if (wilaya.length < 2) return { ok: false, error: "اختر الولاية." };
  if (moughataa.length < 2) return { ok: false, error: "اكتب المقاطعة أو المدينة." };
  if (company.length < 2) return { ok: false, error: "اختر شركة النقل." };
  return {
    ok: true,
    fields: {
      delivery_area: `${wilaya} - ${moughataa}`,
      delivery_address: `${wilaya} - ${moughataa} - شركة النقل: ${company}`,
      is_interior: true,
      payment_state: "awaiting_payment",
    },
  };
}

export type ManualSaleLineResult = {
  id: string;
  productId: string;
  quantity: number;
  totalPrice: number;
  status: OrderStatus;
  metaPurchase?: MetaSideEffect;
};

export type ManualSaleResult =
  | { ok: true; orders: ManualSaleLineResult[] }
  | { ok: false; error: string };

/**
 * Records a sale against a real WhatsApp conversation. Creates ONE `orders` row
 * (source="manual", manual_sale_channel="whatsapp") whatever the number of
 * products: the first product is the main line, the others are its
 * upsell_items (migration 140). Old sales split over several rows sharing a
 * `manual_sale_group_id` keep working; new ones never get one. The order is
 * otherwise a normal order — if
 * `initialStatus` is "confirmed", it goes through the exact same
 * `updateOrderStatusWithEffects` path a status-dropdown change uses, so the Meta
 * Purchase CAPI dispatch and `order_status_history` logging stay identical to an
 * online order.
 *
 * The phone is not typed by the admin: it comes from the picked conversation, so
 * the Click-to-WhatsApp click id binds deterministically instead of being
 * guessed from a phone-number search.
 */
export async function createWhatsAppSaleAction(
  input: WhatsAppSaleInput,
): Promise<ManualSaleResult> {
  try {
    const session = await assertPermission(PERMISSIONS.confirm_orders);

    const customerName = input.customerName?.trim();
    if (!customerName) {
      return { ok: false, error: "اسم العميل مطلوب." };
    }

    // The picker supplies E.164 digits straight from WhatsApp. Prefer the
    // Mauritania canonicalizer so the stored spelling matches existing orders;
    // fall back to "+digits" for a number it doesn't recognise rather than
    // rejecting a real conversation.
    const normalizedPhone = sanitizePhoneForMetaE164(input.conversationPhone ?? "");
    if (!normalizedPhone) {
      return { ok: false, error: "اختر محادثة واتساب صالحة." };
    }
    const canonical = createOrderPhoneSchema.safeParse(normalizedPhone);
    const phone = canonical.success ? canonical.data : `+${normalizedPhone}`;

    const channel: ManualSaleChannel = "whatsapp";

    // A product is on one line only: the same product twice = one line with the summed quantity.
    const lines: ManualSaleLineInput[] = [];
    for (const line of (input.lines ?? []).filter((l) => l.productId)) {
      if (!Number.isFinite(line.quantity) || !Number.isInteger(line.quantity) || line.quantity < 1) {
        return { ok: false, error: "الكمية يجب أن تكون رقماً صحيحاً 1 أو أكثر." };
      }
      const same = lines.find((l) => l.productId === line.productId);
      if (same) same.quantity += line.quantity;
      else lines.push({ productId: line.productId, quantity: line.quantity });
    }
    if (lines.length === 0) {
      return { ok: false, error: "أضف منتجاً واحداً على الأقل." };
    }

    const todayKey = dayKey(new Date());
    if (!isValidOrderDateKey(input.orderDate, todayKey)) {
      return { ok: false, error: "تاريخ الطلب غير صالح." };
    }
    const orderedAt = resolveOrderedAtIso(input.orderDate, todayKey);

    const delivery = deliveryFields(input.delivery);
    if (!delivery.ok) return { ok: false, error: delivery.error };
    const deliveryDigits = (input.deliveryPhone ?? "").replace(/\D/g, "");
    const deliveryLocal = deliveryDigits.length === 11 && deliveryDigits.startsWith("222") ? deliveryDigits.slice(3) : deliveryDigits;
    if (deliveryLocal && !/^[234]\d{7}$/.test(deliveryLocal)) {
      return { ok: false, error: "رقم التوصيل غير صالح (8 أرقام)." };
    }
    const deliveryNote =
      deliveryLocal && deliveryLocal !== normalizedPhone.replace(/^222/, "")
        ? `📞 رقم التوصيل (اتصل عليه): ${deliveryLocal}`
        : null;

    // Scoped to the currently-selected country — not just for consistency
    // with the picker, but so a tampered request can't slip in a product
    // from a different country (which would also carry the wrong currency).
    // Local-operations market and owned products only: an affiliate product
    // sold here would never reach the COD Partner's Google Sheet.
    const scope = await requireCountryScope();
    if (!scope.hasLocalOperations) {
      return { ok: false, error: WHATSAPP_SALE_LOCAL_ONLY_ERROR };
    }

    const supabase = createServiceClient();
    const productIds = [...new Set(lines.map((line) => line.productId))];
    const { data: products, error: productsErr } = await supabase
      .from("products")
      .select(
        "id, name_ar, price, discount_price, cost_price, affiliate_commission_type, affiliate_fixed_commission, affiliate_sell_price",
      )
      .in("id", productIds)
      .eq("country_id", scope.countryId)
      .eq("fulfillment_type", "owned")
      .is("deleted_at", null);

    if (productsErr) {
      return { ok: false, error: productsErr.message };
    }

    const productMap = new Map((products ?? []).map((p) => [p.id, p]));
    for (const productId of productIds) {
      if (!productMap.has(productId)) {
        return { ok: false, error: "أحد المنتجات المختارة غير متاح." };
      }
    }

    const metaSignals = await resolveWhatsAppSaleMetaSignals(supabase, normalizedPhone, phone);
    const offers = await quantityTotals(supabase, lines);
    const round2 = (v: number) => Math.round(v * 100) / 100;
    // Each line's total exactly as a one-product sale: the quantity offer (product_quantity_prices), else unit price × quantity.
    const priced = lines.map((line) => {
      const product = productMap.get(line.productId)!;
      const total = lineTotal(offers, line.productId, line.quantity, Number(product.discount_price ?? product.price));
      return { line, product, total, unitPrice: round2(total / line.quantity) };
    });
    const [main, ...extras] = priced;
    const totalPrice = round2(priced.reduce((s, p) => s + p.total, 0));
    // One order, several lines (migration 140): the first product is the main line, the others go to upsell_items.
    const upsellItems = extras.map((p) => ({
      product_id: p.line.productId,
      name_ar: p.product.name_ar,
      quantity: p.line.quantity,
      unit_price: p.unitPrice,
      unit_cost: p.product.cost_price == null ? null : Number(p.product.cost_price),
      kind: "item" as const,
    }));
    // A rounding cent of the extra lines stays on the main line, so the lines add up to total_price.
    const extrasSum = round2(upsellItems.reduce((s, i) => s + i.unit_price * i.quantity, 0));
    const mainUnit = extras.length ? round2((totalPrice - extrasSum) / main.line.quantity) : main.unitPrice;
    const rowsToInsert = [
      {
        product_id: main.line.productId,
        country_id: scope.countryId,
        currency: scope.currency,
        customer_name: customerName,
        phone,
        total_price: totalPrice,
        quantity: main.line.quantity,
        status: "pending" as const,
        source: "manual" as const,
        manual_sale_group_id: null,
        manual_sale_channel: channel,
        ordered_at: orderedAt,
        unit_price: mainUnit,
        unit_cost_price: main.product.cost_price,
        ...(upsellItems.length ? { upsell_items: upsellItems } : {}),
        affiliate_commission_type_at_order: main.product.affiliate_commission_type,
        affiliate_fixed_commission_at_order: main.product.affiliate_fixed_commission,
        affiliate_sell_price_at_order: main.product.affiliate_sell_price,
        ...delivery.fields,
        ...(deliveryNote ? { note: deliveryNote } : {}),
        ...metaSignals,
      },
    ];

    const { data: inserted, error: insertErr } = await supabase
      .from("orders")
      .insert(rowsToInsert)
      .select("id, product_id, quantity, total_price, status");

    if (insertErr) {
      return { ok: false, error: insertErr.message };
    }
    if (!inserted || inserted.length === 0) {
      return { ok: false, error: "فشل إنشاء الطلب." };
    }

    const results: ManualSaleLineResult[] = inserted.map((row) => ({
      id: row.id,
      productId: row.product_id,
      quantity: row.quantity,
      totalPrice: Number(row.total_price),
      status: row.status as OrderStatus,
    }));

    // No Meta event when the sale is recorded (migration 139): a sale recorded
    // as confirmed sends LeadSubmitted through the "confirmed" change below;
    // Purchase goes out only once it is delivered.
    if (input.initialStatus === "confirmed") {
      const requestHeaders = await headers();
      for (const result of results) {
        const changeResult = await updateOrderStatusWithEffects(
          supabase,
          result.id,
          "confirmed",
          { requestHeaders, changedBy: session.access.userId },
        );
        if (changeResult.ok) {
          result.status = changeResult.toStatus;
        }
      }
    }

    revalidatePath("/admin/orders");
    revalidatePath("/admin/analytics");
    return { ok: true, orders: results };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Failed to create manual sale.",
    };
  }
}

export type RetrySheetWriteResult = { ok: true } | { ok: false; error: string };

/**
 * Re-attempts the Google Sheet append for an affiliate order after a prior
 * failure (surfaced in the orders admin). Re-fetches the order and its
 * product fresh so a since-corrected affiliate_sheet_url is used.
 */
export async function retryAffiliateSheetWriteAction(
  orderId: string,
): Promise<RetrySheetWriteResult> {
  const id = orderId?.trim();
  if (!id) {
    return { ok: false, error: "order id is required." };
  }

  try {
    await assertPermission(PERMISSIONS.confirm_orders);
    const supabase = createServiceClient();

    const { data: order, error: orderErr } = await supabase
      .from("orders")
      .select(
        "id, product_id, customer_name, phone, total_price, currency, quantity, affiliate_address, affiliate_city, affiliate_country",
      )
      .eq("id", id)
      .maybeSingle();
    if (orderErr) return { ok: false, error: orderErr.message };
    if (!order) return { ok: false, error: "Order not found" };

    const { data: product, error: productErr } = await supabase
      .from("products")
      .select("fulfillment_type, affiliate_sku, affiliate_sheet_url")
      .eq("id", order.product_id)
      .maybeSingle();
    if (productErr) return { ok: false, error: productErr.message };
    if (!product || product.fulfillment_type !== "affiliate") {
      return { ok: false, error: "This order is not an affiliate order." };
    }
    if (!product.affiliate_sheet_url) {
      return { ok: false, error: "Product has no affiliate_sheet_url configured." };
    }

    const { appendAffiliateOrderRow } = await import(
      "@/lib/google-sheets/affiliate-order-sheet"
    );

    try {
      await appendAffiliateOrderRow(product.affiliate_sheet_url, {
        orderDate: new Date().toISOString(),
        orderId: order.id,
        fullName: order.customer_name ?? "",
        phone: order.phone ?? "",
        country: order.affiliate_country ?? "",
        city: order.affiliate_city ?? "",
        fullAddress: order.affiliate_address ?? "",
        sku: product.affiliate_sku ?? "",
        quantity: order.quantity ?? 1,
        total: Number(order.total_price),
        currency: order.currency,
        note: "",
      });
      await logOrderCommunicationEvent(supabase, order.id, "affiliate_sheet_write_succeeded", null);
      revalidatePath("/admin/orders");
      return { ok: true };
    } catch (sheetErr) {
      const message = sheetErr instanceof Error ? sheetErr.message : String(sheetErr);
      await logOrderCommunicationEvent(supabase, order.id, "affiliate_sheet_write_failed", message);
      return { ok: false, error: message };
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Failed to retry sheet write.",
    };
  }
}

export type FinalizeAffiliateCostsResult =
  | { ok: true; otherCosts: number }
  | { ok: false; error: string };

/**
 * Set-price affiliate orders stay excluded from profit totals until the
 * admin enters COD Partner's reported other_costs and finalizes here, even
 * if the order is already shipped (see buildProductProfitRows).
 */
export async function finalizeAffiliateCostsAction(
  orderId: string,
  otherCosts: number,
): Promise<FinalizeAffiliateCostsResult> {
  const id = orderId?.trim();
  if (!id) {
    return { ok: false, error: "order id is required." };
  }
  if (!Number.isFinite(otherCosts) || otherCosts < 0) {
    return { ok: false, error: "Other costs must be a number greater than or equal to zero." };
  }

  try {
    const session = await assertAdminUser();
    if (!canEditOrderDetails(session.access)) {
      throw new AuthError(403, "Forbidden");
    }

    const rounded = Math.round(otherCosts * 100) / 100;
    const supabase = createServiceClient();
    const { error } = await supabase
      .from("orders")
      .update({ affiliate_other_costs: rounded, affiliate_costs_finalized: true })
      .eq("id", id);

    if (error) {
      return { ok: false, error: error.message };
    }

    revalidatePath("/admin/orders");
    revalidatePath("/admin/analytics");
    return { ok: true, otherCosts: rounded };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Failed to finalize affiliate costs.",
    };
  }
}
