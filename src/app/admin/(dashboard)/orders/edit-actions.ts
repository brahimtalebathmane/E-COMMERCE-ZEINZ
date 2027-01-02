"use server";

import { revalidatePath } from "next/cache";
import { assertAdminUser, assertPermission, AuthError } from "@/lib/auth/admin";
import { canEditWholeOrder, PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { agentHeader, detailsText, mayAutoSend, readSettings, type AgentOrder } from "@/lib/automation/logic";
import { sendWhatsApp } from "@/lib/whatsapp/wa-send-client";
import { mainUnitPrice, parseExtraItems, type OrderLinesRow } from "@/lib/orders/order-lines";
import { compareByMovement, loadProductMovement } from "@/lib/products/movement";
import { ADMIN_ORDER_SELECT } from "./queries";
import type { AdminOrderRow } from "./types";

/**
 * 124 — «تعديل الطلب»: every field of a registered order, in any status.
 * The write is one database call (order_admin_edit: one transaction, the row
 * locked, permission checked again from profiles, refused when the order
 * changed since the form opened). Here: the form data, the Arabic messages and
 * the single WhatsApp message to the agent afterwards.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

/**
 * An extra line of the order (upsell_items, 140). A line with product_id is a
 * product of the list: the server sets its name and cost. A line without one
 * is an old free-text line: it is sent back with its name_ar, as it was.
 */
export type OrderEditUpsell = {
  product_id?: string | null;
  name_ar?: string | null;
  unit_price: number;
  quantity: number;
  kind?: "item" | "upsell";
  offer_id?: string | null;
};

export type OrderEditValues = {
  customerName: string;
  phone: string;
  productId: string;
  quantity: number;
  /** Unit price of the main line. */
  unitPrice: number;
  upsellItems: OrderEditUpsell[];
  totalPrice: number;
  deliveryArea: string;
  deliveryAddress: string;
  isInterior: boolean;
  wilaya: string;
  moughataa: string;
  company: string;
  stationFee: number | null;
  deliveryCost: number | null;
  agentId: string | null;
  language: "ar" | "fr";
  note: string;
};

export type OrderEditData = {
  updatedAt: string;
  status: string;
  values: OrderEditValues;
  /** price = discount_price ?? price. pickable: owned and live (the manual-sale list); others are shown only when already in the order. */
  products: Array<{ id: string; name: string; price: number; interiorTransportFee: number; pickable: boolean }>;
  /** product_quantity_prices: `${productId}:${quantity}` → total. */
  quantityOffers: Record<string, number>;
  agents: Array<{ id: string; name: string; active: boolean }>;
  companies: Array<{ wilaya: string; name: string }>;
  groupCount: number;
  settled: boolean;
  collected: boolean;
  invoiceSent: boolean;
};

function fail(error: unknown, fallback: string): { ok: false; error: string } {
  return { ok: false, error: error instanceof Error ? error.message : fallback };
}

async function assertCanEdit() {
  const session = await assertAdminUser();
  if (!canEditWholeOrder(session.access)) throw new AuthError(403, "تعديل الطلب يحتاج صلاحيتي عرض الطلبات وتأكيدها.");
  return session;
}

const num = (v: unknown): number | null => (v === null || v === undefined || v === "" ? null : Number(v));

/** Everything the edit form needs, read fresh (updated_at is the version the save is checked against). */
export async function loadOrderEditAction(orderId: string): Promise<Result<OrderEditData>> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    await assertCanEdit();
    const supabase = createServiceClient();
    const { data: o, error } = await supabase.from("orders").select("*").eq("id", orderId).is("deleted_at", null).maybeSingle();
    if (error || !o) return { ok: false, error: error?.message ?? "الطلب غير موجود." };
    const row = o as Record<string, unknown>;
    const country = row.country_id as string;
    const [products, agents, companies, group, settled, collected, movement] = await Promise.all([
      supabase
        .from("products")
        .select("id, name_ar, price, discount_price, interior_transport_fee, fulfillment_type, deleted_at")
        .eq("country_id", country)
        .order("name_ar"),
      supabase.from("treasury_parties").select("id, name, is_active").eq("type", "delivery_agent").eq("country_id", country).order("name"),
      supabase.from("transport_companies").select("wilaya, name_ar, sort_order").eq("is_active", true).order("wilaya").order("sort_order"),
      row.manual_sale_group_id
        ? supabase
            .from("orders")
            .select("id", { count: "exact", head: true })
            .eq("manual_sale_group_id", row.manual_sale_group_id as string)
            .is("deleted_at", null)
        : Promise.resolve({ count: 1 }),
      supabase.from("treasury_settlement_orders").select("order_id", { count: "exact", head: true }).eq("order_id", orderId).eq("voided", false),
      supabase
        .from("treasury_transactions")
        .select("id", { count: "exact", head: true })
        .eq("order_id", orderId)
        .eq("kind", "collection")
        .is("reverses_id", null)
        .is("deleted_at", null)
        .is("collection_voided_at", null),
      // 148: most ordered (last 30 days, every line) first in the product pickers.
      loadProductMovement(supabase, country),
    ]);
    if (products.error) return { ok: false, error: products.error.message };
    const productRows = (products.data ?? []) as Array<{
      id: string;
      name_ar: string;
      price: number;
      discount_price: number | null;
      interior_transport_fee: number | null;
      fulfillment_type: string | null;
      deleted_at: string | null;
    }>;
    productRows.sort((x, y) =>
      compareByMovement({ id: String(x.id), name: String(x.name_ar ?? "") }, { id: String(y.id), name: String(y.name_ar ?? "") }, movement),
    );
    const ids = productRows.map((p) => p.id);
    const offers: Record<string, number> = {};
    if (ids.length) {
      const { data } = await supabase.from("product_quantity_prices").select("product_id, quantity, total_price").in("product_id", ids);
      for (const r of (data ?? []) as Array<{ product_id: string; quantity: number; total_price: number }>) {
        const t = Number(r.total_price);
        if (Number.isFinite(t) && t > 0) offers[`${r.product_id}:${Number(r.quantity)}`] = t;
      }
    }
    const agentId = (row.delivery_agent_id as string | null) ?? null;
    const upsell = parseExtraItems(row.upsell_items);
    const interior =
      row.is_interior === true || !!String(row.delivery_wilaya ?? "").trim() || !!String(row.transport_company ?? "").trim();
    return {
      ok: true,
      data: {
        updatedAt: String(row.updated_at),
        status: String(row.status),
        values: {
          customerName: String(row.customer_name ?? ""),
          phone: String(row.phone ?? ""),
          productId: String(row.product_id),
          quantity: Number(row.quantity ?? 1),
          unitPrice: mainUnitPrice(row as OrderLinesRow),
          upsellItems: upsell.map((i) => ({
            product_id: i.product_id ? String(i.product_id) : null,
            name_ar: String(i.name_ar ?? ""),
            unit_price: Number(i.unit_price ?? 0),
            quantity: Math.max(1, Number(i.quantity ?? 1) || 1),
            kind: i.kind === "upsell" || (!i.kind && i.offer_id) ? "upsell" : "item",
            offer_id: i.offer_id ? String(i.offer_id) : null,
          })),
          totalPrice: Number(row.total_price),
          deliveryArea: String(row.delivery_area ?? ""),
          deliveryAddress: String(row.delivery_address ?? ""),
          isInterior: interior,
          wilaya: String(row.delivery_wilaya ?? ""),
          moughataa: String(row.delivery_moughataa ?? ""),
          company: String(row.transport_company ?? ""),
          stationFee: num(row.station_fee),
          deliveryCost: num(row.delivery_cost),
          agentId,
          language: row.customer_language === "fr" ? "fr" : "ar",
          note: String(row.note ?? ""),
        },
        products: productRows.map((p) => ({
          id: p.id,
          name: p.name_ar,
          price: Number(p.discount_price ?? p.price),
          interiorTransportFee: Number(p.interior_transport_fee ?? 0),
          pickable: p.fulfillment_type === "owned" && !p.deleted_at,
        })),
        quantityOffers: offers,
        agents: ((agents.data ?? []) as Array<{ id: string; name: string; is_active: boolean }>)
          .filter((a) => a.is_active || a.id === agentId)
          .map((a) => ({ id: a.id, name: a.name, active: a.is_active })),
        companies: ((companies.data ?? []) as Array<{ wilaya: string; name_ar: string }>).map((c) => ({ wilaya: String(c.wilaya), name: String(c.name_ar) })),
        groupCount: Number((group as { count?: number | null }).count ?? 1),
        settled: Number(settled.count ?? 0) > 0,
        collected: Number(collected.count ?? 0) > 0,
        invoiceSent: !!row.invoice_sent_at,
      },
    };
  } catch (error) {
    return fail(error, "تعذّر تحميل الطلب.");
  }
}

const ERRORS: Record<string, string> = {
  forbidden: "ليست لديك صلاحية تعديل الطلب.",
  order_not_found: "الطلب غير موجود أو محذوف.",
  stale: "تغيّر الطلب منذ فتحت النموذج. حدّث النموذج ثم أعد التعديل.",
  invalid_patch: "بيانات التعديل غير صالحة.",
  invalid_language: "لغة الزبون غير صالحة.",
  product_not_found: "المنتج غير موجود.",
  product_other_country: "المنتج من دولة أخرى. اختر منتجاً من نفس الدولة.",
  invalid_quantity: "الكمية يجب أن تكون رقماً صحيحاً من 1 إلى 1000.",
  invalid_upsell: "المنتجات الإضافية غير صالحة (السعر والكمية).",
  duplicate_product: "المنتج موجود في الطلب مرة واحدة فقط، غيّر الكمية",
  item_not_in_list: "كل منتج جديد يجب أن يكون من قائمة المنتجات",
  product_not_available: "المنتج غير متاح: مؤرشف أو ليس من منتجاتنا. اختر منتجاً من القائمة.",
  invalid_amount: "السعر الإجمالي يجب أن يكون أكبر من صفر.",
  invalid_station_fee: "رسوم المحطة لا تكون سالبة.",
  invalid_delivery_cost: "تكلفة التوصيل لا تكون سالبة.",
  interior_fields_required: "طلب الداخل يحتاج الولاية والمقاطعة وشركة النقل.",
  order_already_settled: "لا يمكن تغيير المندوب: الطلب تمت تسويته في الخزينة مع المندوب الحالي. ألغِ التسوية أولاً من الخزينة إن لزم.",
  bad_agent: "المندوب المختار ليس مندوب توصيل في هذه الدولة.",
};

export type OrderEditPatch = Partial<{
  customer_name: string;
  phone: string;
  product_id: string;
  quantity: number;
  /** 140: the main line's unit price; with it the server moves the total by what the lines moved. */
  unit_price: number;
  upsell_items: OrderEditUpsell[];
  total_price: number;
  delivery_area: string;
  delivery_address: string;
  is_interior: boolean;
  delivery_wilaya: string;
  delivery_moughataa: string;
  transport_company: string;
  station_fee: number | null;
  delivery_cost: number | null;
  delivery_agent_id: string | null;
  customer_language: "ar" | "fr";
  note: string;
}>;

const KEYS: Array<keyof OrderEditPatch> = [
  "customer_name", "phone", "product_id", "quantity", "unit_price", "upsell_items", "total_price", "delivery_area", "delivery_address",
  "is_interior", "delivery_wilaya", "delivery_moughataa", "transport_company", "station_fee", "delivery_cost",
  "delivery_agent_id", "customer_language", "note",
];

/** Keeps only known keys with values of the right shape; the database checks them again. */
function cleanPatch(input: OrderEditPatch): OrderEditPatch | string {
  const out: Record<string, unknown> = {};
  for (const k of KEYS) {
    if (!(k in input)) continue;
    const v = (input as Record<string, unknown>)[k];
    switch (k) {
      case "product_id":
        if (typeof v !== "string" || !UUID.test(v)) return "المنتج غير صالح.";
        out[k] = v;
        break;
      case "delivery_agent_id":
        if (v !== null && (typeof v !== "string" || !UUID.test(v))) return "المندوب غير صالح.";
        out[k] = v;
        break;
      case "quantity":
        if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 1000) return ERRORS.invalid_quantity;
        out[k] = v;
        break;
      case "unit_price":
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return "سعر المنتج غير صالح.";
        out[k] = Math.round(v * 100) / 100;
        break;
      case "total_price":
        if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return ERRORS.invalid_amount;
        out[k] = Math.round(v * 100) / 100;
        break;
      case "station_fee":
      case "delivery_cost":
        if (v !== null && (typeof v !== "number" || !Number.isFinite(v) || v < 0)) return k === "station_fee" ? ERRORS.invalid_station_fee : ERRORS.invalid_delivery_cost;
        out[k] = v;
        break;
      case "is_interior":
        if (typeof v !== "boolean") return "اختر نواكشوط أو الداخل.";
        out[k] = v;
        break;
      case "customer_language":
        if (v !== "ar" && v !== "fr") return ERRORS.invalid_language;
        out[k] = v;
        break;
      case "upsell_items": {
        if (!Array.isArray(v) || v.length > 20) return ERRORS.invalid_upsell;
        // Only what the editor chooses goes to the server: it sets the name and the cost (order_clean_items).
        const items: OrderEditUpsell[] = [];
        const seen = new Set<string>();
        for (const raw of v as OrderEditUpsell[]) {
          if (!raw || typeof raw !== "object") return ERRORS.invalid_upsell;
          const unit = Number(raw.unit_price);
          const qty = Number(raw.quantity ?? 1);
          if (!Number.isFinite(unit) || unit < 0 || !Number.isInteger(qty) || qty < 1 || qty > 1000) return ERRORS.invalid_upsell;
          const kind = raw.kind === "upsell" ? "upsell" : "item";
          const productId = typeof raw.product_id === "string" ? raw.product_id.trim().toLowerCase() : "";
          if (productId) {
            if (!UUID.test(productId)) return "المنتج غير صالح.";
            if (seen.has(productId)) return ERRORS.duplicate_product;
            seen.add(productId);
            items.push({ product_id: productId, quantity: qty, unit_price: Math.round(unit * 100) / 100, kind });
          } else {
            // An old free-text line: the server keeps it only if the order already had it (same name).
            const name = String(raw.name_ar ?? "");
            if (!name.trim()) return ERRORS.item_not_in_list;
            items.push({ name_ar: name, quantity: qty, unit_price: Math.round(unit * 100) / 100, kind });
          }
        }
        if (typeof input.product_id === "string" && seen.has(input.product_id.toLowerCase())) return ERRORS.duplicate_product;
        out[k] = items;
        break;
      }
      default:
        if (typeof v !== "string") return "بيانات غير صالحة.";
        out[k] = v.slice(0, k === "note" ? 2000 : 300);
    }
  }
  return out as OrderEditPatch;
}

export type OrderEditSaved = {
  updatedAt: string;
  notices: string[];
  /** The order as the list shows it (null if it could not be read back). */
  row: AdminOrderRow | null;
  /** Other orders of the same WhatsApp sale that got the customer / address fields. */
  groupOrderIds: string[];
};

export async function saveOrderEditAction(orderId: string, expectedUpdatedAt: string, input: OrderEditPatch): Promise<Result<OrderEditSaved>> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    if (typeof expectedUpdatedAt !== "string" || !expectedUpdatedAt) return { ok: false, error: ERRORS.stale };
    const session = await assertCanEdit();
    const patch = cleanPatch(input ?? {});
    if (typeof patch === "string") return { ok: false, error: patch };
    const supabase = createServiceClient();
    const { data, error } = await supabase.rpc("order_admin_edit", {
      p_order: orderId,
      p_user: session.access.userId,
      p_expected_updated_at: expectedUpdatedAt,
      p_patch: patch,
    });
    if (error) return { ok: false, error: error.message.includes("order_already_settled") ? ERRORS.order_already_settled : error.message };
    const r = (data ?? {}) as Record<string, unknown>;
    if (r.ok !== true) return { ok: false, error: ERRORS[String(r.error)] ?? String(r.error ?? "تعذّر الحفظ.") };

    const notices: string[] = [];
    if (r.unchanged === true) {
      notices.push("لا يوجد تغيير لحفظه.");
    } else {
      const warnings = Array.isArray(r.warnings) ? (r.warnings as string[]) : [];
      if (warnings.includes("settled_unchanged")) notices.push("الطلب مسوّى في الخزينة: حُفظ السعر الجديد، والتسوية السابقة لم تتغير.");
      if (r.collection_corrected === true) notices.push("صُحّح التحصيل في الخزينة: قيد عكسي وقيد جديد في نفس الحساب.");
      const groupIds = Array.isArray(r.group_order_ids) ? (r.group_order_ids as string[]) : [];
      if (groupIds.length) notices.push(`طُبّقت بيانات الزبون والعنوان على ${groupIds.length} طلب آخر من نفس البيع.`);
      if (r.invoice_sent === true && r.invoice_fields_changed === true) {
        notices.push("الفاتورة أُرسلت للزبون قبل التعديل ولن تُرسل تلقائياً. لإرسال فاتورة محدّثة استخدم «إعادة إرسال الفاتورة».");
      }
      const agentNotice = await notifyAgents(orderId, r).catch((e) => {
        console.error("[orders] edit: agent message failed", { orderId, error: e instanceof Error ? e.message : String(e) });
        return "تعذّر إرسال رسالة واتساب للمندوب.";
      });
      if (agentNotice) notices.push(agentNotice);
    }

    const { data: row } = await supabase.from("orders").select(ADMIN_ORDER_SELECT).eq("id", orderId).maybeSingle();
    revalidatePath("/admin/orders");
    revalidatePath("/admin/analytics");
    revalidatePath("/admin/treasury");
    revalidatePath("/admin/whatsapp/agents");
    return {
      ok: true,
      data: {
        updatedAt: String(r.updated_at ?? expectedUpdatedAt),
        notices,
        // The conversation link stays as the user's own session read it (view_whatsapp_conversations).
        row: row ? ({ ...(row as unknown as AdminOrderRow), wa_conversations: undefined } as AdminOrderRow) : null,
        groupOrderIds: Array.isArray(r.group_order_ids) ? (r.group_order_ids as string[]) : [],
      },
    };
  } catch (error) {
    return fail(error, "تعذّر حفظ التعديل.");
  }
}

/**
 * One WhatsApp message per agent after the edit of a confirmed order (same
 * send path as the app's other messages: wa-send, test mode / whitelist and
 * the «إرسال الطلبات للمندوبين» switch respected). The message is linked to the
 * order so the agent's reply to it is tied to it.
 */
async function notifyAgents(orderId: string, r: Record<string, unknown>): Promise<string | null> {
  if (r.status !== "confirmed") return null;
  const oldAgent = typeof r.old_agent_id === "string" ? r.old_agent_id : null;
  const newAgent = typeof r.new_agent_id === "string" ? r.new_agent_id : null;
  if (!oldAgent && !newAgent) return null;
  const supabase = createServiceClient();
  const [settingsRes, orderRes] = await Promise.all([
    supabase.rpc("automation_settings_get"),
    supabase.rpc("automation_agent_order", { p_order: orderId }),
  ]);
  const settings = readSettings(settingsRes.data);
  if (!settings.agents_dispatch_enabled) return "لم تُرسل رسالة للمندوب: إرسال الطلبات للمندوبين متوقف.";
  const o = orderRes.data as AgentOrder | null;
  if (!o) return null;

  const ids = [...new Set([oldAgent, newAgent].filter((x): x is string => !!x))];
  const { data: phones } = await supabase.from("treasury_parties").select("id, name, whatsapp_phone").in("id", ids);
  const byId = new Map(((phones ?? []) as Array<{ id: string; name: string; whatsapp_phone: string | null }>).map((a) => [a.id, a]));

  const send = async (agentId: string, text: string): Promise<string | null> => {
    const agent = byId.get(agentId);
    if (!agent?.whatsapp_phone) return `لا يوجد رقم واتساب للمندوب ${agent?.name ?? ""}.`.trim();
    if (!mayAutoSend(settings, agent.whatsapp_phone)) return `لم تُرسل للمندوب ${agent.name}: وضع الاختبار.`;
    const res = await sendWhatsApp({ purpose: "notification", to: { phone: agent.whatsapp_phone }, text, ref: `order-edit-${orderId}-${Date.now()}` });
    if (res.ok) {
      if (res.wamid) {
        await supabase.rpc("automation_agent_link", { p_wamid: res.wamid, p_agent: agentId, p_order: orderId }).then(
          () => null,
          () => null,
        );
      }
      return null;
    }
    if (res.skipped === "window_closed" || (!res.skipped && res.windowClosed)) {
      return `لم تصل الرسالة للمندوب ${agent.name}: لم يراسل الرقم خلال 24 ساعة.`;
    }
    return `تعذّر إرسال الرسالة للمندوب ${agent.name}.`;
  };

  const problems: string[] = [];
  if (r.agent_changed === true) {
    if (oldAgent) {
      const text = `↩️ سُحب منك الطلب ${agentHeader(o)}\nأسندته الإدارة ${newAgent ? "لمندوب آخر" : "لإعادة التوزيع"}، لا تذهب إليه 🙏`;
      const p = await send(oldAgent, text);
      if (p) problems.push(p);
    }
    if (newAgent) {
      const text = `${detailsText(o, "*أسندت الإدارة إليك هذا الطلب* ✅")}\n\nلتحديث حالته اكتب «طلباتي».`;
      const p = await send(newAgent, text);
      if (p) problems.push(p);
    }
  } else if (newAgent && Array.isArray(r.changes) && r.changes.length > 0) {
    const p = await send(newAgent, detailsText(o, "*تحديث الطلب: عدّلت الإدارة التفاصيل* ✏️"));
    if (p) problems.push(p);
  }
  if (problems.length) return problems.join(" ");
  return r.agent_changed === true || (Array.isArray(r.changes) && r.changes.length > 0 && newAgent) ? "أُبلغ المندوب على واتساب." : null;
}

// ---------------------------------------------------------------- history

export type OrderHistoryEntry = { at: string; title: string; by: string | null; lines: string[] };

const FIELD_LABEL: Record<string, string> = {
  customer_name: "اسم الزبون",
  phone: "الهاتف",
  product_id: "المنتج",
  quantity: "الكمية",
  upsell_items: "المنتجات الإضافية",
  total_price: "السعر الإجمالي",
  delivery_area: "المنطقة",
  delivery_address: "العنوان",
  is_interior: "نواكشوط / الداخل",
  delivery_wilaya: "الولاية",
  delivery_moughataa: "المقاطعة",
  transport_company: "شركة النقل",
  station_fee: "رسوم المحطة",
  delivery_cost: "تكلفة التوصيل",
  delivery_agent_id: "المندوب",
  customer_language: "لغة الزبون",
  note: "الملاحظة",
};

const STATUS_AR: Record<string, string> = {
  pending: "قيد الانتظار",
  confirmed: "مؤكد",
  shipped: "تم التسليم",
  cancelled: "ملغى",
  no_answer: "لا يرد",
  customer_postponed: "مؤجل",
  internal_return: "مرتجع",
};

const EVENT_AR: Record<string, string> = {
  "order edited": "تعديل الطلب",
  "re-offered": "أُعيد الإرسال للمندوبين",
  "auto re-offered on availability": "أُرسل تلقائياً لمندوب صار متاحاً",
  "language override": "أُرسل لكل المندوبين رغم اللغة",
  "customer language changed": "تغيير لغة الزبون",
  "invoice sent": "أُرسلت الفاتورة",
  "invoice scheduled": "جُدولت الفاتورة",
  "invoice failed": "تعذّر إرسال الفاتورة",
  // 153b: postponed orders (one reminder only).
  "customer postponement": "تأجيل من الزبون",
  "postponement reminder sent": "أُرسل تذكير التأجيل (التذكير الوحيد)",
  "postponement reminder not sent": "لم يُرسل تذكير التأجيل",
  "postponement reminder stopped": "أُوقف تذكير التأجيل",
  "postponement rescheduled": "تغيير موعد التأجيل",
  "postponement answer": "رد الزبون على التذكير",
  "postponed order resumed": "راسلنا الزبون: عاد الطلب إلى التأكيد العادي",
  "postponed order closed": "أُغلق الطلب",
  "order reopened": "أُعيد فتح الطلب",
  // 160: «لا يرد» and the automatic cancellation.
  "call no answer": "لا يرد (محاولة اتصال)",
  "no answer order resumed": "راسلنا الزبون: عاد الطلب إلى التأكيد",
  "auto cancel stopped": "توقف الإلغاء التلقائي: راسلنا الزبون",
  "customer edited": "عدّل الزبون طلبه (البوت)",
  "auto cancelled": "أُلغي تلقائياً",
  "auto cancel failed": "تعذّر الإلغاء التلقائي",
};

const POSTPONE_REASON_AR: Record<string, string> = {
  call_later: "سيتصل لاحقًا",
  money_not_ready: "المال غير جاهز",
  traveling: "مسافر",
  consulting: "يستشير أحدًا",
  other: "آخر",
};
const POSTPONE_WHEN_AR: Record<string, string> = {
  tonight: "اليوم مساءً",
  tomorrow: "غدًا",
  in_3_days: "بعد 3 أيام",
  in_week: "بعد أسبوع",
  exact: "تاريخ ووقت محدد",
  unset: "لم يحدد",
};
const POSTPONE_ANSWER_AR: Record<string, string> = {
  today: "اليوم",
  tomorrow: "غدًا",
  later: "لاحقًا",
  later_unknown: "لا أعرف بعد",
};
const POSTPONE_WHY_AR: Record<string, string> = {
  no_reply: "لم يرد الزبون على التذكير خلال المهلة",
  reminder_stopped: "أُوقف التذكير ومرت المهلة",
  later_no_day: "قال «لاحقًا» دون يوم",
  later_no_answer: "قال «لاحقًا» ولم يحدد يومًا",
  template_not_approved: "القالب لم يُعتمد خلال المهلة (لم يُرسل شيء)",
  staff: "أغلقه موظف",
  customer_declined: "الزبون لم يعد يريده",
  customer_wrote: "راسلنا الزبون",
};
const AT_LINE = new Intl.DateTimeFormat("ar", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Nouakchott" });

/** 153b: the details of a postponement event, in Arabic. */
function postponeLines(d: Record<string, unknown> | null): string[] {
  if (!d) return [];
  const at = (v: unknown) => {
    const t = typeof v === "string" ? Date.parse(v) : NaN;
    return Number.isFinite(t) ? AT_LINE.format(new Date(t)) : null;
  };
  const out: string[] = [];
  if (typeof d.reason === "string") out.push(`السبب: ${POSTPONE_REASON_AR[d.reason] ?? d.reason}`);
  if (typeof d.note === "string" && d.note) out.push(`ملاحظة: ${d.note}`);
  if (typeof d.due_kind === "string") out.push(`الموعد: ${POSTPONE_WHEN_AR[d.due_kind] ?? d.due_kind}${at(d.due_at) ? ` (${at(d.due_at)})` : ""}`);
  else if (at(d.due_at)) out.push(`الموعد الجديد: ${at(d.due_at)}`);
  if (at(d.remind_at)) out.push(`التذكير: ${at(d.remind_at)}`);
  if (d.source === "bot") out.push("سجّله البوت من كلام الزبون");
  if (d.source === "customer_later") out.push("الزبون اختار اليوم بعد «لاحقًا»");
  if (typeof d.channel === "string") out.push(d.channel === "template" ? "عبر القالب المعتمد" : "رسالة عادية بأزرار");
  if (d.manual === true) out.push("أرسله موظف يدويًا");
  if (typeof d.answer === "string") out.push(`الجواب: ${POSTPONE_ANSWER_AR[d.answer] ?? d.answer}`);
  if (typeof d.why === "string") out.push(POSTPONE_WHY_AR[d.why] ?? d.why);
  if (typeof d.error === "string" && d.error) out.push(d.error);
  if (d.reminder_sent === true) out.push("التذكير أُرسل من قبل: لن يُرسل تذكير آخر");
  return out;
}

function show(field: string, v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (field === "is_interior") return v === true ? "الداخل" : "نواكشوط";
  if (field === "customer_language") return v === "fr" ? "الفرنسية" : "العربية";
  if (field === "upsell_items") {
    const list = Array.isArray(v) ? (v as Array<Record<string, unknown>>) : [];
    return list.length ? list.map((i) => `${String(i.name_ar ?? "؟")} × ${Number(i.quantity ?? 1)} (${Number(i.unit_price ?? 0)})`).join("، ") : "لا شيء";
  }
  return String(v);
}

/** «سجل الطلب»: status changes and edits, newest first, in Arabic, with who did it (view_orders). */
export async function loadOrderHistoryAction(orderId: string): Promise<Result<OrderHistoryEntry[]>> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    await assertPermission(PERMISSIONS.view_orders);
    const supabase = createServiceClient();
    const { data, error } = await supabase
      .from("order_status_history")
      .select("old_status, new_status, detail, created_at, changed_by, changed_by_agent_id")
      .eq("order_id", orderId)
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) return { ok: false, error: error.message };
    const rows = (data ?? []) as Array<{
      old_status: string | null;
      new_status: string;
      detail: Record<string, unknown> | null;
      created_at: string;
      changed_by: string | null;
      changed_by_agent_id: string | null;
    }>;
    const staff = [...new Set(rows.map((r) => r.changed_by).filter((x): x is string => !!x))];
    const agents = [...new Set(rows.map((r) => r.changed_by_agent_id).filter((x): x is string => !!x))];
    const [profiles, parties] = await Promise.all([
      staff.length ? supabase.from("profiles").select("id, display_name, email").in("id", staff) : Promise.resolve({ data: [] }),
      agents.length ? supabase.from("treasury_parties").select("id, name").in("id", agents) : Promise.resolve({ data: [] }),
    ]);
    const staffName = new Map(
      ((profiles.data ?? []) as Array<{ id: string; display_name: string | null; email: string | null }>).map((p) => [p.id, p.display_name || p.email || "موظف"]),
    );
    const agentName = new Map(((parties.data ?? []) as Array<{ id: string; name: string }>).map((p) => [p.id, p.name]));
    return {
      ok: true,
      data: rows.map((r) => {
        const by = r.changed_by ? (staffName.get(r.changed_by) ?? "موظف") : r.changed_by_agent_id ? `المندوب ${agentName.get(r.changed_by_agent_id) ?? ""}`.trim() : null;
        if (STATUS_AR[r.new_status]) {
          return {
            at: r.created_at,
            title: `الحالة: ${r.old_status ? `${STATUS_AR[r.old_status] ?? r.old_status} ← ` : ""}${STATUS_AR[r.new_status]}`,
            by,
            lines: [],
          };
        }
        const lines: string[] = [];
        if (r.new_status === "order edited") {
          const changes = Array.isArray(r.detail?.changes) ? (r.detail!.changes as Array<{ field: string; old: unknown; new: unknown }>) : [];
          for (const c of changes) lines.push(`${FIELD_LABEL[c.field] ?? c.field}: ${show(c.field, c.old)} ← ${show(c.field, c.new)}`);
          if (r.detail?.via_group_order) lines.push("(من تعديل طلب آخر في نفس البيع)");
          if (r.detail?.collection_corrected === true) lines.push("صُحّح التحصيل في الخزينة.");
          if (Array.isArray(r.detail?.warnings) && (r.detail!.warnings as string[]).includes("settled_unchanged")) lines.push("الطلب مسوّى: التسوية السابقة لم تتغير.");
        } else if (r.new_status === "customer language changed") {
          lines.push(`${show("customer_language", r.detail?.from)} ← ${show("customer_language", r.detail?.to)}`);
        } else if (r.new_status.startsWith("postpone") || r.new_status === "customer postponement" || r.new_status === "order reopened") {
          lines.push(...postponeLines(r.detail));
        } else if (typeof r.detail?.error === "string") {
          lines.push(r.detail.error as string);
        }
        return { at: r.created_at, title: EVENT_AR[r.new_status] ?? r.new_status, by, lines };
      }),
    };
  } catch (error) {
    return fail(error, "تعذّر تحميل السجل.");
  }
}
