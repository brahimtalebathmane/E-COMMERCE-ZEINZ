"use server";

import { revalidatePath } from "next/cache";
import { assertAdminUser, assertPermission, AuthError } from "@/lib/auth/admin";
import { canEditOrderDetails, PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { setOrderPrice } from "@/lib/automation/orders";
import { pickerToIso } from "@/lib/orders/delivery-queues";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OrderAutomationInfo = {
  totalPrice: number;
  unitPrice: number | null;
  stationFee: number | null;
  paymentState: "awaiting_payment" | "paid" | null;
  paymentAccountName: string | null;
  confirmState: string | null;
  deliveryState: string | null;
  agentName: string | null;
  cancelReason: string | null;
  postponedUntil: string | null;
  /** 103: the order's short code (#A17), who cancelled and the cancel note. */
  shortCode: string | null;
  status: string;
  cancelSource: string | null;
  cancelNote: string | null;
  automationAlert: string | null;
  priceChanges: Array<{ old_total: number; new_total: number; source: string; created_at: string }>;
  accounts: Array<{ id: string; name: string }>;
};

export type OrderAutomationResult<T> = { ok: true; data: T } | { ok: false; error: string };

function fail(error: unknown, fallback: string): { ok: false; error: string } {
  return { ok: false, error: error instanceof Error ? error.message : fallback };
}

/** What the order panel shows about price, payment and delivery (098/099 columns). */
export async function loadOrderAutomationAction(orderId: string): Promise<OrderAutomationResult<OrderAutomationInfo>> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    await assertPermission(PERMISSIONS.view_orders);
    const supabase = createServiceClient();
    const { data: o, error } = await supabase.from("orders").select("*").eq("id", orderId).maybeSingle();
    if (error || !o) return { ok: false, error: error?.message ?? "الطلب غير موجود." };
    const row = o as Record<string, unknown>;
    const [changes, accounts, agent, account] = await Promise.all([
      supabase
        .from("order_price_changes")
        .select("old_total, new_total, source, created_at")
        .eq("order_id", orderId)
        .order("created_at", { ascending: false })
        .limit(10),
      supabase.from("treasury_accounts").select("id, name").eq("country_id", row.country_id as string).eq("is_active", true).order("name"),
      row.delivery_agent_id
        ? supabase.from("treasury_parties").select("name").eq("id", row.delivery_agent_id as string).maybeSingle()
        : Promise.resolve({ data: null }),
      row.payment_account_id
        ? supabase.from("treasury_accounts").select("name").eq("id", row.payment_account_id as string).maybeSingle()
        : Promise.resolve({ data: null }),
    ]);
    const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
    return {
      ok: true,
      data: {
        totalPrice: Number(row.total_price),
        unitPrice: n(row.unit_price),
        stationFee: n(row.station_fee),
        paymentState: (row.payment_state as OrderAutomationInfo["paymentState"]) ?? null,
        paymentAccountName: (account.data as { name?: string } | null)?.name ?? null,
        confirmState: (row.confirm_state as string | null) ?? null,
        deliveryState: (row.delivery_state as string | null) ?? null,
        agentName: (agent.data as { name?: string } | null)?.name ?? null,
        cancelReason: (row.cancel_reason as string | null) ?? null,
        postponedUntil: (row.postponed_until as string | null) ?? null,
        shortCode: (row.short_code as string | null) ?? null,
        status: String(row.status ?? ""),
        cancelSource: (row.cancel_source as string | null) ?? null,
        cancelNote: (row.cancel_note as string | null) ?? null,
        automationAlert: (row.automation_alert as string | null) ?? null,
        priceChanges: ((changes.data ?? []) as OrderAutomationInfo["priceChanges"]).map((c) => ({
          ...c,
          old_total: Number(c.old_total),
          new_total: Number(c.new_total),
        })),
        accounts: (accounts.data ?? []) as Array<{ id: string; name: string }>,
      },
    };
  } catch (error) {
    return fail(error, "تعذّر التحميل.");
  }
}

/**
 * B — the final sale price, any order, any amount, no conditions. Logged
 * silently (order_price_changes); nothing else is asked of the staff member.
 */
export async function setOrderFinalPriceAction(
  orderId: string,
  total: number,
): Promise<OrderAutomationResult<{ total: number; unitPrice: number | null; notice: string | null }>> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    const session = await assertAdminUser();
    if (!canEditOrderDetails(session.access)) throw new AuthError(403, "Forbidden");
    const supabase = createServiceClient();
    const r = await setOrderPrice(supabase, { orderId, total, userId: session.access.userId, source: "admin" });
    if (!r.ok) return { ok: false, error: r.error };
    const { data } = await supabase.from("orders").select("unit_price").eq("id", orderId).maybeSingle();
    revalidatePath("/admin/orders");
    revalidatePath("/admin/analytics");
    revalidatePath("/admin/treasury");
    const notice = r.settled
      ? "الطلب مسوّى في الخزينة: سُجّل السعر الجديد، والفرق في الخزينة يُعدَّل يدوياً."
      : r.purchaseAlreadySent
        ? "حدث الشراء أُرسل سابقاً إلى Meta: سُجّل الفرق فقط ولن يُعاد الإرسال."
        : null;
    return { ok: true, data: { total: r.newTotal, unitPrice: data?.unit_price === undefined ? null : Number(data.unit_price), notice } };
  } catch (error) {
    return fail(error, "تعذّر حفظ السعر.");
  }
}

/** D — staff confirms the customer's wallet payment into a treasury account. */
export async function confirmWalletPaymentAction(orderId: string, accountId: string): Promise<OrderAutomationResult<{ amount: number }>> {
  try {
    if (!UUID.test(orderId) || !UUID.test(accountId)) return { ok: false, error: "اختر الحساب." };
    const session = await assertPermission(PERMISSIONS.manage_treasury);
    const { data, error } = await createServiceClient().rpc("order_confirm_wallet_payment", {
      p_order: orderId,
      p_account: accountId,
      p_user: session.access.userId,
    });
    if (error) return { ok: false, error: error.message };
    const r = (data ?? {}) as Record<string, unknown>;
    if (r.ok !== true) {
      const map: Record<string, string> = {
        not_awaiting_payment: "هذا الطلب ليس بانتظار الدفع.",
        unknown_account: "الحساب غير موجود أو مؤرشف.",
        order_not_found: "الطلب غير موجود.",
      };
      return { ok: false, error: map[String(r.error)] ?? String(r.error ?? "تعذّر التأكيد") };
    }
    revalidatePath("/admin/orders");
    revalidatePath("/admin/treasury");
    return { ok: true, data: { amount: Number(r.amount) } };
  } catch (error) {
    return fail(error, "تعذّر تأكيد الدفع.");
  }
}

/**
 * Section 7b — a staff member postpones an order to a date and time (any open
 * order). The minute tick pushes «حان موعد الطلب المؤجل» once at that time
 * (and, with agent dispatch on, re-sends the order to its agent).
 */
export async function postponeOrderAction(orderId: string, picker: string): Promise<OrderAutomationResult<{ until: string }>> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    const until = pickerToIso(picker);
    if (!until) return { ok: false, error: "اختر التاريخ والوقت." };
    const session = await assertAdminUser();
    if (!canEditOrderDetails(session.access)) throw new AuthError(403, "Forbidden");
    const { data, error } = await createServiceClient().rpc("order_staff_postpone", {
      p_order: orderId,
      p_until: until,
      p_user: session.access.userId,
    });
    if (error) return { ok: false, error: error.message };
    const r = (data ?? {}) as Record<string, unknown>;
    if (r.ok !== true) {
      const map: Record<string, string> = {
        past: "الموعد يجب أن يكون في المستقبل.",
        too_far: "أبعد موعد ممكن بعد 60 يوماً.",
        not_open: "لا يمكن تأجيل طلب مُسلَّم أو ملغى.",
        order_not_found: "الطلب غير موجود.",
      };
      return { ok: false, error: map[String(r.error)] ?? String(r.error ?? "تعذّر التأجيل") };
    }
    revalidatePath("/admin/orders");
    return { ok: true, data: { until } };
  } catch (error) {
    return fail(error, "تعذّر التأجيل.");
  }
}
