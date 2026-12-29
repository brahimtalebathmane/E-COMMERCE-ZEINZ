"use server";

import { revalidatePath } from "next/cache";
import { assertAdminUser, assertOwnerUser, assertPermission, AuthError } from "@/lib/auth/admin";
import { canChangeOrderStatus, PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { pickerToIso } from "@/lib/orders/delivery-queues";
import { updateOrderStatusWithEffects } from "@/lib/orders/update-status";
import { callWaBot } from "@/lib/whatsapp/wa-bot-client";
import {
  POSTPONE_DUE_KINDS,
  POSTPONE_REASONS,
  type PostponeDueKind,
  type PostponeReason,
  type OrderPostponementInfo,
} from "@/lib/orders/postponed";

/**
 * 153b: orders the customer postponed before confirmation («مؤجل من الزبون»).
 * Every write goes through the database functions of 153b (one reminder only,
 * claimed once); the confirmation goes through the usual status path
 * (updateOrderStatusWithEffects: LeadSubmitted on confirm, as for any order).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PostponeResult<T = null> = { ok: true; data: T } | { ok: false; error: string };

function fail(error: unknown, fallback: string): { ok: false; error: string } {
  if (error instanceof AuthError) return { ok: false, error: "ليست لديك صلاحية لهذا الإجراء." };
  return { ok: false, error: error instanceof Error ? error.message : fallback };
}

const ERRORS: Record<string, string> = {
  bad_reason: "اختر السبب.",
  bad_time: "اختر الموعد.",
  past: "الموعد يجب أن يكون في المستقبل.",
  too_far: "أبعد موعد ممكن بعد 60 يوماً.",
  order_not_found: "الطلب غير موجود.",
  not_open: "يمكن تأجيل الطلب قيد الانتظار فقط (الطلب المؤكد يؤجله المندوب).",
  not_found: "التأجيل غير موجود.",
  not_postponed: "الطلب لم يعد مؤجلًا.",
  not_scheduled: "التذكير أُرسل أو أُوقف من قبل.",
  not_closed: "الطلب ليس مغلقًا.",
  already_sent: "أُرسل تذكير هذا التأجيل من قبل (تذكير واحد فقط).",
};

const errorText = (code: unknown, fallback: string) => ERRORS[String(code ?? "")] ?? fallback;

async function assertMayChange() {
  const session = await assertAdminUser();
  if (!canChangeOrderStatus(session.access, "customer_postponed")) throw new AuthError(403, "Forbidden");
  return session;
}

function revalidate() {
  revalidatePath("/admin/postponed");
  revalidatePath("/admin/orders");
}

/** The order modal: the active postponement (or the last one) of this order. */
export async function loadOrderPostponementAction(orderId: string): Promise<PostponeResult<OrderPostponementInfo | null>> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    await assertPermission(PERMISSIONS.view_orders);
    const { data, error } = await createServiceClient()
      .from("order_postponements")
      .select(
        "id, reason, reason_note, due_kind, due_at, remind_at, reminder_status, reminder_channel, reminder_sent_at, reminder_error, reminder_cancel_reason, response, later_asked_at, close_at, ended_at, source, created_at",
      )
      .eq("order_id", orderId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) return { ok: false, error: error.message };
    return { ok: true, data: (data as OrderPostponementInfo | null) ?? null };
  } catch (error) {
    return fail(error, "تعذّر التحميل.");
  }
}

/** «تأجيل» on a pending order: the reason and the time; one reminder goes later. */
export async function postponeCustomerOrderAction(input: {
  orderId: string;
  reason: string;
  dueKind: string;
  picker?: string | null;
  note?: string | null;
}): Promise<PostponeResult<{ remindAt: string | null }>> {
  try {
    if (!UUID.test(input.orderId)) return { ok: false, error: "طلب غير صالح." };
    if (!POSTPONE_REASONS.some((r) => r.key === (input.reason as PostponeReason))) return { ok: false, error: ERRORS.bad_reason };
    if (!POSTPONE_DUE_KINDS.some((k) => k.key === (input.dueKind as PostponeDueKind))) return { ok: false, error: ERRORS.bad_time };
    let dueAt: string | null = null;
    if (input.dueKind === "exact") {
      dueAt = pickerToIso(input.picker ?? "");
      if (!dueAt) return { ok: false, error: "اختر التاريخ والوقت." };
    }
    const session = await assertMayChange();
    const { data, error } = await createServiceClient().rpc("order_customer_postpone", {
      p_order: input.orderId,
      p_reason: input.reason,
      p_due_kind: input.dueKind,
      p_due_at: dueAt,
      p_note: (input.note ?? "").trim().slice(0, 300) || null,
      p_source: "staff",
      p_user: session.access.userId,
    });
    if (error) return { ok: false, error: error.message };
    const r = (data ?? {}) as Record<string, unknown>;
    if (r.ok !== true) return { ok: false, error: errorText(r.error, "تعذّر التأجيل.") };
    revalidate();
    return { ok: true, data: { remindAt: (r.remind_at as string | null) ?? null } };
  } catch (error) {
    return fail(error, "تعذّر التأجيل.");
  }
}

/** «تغيير الموعد» / «إيقاف التذكير» / «إغلاق». */
export async function postponementStaffAction(
  postponementId: string,
  action: "reschedule" | "stop" | "close",
  picker?: string | null,
): Promise<PostponeResult<{ reminderSent: boolean }>> {
  try {
    if (!UUID.test(postponementId)) return { ok: false, error: "تأجيل غير صالح." };
    if (!["reschedule", "stop", "close"].includes(action)) return { ok: false, error: "إجراء غير معروف." };
    let at: string | null = null;
    if (action === "reschedule") {
      at = pickerToIso(picker ?? "");
      if (!at) return { ok: false, error: "اختر التاريخ والوقت." };
    }
    const session = await assertMayChange();
    const { data, error } = await createServiceClient().rpc("order_postpone_staff", {
      p_postponement: postponementId,
      p_action: action,
      p_at: at,
      p_user: session.access.userId,
    });
    if (error) return { ok: false, error: error.message };
    const r = (data ?? {}) as Record<string, unknown>;
    if (r.ok !== true) return { ok: false, error: errorText(r.error, "تعذّر الحفظ.") };
    revalidate();
    return { ok: true, data: { reminderSent: r.reminder_sent === true } };
  } catch (error) {
    return fail(error, "تعذّر الحفظ.");
  }
}

/** «إرسال التذكير الآن»: this manual send is the one reminder. */
export async function sendPostponeReminderNowAction(postponementId: string): Promise<PostponeResult<{ status: string | null }>> {
  try {
    if (!UUID.test(postponementId)) return { ok: false, error: "تأجيل غير صالح." };
    const session = await assertMayChange();
    const r = await callWaBot<Record<string, unknown>>(
      { action: "postpone_send", postponement_id: postponementId, user_id: session.access.userId },
      45_000,
    );
    revalidate();
    if (r.ok === true) return { ok: true, data: { status: "sent" } };
    if (r.status === "waiting_template") {
      return { ok: true, data: { status: "waiting_template" } };
    }
    return { ok: false, error: typeof r.error === "string" && r.error ? r.error : "تعذّر إرسال التذكير." };
  } catch (error) {
    return fail(error, "تعذّر إرسال التذكير.");
  }
}

/** «تأكيد»: the usual confirmation path (stock, agents, LeadSubmitted as for any confirmed order). */
export async function confirmPostponedOrderAction(orderId: string): Promise<PostponeResult> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    const session = await assertAdminUser();
    if (!canChangeOrderStatus(session.access, "confirmed")) throw new AuthError(403, "Forbidden");
    const supabase = createServiceClient();
    const r = await updateOrderStatusWithEffects(supabase, orderId, "confirmed", { changedBy: session.access.userId });
    if (!r.ok) return { ok: false, error: r.code === "invalid_transition" ? "الطلب لم يعد مؤجلًا." : r.error };
    revalidate();
    return { ok: true, data: null };
  } catch (error) {
    return fail(error, "تعذّر التأكيد.");
  }
}

/** «إعادة الفتح»: the same order back to the normal confirmation flow. */
export async function reopenOrderAction(orderId: string): Promise<PostponeResult> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    const session = await assertMayChange();
    const { data, error } = await createServiceClient().rpc("order_reopen_incomplete", {
      p_order: orderId,
      p_source: "staff",
      p_user: session.access.userId,
    });
    if (error) return { ok: false, error: error.message };
    const r = (data ?? {}) as Record<string, unknown>;
    if (r.ok !== true) return { ok: false, error: errorText(r.error, "تعذّرت إعادة الفتح.") };
    revalidate();
    return { ok: true, data: null };
  } catch (error) {
    return fail(error, "تعذّرت إعادة الفتح.");
  }
}

/** The owner's settings: hours before the automatic reminder, days before closing. */
export async function savePostponeSettingsAction(input: { autoHours: number; closeDays: number }): Promise<PostponeResult> {
  try {
    const session = await assertOwnerUser();
    const hours = Number(input.autoHours);
    const days = Number(input.closeDays);
    if (!Number.isInteger(hours) || hours < 1 || hours > 72) return { ok: false, error: "مدة التذكير التلقائي: رقم صحيح من 1 إلى 72 ساعة." };
    if (!Number.isInteger(days) || days < 1 || days > 30) return { ok: false, error: "مدة الإغلاق: رقم صحيح من 1 إلى 30 يومًا." };
    const { error } = await createServiceClient()
      .from("automation_settings")
      .update({ postpone_auto_hours: hours, postpone_close_days: days, updated_by: session.access.userId, updated_at: new Date().toISOString() })
      .eq("id", true);
    if (error) return { ok: false, error: error.message };
    revalidatePath("/admin/postponed");
    return { ok: true, data: null };
  } catch (error) {
    return fail(error, "تعذّر الحفظ.");
  }
}
