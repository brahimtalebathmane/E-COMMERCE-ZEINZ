"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS, permissionForOrderStatus } from "@/lib/auth/permissions";
import { updateOrderStatusWithEffects } from "@/lib/orders/update-status";
import { createServiceClient } from "@/lib/supabase/service";
import { NAME_FALLBACK_AR, ORDER_NO_ANSWER_TEMPLATE } from "@/lib/whatsapp/templates";
import { sendWhatsApp } from "@/lib/whatsapp/wa-send-client";
import { parseExtraItems } from "@/lib/orders/order-lines";

export type BotOrderActionResult = { ok: true; notice?: string } | { ok: false; error: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function revalidate() {
  revalidatePath("/admin/whatsapp/orders");
  revalidatePath("/admin/orders");
}

/**
 * The phone call's result. Confirmed / cancelled go through the normal status
 * change (LeadSubmitted on confirmed — Purchase only after delivery —, inventory, history); the order must still be
 * pending, so a double click or a second admin cannot apply it twice.
 */
export async function setBotOrderStatusAction(
  orderId: string,
  status: "confirmed" | "cancelled",
): Promise<BotOrderActionResult> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    if (status !== "confirmed" && status !== "cancelled") return { ok: false, error: "حالة غير صالحة." };
    const permission = permissionForOrderStatus(status);
    if (!permission) return { ok: false, error: "حالة غير صالحة." };
    const session = await assertPermission(permission);
    const supabase = createServiceClient();
    const { data: order, error } = await supabase
      .from("orders")
      .select("id, status, wa_conversation_id")
      .eq("id", orderId)
      .is("deleted_at", null)
      .maybeSingle();
    if (error) return { ok: false, error: error.message };
    if (!order || !order.wa_conversation_id) return { ok: false, error: "الطلب غير موجود." };
    if (order.status !== "pending") return { ok: false, error: "تمت معالجة هذا الطلب مسبقاً." };

    const result = await updateOrderStatusWithEffects(supabase, orderId, status, {
      requestHeaders: await headers(),
      changedBy: session.access.userId,
    });
    if (!result.ok) return { ok: false, error: result.error };
    revalidate();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر تحديث الطلب." };
  }
}

/**
 * "لم يرد": a marker, the order stays pending. Optionally tells the customer on
 * WhatsApp (free text inside the 24h window, the approved template outside it).
 */
export async function markBotOrderNoAnswerAction(orderId: string, notifyCustomer: boolean): Promise<BotOrderActionResult> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    await assertPermission(PERMISSIONS.confirm_orders);
    const supabase = createServiceClient();
    const { data: order, error } = await supabase
      .from("orders")
      .select("id, status, customer_name, quantity, upsell_items, call_attempts, wa_conversation_id, products(name_ar), wa_conversations(wa_id, wa_user_id)")
      .eq("id", orderId)
      .is("deleted_at", null)
      .maybeSingle();
    if (error) return { ok: false, error: error.message };
    if (!order || !order.wa_conversation_id) return { ok: false, error: "الطلب غير موجود." };
    if (order.status !== "pending") return { ok: false, error: "تمت معالجة هذا الطلب مسبقاً." };

    const attempts = Number(order.call_attempts ?? 0) + 1;
    const { error: updErr } = await supabase
      .from("orders")
      .update({ call_outcome: "no_answer", call_attempts: attempts, last_call_attempt_at: new Date().toISOString() })
      .eq("id", orderId)
      .eq("status", "pending");
    if (updErr) return { ok: false, error: updErr.message };
    revalidate();

    if (!notifyCustomer) return { ok: true };
    const product = (order as { products?: { name_ar?: string | null } | null }).products;
    const conv = (order as { wa_conversations?: { wa_id?: string | null; wa_user_id?: string | null } | null }).wa_conversations;
    const name = (order.customer_name as string | null)?.trim() || NAME_FALLBACK_AR;
    // Every product of the order (140); a one-product order reads as before.
    const productName = [
      `${product?.name_ar?.trim() || "طلبك"} × ${order.quantity ?? 1}`,
      ...parseExtraItems(order.upsell_items).map((i) => `${String(i.name_ar ?? "").trim() || "منتج"} × ${Math.max(1, Number(i.quantity ?? 1) || 1)}`),
    ].join(" + ");
    try {
      const sent = await sendWhatsApp({
        purpose: "order_confirmation",
        to: { phone: conv?.wa_id ?? null, userId: conv?.wa_user_id ?? null },
        text: `مرحبا ${name}، حاولنا الاتصال بك لتأكيد طلبك (${productName}) ولم نتمكن من الوصول إليك. يرجى الرد على هذه الرسالة أو إخبارنا بالوقت المناسب للاتصال بك.`,
        template: { name: ORDER_NO_ANSWER_TEMPLATE.name, language: ORDER_NO_ANSWER_TEMPLATE.language, bodyParams: [name, productName] },
        ref: orderId,
      });
      if (!sent.ok) {
        const reason = sent.skipped ?? sent.errorMessage;
        return { ok: true, notice: `سُجّل «لم يرد» لكن رسالة واتساب لم تُرسل: ${reason}` };
      }
      return { ok: true, notice: sent.channel === "template" ? "سُجّل «لم يرد» وأُرسل القالب للعميل." : "سُجّل «لم يرد» وأُرسلت رسالة للعميل." };
    } catch (error) {
      return { ok: true, notice: `سُجّل «لم يرد» لكن رسالة واتساب لم تُرسل: ${error instanceof Error ? error.message : "خطأ"}` };
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر تسجيل المحاولة." };
  }
}
