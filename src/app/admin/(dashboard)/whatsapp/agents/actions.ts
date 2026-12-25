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
