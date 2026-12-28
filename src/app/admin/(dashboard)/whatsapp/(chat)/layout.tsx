import { createClient } from "@/lib/supabase/server";
import { assertPermission } from "@/lib/auth/admin";
import { hasPermission, PERMISSIONS } from "@/lib/auth/permissions";
import { enforceAdminRoute } from "@/lib/auth/route-guard";
import { sortConversations, WA_CONVERSATION_SELECT, type WaConversationRow } from "@/lib/whatsapp-inbox/view";
import { hiddenWhatsAppTabs, WhatsAppTabs } from "../WhatsAppTabs";
import { ChatShell } from "./ChatShell";
import { ConversationsView } from "./ConversationsView";
import { RetryFallbacksButton } from "./RetryFallbacksButton";

export const dynamic = "force-dynamic";

/** The newest 30 on open; older ones load on scroll (ConversationsView). */
const LATEST_LIMIT = 30;

/**
 * 122: WhatsApp Web layout. The conversation list lives here, shared by
 * /admin/whatsapp and /admin/whatsapp/[id], so opening another chat does not
 * reload it. Phone: the list or the chat, full screen. Desktop: both columns.
 */
export default async function WhatsAppChatLayout({ children }: { children: React.ReactNode }) {
  await enforceAdminRoute();
  const session = await assertPermission(PERMISSIONS.view_whatsapp_conversations);
  // The user's own session: RLS (view_whatsapp_conversations) decides what is visible.
  const supabase = await createClient();
  const [latest, attention] = await Promise.all([
    supabase
      .from("wa_conversations")
      .select(WA_CONVERSATION_SELECT)
      .order("last_message_at", { ascending: false, nullsFirst: false })
      .limit(LATEST_LIMIT),
    // Chats waiting for staff stay on the list even when they are older than the latest page.
    supabase
      .from("wa_conversations")
      .select(WA_CONVERSATION_SELECT)
      .eq("needs_attention", true)
      .order("attention_at", { ascending: false })
      .limit(100),
  ]);

  const byId = new Map<string, WaConversationRow>();
  for (const row of [...(latest.data ?? []), ...(attention.data ?? [])] as WaConversationRow[]) byId.set(row.id, row);
  const latestRows = (latest.data ?? []) as WaConversationRow[];

  return (
    <ChatShell
      chat={{
        canReply: hasPermission(session.access, PERMISSIONS.reply_whatsapp_conversations),
        canRecordSale: hasPermission(session.access, PERMISSIONS.confirm_orders),
        selfId: session.user.id,
      }}
      list={
        <ConversationsView
          loadError={Boolean(latest.error || attention.error)}
          initialRows={sortConversations([...byId.values()])}
          olderCursor={latestRows.length === LATEST_LIMIT ? latestRows[LATEST_LIMIT - 1].last_message_at : null}
          tabs={<WhatsAppTabs compact active="inbox" hide={hiddenWhatsAppTabs(session.access)} />}
          extra={hasPermission(session.access, PERMISSIONS.manage_whatsapp_bot) ? <RetryFallbacksButton /> : null}
        />
      }
    >
      {children}
    </ChatShell>
  );
}
