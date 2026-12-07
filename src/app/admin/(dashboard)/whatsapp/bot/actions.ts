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
import { checkUsageVideoFile, isUsageVideoPath, usageVideoPath } from "@/lib/automation/usage-video";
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

/**
 * 111: the interior transport-company fee (added to an interior order's total, 0 = none) and the quantity
 * prices (product_quantity_prices: quantity → order total). The quantity rows are replaced as a whole.
 */
export async function saveBotProductPricingAction(
  productId: string,
  input: { transportFee: string; quantityPrices: Array<{ quantity: string; total: string }> },
): Promise<BotActionResult> {
  try {
    await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    if (!UUID.test(productId)) return { ok: false, error: "منتج غير صالح." };
    const rawFee = (input.transportFee ?? "").trim();
    const fee = rawFee ? Number(rawFee) : 0;
    if (!Number.isFinite(fee) || fee < 0 || fee > 100000) return { ok: false, error: "رسوم شركة النقل يجب أن تكون رقماً (0 أو أكثر)." };
    const rows: Array<{ product_id: string; quantity: number; total_price: number }> = [];
    const seen = new Set<number>();
    for (const r of input.quantityPrices ?? []) {
      const q = (r.quantity ?? "").trim();
      const t = (r.total ?? "").trim();
      if (!q && !t) continue;
      const quantity = Number(q);
      const total = Number(t);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) return { ok: false, error: "الكمية يجب أن تكون عدداً صحيحاً من 1 إلى 100." };
      if (!Number.isFinite(total) || total <= 0) return { ok: false, error: `السعر الإجمالي للكمية ${quantity} يجب أن يكون أكبر من صفر.` };
      if (seen.has(quantity)) return { ok: false, error: `الكمية ${quantity} مكررة.` };
      seen.add(quantity);
      rows.push({ product_id: productId, quantity, total_price: Math.round(total * 100) / 100 });
    }
    const supabase = createServiceClient();
    const { error: feeErr } = await supabase
      .from("products")
      .update({ interior_transport_fee: Math.round(fee * 100) / 100 })
      .eq("id", productId);
    if (feeErr) return { ok: false, error: feeErr.message };
    const keep = rows.map((r) => r.quantity);
    let del = supabase.from("product_quantity_prices").delete().eq("product_id", productId);
    if (keep.length) del = del.not("quantity", "in", `(${keep.join(",")})`);
    const { error: delErr } = await del;
    if (delErr) return { ok: false, error: delErr.message };
    if (rows.length) {
      const { error: upErr } = await supabase.from("product_quantity_prices").upsert(rows, { onConflict: "product_id,quantity" });
      if (upErr) return { ok: false, error: upErr.message };
    }
    revalidatePath("/admin/whatsapp/bot/products");
    return { ok: true };
  } catch (error) {
    return fail(error, "تعذّر حفظ الأسعار.");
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

/* Section 12 (106): the product's usage video. The browser uploads straight to storage with a
   signed upload URL (Netlify functions refuse large request bodies); the size is checked before
   the upload and measured again on the stored object before it is saved on the product. */

export async function createUsageVideoUploadAction(
  productId: string,
  file: { size: number; type: string },
): Promise<{ ok: true; path: string; token: string } | { ok: false; error: string }> {
  try {
    await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    if (!UUID.test(productId)) return { ok: false, error: "منتج غير صالح." };
    const bad = checkUsageVideoFile(file);
    if (bad) return { ok: false, error: bad };
    const path = usageVideoPath(productId, file.type);
    const { data, error } = await createServiceClient().storage.from("public-assets").createSignedUploadUrl(path);
    if (error || !data) return { ok: false, error: error?.message ?? "تعذّر تجهيز الرفع." };
    return { ok: true, path: data.path, token: data.token };
  } catch (error) {
    return fail(error, "تعذّر تجهيز الرفع.");
  }
}

export async function saveUsageVideoAction(productId: string, path: string): Promise<BotActionResult> {
  try {
    await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    if (!UUID.test(productId) || !isUsageVideoPath(productId, path)) return { ok: false, error: "ملف غير صالح." };
    const supabase = createServiceClient();
    const bucket = supabase.storage.from("public-assets");
    const folder = path.slice(0, path.lastIndexOf("/"));
    const name = path.slice(path.lastIndexOf("/") + 1);
    const { data: list, error: listErr } = await bucket.list(folder, { search: name });
    const obj = (list ?? []).find((o) => o.name === name);
    if (listErr || !obj) return { ok: false, error: listErr?.message ?? "لم يُعثر على الملف المرفوع." };
    const size = Number((obj.metadata as { size?: number } | null)?.size ?? 0);
    const mime = String((obj.metadata as { mimetype?: string } | null)?.mimetype ?? "video/mp4");
    const bad = checkUsageVideoFile({ size, type: mime });
    if (bad) {
      await bucket.remove([path]);
      return { ok: false, error: bad };
    }
    const { data: pub } = bucket.getPublicUrl(path);
    const { error } = await supabase
      .from("products")
      .update({ usage_video_url: pub.publicUrl, usage_video_bytes: size, usage_video_media_id: null })
      .eq("id", productId);
    if (error) return { ok: false, error: error.message };
    revalidatePath("/admin/whatsapp/bot/products");
    return { ok: true };
  } catch (error) {
    return fail(error, "تعذّر حفظ الفيديو.");
  }
}

export async function removeUsageVideoAction(productId: string): Promise<BotActionResult> {
  try {
    await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    if (!UUID.test(productId)) return { ok: false, error: "منتج غير صالح." };
    const { error } = await createServiceClient()
      .from("products")
      .update({ usage_video_url: null, usage_video_bytes: null, usage_video_media_id: null })
      .eq("id", productId);
    if (error) return { ok: false, error: error.message };
    revalidatePath("/admin/whatsapp/bot/products");
    return { ok: true };
  } catch (error) {
    return fail(error, "تعذّر حذف الفيديو.");
  }
}
