import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import {
  WA_CONVERSATION_SELECT,
  WA_MESSAGE_SELECT,
  type WaConversationRow,
  type WaMessageRow,
  type WaMessageView,
} from "@/lib/whatsapp-inbox/view";
import { ConversationView } from "./ConversationView";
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
  const supabase = await createClient();
  const [{ data: conversation }, { data: newestFirst }] = await Promise.all([
    supabase.from("wa_conversations").select(WA_CONVERSATION_SELECT).eq("id", id).maybeSingle(),
    supabase
      .from("wa_messages")
      .select(WA_MESSAGE_SELECT)
      .eq("conversation_id", id)
      .order("sent_at", { ascending: false })
      .limit(MESSAGE_LIMIT),
  ]);
  if (!conversation) notFound();
  const messages = ((newestFirst ?? []) as WaMessageRow[]).reverse();

  // The bucket is private: signed URLs, created only after RLS let this user
  // read the conversation.
  const paths = messages.filter((m) => m.media_status === "stored" && m.media_path).map((m) => m.media_path as string);
  const urls = new Map<string, string>();
  if (paths.length) {
    const { data: signed } = await createServiceClient().storage.from("wa-media").createSignedUrls(paths, MEDIA_URL_TTL_SEC);
    for (const s of signed ?? []) if (s.path && s.signedUrl) urls.set(s.path, s.signedUrl);
  }
  const views: WaMessageView[] = messages.map((m) => ({ ...m, media_url: m.media_path ? urls.get(m.media_path) ?? null : null }));

  return (
    <ConversationView
      conversation={conversation as WaConversationRow}
      messages={views}
      truncated={messages.length === MESSAGE_LIMIT}
      limit={MESSAGE_LIMIT}
    />
  );
}
