import { createClient } from "@/lib/supabase/server";
import { assertPermission } from "@/lib/auth/admin";
import { hasPermission, PERMISSIONS } from "@/lib/auth/permissions";
import { adminAr as a } from "@/locales/admin-ar";
import { hiddenWhatsAppTabs, WhatsAppTabs } from "./WhatsAppTabs";
import { AdminCard, AdminPageHeader } from "@/components/admin/ui";
import { sortConversations, WA_CONVERSATION_SELECT, type WaConversationRow } from "@/lib/whatsapp-inbox/view";
import { ConversationsView } from "./ConversationsView";
import { RetryFallbacksButton } from "./RetryFallbacksButton";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

/** The newest 30 on open; older ones load on scroll (ConversationsView). */
const LATEST_LIMIT = 30;

export default async function WhatsAppInboxPage() {
  await enforceAdminRoute();
  const session = await assertPermission(PERMISSIONS.view_whatsapp_conversations);
  const tabs = <WhatsAppTabs active="inbox" hide={hiddenWhatsAppTabs(session.access)} />;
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

  if (latest.error || attention.error) {
    return (
      <div className="space-y-6">
        <AdminPageHeader title={a.whatsappInbox.title} subtitle={a.whatsappInbox.subtitle} />
        {tabs}
        <AdminCard>
          <p className="text-sm text-[var(--danger)]">{a.whatsappInbox.loadError}</p>
        </AdminCard>
      </div>
    );
  }

  const byId = new Map<string, WaConversationRow>();
  for (const row of [...(latest.data ?? []), ...(attention.data ?? [])] as WaConversationRow[]) byId.set(row.id, row);

  return (
    <div className="space-y-6">
      <AdminPageHeader title={a.whatsappInbox.title} subtitle={a.whatsappInbox.subtitle} />
      {tabs}
      {hasPermission(session.access, PERMISSIONS.manage_whatsapp_bot) ? <RetryFallbacksButton /> : null}
      <ConversationsView
        initialRows={sortConversations([...byId.values()])}
        olderCursor={
          (latest.data ?? []).length === LATEST_LIMIT
            ? ((latest.data ?? [])[LATEST_LIMIT - 1] as WaConversationRow).last_message_at
            : null
        }
      />
    </div>
  );
}
