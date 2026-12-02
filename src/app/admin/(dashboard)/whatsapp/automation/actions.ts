"use server";

import { revalidatePath } from "next/cache";
import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { validateAutomationSettings, type AutomationSettingsInput } from "@/lib/automation/settings";

export type AutomationActionResult = { ok: true } | { ok: false; error: string };

/** Saves the switches and numbers. Turning a switch off stops it within a minute (wa-bot reads the row every 20 s). */
export async function saveAutomationSettingsAction(input: AutomationSettingsInput): Promise<AutomationActionResult> {
  try {
    const session = await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    const supabase = createServiceClient();
    const { data: current, error: readErr } = await supabase
      .from("automation_settings")
      .select("agents_dispatch_enabled, agents_dispatch_enabled_at")
      .eq("id", true)
      .maybeSingle();
    if (readErr || !current) return { ok: false, error: readErr?.message ?? "الإعدادات غير موجودة (طبّق الترحيل 098)." };
    const row = validateAutomationSettings(input, current);
    if (typeof row === "string") return { ok: false, error: row };
    const { error } = await supabase
      .from("automation_settings")
      .update({ ...row, updated_at: new Date().toISOString(), updated_by: session.access.userId })
      .eq("id", true);
    if (error) return { ok: false, error: error.message };
    revalidatePath("/admin/whatsapp/automation");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر الحفظ." };
  }
}
