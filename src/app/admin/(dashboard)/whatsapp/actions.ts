"use server";

import { revalidatePath } from "next/cache";
import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { conversationActionPatch, type ConversationAction } from "@/lib/whatsapp-inbox/view";
import { callWaBot } from "@/lib/whatsapp/wa-bot-client";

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

export type RetryFallbacksResult = { ok: true; count: number; total: number } | { ok: false; error: string };

/**
 * «إعادة رد البوت على المحادثات المتعثرة»: chats the bot left on its fallback
 * text in the last 24 h (latest run fallback, mode bot, not opted out, no staff
 * message since). `run` false: only the count (at most 50 per press).
 */
export async function retryFallbacksAction(run: boolean): Promise<RetryFallbacksResult> {
  try {
    await assertPermission(PERMISSIONS.manage_whatsapp_bot);
    const r = await callWaBot<{ count?: unknown; total?: unknown }>({ action: "retry_fallbacks", count_only: run !== true }, 30_000);
    return { ok: true, count: Number(r.count) || 0, total: Number(r.total) || 0 };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر الاتصال بالبوت." };
  }
}
