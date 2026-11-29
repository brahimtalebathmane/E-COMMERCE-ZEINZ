"use server";

import { revalidatePath } from "next/cache";
import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { conversationActionPatch, type ConversationAction } from "@/lib/whatsapp-inbox/view";

export type ConversationActionResult = { ok: true } | { ok: false; error: string };

const ACTIONS: readonly ConversationAction[] = ["return_to_bot", "stop_bot", "mark_handled"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The three buttons of the conversation page. Staff still reply from the
 * WhatsApp Business app; these only decide whether the bot may answer.
 */
export async function updateConversationAction(
  conversationId: string,
  action: ConversationAction,
): Promise<ConversationActionResult> {
  try {
    await assertPermission(PERMISSIONS.view_whatsapp_conversations);
    if (!UUID.test(conversationId)) return { ok: false, error: "محادثة غير صالحة." };
    if (!ACTIONS.includes(action)) return { ok: false, error: "عملية غير معروفة." };

    const supabase = createServiceClient();
    const { data, error } = await supabase
      .from("wa_conversations")
      .update({ ...conversationActionPatch(action), updated_at: new Date().toISOString() })
      .eq("id", conversationId)
      .select("id")
      .maybeSingle();
    if (error) return { ok: false, error: error.message };
    if (!data) return { ok: false, error: "المحادثة غير موجودة." };

    revalidatePath("/admin/whatsapp");
    revalidatePath(`/admin/whatsapp/${conversationId}`);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر تنفيذ العملية." };
  }
}
