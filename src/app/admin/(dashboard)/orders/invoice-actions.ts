"use server";

import { revalidatePath } from "next/cache";
import { assertAdminUser, assertPermission, AuthError } from "@/lib/auth/admin";
import { canEditOrderDetails, PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { callWaBot } from "@/lib/whatsapp/wa-bot-client";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OrderInvoiceInfo = {
  status: string | null;
  error: string | null;
  number: string | null;
  url: string | null;
  dueAt: string | null;
  sentAt: string | null;
  feedback: "satisfied" | "problem" | null;
  feedbackAt: string | null;
  /** The manual button works (delivered after the feature was switched on). */
  canSend: boolean;
  /** Why it does not, in Arabic. */
  blockedReason: string | null;
  log: Array<{ at: string; label: string; error: string | null; by: string | null }>;
};

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

function fail(error: unknown, fallback: string): { ok: false; error: string } {
  return { ok: false, error: error instanceof Error ? error.message : fallback };
}

/** 118: the invoice / feedback state of one order. null = the feature does not apply to it (affiliate, other market, not delivered). */
export async function loadOrderInvoiceAction(orderId: string): Promise<Result<OrderInvoiceInfo | null>> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    await assertPermission(PERMISSIONS.view_orders);
    const supabase = createServiceClient();
    const [order, settings, log] = await Promise.all([
      supabase.from("orders").select("*, products ( fulfillment_type )").eq("id", orderId).maybeSingle(),
      supabase.from("automation_settings").select("invoice_enabled_at").eq("id", true).maybeSingle(),
      supabase
        .from("order_status_history")
        .select("new_status, detail, created_at, changed_by")
        .eq("order_id", orderId)
        .or("new_status.like.invoice%,new_status.like.feedback%")
        .order("created_at", { ascending: false })
        .limit(20),
    ]);
    if (order.error || !order.data) return { ok: false, error: order.error?.message ?? "الطلب غير موجود." };
    const o = order.data as Record<string, unknown>;
    const s = (k: string) => (typeof o[k] === "string" && o[k] ? (o[k] as string) : null);
    const touched = !!s("invoice_send_status");
    if (o.status !== "shipped" && !touched) return { ok: true, data: null };

    const { data: country } = await supabase.from("countries").select("has_local_operations").eq("id", o.country_id as string).maybeSingle();
    const local = (country as { has_local_operations?: boolean } | null)?.has_local_operations === true;
    const affiliate = (o.products as { fulfillment_type?: string } | null)?.fulfillment_type === "affiliate";
    if (!local || affiliate) return { ok: true, data: null };

    // The number is on the first order of a group sale; the others point to it.
    let number = s("invoice_number");
    const lead = s("invoice_lead_order_id");
    if (!number && lead && lead !== orderId) {
      const { data } = await supabase.from("orders").select("invoice_number").eq("id", lead).maybeSingle();
      number = (data as { invoice_number?: string | null } | null)?.invoice_number ?? null;
    }

    const rows = (log.data ?? []) as Array<{ new_status: string; detail: Record<string, unknown> | null; created_at: string; changed_by: string | null }>;
    const staff = [...new Set(rows.map((r) => r.changed_by).filter((x): x is string => !!x))];
    const names = new Map<string, string>();
    if (staff.length) {
      const { data } = await supabase.from("profiles").select("id, display_name").in("id", staff);
      for (const p of (data ?? []) as Array<{ id: string; display_name: string | null }>) if (p.display_name) names.set(p.id, p.display_name);
    }

    const enabledAt = (settings.data as { invoice_enabled_at?: string | null } | null)?.invoice_enabled_at ?? null;
    const shippedAt = s("shipped_at");
    const blockedReason =
      o.status !== "shipped"
        ? "الطلب لم يعد «تم التسليم»."
        : !enabledAt
          ? "ميزة الفاتورة غير مفعّلة بعد (إعدادات الأتمتة)."
          : !shippedAt || Date.parse(shippedAt) < Date.parse(enabledAt)
            ? "سُلّم هذا الطلب قبل تشغيل الميزة، فلا تُرسل له فاتورة."
            : null;

    return {
      ok: true,
      data: {
        status: s("invoice_send_status"),
        error: s("invoice_send_error"),
        number,
        url: s("invoice_url"),
        dueAt: s("invoice_due_at"),
        sentAt: s("invoice_sent_at"),
        feedback: (s("feedback_status") as OrderInvoiceInfo["feedback"]) ?? null,
        feedbackAt: s("feedback_at"),
        canSend: !blockedReason,
        blockedReason,
        log: rows.map((r) => ({
          at: r.created_at,
          label: r.new_status,
          error: typeof r.detail?.error === "string" ? r.detail.error : null,
          by: r.changed_by ? (names.get(r.changed_by) ?? "موظف") : null,
        })),
      },
    };
  } catch (error) {
    return fail(error, "تعذّر التحميل.");
  }
}

/** «إعادة إرسال الفاتورة»: now, also before the due time (wa-bot claims the order, so two clicks send once). */
export async function resendInvoiceAction(orderId: string): Promise<Result<null>> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    const session = await assertAdminUser();
    if (!canEditOrderDetails(session.access)) throw new AuthError(403, "Forbidden");
    const r = await callWaBot<Record<string, unknown>>(
      { action: "invoice_send", order_id: orderId, user_id: session.access.userId },
      45_000,
    );
    revalidatePath("/admin/orders");
    if (r.ok === true) return { ok: true, data: null };
    return { ok: false, error: typeof r.error === "string" && r.error ? r.error : "تعذّر إرسال الفاتورة." };
  } catch (error) {
    return fail(error, "تعذّر إرسال الفاتورة.");
  }
}
