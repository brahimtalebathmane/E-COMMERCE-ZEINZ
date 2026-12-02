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
