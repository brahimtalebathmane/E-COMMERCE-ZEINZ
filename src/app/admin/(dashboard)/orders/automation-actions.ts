"use server";

import { revalidatePath } from "next/cache";
import { assertAdminUser, assertPermission, AuthError } from "@/lib/auth/admin";
import { canEditOrderDetails, PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { setOrderPrice } from "@/lib/automation/orders";
import { pickerToIso } from "@/lib/orders/delivery-queues";
import { agentLanguages, mayAutoSend, orderLanguage, readSettings, type DeliveryLanguage } from "@/lib/automation/logic";
import { callWaBot } from "@/lib/whatsapp/wa-bot-client";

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
  /** 108: the agent holding the order (the resend asks before withdrawing it from him). */
  agentId: string | null;
  /** 109: the customer's language (orders are offered only to agents who speak it). */
  customerLanguage: DeliveryLanguage;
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
        agentId: (row.delivery_agent_id as string | null) ?? null,
        customerLanguage: orderLanguage(row as { customer_language?: string | null }),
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

export type DispatchAvailability = {
  /** Agent dispatch is on (without it agents' taps never reach the agents handler). */
  enabled: boolean;
  /** Agents a new offer would reach now: available, dispatch on, under their limit, allowed by test mode. */
  agentIds: string[];
  /** 109: the same agents with the languages they deliver in (the button counts only those who speak the order's language). */
  agents: Array<{ id: string; languages: DeliveryLanguage[] }>;
};

/** 108: how many agents «إعادة الإرسال للمندوبين» would reach right now (same filter as wa-bot). */
export async function dispatchAvailabilityAction(): Promise<OrderAutomationResult<DispatchAvailability>> {
  try {
    await assertPermission(PERMISSIONS.view_orders);
    const supabase = createServiceClient();
    const [settings, agents] = await Promise.all([
      supabase.rpc("automation_settings_get"),
      supabase.rpc("automation_dispatchable_agents"),
    ]);
    if (settings.error) return { ok: false, error: settings.error.message };
    if (agents.error) return { ok: false, error: agents.error.message };
    const s = readSettings(settings.data);
    const list = (Array.isArray(agents.data) ? agents.data : []) as Array<{ id: string; whatsapp_phone: string | null; delivery_languages?: string[] }>;
    const reachable = s.agents_dispatch_enabled ? list.filter((x) => mayAutoSend(s, x.whatsapp_phone)) : [];
    return {
      ok: true,
      data: {
        enabled: s.agents_dispatch_enabled,
        agentIds: reachable.map((x) => x.id),
        agents: reachable.map((x) => ({ id: x.id, languages: agentLanguages(x) })),
      },
    };
  } catch (error) {
    return fail(error, "تعذّر التحميل.");
  }
}

const RESEND_ERRORS: Record<string, string> = {
  agents_off: "توزيع الطلبات على المندوبين متوقف.",
  not_found: "الطلب غير موجود.",
  not_open: "الطلب ليس مؤكداً أو سُلّم أو أُلغي.",
  no_agent: "لا يوجد مندوب متاح الآن",
  no_language_agent: "لا يوجد مندوب متاح يتحدث لغة الزبون.",
  changed: "تغيّر مندوب الطلب للتو، حدّث الصفحة وحاول مجدداً.",
  rate_limited: "أُعيد إرسال هذا الطلب قبل أقل من دقيقة.",
};

/**
 * 108 — «إعادة الإرسال للمندوبين»: wa-bot withdraws the order from its agent
 * (when `expectedAgentId` still holds it) and offers it to every available
 * agent. `expectedAgentId` is the agent the staff member saw and confirmed.
 */
export async function resendToAgentsAction(
  orderId: string,
  expectedAgentId: string | null,
  /** 109: «إرسال لكل المندوبين رغم اللغة» (logged as a language override). */
  ignoreLanguage = false,
): Promise<OrderAutomationResult<{ sent: number; previousAgent: string | null }>> {
  try {
    if (!UUID.test(orderId) || (expectedAgentId !== null && !UUID.test(expectedAgentId))) return { ok: false, error: "طلب غير صالح." };
    const session = await assertAdminUser();
    if (!canEditOrderDetails(session.access)) throw new AuthError(403, "Forbidden");
    const r = await callWaBot<Record<string, unknown>>(
      {
        action: "resend_to_agents",
        order_id: orderId,
        user_id: session.access.userId,
        expected_agent_id: expectedAgentId,
        ignore_language: ignoreLanguage === true,
      },
      45_000,
    );
    if (r.ok !== true) {
      const code = String(r.error ?? "");
      const base = RESEND_ERRORS[code] ?? "تعذّرت إعادة الإرسال.";
      const retry = code === "rate_limited" && Number(r.retryIn) > 0 ? ` حاول بعد ${Number(r.retryIn)} ثانية.` : "";
      return { ok: false, error: base + retry };
    }
    revalidatePath("/admin/orders");
    return { ok: true, data: { sent: Number(r.sent ?? 0), previousAgent: typeof r.previousAgent === "string" ? r.previousAgent : null } };
  } catch (error) {
    return fail(error, "تعذّرت إعادة الإرسال.");
  }
}

/**
 * 109 — the staff member changes the customer's language (order modal). One
 * order_status_history row «customer language changed» {from, to} with them.
 */
export async function setOrderCustomerLanguageAction(
  orderId: string,
  language: string,
): Promise<OrderAutomationResult<{ language: DeliveryLanguage; changed: boolean }>> {
  try {
    if (!UUID.test(orderId)) return { ok: false, error: "طلب غير صالح." };
    if (language !== "ar" && language !== "fr") return { ok: false, error: "لغة غير صالحة." };
    const session = await assertAdminUser();
    if (!canEditOrderDetails(session.access)) throw new AuthError(403, "Forbidden");
    const { data, error } = await createServiceClient().rpc("order_set_customer_language", {
      p_order: orderId,
      p_language: language,
      p_user: session.access.userId,
    });
    if (error) return { ok: false, error: error.message };
    const r = (data ?? {}) as Record<string, unknown>;
    if (r.ok !== true) return { ok: false, error: r.error === "not_found" ? "الطلب غير موجود." : "تعذّر تغيير اللغة." };
    revalidatePath("/admin/orders");
    return { ok: true, data: { language, changed: r.changed === true } };
  } catch (error) {
    return fail(error, "تعذّر تغيير اللغة.");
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
