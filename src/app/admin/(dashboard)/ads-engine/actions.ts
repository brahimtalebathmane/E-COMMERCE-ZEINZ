"use server";

import { revalidatePath } from "next/cache";
import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS, hasPermission } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { updateProductTestStatusAction } from "../products/actions";
import type { ProductTestingStatus } from "@/types";

export type DecideResult = { ok: true; applied?: string } | { ok: false; error: string };

/**
 * Brahim's decision on one recommendation. Approving a product status change
 * (research → winner / failed, winner → failed) applies it in the app only —
 * never on Meta — and needs manage_products too. Every other approval only
 * records the decision: the engine never touches the ad account.
 */
export async function decideRecommendationAction(id: number, decision: "approved" | "rejected", note?: string): Promise<DecideResult> {
  const session = await assertPermission(PERMISSIONS.view_analytics);
  const db = createServiceClient();
  const { data: rec, error } = await db.from("engine_recommendations").select("id, status, status_transition, product_id").eq("id", id).maybeSingle();
  if (error || !rec) return { ok: false, error: "التوصية غير موجودة." };
  if (rec.status !== "open" && rec.status !== "info") return { ok: false, error: "قُرر في هذه التوصية من قبل." };
  let applied: string | undefined;
  const tr = rec.status_transition as { from?: string; to?: string } | null;
  if (decision === "approved" && tr?.to && rec.product_id) {
    if (!hasPermission(session.access, PERMISSIONS.manage_products)) return { ok: false, error: "تغيير حالة المنتج يحتاج صلاحية إدارة المنتجات." };
    try {
      await updateProductTestStatusAction(String(rec.product_id), tr.to as ProductTestingStatus);
      applied = tr.to;
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : "تعذر تغيير حالة المنتج." };
    }
  }
  const { error: upErr } = await db
    .from("engine_recommendations")
    .update({ status: decision, decided_at: new Date().toISOString(), decided_by: session.access.userId, decision_note: note?.slice(0, 500) ?? null, applied_at: applied ? new Date().toISOString() : null })
    .eq("id", id);
  if (upErr) return { ok: false, error: upErr.message };
  revalidatePath("/admin/ads-engine");
  return { ok: true, applied };
}

export async function addFxPurchaseAction(input: { purchased_on: string; usd_amount: number; mru_paid: number; note?: string }): Promise<{ ok: boolean; error?: string }> {
  const session = await assertPermission(PERMISSIONS.view_analytics);
  if (!session.access.isOwner) return { ok: false, error: "للمالك فقط." };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.purchased_on) || !(input.usd_amount > 0) || !(input.mru_paid > 0)) return { ok: false, error: "أدخل التاريخ والمبلغين." };
  const { error } = await createServiceClient()
    .from("ad_fx_purchases")
    .insert({ purchased_on: input.purchased_on, usd_amount: input.usd_amount, mru_paid: input.mru_paid, note: input.note?.slice(0, 200) ?? null, created_by: session.access.userId });
  if (error) return { ok: false, error: error.message };
  revalidatePath("/admin/ads-engine");
  return { ok: true };
}
