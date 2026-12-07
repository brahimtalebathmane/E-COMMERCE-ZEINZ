import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isCtwaClickAttributable } from "@/lib/meta/ctwa-window";
import { sendLeadSubmittedSafely } from "@/lib/meta/lead-submitted";
import { notifyAdminsOfNewOrder } from "@/lib/onesignal/post-order-notify";
import { createOrderPhoneSchema } from "@/lib/validation/phone";
import { resolveWhatsAppSaleMetaSignals } from "@/lib/whatsapp/sale-meta-signals";
import { interiorPlaces, interiorWilaya, mayAutoSend, readSettings } from "@/lib/automation/logic";
import { lineTotal, quantityTotals } from "@/lib/orders/quantity-prices";

/**
 * Orders created by the WhatsApp bot. They are WhatsApp sales like the ones
 * staff record (source manual, channel whatsapp, status pending) plus the
 * conversation, delivery area and address. Delivery is free: total = unit
 * price × quantity. Purchase is sent later, when a person confirms the order
 * by phone; LeadSubmitted (once per click) is sent here if the area step did
 * not already send it.
 */

export const BOT_ORDER_MAX_QUANTITY = 20;
/**
 * One order per conversation and product within 48 h (v6 rules: a second area
 * message after the confirmation is not a new order; a retried call is not
 * either). The existing order is returned with duplicate: true.
 */
export const BOT_ORDER_DEDUP_MS = 48 * 60 * 60 * 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BotOrderInput = {
  conversationId: string;
  productId: string;
  quantity: number;
  customerName: string;
  area: string;
  address: string;
  phone: string;
};

export type BotOrderResult =
  | {
      ok: true;
      orderId: string;
      unitPrice: number;
      total: number;
      currency: string;
      duplicate?: boolean;
      stationFee?: number;
      interior?: boolean;
      wilaya?: string | null;
      /** 111: the product's transport-company fee, included in total (interior orders only). */
      transportFee?: number;
    }
  | { ok: false; error: string };

function clean(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.replace(/\s+/g, " ").trim();
  return t ? t.slice(0, max) : null;
}

/** Validates the raw JSON the Edge Function sent. */
export function parseBotOrderInput(raw: Record<string, unknown>): BotOrderInput | string {
  const conversationId = typeof raw.conversationId === "string" ? raw.conversationId : "";
  const productId = typeof raw.productId === "string" ? raw.productId : "";
  if (!UUID.test(conversationId) || !UUID.test(productId)) return "conversationId and productId must be ids";
  const quantity = Number(raw.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > BOT_ORDER_MAX_QUANTITY) return "invalid quantity";
  const customerName = clean(raw.customerName, 100);
  const area = clean(raw.area, 200);
  const address = clean(raw.address, 300);
  if (!customerName || customerName.length < 2) return "customer name required";
  if (!area) return "area required";
  if (!address) return "address required";
  const phone = createOrderPhoneSchema.safeParse(typeof raw.phone === "string" ? raw.phone : "");
  if (!phone.success) return "invalid phone";
  return { conversationId, productId, quantity, customerName, area, address, phone: phone.data };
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

export async function createBotOrder(
  supabase: SupabaseClient,
  input: BotOrderInput,
  now: Date = new Date(),
): Promise<BotOrderResult> {
  // The three reads are independent: one round trip of latency instead of three (the customer is waiting).
  const [convRes, productRes, recentRes] = await Promise.all([
    supabase.from("wa_conversations").select("id, wa_id, ctwa_clid, ad_referral_at, ad_source").eq("id", input.conversationId).maybeSingle(),
    supabase
      .from("products")
      .select(
        "id, name_ar, price, discount_price, cost_price, currency, country_id, fulfillment_type, bot_enabled, deleted_at, affiliate_commission_type, affiliate_fixed_commission, affiliate_sell_price, countries(has_local_operations, name_ar)",
      )
      .eq("id", input.productId)
      .maybeSingle(),
    // Already ordered in this conversation (a retried call, or the customer sending their area again): no second order.
    supabase
      .from("orders")
      .select("id, unit_price, total_price, currency")
      .eq("wa_conversation_id", input.conversationId)
      .eq("product_id", input.productId)
      .neq("status", "cancelled")
      .gte("created_at", new Date(now.getTime() - BOT_ORDER_DEDUP_MS).toISOString())
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);
  const { data: conv, error: convErr } = convRes;
  if (convErr) return { ok: false, error: convErr.message };
  if (!conv) return { ok: false, error: "conversation not found" };
  const { data: productData, error: productErr } = productRes;
  if (productErr) return { ok: false, error: productErr.message };
  const product = productData as unknown as ProductRow | null;
  if (
    !product ||
    product.deleted_at ||
    !product.bot_enabled ||
    product.fulfillment_type !== "owned" ||
    !product.countries?.has_local_operations
  ) {
    return { ok: false, error: "product not available" };
  }

  const catalogPrice = Number(product.discount_price ?? product.price);
  if (!Number.isFinite(catalogPrice) || catalogPrice <= 0) return { ok: false, error: "product has no price" };
  // Automation C / D (switches in automation_settings; both off = exactly as before).
  const extras = await automationOrderExtras(supabase, input, catalogPrice);
  const stationFee = extras.stationFee;
  // Delivery is free to every wilaya; the interior station fee is OUR cost. The product's interior transport-company
  // fee (products.interior_transport_fee) is added to interior orders by trg_orders_interior_transport_fee (111).
  // A quantity offer (product_quantity_prices) is the total, unless a price agreed in the
  // negotiation leaves the customer less to pay (they were told that price).
  const offers = await quantityTotals(supabase, [{ productId: input.productId, quantity: input.quantity }]);
  const byUnit = Math.round(extras.unitPrice * input.quantity * 100) / 100;
  const total = Math.min(lineTotal(offers, input.productId, input.quantity, extras.unitPrice), byUnit);
  const unitPrice = Math.round((total / input.quantity) * 100) / 100;
  // Interior (an interior wilaya, or the «الولاية - المقاطعة - شركة النقل: X» address): the customer
  // pays through the apps once the parcel is at the station, whatever the station fee (0 now).
  const interior = !!extras.wilaya || input.address.includes("شركة النقل:");

  const recent = recentRes.data;
  if (recent) {
    return {
      ok: true,
      orderId: String(recent.id),
      unitPrice: Number(recent.unit_price ?? unitPrice),
      total: Number(recent.total_price),
      currency: String(recent.currency),
      duplicate: true,
    };
  }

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

  const { data: inserted, error: insertErr } = await supabase
    .from("orders")
    .insert({
      product_id: product.id,
      country_id: product.country_id,
      currency: product.currency,
      customer_name: input.customerName,
      phone: input.phone,
      total_price: total,
      quantity: input.quantity,
      status: "pending",
      source: "manual",
      manual_sale_channel: "whatsapp",
      ordered_at: now.toISOString(),
      unit_price: unitPrice,
      unit_cost_price: product.cost_price,
      affiliate_commission_type_at_order: product.affiliate_commission_type,
      affiliate_fixed_commission_at_order: product.affiliate_fixed_commission,
      affiliate_sell_price_at_order: product.affiliate_sell_price,
      wa_conversation_id: input.conversationId,
      delivery_area: input.area,
      delivery_address: input.address,
      ...(interior ? { is_interior: true, payment_state: "awaiting_payment" } : {}),
      ...(stationFee > 0 ? { station_fee: stationFee, delivery_cost: stationFee } : {}),
      ...signals,
    })
    // total_price is read back: trg_orders_interior_transport_fee adds the product's interior transport fee.
    .select("id, total_price, interior_transport_fee")
    .single();
  if (insertErr || !inserted) return { ok: false, error: insertErr?.message ?? "insert failed" };
  const orderId = String(inserted.id);
  const savedTotal = Number(inserted.total_price);
  const finalTotal = Number.isFinite(savedTotal) && savedTotal > 0 ? savedTotal : total;
  const transportFee = Number(inserted.interior_transport_fee ?? 0) || 0;

  // Never throws: a Meta or push problem must not undo the order. Both at once (the customer is waiting).
  await Promise.all([
    sendLeadSubmittedSafely(supabase, orderId),
    notifyAdminsOfNewOrder({
      orderId,
      productName: `${product.name_ar} (بوت واتساب)`,
      countryNameAr: product.countries?.name_ar ?? null,
    }).catch((error) =>
      console.warn("[wa-bot] new-order push failed", { orderId, error: error instanceof Error ? error.message : String(error) }),
    ),
  ]);

  return {
    ok: true,
    orderId,
    unitPrice,
    total: finalTotal,
    currency: product.currency,
    ...(stationFee > 0 ? { stationFee } : {}),
    ...(transportFee > 0 ? { transportFee } : {}),
    ...(interior ? { interior: true, wilaya: extras.wilaya } : {}),
  };
}

type OrderExtras = { unitPrice: number; stationFee: number; wilaya: string | null };

/**
 * Automation D: an interior order (the area names an interior wilaya or town
 * of the shop rule «أسماء المقاطعات والولايات») records the station fee as a
 * cost of ours (station_fee, and delivery_cost until the agent's fee is added);
 * the customer never pays it (brief 2026-12-03, section 2). Automation C: a price the bot agreed with check_price_offer
 * (never below products.bot_last_price) replaces the catalog price.
 * Any read failure = the catalog price and no fee (the order is never blocked).
 */
async function automationOrderExtras(supabase: SupabaseClient, input: BotOrderInput, catalogPrice: number): Promise<OrderExtras> {
  const plain: OrderExtras = { unitPrice: catalogPrice, stationFee: 0, wilaya: null };
  try {
    const { data } = await supabase.rpc("automation_settings_get");
    const s = readSettings(data);
    if (!s.interior_fee_enabled && !s.bot_negotiation_enabled) return plain;
    const out = { ...plain };
    const { data: conv } = await supabase.from("wa_conversations").select("wa_id").eq("id", input.conversationId).maybeSingle();
    const allowed = mayAutoSend(s, (conv?.wa_id as string | null) ?? null);
    if (!allowed) return plain;
    // The interior wilaya (if any): the station fee (D) and no discount for the interior (C, brief 2026-12-03 §3).
    const { data: rules } = await supabase
      .from("bot_rules")
      .select("title, content")
      .is("deleted_at", null)
      .eq("is_active", true)
      .ilike("title", "%المقاطعات والولايات%");
    const wilaya = interiorWilaya(input.area, interiorPlaces((rules ?? []) as Array<{ title: string; content: string }>));
    out.wilaya = wilaya;
    if (wilaya && s.interior_fee_enabled && s.interior_station_fee > 0) out.stationFee = s.interior_station_fee;
    if (s.bot_negotiation_enabled && !wilaya) {
      const { data: deal } = await supabase.rpc("wa_negotiation_agreed_price", {
        p_conversation: input.conversationId,
        p_product: input.productId,
      });
      const agreed = Number(deal);
      if (Number.isFinite(agreed) && agreed > 0 && agreed < catalogPrice) out.unitPrice = agreed;
    }
    return out;
  } catch (error) {
    console.warn("[wa-bot] automation extras skipped", { error: error instanceof Error ? error.message : String(error) });
    return plain;
  }
}
