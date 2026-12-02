"use server";

import { revalidatePath } from "next/cache";
import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import {
  validateBotProduct,
  validateBotRule,
  validateBotSettings,
  type BotProductInput,
  type BotRuleInput,
  type BotSettingsInput,
} from "@/lib/whatsapp/bot-admin";
import { callWaBot, type WaBotTestResult, type WaBotTestTurn } from "@/lib/whatsapp/wa-bot-client";

export type BotActionResult = { ok: true } | { ok: false; error: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(error: unknown, fallback: string): { ok: false; error: string } {
  return { ok: false, error: error instanceof Error ? error.message : fallback };
}

export async function saveBotSettingsAction(input: BotSettingsInput): Promise<BotActionResult> {
  try {
    const session = await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    const row = validateBotSettings(input);
    if (typeof row === "string") return { ok: false, error: row };
    const { error } = await createServiceClient()
      .from("bot_settings")
      .update({ ...row, updated_at: new Date().toISOString(), updated_by: session.access.userId })
      .eq("id", true);
    if (error) return { ok: false, error: error.message };
    revalidatePath("/admin/whatsapp/bot");
    return { ok: true };
  } catch (error) {
    return fail(error, "تعذّر حفظ الإعدادات.");
  }
}

/** The kill switch alone (one click, from the settings page header). */
export async function setBotEnabledAction(enabled: boolean): Promise<BotActionResult> {
  try {
    const session = await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    const { error } = await createServiceClient()
      .from("bot_settings")
      .update({ enabled: enabled === true, updated_at: new Date().toISOString(), updated_by: session.access.userId })
      .eq("id", true);
    if (error) return { ok: false, error: error.message };
    revalidatePath("/admin/whatsapp/bot");
    return { ok: true };
  } catch (error) {
    return fail(error, "تعذّر تغيير حالة البوت.");
  }
}

export async function saveBotRuleAction(id: string | null, input: BotRuleInput): Promise<BotActionResult> {
  try {
    const session = await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    const row = validateBotRule(input);
    if (typeof row === "string") return { ok: false, error: row };
    const supabase = createServiceClient();
    const now = new Date().toISOString();
    if (id) {
      if (!UUID.test(id)) return { ok: false, error: "قاعدة غير صالحة." };
      const { data, error } = await supabase
        .from("bot_rules")
        .update({ ...row, updated_by: session.access.userId, updated_at: now })
        .eq("id", id)
        .is("deleted_at", null)
        .select("id")
        .maybeSingle();
      if (error) return { ok: false, error: error.message };
      if (!data) return { ok: false, error: "القاعدة غير موجودة." };
    } else {
      const { error } = await supabase
        .from("bot_rules")
        .insert({ ...row, created_by: session.access.userId, updated_by: session.access.userId });
      if (error) return { ok: false, error: error.message };
    }
    revalidatePath("/admin/whatsapp/bot/rules");
    return { ok: true };
  } catch (error) {
    return fail(error, "تعذّر حفظ القاعدة.");
  }
}

export async function setBotRuleStateAction(
  id: string,
  op: "enable" | "disable" | "delete" | "restore",
): Promise<BotActionResult> {
  try {
    const session = await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    if (!UUID.test(id)) return { ok: false, error: "قاعدة غير صالحة." };
    const patch =
      op === "enable"
        ? { is_active: true }
        : op === "disable"
          ? { is_active: false }
          : op === "delete"
            ? { deleted_at: new Date().toISOString() }
            : op === "restore"
              ? { deleted_at: null }
              : null;
    if (!patch) return { ok: false, error: "عملية غير معروفة." };
    const { error } = await createServiceClient()
      .from("bot_rules")
      .update({ ...patch, updated_by: session.access.userId, updated_at: new Date().toISOString() })
      .eq("id", id);
    if (error) return { ok: false, error: error.message };
    revalidatePath("/admin/whatsapp/bot/rules");
    return { ok: true };
  } catch (error) {
    return fail(error, "تعذّر تنفيذ العملية.");
  }
}

/** Bot fields only: name, price and description stay on the product's own page. */
/** Automation C: the lowest price the bot may agree to ("" = no negotiation). Must be below the price the bot quotes. */
export async function saveBotLastPriceAction(productId: string, value: string): Promise<BotActionResult> {
  try {
    await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    if (!UUID.test(productId)) return { ok: false, error: "منتج غير صالح." };
    const supabase = createServiceClient();
    const raw = (value ?? "").trim();
    let last: number | null = null;
    if (raw) {
      last = Number(raw);
      if (!Number.isFinite(last) || last <= 0) return { ok: false, error: "آخر سعر يجب أن يكون رقماً أكبر من صفر." };
      const { data: p, error } = await supabase.from("products").select("price, discount_price").eq("id", productId).maybeSingle();
      if (error || !p) return { ok: false, error: error?.message ?? "المنتج غير موجود." };
      const quoted = Number(p.discount_price ?? p.price);
      if (last >= quoted) return { ok: false, error: `آخر سعر يجب أن يكون أقل من سعر البيع (${quoted}).` };
      last = Math.round(last * 100) / 100;
    }
    const { error } = await supabase.from("products").update({ bot_last_price: last }).eq("id", productId);
    if (error) return { ok: false, error: error.message };
    revalidatePath("/admin/whatsapp/bot/products");
    return { ok: true };
  } catch (error) {
    return fail(error, "تعذّر حفظ آخر سعر.");
  }
}

export async function saveBotProductAction(productId: string, input: BotProductInput): Promise<BotActionResult> {
  try {
    await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    if (!UUID.test(productId)) return { ok: false, error: "منتج غير صالح." };
    const row = validateBotProduct(input);
    if (typeof row === "string") return { ok: false, error: row };
    const supabase = createServiceClient();
    const { data: product, error: readErr } = await supabase
      .from("products")
      .select("id, fulfillment_type, deleted_at, countries(has_local_operations)")
      .eq("id", productId)
      .maybeSingle();
    if (readErr) return { ok: false, error: readErr.message };
    const country = (product as { countries?: { has_local_operations?: boolean } | null } | null)?.countries;
    if (!product || product.deleted_at || product.fulfillment_type !== "owned" || !country?.has_local_operations) {
      return { ok: false, error: "البوت يبيع منتجات موريتانيا المملوكة فقط." };
    }
    const { error } = await supabase.from("products").update(row).eq("id", productId);
    if (error) return { ok: false, error: error.message };
    revalidatePath("/admin/whatsapp/bot/products");
    return { ok: true };
  } catch (error) {
    return fail(error, "تعذّر حفظ المنتج.");
  }
}

export type TestChatResult = { ok: true; result: WaBotTestResult } | { ok: false; error: string };

export async function testBotAction(turns: WaBotTestTurn[], customerName: string | null): Promise<TestChatResult> {
  try {
    await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    const clean = (Array.isArray(turns) ? turns : [])
      .filter((t) => (t?.role === "customer" || t?.role === "bot") && typeof t.text === "string" && t.text.trim())
      .slice(-40)
      .map((t) => ({ role: t.role, text: t.text.slice(0, 2000) }));
    if (!clean.length || clean[clean.length - 1].role !== "customer") return { ok: false, error: "اكتب رسالة العميل أولاً." };
    const result = await callWaBot<WaBotTestResult>({ action: "test", turns: clean, customer_name: customerName?.slice(0, 100) ?? null });
    return { ok: true, result };
  } catch (error) {
    return fail(error, "تعذّر تشغيل التجربة.");
  }
}
