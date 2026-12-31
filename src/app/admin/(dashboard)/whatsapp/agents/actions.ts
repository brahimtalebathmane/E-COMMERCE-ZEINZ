"use server";

import { revalidatePath } from "next/cache";
import { assertAnyPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { validateAgentEdit, type AgentEditInput } from "@/lib/automation/agents";

export type AgentActionResult = { ok: true } | { ok: false; error: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** WhatsApp number, default delivery fee, and whether the agent receives offers. */
export async function updateAgentAction(agentId: string, input: AgentEditInput): Promise<AgentActionResult> {
  try {
    if (!UUID.test(agentId)) return { ok: false, error: "مندوب غير صالح." };
    await assertAnyPermission([PERMISSIONS.manage_whatsapp_bot, PERMISSIONS.manage_treasury]);
    const row = validateAgentEdit(input);
    if (typeof row === "string") return { ok: false, error: row };
    const { error } = await createServiceClient()
      .from("treasury_parties")
      .update(row)
      .eq("id", agentId)
      .eq("type", "delivery_agent");
    if (error) {
      return { ok: false, error: error.message.includes("treasury_parties_whatsapp_phone_key") ? "هذا الرقم مسجّل لمندوب آخر." : error.message };
    }
    revalidatePath("/admin/whatsapp/agents");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر الحفظ." };
  }
}

/** Manual availability (the agent normally sends «بدء» / «إنهاء»). */
export async function setAgentAvailableAction(agentId: string, available: boolean): Promise<AgentActionResult> {
  try {
    if (!UUID.test(agentId)) return { ok: false, error: "مندوب غير صالح." };
    await assertAnyPermission([PERMISSIONS.manage_whatsapp_bot, PERMISSIONS.manage_treasury]);
    const { error } = await createServiceClient().rpc("automation_agent_set_available", { p_agent: agentId, p_available: available });
    if (error) return { ok: false, error: error.message };
    revalidatePath("/admin/whatsapp/agents");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر التغيير." };
  }
}

export type AgentPortalLinkResult = { ok: true; url: string } | { ok: false; error: string };

/**
 * 138: a private read-only portal link for one agent (his open orders and his
 * account). A new link revokes the previous one; it expires after 30 days.
 * The team hands it over themselves: nothing is sent from here.
 */
export async function createAgentPortalLinkAction(agentId: string): Promise<AgentPortalLinkResult> {
  try {
    if (!UUID.test(agentId)) return { ok: false, error: "مندوب غير صالح." };
    const session = await assertAnyPermission([PERMISSIONS.manage_whatsapp_bot, PERMISSIONS.manage_treasury]);
    const { data, error } = await createServiceClient().rpc("agent_portal_issue", { p_party: agentId, p_user: session.user.id });
    if (error || typeof data !== "string") return { ok: false, error: error?.message ?? "تعذّر إنشاء الرابط." };
    const site = (process.env.NEXT_PUBLIC_SITE_URL || "https://zeinee.com").trim().replace(/\/$/, "");
    return { ok: true, url: `${site}/agent/${data}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر إنشاء الرابط." };
  }
}

export type ZoneInput = { name: string; aliases: string; agentId: string | null };

/** 154: the aliases box: one per line or comma separated, trimmed, no duplicates, at most 30. */
function parseAliases(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of (raw ?? "").split(/[\n,،;؛]+/)) {
    const a = part.trim().replace(/\s+/g, " ");
    if (a.length < 2 || a.length > 60 || seen.has(a.toLowerCase())) continue;
    seen.add(a.toLowerCase());
    out.push(a);
  }
  return out.slice(0, 30);
}

/** 154: add (zoneId null) or edit a delivery zone: its name, other spellings and its agent. */
export async function saveZoneAction(zoneId: string | null, input: ZoneInput): Promise<AgentActionResult> {
  try {
    await assertAnyPermission([PERMISSIONS.manage_whatsapp_bot, PERMISSIONS.manage_treasury]);
    if (zoneId !== null && !UUID.test(zoneId)) return { ok: false, error: "منطقة غير صالحة." };
    const name = (input.name ?? "").trim().replace(/\s+/g, " ");
    if (name.length < 2 || name.length > 60) return { ok: false, error: "اكتب اسم المنطقة (من 2 إلى 60 حرفاً)." };
    const agentId = input.agentId ? input.agentId : null;
    if (agentId !== null && !UUID.test(agentId)) return { ok: false, error: "مندوب غير صالح." };
    const db = createServiceClient();
    if (agentId) {
      const { data: agent } = await db.from("treasury_parties").select("id").eq("id", agentId).eq("type", "delivery_agent").maybeSingle();
      if (!agent) return { ok: false, error: "المندوب غير موجود." };
    }
    const row = { name, aliases: parseAliases(input.aliases), agent_id: agentId, updated_at: new Date().toISOString() };
    const { error } = zoneId
      ? await db.from("delivery_zones").update(row).eq("id", zoneId)
      : await db.from("delivery_zones").insert({ ...row, kind: "district" });
    if (error) return { ok: false, error: error.message.includes("delivery_zones_name_key") ? "توجد منطقة بهذا الاسم." : error.message };
    revalidatePath("/admin/whatsapp/agents");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر الحفظ." };
  }
}

/** 154: delete a district zone (its orders keep their agent; new ones go to everybody). */
export async function deleteZoneAction(zoneId: string): Promise<AgentActionResult> {
  try {
    if (!UUID.test(zoneId)) return { ok: false, error: "منطقة غير صالحة." };
    await assertAnyPermission([PERMISSIONS.manage_whatsapp_bot, PERMISSIONS.manage_treasury]);
    const { error } = await createServiceClient().from("delivery_zones").delete().eq("id", zoneId).eq("kind", "district");
    if (error) return { ok: false, error: error.message };
    revalidatePath("/admin/whatsapp/agents");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر الحذف." };
  }
}
