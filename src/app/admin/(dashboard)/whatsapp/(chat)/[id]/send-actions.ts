"use server";

import { assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createServiceClient } from "@/lib/supabase/service";
import { adminAr as a } from "@/locales/admin-ar";
import {
  serviceWindow,
  WA_MESSAGE_SELECT,
  type WaMessageRow,
  type WaMessageView,
} from "@/lib/whatsapp-inbox/view";
import { callWaSend, listApprovedTemplates, type WaSendResult, type WaTemplateInfo } from "@/lib/whatsapp/wa-send-client";

/**
 * 122: replying from the admin inbox. Files go browser → Supabase Storage
 * (signed upload URL, private bucket wa-media, outbound/{conversation}/…),
 * then wa-send (purpose staff_reply) sends them from the official number with
 * a one-hour signed download URL that WhatsApp fetches at send time. The
 * message is recorded as sender "staff" with sent_by, which stops the bot
 * exactly like a reply typed in the WhatsApp Business app.
 */

const t = a.whatsappChat;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEDIA_URL_TTL_SEC = 60 * 60;
const MAX_TEXT = 4096;
const MAX_CAPTION = 1024;
const MB = 1024 * 1024;

export type MediaKind = "image" | "video" | "audio";

/** What WhatsApp accepts for each kind (Cloud API limits; images are compressed in the browser first). */
const MEDIA_RULES: Record<MediaKind, { mimes: Record<string, string>; maxBytes: number }> = {
  image: { mimes: { "image/jpeg": "jpg", "image/png": "png" }, maxBytes: 5 * MB },
  video: { mimes: { "video/mp4": "mp4", "video/3gpp": "3gp" }, maxBytes: 16 * MB },
  audio: { mimes: { "audio/ogg": "ogg" }, maxBytes: 16 * MB },
};

const EXT_MIME: Record<string, { kind: MediaKind; mime: string }> = {
  jpg: { kind: "image", mime: "image/jpeg" },
  png: { kind: "image", mime: "image/png" },
  mp4: { kind: "video", mime: "video/mp4" },
  "3gp": { kind: "video", mime: "video/3gpp" },
  ogg: { kind: "audio", mime: "audio/ogg" },
};

type Fail = { ok: false; error: string };

async function replySession() {
  try {
    return await assertPermission(PERMISSIONS.reply_whatsapp_conversations);
  } catch {
    return null;
  }
}

type ConversationForSend = {
  id: string;
  wa_id: string | null;
  wa_user_id: string | null;
  last_customer_message_at: string | null;
};

/** Read with the user's own session: RLS decides whether this user sees the chat. */
async function readConversation(
  supabase: Awaited<ReturnType<typeof assertPermission>>["supabase"],
  conversationId: string,
): Promise<ConversationForSend | null> {
  if (!UUID.test(conversationId)) return null;
  const { data } = await supabase
    .from("wa_conversations")
    .select("id, wa_id, wa_user_id, last_customer_message_at")
    .eq("id", conversationId)
    .maybeSingle();
  return (data as ConversationForSend | null) ?? null;
}

async function signPaths(paths: string[]): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  if (!paths.length) return urls;
  const { data } = await createServiceClient().storage.from("wa-media").createSignedUrls(paths, MEDIA_URL_TTL_SEC);
  for (const s of data ?? []) if (s.path && s.signedUrl) urls.set(s.path, s.signedUrl);
  return urls;
}

async function withMediaUrls(rows: WaMessageRow[]): Promise<WaMessageView[]> {
  const urls = await signPaths(rows.filter((m) => m.media_status === "stored" && m.media_path).map((m) => m.media_path as string));
  return rows.map((m) => ({ ...m, media_url: m.media_path ? urls.get(m.media_path) ?? null : null }));
}

// ------------------------------------------------------------------ upload

export type UploadUrlResult = { ok: true; path: string; signedUrl: string; token: string } | Fail;

export async function createUploadUrlAction(
  conversationId: string,
  kind: MediaKind,
  mime: string,
  size: number,
): Promise<UploadUrlResult> {
  const session = await replySession();
  if (!session) return { ok: false, error: t.errPermission };
  const conversation = await readConversation(session.supabase, conversationId);
  if (!conversation) return { ok: false, error: t.errSend };

  const rules = MEDIA_RULES[kind];
  const baseMime = (mime ?? "").split(";")[0].trim().toLowerCase();
  const ext = rules?.mimes[baseMime];
  if (!rules || !ext) return { ok: false, error: t.errFormat };
  if (!Number.isFinite(size) || size <= 0 || size > rules.maxBytes) return { ok: false, error: t.errSize };

  const path = `outbound/${conversation.id}/${crypto.randomUUID()}.${ext}`;
  const { data, error } = await createServiceClient().storage.from("wa-media").createSignedUploadUrl(path);
  if (error || !data) return { ok: false, error: t.errUpload };
  return { ok: true, path: data.path, signedUrl: data.signedUrl, token: data.token };
}

// ------------------------------------------------------------------ send

export type SendInput = {
  text?: string | null;
  media?: { kind: MediaKind; path: string; caption?: string | null; durationSec?: number | null } | null;
  replyToWamid?: string | null;
  /** Links the optimistic bubble to the recorded message. */
  clientId: string;
};

export type SendMessageResult = { ok: true; message: WaMessageView | null; wamid: string | null } | Fail;

function sendError(result: WaSendResult): string {
  if (!result.ok && result.skipped === "window_closed") return t.errWindowClosed;
  if (!result.ok && result.skipped === "no_recipient") return t.errNoNumber;
  if (!result.ok && result.skipped === "opted_out") return t.errOptedOut;
  if (!result.ok && !result.skipped && result.windowClosed) return t.errWindowClosed;
  if (!result.ok && !result.skipped && /format|mime|type|unsupported|131053/i.test(`${result.errorCode ?? ""} ${result.errorMessage}`)) {
    return t.errFormat;
  }
  if (!result.ok && !result.skipped && /size|too large|large/i.test(result.errorMessage)) return t.errSize;
  return t.errSend;
}

async function readRecorded(
  supabase: Awaited<ReturnType<typeof assertPermission>>["supabase"],
  messageId: string | null | undefined,
): Promise<WaMessageView | null> {
  if (!messageId) return null;
  const { data } = await supabase.from("wa_messages").select(WA_MESSAGE_SELECT).eq("id", messageId).maybeSingle();
  if (!data) return null;
  const [view] = await withMediaUrls([data as unknown as WaMessageRow]);
  return view ?? null;
}

export async function sendMessageAction(conversationId: string, input: SendInput): Promise<SendMessageResult> {
  try {
    const session = await replySession();
    if (!session) return { ok: false, error: t.errPermission };
    const conversation = await readConversation(session.supabase, conversationId);
    if (!conversation) return { ok: false, error: t.errSend };
    if (!conversation.wa_id && !conversation.wa_user_id) return { ok: false, error: t.errNoNumber };
    if (!serviceWindow(conversation, Date.now()).open) return { ok: false, error: t.errWindowClosed };

    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (text.length > MAX_TEXT) return { ok: false, error: t.errSize };

    let media: Record<string, unknown> | null = null;
    if (input.media) {
      const path = String(input.media.path ?? "");
      const prefix = `outbound/${conversation.id}/`;
      const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";
      const info = EXT_MIME[ext];
      if (!path.startsWith(prefix) || !UUID.test(path.slice(prefix.length, prefix.length + 36)) || !info || info.kind !== input.media.kind) {
        return { ok: false, error: t.errFormat };
      }
      const caption = (input.media.caption ?? "").trim();
      if (caption.length > MAX_CAPTION) return { ok: false, error: t.errSize };
      const { data: signed, error } = await createServiceClient().storage.from("wa-media").createSignedUrl(path, MEDIA_URL_TTL_SEC);
      if (error || !signed?.signedUrl) return { ok: false, error: t.errUpload };
      media = {
        kind: info.kind,
        url: signed.signedUrl,
        caption: info.kind === "audio" ? null : caption || null,
        voice: info.kind === "audio",
        path,
        mime: info.mime,
      };
    } else if (!text) {
      return { ok: false, error: t.errSend };
    }

    const duration = Number(input.media?.durationSec);
    const { result } = await callWaSend<{ result: WaSendResult & { messageId?: string | null } }>(
      {
        action: "send",
        purpose: "staff_reply",
        to: { phone: conversation.wa_id, userId: conversation.wa_user_id },
        text: media ? null : text,
        media,
        replyToWamid: typeof input.replyToWamid === "string" && input.replyToWamid ? input.replyToWamid : null,
        sentBy: session.user.id,
        ref: `staff:${String(input.clientId ?? "").slice(0, 64)}`,
        meta: {
          client_id: String(input.clientId ?? "").slice(0, 64),
          ...(Number.isFinite(duration) && duration > 0 ? { duration_sec: duration } : {}),
        },
      },
      60_000,
    );
    if (!result.ok) return { ok: false, error: sendError(result) };
    return { ok: true, message: await readRecorded(session.supabase, result.messageId), wamid: result.wamid };
  } catch {
    return { ok: false, error: t.errSend };
  }
}

// ------------------------------------------------------------------ templates

export type TemplatesResult = { ok: true; templates: WaTemplateInfo[] } | Fail;

export async function listTemplatesAction(): Promise<TemplatesResult> {
  const session = await replySession();
  if (!session) return { ok: false, error: t.errPermission };
  try {
    const templates = await listApprovedTemplates();
    return { ok: true, templates: templates.filter((x) => x.status === "APPROVED") };
  } catch {
    return { ok: false, error: t.templatesError };
  }
}

export async function sendTemplateAction(
  conversationId: string,
  templateName: string,
  language: string,
  bodyParams: string[],
  clientId: string,
): Promise<SendMessageResult> {
  try {
    const session = await replySession();
    if (!session) return { ok: false, error: t.errPermission };
    const conversation = await readConversation(session.supabase, conversationId);
    if (!conversation) return { ok: false, error: t.errSend };
    if (!conversation.wa_id && !conversation.wa_user_id) return { ok: false, error: t.errNoNumber };

    const templates = await listApprovedTemplates();
    const tpl = templates.find((x) => x.name === templateName && x.language === language && x.status === "APPROVED");
    if (!tpl) return { ok: false, error: t.templatesError };
    if (tpl.headerFormat && tpl.headerFormat !== "TEXT") return { ok: false, error: t.templateNeedsHeader };
    const params = (Array.isArray(bodyParams) ? bodyParams : []).slice(0, tpl.bodyParamCount).map((p) => String(p ?? "").trim());
    if (params.length !== tpl.bodyParamCount || params.some((p) => !p)) return { ok: false, error: t.errSend };
    const templateText = (tpl.body ?? `[${tpl.name}]`).replace(/\{\{(\d+)\}\}/g, (_, n: string) => params[Number(n) - 1] ?? "");

    const { result } = await callWaSend<{ result: WaSendResult & { messageId?: string | null } }>(
      {
        action: "send",
        purpose: "staff_reply",
        to: { phone: conversation.wa_id, userId: conversation.wa_user_id },
        template: { name: tpl.name, language: tpl.language, bodyParams: params },
        templateText,
        sentBy: session.user.id,
        ref: `staff:${String(clientId ?? "").slice(0, 64)}`,
        meta: { client_id: String(clientId ?? "").slice(0, 64) },
      },
      60_000,
    );
    if (!result.ok) return { ok: false, error: sendError(result) };
    return { ok: true, message: await readRecorded(session.supabase, result.messageId), wamid: result.wamid };
  } catch {
    return { ok: false, error: t.errSend };
  }
}

// ------------------------------------------------------------------ media urls

/** Signed URLs for media messages that arrived over realtime (RLS checked first). */
export async function signMediaAction(messageIds: string[]): Promise<Record<string, string>> {
  const session = await assertPermission(PERMISSIONS.view_whatsapp_conversations).catch(() => null);
  if (!session) return {};
  const ids = (Array.isArray(messageIds) ? messageIds : []).filter((id) => UUID.test(id)).slice(0, 50);
  if (!ids.length) return {};
  const { data } = await session.supabase.from("wa_messages").select("id, media_path, media_status").in("id", ids);
  const rows = ((data ?? []) as Array<{ id: string; media_path: string | null; media_status: string | null }>).filter(
    (r) => r.media_status === "stored" && r.media_path,
  );
  const urls = await signPaths(rows.map((r) => r.media_path as string));
  const out: Record<string, string> = {};
  for (const r of rows) {
    const u = urls.get(r.media_path as string);
    if (u) out[r.id] = u;
  }
  return out;
}
