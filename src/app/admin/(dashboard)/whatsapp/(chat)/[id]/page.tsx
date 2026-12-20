import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { getAdminSession } from "@/lib/auth/admin";
import { hasPermission, PERMISSIONS } from "@/lib/auth/permissions";
import {
  WA_CONVERSATION_SELECT,
  WA_MESSAGE_SELECT,
  type WaConversationRow,
  type WaMessageRow,
  type WaMessageView,
} from "@/lib/whatsapp-inbox/view";
import { ConversationView, type LinkedOrder } from "./ConversationView";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

/** The newest 40 on open; older ones load on scroll up (message-actions.ts). */
const MESSAGE_LIMIT = 40;
const MEDIA_URL_TTL_SEC = 60 * 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Props = { params: Promise<{ id: string }> };

export default async function WhatsAppConversationPage({ params }: Props) {
  await enforceAdminRoute();
  const { id } = await params;
  if (!UUID.test(id)) notFound();

  // Read with the user's session: RLS (view_whatsapp_conversations) applies.
  const [supabase, session] = await Promise.all([createClient(), getAdminSession()]);
  const [{ data: conversation }, { data: newestFirst }, { data: orderRow }] = await Promise.all([
    supabase.from("wa_conversations").select(WA_CONVERSATION_SELECT).eq("id", id).maybeSingle(),
    supabase
      .from("wa_messages")
      .select(WA_MESSAGE_SELECT)
      .eq("conversation_id", id)
      .order("sent_at", { ascending: false })
      .limit(MESSAGE_LIMIT),
    // The latest order of this chat (RLS: only users who may see orders get one).
    supabase
      .from("orders")
      .select("id, short_code, status")
      .eq("wa_conversation_id", id)
      .is("deleted_at", null)
      .order("ordered_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);
  if (!conversation) notFound();
  const messages = ((newestFirst ?? []) as unknown as WaMessageRow[]).reverse();

  // The bucket is private: signed URLs, created only after RLS let this user
  // read the conversation.
  const service = createServiceClient();
  const paths = messages.filter((m) => m.media_status === "stored" && m.media_path).map((m) => m.media_path as string);
  const senderIds = [...new Set(messages.map((m) => m.sent_by).filter((v): v is string => Boolean(v)))];
  const [signedRes, namesRes] = await Promise.all([
    paths.length ? service.storage.from("wa-media").createSignedUrls(paths, MEDIA_URL_TTL_SEC) : Promise.resolve({ data: [] }),
    // Names of the staff who replied from the inbox (and of the current user, for new replies).
    service
      .from("profiles")
      .select("id, display_name, email")
      .in("id", [...senderIds, ...(session?.user.id ? [session.user.id] : [])]),
  ]);
  const urls = new Map<string, string>();
  for (const s of (signedRes.data ?? []) as Array<{ path: string | null; signedUrl: string | null }>) {
    if (s.path && s.signedUrl) urls.set(s.path, s.signedUrl);
  }
  const views: WaMessageView[] = messages.map((m) => ({ ...m, media_url: m.media_path ? urls.get(m.media_path) ?? null : null }));
  const staffNames: Record<string, string> = {};
  for (const p of (namesRes.data ?? []) as Array<{ id: string; display_name: string | null; email: string | null }>) {
    staffNames[p.id] = p.display_name?.trim() || p.email?.split("@")[0] || "";
  }

  const access = session?.access;
  return (
    <ConversationView
      key={id}
      conversation={conversation as WaConversationRow}
      messages={views}
      truncated={messages.length === MESSAGE_LIMIT}
      canReply={access ? hasPermission(access, PERMISSIONS.reply_whatsapp_conversations) : false}
      canRecordSale={access ? hasPermission(access, PERMISSIONS.confirm_orders) : false}
      staffNames={staffNames}
      selfId={session?.user.id ?? null}
      order={(orderRow as LinkedOrder | null) ?? null}
    />
  );
}
