"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { assertAdminUser, assertPermission, AuthError } from "@/lib/auth/admin";
import { canChangeOrderStatus, PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { updateOrderStatusWithEffects } from "@/lib/orders/update-status";
import { isStaffCancelReason } from "@/lib/orders/cancel-reasons";
import { NAME_FALLBACK_AR, ORDER_NO_ANSWER_TEMPLATE } from "@/lib/whatsapp/templates";
import { sendWhatsApp } from "@/lib/whatsapp/wa-send-client";
import { parseExtraItems } from "@/lib/orders/order-lines";
import { OPEN_UNCONFIRMED_STATUSES } from "@/lib/order-state-machine";
import type { OrderStatus } from "@/types";

/**
 * 160: the four results of a call (call list, order modal): «أكّد»,
 * «مؤجل» (the date, in postponed/actions.ts), «لا يرد», «رفض» (with its reason).
 * «لا يرد» counts the attempt (call_attempts, last_call_attempt_at, who), sends
 * the customer ONE «حاولنا الاتصال بكم» message per order, and starts the 48 h
 * automatic cancellation at the first mark (later attempts never move it).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CallActionResult = { ok: true; notice?: string } | { ok: false; error: string };

function fail(error: unknown, fallback: string): { ok: false; error: string } {
  if (error instanceof AuthError) return { ok: false, error: "ليست لديك صلاحية لهذا الإجراء." };
  return { ok: false, error: error instanceof Error ? error.message : fallback };
}

function revalidate() {
  revalidatePath("/admin/whatsapp/orders");
  revalidatePath("/admin/orders");
  revalidatePath("/admin/postponed");
}

const FR_TEXT = (productName: string) =>
  `Bonjour, nous avons essayé de vous appeler au sujet de votre commande (${productName}) sans pouvoir vous joindre. Répondez à ce message ou dites-nous quand vous appeler 🙏`;

/** «لا يرد»: one click. */
export async function markNoAnswerAction(orderId: string, notifyCustomer = true): Promise<CallActionResult> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    const session = await assertPermission(PERMISSIONS.confirm_orders);
    const supabase = createServiceClient();
    const { data, error } = await supabase.rpc("order_mark_no_answer", { p_order: orderId, p_user: session.access.userId, p_source: "staff" });
    if (error) {
      console.error("[call-actions] order_mark_no_answer", { orderId, error: error.message });
      return { ok: false, error: "تعذّر تسجيل «لا يرد». حاول مرة أخرى." };
    }
    const r = (data ?? {}) as Record<string, unknown>;
    if (r.ok !== true) return { ok: false, error: r.error === "not_open" ? "تمت معالجة هذا الطلب مسبقاً." : "تعذّر تسجيل «لا يرد»." };
    revalidate();
    const attempts = Number(r.attempts ?? 1);
    const head = `سُجّل «لا يرد» (المحاولة ${attempts}). يُلغى الطلب تلقائياً بعد 48 ساعة من أول «لا يرد» إن لم يراسلنا.`;
    if (!notifyCustomer || r.notice_due !== true) return { ok: true, notice: head };

    // The one message per order: claimed first, so two clicks never send it twice.
    const { data: claimed } = await supabase.rpc("order_no_answer_notice_claim", { p_order: orderId });
    if (claimed !== true) return { ok: true, notice: head };
    const { data: order } = await supabase
      .from("orders")
      .select("id, customer_name, quantity, upsell_items, customer_language, products(name_ar), wa_conversations!orders_wa_conversation_id_fkey(wa_id, wa_user_id, language, opted_out)")
      .eq("id", orderId)
      .maybeSingle();
    const product = (order as { products?: { name_ar?: string | null } | null } | null)?.products;
    const conv = (order as { wa_conversations?: { wa_id?: string | null; wa_user_id?: string | null; language?: string | null; opted_out?: boolean } | null } | null)
      ?.wa_conversations;
    if (!order || !conv || conv.opted_out) return { ok: true, notice: `${head} لا توجد محادثة واتساب لإرسال رسالة للزبون.` };
    const name = (order.customer_name as string | null)?.trim() || NAME_FALLBACK_AR;
    const productName = [
      `${product?.name_ar?.trim() || "طلبك"} × ${order.quantity ?? 1}`,
      ...parseExtraItems(order.upsell_items).map((i) => `${String(i.name_ar ?? "").trim() || "منتج"} × ${Math.max(1, Number(i.quantity ?? 1) || 1)}`),
    ].join(" + ");
    const french = (conv.language ?? order.customer_language) === "fr";
    try {
      const sent = await sendWhatsApp({
        purpose: "order_confirmation",
        to: { phone: conv.wa_id ?? null, userId: conv.wa_user_id ?? null },
        text: french
          ? FR_TEXT(productName)
          : `مرحبا ${name}، حاولنا الاتصال بكم بخصوص طلبكم (${productName}) ولم نتمكن من الوصول إليكم. يرجى الرد على هذه الرسالة أو إخبارنا بالوقت المناسب للاتصال بكم.`,
        template: { name: ORDER_NO_ANSWER_TEMPLATE.name, language: ORDER_NO_ANSWER_TEMPLATE.language, bodyParams: [name, productName] },
        ref: orderId,
      });
      if (!sent.ok) return { ok: true, notice: `${head} رسالة واتساب لم تُرسل: ${sent.skipped ?? sent.errorMessage}` };
      return { ok: true, notice: `${head} أُرسلت للزبون رسالة «حاولنا الاتصال بكم».` };
    } catch (e) {
      return { ok: true, notice: `${head} رسالة واتساب لم تُرسل: ${e instanceof Error ? e.message : "خطأ"}` };
    }
  } catch (error) {
    return fail(error, "تعذّر تسجيل المحاولة.");
  }
}

/** «أكّد»: the usual confirmation path (pending, «لا يرد» or «مؤجل» before confirmation). */
export async function confirmOpenOrderAction(orderId: string): Promise<CallActionResult> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    const session = await assertPermission(PERMISSIONS.confirm_orders);
    const supabase = createServiceClient();
    const { data: order, error } = await supabase.from("orders").select("id, status").eq("id", orderId).is("deleted_at", null).maybeSingle();
    if (error) return { ok: false, error: error.message };
    if (!order) return { ok: false, error: "الطلب غير موجود." };
    if (!OPEN_UNCONFIRMED_STATUSES.includes(order.status as OrderStatus)) return { ok: false, error: "تمت معالجة هذا الطلب مسبقاً." };
    const r = await updateOrderStatusWithEffects(supabase, orderId, "confirmed", { requestHeaders: await headers(), changedBy: session.access.userId });
    if (!r.ok) return { ok: false, error: r.error };
    revalidate();
    return { ok: true };
  } catch (error) {
    return fail(error, "تعذّر التأكيد.");
  }
}

/** «رفض» / «إلغاء» by a staff member: the reason is required (checked again by updateOrderStatusWithEffects). */
export async function cancelOrderWithReasonAction(orderId: string, reason: string, note?: string | null): Promise<CallActionResult> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    if (!isStaffCancelReason(reason)) return { ok: false, error: "اختر سبب الإلغاء." };
    const session = await assertAdminUser();
    if (!canChangeOrderStatus(session.access, "cancelled")) throw new AuthError(403, "Forbidden");
    const supabase = createServiceClient();
    const r = await updateOrderStatusWithEffects(supabase, orderId, "cancelled", {
      requestHeaders: await headers(),
      changedBy: session.access.userId,
      cancelReason: reason,
      cancelNote: note ?? null,
      cancelSource: "staff",
    });
    if (!r.ok) return { ok: false, error: r.code === "invalid_transition" ? "لا يمكن إلغاء هذا الطلب من حالته الحالية." : r.error };
    revalidate();
    return { ok: true };
  } catch (error) {
    return fail(error, "تعذّر الإلغاء.");
  }
}
