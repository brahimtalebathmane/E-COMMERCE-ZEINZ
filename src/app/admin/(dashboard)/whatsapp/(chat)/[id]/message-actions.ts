"use server";

import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { WA_MESSAGE_SELECT, type WaMessageRow, type WaMessageView } from "@/lib/whatsapp-inbox/view";

/** Messages per read: the newest on open, older ones on scroll up. */
const WA_MESSAGES_PAGE = 40;
const MEDIA_URL_TTL_SEC = 60 * 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Signs private media URLs (wa-media bucket) for messages the user's own
 * session was allowed to read (RLS on wa_messages ran first).
 */
async function withMediaUrls(messages: WaMessageRow[]): Promise<WaMessageView[]> {
  const paths = messages.filter((m) => m.media_status === "stored" && m.media_path).map((m) => m.media_path as string);
  const urls = new Map<string, string>();
  if (paths.length) {
    const { data: signed } = await createServiceClient().storage.from("wa-media").createSignedUrls(paths, MEDIA_URL_TTL_SEC);
    for (const s of signed ?? []) if (s.path && s.signedUrl) urls.set(s.path, s.signedUrl);
  }
  return messages.map((m) => ({ ...m, media_url: m.media_path ? urls.get(m.media_path) ?? null : null }));
}

/** The 40 messages before `beforeSentAt`, oldest first. */
export async function loadOlderMessagesAction(
  conversationId: string,
  beforeSentAt: string,
): Promise<{ messages: WaMessageView[]; more: boolean; error: string | null }> {
  const { supabase } = await assertPermission(PERMISSIONS.view_whatsapp_conversations);
  if (!UUID.test(conversationId) || Number.isNaN(new Date(beforeSentAt).getTime())) {
    return { messages: [], more: false, error: "invalid" };
  }
  const { data, error } = await supabase
    .from("wa_messages")
    .select(WA_MESSAGE_SELECT)
    .eq("conversation_id", conversationId)
    .lt("sent_at", beforeSentAt)
    .order("sent_at", { ascending: false })
    .limit(WA_MESSAGES_PAGE);
  if (error) return { messages: [], more: false, error: error.message };
  const rows = ((data ?? []) as WaMessageRow[]).reverse();
  return { messages: await withMediaUrls(rows), more: rows.length === WA_MESSAGES_PAGE, error: null };
}

/**
 * The newest 40 messages, oldest first: the catch-up after the tab was hidden
 * (the Realtime channel is closed while hidden).
 */
export async function loadLatestMessagesAction(
  conversationId: string,
): Promise<{ messages: WaMessageView[]; error: string | null }> {
  const { supabase } = await assertPermission(PERMISSIONS.view_whatsapp_conversations);
  if (!UUID.test(conversationId)) return { messages: [], error: "invalid" };
  const { data, error } = await supabase
    .from("wa_messages")
    .select(WA_MESSAGE_SELECT)
    .eq("conversation_id", conversationId)
    .order("sent_at", { ascending: false })
    .limit(WA_MESSAGES_PAGE);
  if (error) return { messages: [], error: error.message };
  const rows = ((data ?? []) as WaMessageRow[]).reverse();
  return { messages: await withMediaUrls(rows), error: null };
}

/**
 * Display names of the staff who wrote in a chat (and of the current user):
 * read after the messages are on screen. Only for users who may read chats.
 */
export async function staffNamesAction(ids: string[]): Promise<Record<string, string>> {
  const session = await assertPermission(PERMISSIONS.view_whatsapp_conversations).catch(() => null);
  if (!session) return {};
  const wanted = [...new Set([...(Array.isArray(ids) ? ids : []), session.user.id])].filter((id) => UUID.test(id)).slice(0, 50);
  const { data } = await createServiceClient().from("profiles").select("id, display_name, email").in("id", wanted);
  const out: Record<string, string> = {};
  for (const p of (data ?? []) as Array<{ id: string; display_name: string | null; email: string | null }>) {
    out[p.id] = p.display_name?.trim() || p.email?.split("@")[0] || "";
  }
  return out;
}
