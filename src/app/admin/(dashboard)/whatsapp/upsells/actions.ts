"use server";

import { revalidatePath } from "next/cache";
import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { validateUpsellOffer, type UpsellOfferInput } from "@/lib/whatsapp/upsell-admin";

export type UpsellActionResult = { ok: true } | { ok: false; error: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PATH = "/admin/whatsapp/upsells";

function fail(error: unknown, fallback: string): { ok: false; error: string } {
  return { ok: false, error: error instanceof Error ? error.message : fallback };
}

/** Ids of the products the bot may sell (same rules as wa_bot_catalog). */
async function sellableProductIds(supabase: ReturnType<typeof createServiceClient>): Promise<Set<string>> {
  const { data, error } = await supabase
    .from("products")
    .select("id, countries!inner(has_local_operations)")
    .eq("bot_enabled", true)
    .eq("fulfillment_type", "owned")
    .is("deleted_at", null)
    .eq("countries.has_local_operations", true);
  if (error) throw new Error(error.message);
  return new Set((data ?? []).map((p) => String(p.id)));
}

export async function saveUpsellOfferAction(id: string | null, input: UpsellOfferInput): Promise<UpsellActionResult> {
  try {
    const session = await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    if (id !== null && !UUID.test(id)) return { ok: false, error: "معرّف غير صالح." };
    const supabase = createServiceClient();
    const row = validateUpsellOffer(input, await sellableProductIds(supabase));
    if (typeof row === "string") return { ok: false, error: row };
    const stamp = { updated_at: new Date().toISOString(), updated_by: session.access.userId };
    const { error } = id
      ? await supabase.from("wa_upsell_offers").update({ ...row, ...stamp }).eq("id", id)
      : await supabase.from("wa_upsell_offers").insert({ ...row, ...stamp, created_by: session.access.userId });
    if (error) return { ok: false, error: error.message };
    revalidatePath(PATH);
    return { ok: true };
  } catch (error) {
    return fail(error, "تعذّر حفظ العرض.");
  }
}

export async function setUpsellOfferActiveAction(id: string, active: boolean): Promise<UpsellActionResult> {
  try {
    const session = await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    if (!UUID.test(id)) return { ok: false, error: "معرّف غير صالح." };
    const { error } = await createServiceClient()
      .from("wa_upsell_offers")
      .update({ is_active: active === true, updated_at: new Date().toISOString(), updated_by: session.access.userId })
      .eq("id", id);
    if (error) return { ok: false, error: error.message };
    revalidatePath(PATH);
    return { ok: true };
  } catch (error) {
    return fail(error, "تعذّر تغيير حالة العرض.");
  }
}

/** Deletes the offer and its stats (orders keep the items customers accepted). */
export async function deleteUpsellOfferAction(id: string): Promise<UpsellActionResult> {
  try {
    await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    if (!UUID.test(id)) return { ok: false, error: "معرّف غير صالح." };
    const { error } = await createServiceClient().from("wa_upsell_offers").delete().eq("id", id);
    if (error) return { ok: false, error: error.message };
    revalidatePath(PATH);
    return { ok: true };
  } catch (error) {
    return fail(error, "تعذّر حذف العرض.");
  }
}
