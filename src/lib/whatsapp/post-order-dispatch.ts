import type { SupabaseClient } from "@supabase/supabase-js";
import { logOrderCommunicationEvent } from "@/lib/order-communication-log";
import { sanitizePhoneForMetaE164 } from "@/lib/meta-user-data";
import { ORDER_RECEIVED_TEMPLATE, orderReceivedParams } from "@/lib/whatsapp/templates";
import { sendWhatsApp, WaSendError } from "@/lib/whatsapp/wa-send-client";

/**
 * Post-order WhatsApp confirmation (storefront orders), sent through the
 * official API by the `wa-send` Edge Function since the Railway/Baileys
 * worker was retired (2026-11-27):
 * - inside the customer's 24h window: the product's own WhatsApp text
 *   ("مرحبا {name}" + products.whatsapp_message_template) when it has one;
 * - otherwise (the usual case: the customer has not written to us): the
 *   approved utility template `zeinz_order_received` (name, product × qty, total).
 * Local-operations market (Mauritania) only: the official number never
 * messages affiliate customers in other countries.
 */

/** Prepends a personalized Arabic greeting when the customer name is present. */
function buildPostOrderWhatsAppMessage(
  customerName: string | null | undefined,
  template: string,
): string {
  const name = (customerName ?? "").trim();
  if (!name) return template;
  return `مرحبا ${name}\n${template}`;
}

export type WhatsAppDispatchResult =
  | { handled: true; sent: true }
  | { handled: true; sent: false; skipReason: string; hint?: string }
  | { handled: false; sent: false; error: string; retryable: boolean };

/** Returns true if a successful post-order WhatsApp was already recorded. */
export async function hasWhatsAppPostOrderBeenSent(
  supabase: SupabaseClient,
  orderId: string,
): Promise<boolean> {
  const { data: row } = await supabase
    .from("orders")
    .select("whatsapp_post_order_sent_at")
    .eq("id", orderId)
    .maybeSingle();
  if (row?.whatsapp_post_order_sent_at) return true;

  const { data: logRow } = await supabase
    .from("order_communication_logs")
    .select("id")
    .eq("order_id", orderId)
    .eq("event", "whatsapp_sent")
    .limit(1)
    .maybeSingle();
  return Boolean(logRow);
}

/**
 * Claim server-side dedupe slot (one in-flight / one success per order).
 * Returns false if another request already claimed or completed send.
 */
async function claimWhatsAppDispatch(
  supabase: SupabaseClient,
  orderId: string,
): Promise<boolean> {
  const { error } = await supabase.from("order_whatsapp_dispatches").insert({
    order_id: orderId,
    status: "pending",
  });
  if (!error) return true;
  if (error.code === "23505") return false;
  throw new Error(error.message);
}

async function releaseWhatsAppClaim(supabase: SupabaseClient, orderId: string): Promise<void> {
  await supabase.from("order_whatsapp_dispatches").delete().eq("order_id", orderId);
}

async function markWhatsAppSent(supabase: SupabaseClient, orderId: string): Promise<void> {
  await supabase
    .from("order_whatsapp_dispatches")
    .update({ status: "sent", updated_at: new Date().toISOString() })
    .eq("order_id", orderId);
  await supabase
    .from("orders")
    .update({ whatsapp_post_order_sent_at: new Date().toISOString() })
    .eq("id", orderId);
}

export async function dispatchPostOrderWhatsApp(
  supabase: SupabaseClient,
  orderId: string,
): Promise<WhatsAppDispatchResult> {
  if (await hasWhatsAppPostOrderBeenSent(supabase, orderId)) {
    return { handled: true, sent: false, skipReason: "already_sent" };
  }

  const claimed = await claimWhatsAppDispatch(supabase, orderId);
  if (!claimed) {
    if (await hasWhatsAppPostOrderBeenSent(supabase, orderId)) {
      return { handled: true, sent: false, skipReason: "already_sent" };
    }
    return {
      handled: false,
      sent: false,
      error: "WhatsApp dispatch in progress",
      retryable: true,
    };
  }

  try {
    const { data: order, error: oErr } = await supabase
      .from("orders")
      .select("id, phone, product_id, customer_name, quantity, total_price, country_id")
      .eq("id", orderId)
      .maybeSingle();
    if (oErr) throw new Error(oErr.message);
    if (!order) {
      await releaseWhatsAppClaim(supabase, orderId);
      return { handled: true, sent: false, skipReason: "order_not_found" };
    }

    await logOrderCommunicationEvent(supabase, orderId, "whatsapp_triggered", null);

    const phone = (order.phone as string | null | undefined) ?? null;
    const productId = (order.product_id as string | null | undefined) ?? null;
    if (!phone || !productId) {
      const detail = !phone ? "missing_phone" : "missing_product_id";
      await logOrderCommunicationEvent(supabase, orderId, "whatsapp_skipped", detail);
      await releaseWhatsAppClaim(supabase, orderId);
      return { handled: true, sent: false, skipReason: detail };
    }

    const { data: country, error: cErr } = await supabase
      .from("countries")
      .select("has_local_operations")
      .eq("id", order.country_id as string)
      .maybeSingle();
    if (cErr) throw new Error(cErr.message);
    if (country?.has_local_operations !== true) {
      await logOrderCommunicationEvent(supabase, orderId, "whatsapp_skipped", "not_local_operations");
      await releaseWhatsAppClaim(supabase, orderId);
      return { handled: true, sent: false, skipReason: "not_local_operations" };
    }

    const { data: product, error: pErr } = await supabase
      .from("products")
      .select("id, name_ar, whatsapp_message_template")
      .eq("id", productId)
      .maybeSingle();
    if (pErr) throw new Error(pErr.message);
    if (!product) {
      await logOrderCommunicationEvent(supabase, orderId, "whatsapp_skipped", "product_not_found");
      await releaseWhatsAppClaim(supabase, orderId);
      return { handled: true, sent: false, skipReason: "product_not_found" };
    }

    const customerName = order.customer_name as string | null | undefined;
    const productText = ((product.whatsapp_message_template as string | null) ?? "").trim();
    // Free text only reaches the customer inside the 24h window; wa-send decides.
    const text = productText ? buildPostOrderWhatsAppMessage(customerName, productText) : null;
    const template = {
      ...ORDER_RECEIVED_TEMPLATE,
      bodyParams: orderReceivedParams({
        customerName,
        productName: product.name_ar as string | null,
        quantity: order.quantity as number | null,
        totalPrice: order.total_price,
      }),
    };
    const to = sanitizePhoneForMetaE164(phone);
    if (!to) {
      await logOrderCommunicationEvent(supabase, orderId, "whatsapp_skipped", "invalid_phone");
      await releaseWhatsAppClaim(supabase, orderId);
      return { handled: true, sent: false, skipReason: "invalid_phone" };
    }

    let result: Awaited<ReturnType<typeof sendWhatsApp>>;
    try {
      result = await sendWhatsApp({ purpose: "order_confirmation", to: { phone: to }, text, template, ref: orderId });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const retryable = e instanceof WaSendError ? e.retryable : true;
      await logOrderCommunicationEvent(supabase, orderId, "whatsapp_failed", `wa-send: ${msg}`);
      await releaseWhatsAppClaim(supabase, orderId);
      return { handled: false, sent: false, error: msg, retryable };
    }

    if (result.ok) {
      await logOrderCommunicationEvent(supabase, orderId, "whatsapp_sent", `channel=${result.channel}`);
      await markWhatsAppSent(supabase, orderId);
      return { handled: true, sent: true };
    }
    if (result.skipped) {
      await logOrderCommunicationEvent(supabase, orderId, "whatsapp_skipped", result.skipped);
      await releaseWhatsAppClaim(supabase, orderId);
      return { handled: true, sent: false, skipReason: result.skipped };
    }
    const errText = `${result.errorCode ?? "error"}: ${result.errorMessage}`;
    await logOrderCommunicationEvent(supabase, orderId, "whatsapp_failed", `${result.channel} ${errText}`);
    await releaseWhatsAppClaim(supabase, orderId);
    return { handled: false, sent: false, error: errText, retryable: result.retryable };
  } catch (e) {
    await releaseWhatsAppClaim(supabase, orderId);
    throw e;
  }
}
