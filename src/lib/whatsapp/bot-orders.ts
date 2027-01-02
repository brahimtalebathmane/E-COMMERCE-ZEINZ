import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isCtwaClickAttributable } from "@/lib/meta/ctwa-window";
import { notifyAdminsOfNewOrder } from "@/lib/onesignal/post-order-notify";
import { createOrderPhoneSchema } from "@/lib/validation/phone";
import { resolveWhatsAppSaleMetaSignals } from "@/lib/whatsapp/sale-meta-signals";
import { interiorPlaces, interiorWilaya, mayAutoSend, readSettings } from "@/lib/automation/logic";
import { lineTotal, quantityTotals } from "@/lib/orders/quantity-prices";
import { orderLines, orderProductIds } from "@/lib/orders/order-lines";

/**
 * Orders created by the WhatsApp bot. They are WhatsApp sales like the ones
 * staff record (source manual, channel whatsapp, status pending) plus the
 * conversation, delivery area and address. Delivery is free: total = Σ unit
 * price × quantity of the lines. No Meta event is sent here: LeadSubmitted goes
 * out when the order is confirmed and Purchase when it is delivered (migration 139).
 *
 * 140: one order can carry several products. The first one is the main line
 * (orders.product_id / quantity / unit_price / unit_cost_price), the others go
 * to orders.upsell_items (kind "item"). Each product is priced on its own
 * (catalog, negotiated price, quantity offer); the station fee stays once per order.
 */

export const BOT_ORDER_MAX_QUANTITY = 20;
/** Products in one bot order. */
export const BOT_ORDER_MAX_LINES = 10;
/**
 * One order per conversation and product within 48 h (v6 rules: a second area
 * message after the confirmation is not a new order; a retried call is not
 * either). The existing order is returned with duplicate: true.
 */
export const BOT_ORDER_DEDUP_MS = 48 * 60 * 60 * 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BotOrderItem = { productId: string; quantity: number };

export type BotOrderInput = {
  conversationId: string;
  /** Every product of the order, main first (duplicates already merged). */
  items: BotOrderItem[];
  customerName: string;
  area: string;
  address: string;
  phone: string;
};

/** The body an older wa-bot build sends (one product). */
export type LegacyBotOrderInput = Omit<BotOrderInput, "items"> & { productId: string; quantity: number };

export type BotOrderLine = { productId: string; name: string; quantity: number; unitPrice: number; lineTotal: number };

export type BotOrderResult =
  | {
      ok: true;
      orderId: string;
      /** The main line's unit price. */
      unitPrice: number;
      total: number;
      currency: string;
      duplicate?: boolean;
      stationFee?: number;
      interior?: boolean;
      wilaya?: string | null;
      lines?: BotOrderLine[];
    }
  | { ok: false; error: string; orderId?: string };

function clean(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.replace(/\s+/g, " ").trim();
  return t ? t.slice(0, max) : null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const sameId = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * The products of the body: `items` [{productId, quantity}] (1..10 lines), or
 * the older productId + quantity. The same product twice = one line, quantities summed.
 */
function parseItems(raw: Record<string, unknown>): BotOrderItem[] | string {
  const list: Array<{ productId: unknown; quantity: unknown }> = Array.isArray(raw.items)
    ? (raw.items as unknown[]).map((i) => {
        const x = (i && typeof i === "object" ? i : {}) as Record<string, unknown>;
        return { productId: x.productId ?? x.product_id, quantity: x.quantity };
      })
    : [{ productId: raw.productId, quantity: raw.quantity }];
  if (!list.length || list.length > BOT_ORDER_MAX_LINES) return "invalid items";
  const out: BotOrderItem[] = [];
  for (const i of list) {
    const productId = typeof i.productId === "string" ? i.productId : "";
    if (!UUID.test(productId)) return "conversationId and productId must be ids";
    const quantity = Number(i.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > BOT_ORDER_MAX_QUANTITY) return "invalid quantity";
    const same = out.find((o) => sameId(o.productId, productId));
    if (same) same.quantity += quantity;
    else out.push({ productId, quantity });
  }
  if (out.some((o) => o.quantity > BOT_ORDER_MAX_QUANTITY)) return "invalid quantity";
  return out;
}

/** Validates the raw JSON the Edge Function sent (items, or the older productId + quantity). */
export function parseBotOrderInput(raw: Record<string, unknown>): BotOrderInput | string {
  const conversationId = typeof raw.conversationId === "string" ? raw.conversationId : "";
  if (!UUID.test(conversationId)) return "conversationId and productId must be ids";
  const items = parseItems(raw);
  if (typeof items === "string") return items;
  const customerName = clean(raw.customerName, 100);
  const area = clean(raw.area, 200);
  const address = clean(raw.address, 300);
  if (!customerName || customerName.length < 2) return "customer name required";
  if (!area) return "area required";
  if (!address) return "address required";
  const phone = createOrderPhoneSchema.safeParse(typeof raw.phone === "string" ? raw.phone : "");
  if (!phone.success) return "invalid phone";
  return { conversationId, items, customerName, area, address, phone: phone.data };
}

function normalizeInput(input: BotOrderInput | LegacyBotOrderInput): BotOrderInput {
  if ("items" in input && Array.isArray(input.items)) return input;
  const { productId, quantity, ...rest } = input as LegacyBotOrderInput;
  return { ...rest, items: [{ productId, quantity }] };
}

type ProductRow = {
  id: string;
  name_ar: string;
  price: number | string;
  discount_price: number | string | null;
  cost_price: number | string | null;
  currency: string;
  country_id: string;
  fulfillment_type: string;
  bot_enabled: boolean;
  deleted_at: string | null;
  affiliate_commission_type: string | null;
  affiliate_fixed_commission: number | null;
  affiliate_sell_price: number | null;
  countries: { has_local_operations: boolean; name_ar: string | null } | null;
};

const PRODUCT_SELECT =
  "id, name_ar, price, discount_price, cost_price, currency, country_id, fulfillment_type, bot_enabled, deleted_at, affiliate_commission_type, affiliate_fixed_commission, affiliate_sell_price, countries(has_local_operations, name_ar)";

function sellable(p: ProductRow | null | undefined): p is ProductRow {
  return !!p && !p.deleted_at && p.bot_enabled && p.fulfillment_type === "owned" && !!p.countries?.has_local_operations;
}

type RecentOrder = {
  id: string;
  status: string;
  product_id: string | null;
  unit_price: number | string | null;
  total_price: number | string;
  currency: string;
  upsell_items: unknown;
};

export async function createBotOrder(
  supabase: SupabaseClient,
  rawInput: BotOrderInput | LegacyBotOrderInput,
  now: Date = new Date(),
): Promise<BotOrderResult> {
  const input = normalizeInput(rawInput);
  const ids = input.items.map((i) => i.productId);
  // The three reads are independent: one round trip of latency instead of three (the customer is waiting).
  const [convRes, productRes, recentRes, offerPrices] = await Promise.all([
    supabase.from("wa_conversations").select("id, wa_id, ctwa_clid, ad_referral_at, ad_source").eq("id", input.conversationId).maybeSingle(),
    supabase.from("products").select(PRODUCT_SELECT).in("id", ids),
    // Already ordered in this conversation (a retried call, or the customer sending their area again): no second order.
    // Every line counts (the main product and upsell_items).
    supabase
      .from("orders")
      .select("id, status, product_id, unit_price, total_price, currency, upsell_items")
      .eq("wa_conversation_id", input.conversationId)
      .neq("status", "cancelled")
      .gte("created_at", new Date(now.getTime() - BOT_ORDER_DEDUP_MS).toISOString())
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(10),
    // 142: the price a free-text offer campaign gave this number.
    offerPricesFor(supabase, input.conversationId),
  ]);
  const { data: conv, error: convErr } = convRes;
  if (convErr) return { ok: false, error: convErr.message };
  if (!conv) return { ok: false, error: "conversation not found" };
  const { data: productData, error: productErr } = productRes;
  if (productErr) return { ok: false, error: productErr.message };
  const rows = (productData ?? []) as unknown as ProductRow[];
  const products: ProductRow[] = [];
  for (const id of ids) {
    const p = rows.find((r) => sameId(r.id, id));
    if (!sellable(p)) return { ok: false, error: "product not available" };
    products.push(p);
  }
  const main = products[0];
  if (products.some((p) => p.country_id !== main.country_id || p.currency !== main.currency)) {
    return { ok: false, error: "products of different countries" };
  }
  const catalog = products.map((p) => offerPrices.get(String(p.id)) ?? Number(p.discount_price ?? p.price));
  if (catalog.some((c) => !Number.isFinite(c) || c <= 0)) return { ok: false, error: "product has no price" };

  const recent = ((recentRes.data ?? []) as RecentOrder[]).filter((o) => !!o?.id);
  if (recent.length) {
    const inOrder = (o: RecentOrder, id: string) => orderProductIds(o).some((x) => sameId(x, id));
    const already = ids.filter((id) => recent.some((o) => inOrder(o, id)));
    if (already.length === ids.length) {
      // Every product is already ordered: that order (the newest holding the main product), as before.
      const hit = recent.find((o) => inOrder(o, ids[0])) ?? recent[0];
      return {
        ok: true,
        orderId: String(hit.id),
        unitPrice: Number(hit.unit_price ?? catalog[0]),
        total: Number(hit.total_price),
        currency: String(hit.currency),
        duplicate: true,
      };
    }
    // Some products are on an open order already: the bot adds the others to it (add_item), never a second order.
    const open = recent.find((o) => ["pending", "no_answer", "customer_postponed", "confirmed"].includes(o.status) && ids.some((id) => inOrder(o, id)));
    if (open) return { ok: false, error: "open_order", orderId: String(open.id) };
  }

  // Automation C / D (switches in automation_settings; both off = exactly as before).
  const extras = await automationOrderExtras(supabase, input.conversationId, input.area);
  const stationFee = extras.stationFee;
  // The customer pays the products only: delivery is free to every wilaya and the
  // interior station fee is OUR cost (station_fee, counted in delivery_cost), never added here.
  // Per product: a quantity offer (product_quantity_prices) is the line total, unless a price
  // agreed in the negotiation leaves the customer less to pay (they were told that price).
  const offers = await quantityTotals(supabase, input.items);
  const lines: BotOrderLine[] = [];
  for (let n = 0; n < products.length; n += 1) {
    const p = products[n];
    const quantity = input.items[n].quantity;
    const unit = await agreedUnitPrice(supabase, extras.negotiation, input.conversationId, p.id, catalog[n]);
    const total = Math.min(lineTotal(offers, input.items[n].productId, quantity, unit), round2(unit * quantity));
    lines.push({ productId: p.id, name: p.name_ar, quantity, unitPrice: round2(total / quantity), lineTotal: total });
  }
  const total = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
  const unitPrice = lines[0].unitPrice;
  // Interior (an interior wilaya, or the «الولاية - المقاطعة - شركة النقل: X» address): the customer
  // pays through the apps once the parcel is at the station, whatever the station fee (0 now).
  const interior = !!extras.wilaya || input.address.includes("شركة النقل:");

  const waId = (conv.wa_id as string | null) ?? "";
  const signals = waId
    ? await resolveWhatsAppSaleMetaSignals(supabase, waId, input.phone)
    : { meta_ctwa_clid: null, meta_ad_source_id: null, meta_fbp: null, meta_fbc: null };
  // The conversation's own ad click is the most precise one (7-day window).
  const convClid = (conv.ctwa_clid as string | null)?.trim() || null;
  if (convClid && isCtwaClickAttributable(conv.ad_referral_at as string | null, now.getTime())) {
    signals.meta_ctwa_clid = convClid;
    const sourceId = (conv.ad_source as Record<string, unknown> | null)?.source_id;
    if (typeof sourceId === "string" && sourceId.trim()) signals.meta_ad_source_id = sourceId.trim();
  }

  // The other products: one element each (unit_cost = the product's cost now).
  const upsellItems = lines.slice(1).map((l, n) => ({
    product_id: l.productId,
    name_ar: l.name,
    quantity: l.quantity,
    unit_price: l.unitPrice,
    unit_cost: products[n + 1].cost_price === null ? null : Number(products[n + 1].cost_price),
    kind: "item",
  }));

  const { data: inserted, error: insertErr } = await supabase
    .from("orders")
    .insert({
      product_id: main.id,
      country_id: main.country_id,
      currency: main.currency,
      customer_name: input.customerName,
      phone: input.phone,
      total_price: total,
      quantity: lines[0].quantity,
      status: "pending",
      source: "manual",
      manual_sale_channel: "whatsapp",
      ordered_at: now.toISOString(),
      unit_price: unitPrice,
      unit_cost_price: main.cost_price,
      affiliate_commission_type_at_order: main.affiliate_commission_type,
      affiliate_fixed_commission_at_order: main.affiliate_fixed_commission,
      affiliate_sell_price_at_order: main.affiliate_sell_price,
      wa_conversation_id: input.conversationId,
      delivery_area: input.area,
      delivery_address: input.address,
      ...(upsellItems.length ? { upsell_items: upsellItems } : {}),
      ...(interior ? { is_interior: true, payment_state: "awaiting_payment" } : {}),
      ...(stationFee > 0 ? { station_fee: stationFee, delivery_cost: stationFee } : {}),
      ...signals,
    })
    .select("id")
    .single();
  if (insertErr || !inserted) return { ok: false, error: insertErr?.message ?? "insert failed" };
  const orderId = String(inserted.id);

  // Never throws: a push problem must not undo the order.
  await notifyAdminsOfNewOrder({
    orderId,
    productName: `${main.name_ar}${lines.length > 1 ? ` +${lines.length - 1}` : ""} (بوت واتساب)`,
    countryNameAr: main.countries?.name_ar ?? null,
  }).catch((error) =>
    console.warn("[wa-bot] new-order push failed", { orderId, error: error instanceof Error ? error.message : String(error) }),
  );

  return {
    ok: true,
    orderId,
    unitPrice,
    total,
    currency: main.currency,
    ...(stationFee > 0 ? { stationFee } : {}),
    ...(interior ? { interior: true, wilaya: extras.wilaya } : {}),
    lines,
  };
}

type OrderExtras = { stationFee: number; wilaya: string | null; negotiation: boolean };

/**
 * Automation D: an interior order (the area names an interior wilaya or town
 * of the shop rule «أسماء المقاطعات والولايات») records the station fee as a
 * cost of ours (station_fee, and delivery_cost until the agent's fee is added);
 * the customer never pays it (brief 2026-12-03, section 2). Automation C: a price
 * the bot agreed with check_price_offer (never below products.bot_last_price)
 * replaces the catalog price, per product (agreedUnitPrice), never for the interior.
 * Any read failure = the catalog price and no fee (the order is never blocked).
 */
async function automationOrderExtras(supabase: SupabaseClient, conversationId: string, area: string): Promise<OrderExtras> {
  const plain: OrderExtras = { stationFee: 0, wilaya: null, negotiation: false };
  try {
    const { data } = await supabase.rpc("automation_settings_get");
    const s = readSettings(data);
    if (!s.interior_fee_enabled && !s.bot_negotiation_enabled) return plain;
    const out = { ...plain };
    const { data: conv } = await supabase.from("wa_conversations").select("wa_id").eq("id", conversationId).maybeSingle();
    const allowed = mayAutoSend(s, (conv?.wa_id as string | null) ?? null);
    if (!allowed) return plain;
    // The interior wilaya (if any): the station fee (D) and no discount for the interior (C, brief 2026-12-03 §3).
    const { data: rules } = await supabase
      .from("bot_rules")
      .select("title, content")
      .is("deleted_at", null)
      .eq("is_active", true)
      .ilike("title", "%المقاطعات والولايات%");
    const wilaya = interiorWilaya(area, interiorPlaces((rules ?? []) as Array<{ title: string; content: string }>));
    out.wilaya = wilaya;
    if (wilaya && s.interior_fee_enabled && s.interior_station_fee > 0) out.stationFee = s.interior_station_fee;
    out.negotiation = s.bot_negotiation_enabled && !wilaya;
    return out;
  } catch (error) {
    console.warn("[wa-bot] automation extras skipped", { error: error instanceof Error ? error.message : String(error) });
    return plain;
  }
}

/**
 * 142: per product, the price a free-text offer campaign sent this number in the last
 * 7 days (marketing_offer_prices). It replaces the catalog price; a negotiated price or a
 * quantity offer can still only lower it. Any read failure = the catalog price.
 */
async function offerPricesFor(supabase: SupabaseClient, conversationId: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    const { data, error } = await supabase.rpc("marketing_offer_prices", { p_conversation: conversationId });
    if (error || !Array.isArray(data)) return out;
    for (const row of data as Array<{ product_id?: unknown; price?: unknown }>) {
      const price = Number(row?.price);
      if (typeof row?.product_id === "string" && Number.isFinite(price) && price > 0) out.set(row.product_id, price);
    }
  } catch (error) {
    console.warn("[wa-bot] offer price skipped", { conversationId, error: error instanceof Error ? error.message : String(error) });
  }
  return out;
}

/** The price agreed in this chat for the product (negotiation on, not interior), else the catalog price. */
async function agreedUnitPrice(
  supabase: SupabaseClient,
  negotiation: boolean,
  conversationId: string,
  productId: string,
  catalogPrice: number,
): Promise<number> {
  if (!negotiation) return catalogPrice;
  try {
    const { data: deal } = await supabase.rpc("wa_negotiation_agreed_price", { p_conversation: conversationId, p_product: productId });
    const agreed = Number(deal);
    return Number.isFinite(agreed) && agreed > 0 && agreed < catalogPrice ? agreed : catalogPrice;
  } catch (error) {
    console.warn("[wa-bot] agreed price skipped", { productId, error: error instanceof Error ? error.message : String(error) });
    return catalogPrice;
  }
}

// ------------------------------------------------------------------ add_item

export type BotAddItemInput = { orderId: string; conversationId: string; productId: string; quantity: number; requestKey: string | null };

export type BotAddItemResult =
  | {
      ok: true;
      orderId: string;
      status: string;
      total: number;
      oldTotal: number;
      currency: string;
      shortCode: string | null;
      deliveryAgentId: string | null;
      deliveryState: string | null;
      duplicate?: boolean;
      added: { productId: string; name: string; quantity: number; unitPrice: number; lineQuantity: number; merged: boolean };
      lines: BotOrderLine[];
    }
  | { ok: false; error: string; status?: string };

export function parseBotAddItemInput(raw: Record<string, unknown>): BotAddItemInput | string {
  const orderId = typeof raw.orderId === "string" ? raw.orderId : "";
  const conversationId = typeof raw.conversationId === "string" ? raw.conversationId : "";
  const productId = typeof raw.productId === "string" ? raw.productId : "";
  if (!UUID.test(orderId) || !UUID.test(conversationId) || !UUID.test(productId)) return "orderId, conversationId and productId must be ids";
  const quantity = Number(raw.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > BOT_ORDER_MAX_QUANTITY) return "invalid quantity";
  const requestKey = typeof raw.requestKey === "string" && raw.requestKey.trim() ? raw.requestKey.trim().slice(0, 200) : null;
  return { orderId, conversationId, productId, quantity, requestKey };
}

type DbLine = { product_id?: unknown; name_ar?: unknown; quantity?: unknown; unit_price?: unknown; line_total?: unknown };

function botLines(raw: unknown): BotOrderLine[] {
  if (!Array.isArray(raw)) return [];
  return (raw as DbLine[])
    .filter((l) => !!l && typeof l === "object")
    .map((l) => {
      const quantity = Math.max(1, Number(l.quantity) || 1);
      const unitPrice = Number(l.unit_price) || 0;
      return {
        productId: typeof l.product_id === "string" ? l.product_id : "",
        name: typeof l.name_ar === "string" && l.name_ar.trim() ? l.name_ar : "—",
        quantity,
        unitPrice,
        lineTotal: l.line_total === undefined || l.line_total === null ? round2(unitPrice * quantity) : Number(l.line_total),
      };
    });
}

type AddOrderRow = {
  id: string;
  status: string;
  deleted_at: string | null;
  wa_conversation_id: string | null;
  product_id: string | null;
  quantity: number | string | null;
  unit_price: number | string | null;
  total_price: number | string | null;
  upsell_items: unknown;
  delivery_area: string | null;
  delivery_address: string | null;
  is_interior: boolean | null;
};

/**
 * The customer asked for another product (or more pieces) on their open order:
 * priced like create_order would (catalog, negotiated price, the quantity offer
 * of the resulting line quantity, never more than the unit price a piece), then
 * added by order_add_item (one transaction, idempotent per request key).
 */
export async function addBotOrderItem(supabase: SupabaseClient, input: BotAddItemInput): Promise<BotAddItemResult> {
  const [orderRes, productRes, offerPrices] = await Promise.all([
    supabase
      .from("orders")
      .select("id, status, deleted_at, wa_conversation_id, product_id, quantity, unit_price, total_price, upsell_items, delivery_area, delivery_address, is_interior")
      .eq("id", input.orderId)
      .maybeSingle(),
    supabase.from("products").select(PRODUCT_SELECT).eq("id", input.productId).maybeSingle(),
    offerPricesFor(supabase, input.conversationId),
  ]);
  if (orderRes.error) return { ok: false, error: orderRes.error.message };
  const order = orderRes.data as AddOrderRow | null;
  // The order must belong to the chat that asks.
  if (!order || order.deleted_at || order.wa_conversation_id !== input.conversationId) return { ok: false, error: "order_not_found" };
  if (!["pending", "no_answer", "customer_postponed", "confirmed"].includes(order.status)) return { ok: false, error: "order_not_open", status: order.status };
  if (productRes.error) return { ok: false, error: productRes.error.message };
  const product = productRes.data as unknown as ProductRow | null;
  if (!sellable(product)) return { ok: false, error: "product not available" };
  const catalogPrice = offerPrices.get(String(product.id)) ?? Number(product.discount_price ?? product.price);
  if (!Number.isFinite(catalogPrice) || catalogPrice <= 0) return { ok: false, error: "product has no price" };

  const extras = await automationOrderExtras(supabase, input.conversationId, order.delivery_area ?? "");
  // No discount for the interior (C): the order's own flag counts too.
  const interior = order.is_interior === true || (order.delivery_address ?? "").includes("شركة النقل:");
  const unit = await agreedUnitPrice(supabase, extras.negotiation && !interior, input.conversationId, product.id, catalogPrice);
  // The line this product already has (the database merges into it), if any.
  const existing = orderLines(order).find((l) => sameId(l.productId, product.id)) ?? null;
  const q = (existing?.quantity ?? 0) + input.quantity;
  const offers = await quantityTotals(supabase, [{ productId: product.id, quantity: q }]);
  const target = Math.min(lineTotal(offers, product.id, q, unit), round2(unit * q));
  const added = Math.max(0, target - (existing?.lineTotal ?? 0));
  const unitPrice = round2(Math.min(unit, added / input.quantity));

  const { data, error } = await supabase.rpc("order_add_item", {
    p_order: order.id,
    p_product: product.id,
    p_quantity: input.quantity,
    p_unit_price: unitPrice,
    p_source: "bot",
    p_request_key: input.requestKey,
    p_user: null,
  });
  if (error) return { ok: false, error: error.message };
  const r = (data ?? {}) as Record<string, unknown>;
  if (r.ok !== true) return { ok: false, error: String(r.error ?? "failed"), ...(typeof r.status === "string" ? { status: r.status } : {}) };
  const a = (r.added ?? {}) as Record<string, unknown>;
  return {
    ok: true,
    orderId: String(r.order_id ?? order.id),
    status: String(r.status ?? order.status),
    total: Number(r.total_price),
    oldTotal: Number(r.old_total),
    currency: String(r.currency ?? product.currency),
    shortCode: typeof r.short_code === "string" ? r.short_code : null,
    deliveryAgentId: typeof r.delivery_agent_id === "string" ? r.delivery_agent_id : null,
    deliveryState: typeof r.delivery_state === "string" ? r.delivery_state : null,
    ...(r.duplicate === true ? { duplicate: true } : {}),
    added: {
      productId: product.id,
      name: typeof a.name_ar === "string" ? a.name_ar : product.name_ar,
      quantity: Number(a.quantity ?? input.quantity),
      unitPrice: Number(a.unit_price ?? unitPrice),
      lineQuantity: Number(a.line_quantity ?? q),
      merged: a.merged === true,
    },
    lines: botLines(r.lines),
  };
}

// ---------------------------------------------------------------- 160: update_order

export type BotEditInput = {
  conversationId: string;
  orderId: string;
  quantity?: number | null;
  area?: string | null;
  address?: string | null;
};

export type BotEditResult =
  | {
      ok: true;
      orderId: string;
      status: string;
      changed: Array<"quantity" | "place">;
      total: number;
      oldTotal: number;
      quantity: number;
      currency: string;
      deliveryAgentId: string | null;
      deliveryState: string | null;
    }
  | { ok: false; error: string; status?: string };

const EDITABLE_STATUSES = ["pending", "no_answer", "customer_postponed", "confirmed"];

/**
 * 160: «تعديل الطلب» — the bot changes the place and the main product's
 * quantity itself. The order keeps its status (a confirmed order stays
 * confirmed and needs no new confirmation). A quantity is priced like
 * create_order: the quantity offer of that quantity if there is one, else the
 * unit price (the catalog price when the old unit price came from an offer).
 */
export async function editBotOrder(supabase: SupabaseClient, input: BotEditInput): Promise<BotEditResult> {
  const { data, error } = await supabase
    .from("orders")
    .select(
      "id, status, deleted_at, wa_conversation_id, product_id, quantity, unit_price, total_price, currency, upsell_items, delivery_area, delivery_address, delivery_agent_id, delivery_state, products(price, discount_price)",
    )
    .eq("id", input.orderId)
    .maybeSingle();
  if (error) return { ok: false, error: error.message };
  const o = data as unknown as {
    id: string;
    status: string;
    deleted_at: string | null;
    wa_conversation_id: string | null;
    product_id: string | null;
    quantity: number | string | null;
    unit_price: number | string | null;
    total_price: number | string | null;
    currency: string | null;
    upsell_items: unknown;
    delivery_area: string | null;
    delivery_address: string | null;
    delivery_agent_id: string | null;
    delivery_state: string | null;
    products: { price: number | string | null; discount_price: number | string | null } | null;
  } | null;
  // The order must belong to the chat that asks.
  if (!o || o.deleted_at || o.wa_conversation_id !== input.conversationId) return { ok: false, error: "order_not_found" };
  if (!EDITABLE_STATUSES.includes(o.status)) return { ok: false, error: "order_not_open", status: o.status };
  if (o.delivery_state === "delivered") return { ok: false, error: "order_not_open", status: "delivered" };

  const patch: Record<string, unknown> = {};
  const changed: Array<"quantity" | "place"> = [];
  const oldTotal = Number(o.total_price) || 0;
  const curQ = Math.max(1, Number(o.quantity) || 1);
  let newTotal = oldTotal;
  let q = curQ;

  if (input.quantity !== undefined && input.quantity !== null) {
    q = Math.trunc(Number(input.quantity));
    if (!Number.isFinite(q) || q < 1 || q > BOT_ORDER_MAX_QUANTITY) return { ok: false, error: "bad_quantity" };
    if (q !== curQ && o.product_id) {
      const lines = orderLines(o);
      const main = lines[0];
      const extrasTotal = lines.slice(1).reduce((s, l) => s + l.lineTotal, 0);
      const offers = await quantityTotals(supabase, [
        { productId: o.product_id, quantity: curQ },
        { productId: o.product_id, quantity: q },
      ]);
      const catalog = Number(o.products?.discount_price ?? o.products?.price);
      const hadOffer = offers.has(`${o.product_id}:${curQ}`);
      const unit = hadOffer && Number.isFinite(catalog) && catalog > 0 ? catalog : main.unitPrice;
      const mainTotal = Math.min(lineTotal(offers, o.product_id, q, unit), Math.round(unit * q * 100) / 100);
      if (!(mainTotal > 0)) return { ok: false, error: "no_price" };
      newTotal = Math.round((extrasTotal + mainTotal) * 100) / 100;
      patch.quantity = q;
      patch.unit_price = Math.round((mainTotal / q) * 100) / 100;
      patch.total_price = newTotal;
      changed.push("quantity");
    }
  }
  const area = (input.area ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  const address = (input.address ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (area && area !== (o.delivery_area ?? "")) {
    patch.delivery_area = area;
    if (!changed.includes("place")) changed.push("place");
  }
  if (address && address !== (o.delivery_address ?? "")) {
    patch.delivery_address = address;
    if (!changed.includes("place")) changed.push("place");
  }
  if (changed.length) {
    const { error: upErr } = await supabase.from("orders").update(patch).eq("id", o.id).eq("status", o.status);
    if (upErr) return { ok: false, error: upErr.message };
    await supabase
      .from("order_status_history")
      .insert({
        order_id: o.id,
        old_status: o.status,
        new_status: "customer edited",
        changed_by: null,
        detail: { via: "bot", changed, quantity: changed.includes("quantity") ? { from: curQ, to: q } : undefined, total: { from: oldTotal, to: newTotal } },
      })
      .then(({ error: hErr }) => {
        if (hErr) console.warn("[bot-orders] edit history not saved", { orderId: o.id, error: hErr.message });
      });
  }
  return {
    ok: true,
    orderId: o.id,
    status: o.status,
    changed,
    total: newTotal,
    oldTotal,
    quantity: q,
    currency: o.currency ?? "MRU",
    deliveryAgentId: o.delivery_agent_id,
    deliveryState: o.delivery_state,
  };
}
