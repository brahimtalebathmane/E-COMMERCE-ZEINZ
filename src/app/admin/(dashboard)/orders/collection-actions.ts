"use server";

import { revalidatePath } from "next/cache";
import { assertAdminUser, AuthError } from "@/lib/auth/admin";
import { canChangeOrderStatus } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

export type CollectionInfo = {
  shortCode: string;
  total: number;
  currency: string;
  agentName: string | null;
  /** The payment methods: the active treasury accounts of the order's country. */
  accounts: Array<{ id: string; name: string }>;
};

const ERRORS: Record<string, string> = {
  forbidden: "ليست لديك صلاحية تسجيل التسليم.",
  order_not_found: "الطلب غير موجود.",
  unknown_account: "طريقة الدفع غير موجودة أو مؤرشفة.",
  bad_status: "لا يمكن تسجيل التحصيل: الطلب ليس مؤكداً ولا مُسلَّماً.",
  treasury_not_live: "الخزينة غير مفعّلة بعد.",
  not_owned_product: "التحصيل للمنتجات المملوكة فقط.",
  before_treasury: "سُلّم هذا الطلب قبل افتتاح الخزينة، وقيمته ضمن الأرصدة الافتتاحية.",
};

async function requireDelivery(): Promise<string> {
  const session = await assertAdminUser();
  if (!canChangeOrderStatus(session.access, "shipped")) throw new AuthError(403, ERRORS.forbidden);
  return session.access.userId;
}

/** What the «تسجيل التحصيل» dialog shows: the amount as it is now and the payment methods. */
export async function loadCollectionAction(orderId: string): Promise<Result<CollectionInfo>> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    await requireDelivery();
    const supabase = createServiceClient();
    const [order, accounts] = await Promise.all([
      supabase
        .from("orders")
        .select("id, short_code, total_price, currency, treasury_parties!orders_delivery_agent_id_fkey ( name )")
        .eq("id", orderId)
        .is("deleted_at", null)
        .maybeSingle(),
      supabase.rpc("delivery_payment_accounts", { p_order: orderId }),
    ]);
    if (order.error || accounts.error) {
      console.error("[collection] load failed", { orderId, error: (order.error ?? accounts.error)?.message });
      return { ok: false, error: "تعذّر التحميل، حاول مجدداً." };
    }
    if (!order.data) return { ok: false, error: ERRORS.order_not_found };
    const agent = order.data.treasury_parties as unknown as { name: string } | { name: string }[] | null;
    return {
      ok: true,
      data: {
        shortCode: (order.data.short_code as string | null) ?? orderId.slice(0, 6).toUpperCase(),
        total: Number(order.data.total_price),
        currency: String(order.data.currency ?? "MRU"),
        agentName: (Array.isArray(agent) ? agent[0]?.name : agent?.name) ?? null,
        accounts: (accounts.data ?? []) as CollectionInfo["accounts"],
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof AuthError ? error.message : "تعذّر التحميل، حاول مجدداً." };
  }
}

/**
 * «تم التسليم / تسجيل التحصيل»: the same database function the WhatsApp agent
 * uses (record_delivery_collection, 116) — status and treasury row together,
 * once per order, with the name of the panel user.
 */
export async function recordCollectionAction(
  orderId: string,
  accountId: string,
): Promise<Result<{ amount: number; account: string; unchanged: boolean }>> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    if (!UUID.test(accountId)) return { ok: false, error: "اختر طريقة الدفع." };
    const userId = await requireDelivery();
    const { data, error } = await createServiceClient().rpc("record_delivery_collection", {
      p_order: orderId,
      p_account: accountId,
      p_user: userId,
    });
    if (error) {
      console.error("[collection] record failed", { orderId, error: error.message });
      return { ok: false, error: "تعذّر تسجيل التحصيل، حاول مجدداً." };
    }
    const r = (data ?? {}) as Record<string, unknown>;
    if (r.ok !== true) return { ok: false, error: ERRORS[String(r.error)] ?? "تعذّر تسجيل التحصيل." };
    revalidatePath("/admin/orders");
    revalidatePath("/admin/analytics");
    revalidatePath("/admin/treasury");
    return { ok: true, data: { amount: Number(r.amount), account: String(r.account ?? ""), unchanged: r.unchanged === true } };
  } catch (error) {
    return { ok: false, error: error instanceof AuthError ? error.message : "تعذّر تسجيل التحصيل، حاول مجدداً." };
  }
}
