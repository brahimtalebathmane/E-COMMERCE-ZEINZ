/**
 * Business-initiated sends (order confirmations, campaigns, staff replies from
 * the admin inbox), provider- and storage-agnostic so the Node test runner
 * covers them.
 *
 * Rules:
 * - Free text (and, for staff replies, media) only while the customer's 24h
 *   service window is open (with a 10-minute safety margin for automated
 *   sends; staff replies use the exact window, WhatsApp is the judge);
 *   otherwise the approved template.
 * - If WhatsApp still answers "window closed" (131047) for the text, the
 *   template is sent instead, once.
 * - Campaigns skip customers who opted out (promotions or all messages).
 *   Transactional messages and staff replies are not skipped.
 * - Every accepted send is recorded in wa_messages with its ids, so the
 *   inbox shows it, delivery statuses update it, and an echo of it can never
 *   be mistaken for a staff reply. Staff replies (122) are recorded with
 *   sender "staff" and sent_by, which hands the chat to the team exactly like
 *   a reply from the WhatsApp Business app.
 */
import type { Recipient, SendOptions, SendResult, TemplateMessage, WhatsAppProvider } from "./provider/types.ts";

export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const WINDOW_SAFETY_MS = 10 * 60 * 1000;

export type OutboundPurpose = "order_confirmation" | "campaign" | "notification" | "staff_reply";

/** 122: a file uploaded to wa-media before the send; WhatsApp fetches it by the signed url. */
export type OutboundMedia = {
  kind: "image" | "video" | "audio";
  url: string;
  caption?: string | null;
  /** Audio only: show as a voice note (ogg/opus). */
  voice?: boolean;
  /** Stored on the message so the inbox can show it (wa-media path, mime). */
  path?: string | null;
  mime?: string | null;
};

export type OutboundRequest = {
  purpose: OutboundPurpose;
  to: Recipient;
  /** Sent only inside the 24h window. */
  text?: string | null;
  /** Sent outside the window (or when there is no text). */
  template?: TemplateMessage | null;
  /** Our reference (order id, campaign recipient id) for the provider and the record. */
  ref?: string | null;
  /** 122 (staff_reply): an image / video / audio, inside the window only. */
  media?: OutboundMedia | null;
  /** 122: quote this message (shown as a reply on the customer's phone). */
  replyToWamid?: string | null;
  /** 122 (staff_reply): the panel user who sent it (wa_messages.sent_by). */
  sentBy?: string | null;
  /** 122: extra fields kept in wa_messages.raw (voice note duration, client id of the optimistic bubble). */
  meta?: Record<string, unknown> | null;
  /** 122: what the inbox shows for a template (its body with the values), instead of "[name] values". */
  templateText?: string | null;
};

export type ConversationState = {
  lastCustomerMessageAt: string | null;
  optedOut: boolean;
  marketingOptOut: boolean;
};

export type OutboundSkip = "opted_out" | "nothing_to_send" | "no_recipient" | "window_closed";

export type OutboundChannel = "text" | "template" | "image" | "video" | "audio";

export type OutboundResult =
  | {
      ok: true;
      channel: OutboundChannel;
      providerMessageId: string;
      wamid: string | null;
      status: string;
      windowOpen: boolean;
      recorded: boolean;
      /** 122: wa_messages.id of the recorded message, when known. */
      messageId?: string | null;
    }
  | { ok: false; skipped: OutboundSkip; windowOpen: boolean }
  | {
      ok: false;
      skipped?: undefined;
      channel: OutboundChannel;
      errorCode: string | null;
      errorMessage: string;
      retryable: boolean;
      windowClosed: boolean;
    };

export interface OutboundStore {
  conversationState(recipient: Recipient): Promise<ConversationState | null>;
  /** wa_ingest_message() with kind "outbound"; may return its result ({ message_id, … }). */
  recordOutbound(payload: Record<string, unknown>): Promise<unknown>;
}

export type OutboundDeps = {
  provider: Pick<WhatsAppProvider, "sendText" | "sendTemplate"> &
    Partial<Pick<WhatsAppProvider, "sendImage" | "sendVideo" | "sendAudio">>;
  store: OutboundStore;
  now?: () => number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
};

export function isWindowOpen(lastCustomerMessageAt: string | null | undefined, nowMs: number, safetyMs = WINDOW_SAFETY_MS): boolean {
  if (!lastCustomerMessageAt) return false;
  const last = Date.parse(lastCustomerMessageAt);
  return Number.isFinite(last) && last + SERVICE_WINDOW_MS - safetyMs > nowMs;
}

/** What the inbox shows for a template message. */
export function templatePreview(t: TemplateMessage): string {
  const params = t.bodyParams.filter((p) => p.trim()).join(" · ");
  return `[${t.name}]${params ? ` ${params}` : ""}`;
}

function digitsOrNull(phone: string | null | undefined): string | null {
  const d = (phone ?? "").replace(/\D/g, "");
  return /^[0-9]{8,15}$/.test(d) ? d : null;
}

function notSupported(channel: OutboundChannel): SendResult {
  return { ok: false, errorCode: null, errorMessage: `provider cannot send ${channel}`, retryable: false, windowClosed: false };
}

async function sendMedia(provider: OutboundDeps["provider"], to: Recipient, media: OutboundMedia, opts: SendOptions | undefined): Promise<SendResult> {
  const caption = media.caption?.trim() || undefined;
  if (media.kind === "image") return provider.sendImage ? provider.sendImage(to, media.url, caption, opts) : notSupported("image");
  if (media.kind === "video") return provider.sendVideo ? provider.sendVideo(to, { url: media.url }, caption, opts) : notSupported("video");
  return provider.sendAudio ? provider.sendAudio(to, { url: media.url }, { ...opts, voice: media.voice === true }) : notSupported("audio");
}

export async function sendOutbound(req: OutboundRequest, deps: OutboundDeps): Promise<OutboundResult> {
  const now = (deps.now ?? Date.now)();
  const phone = digitsOrNull(req.to.phone);
  const userId = req.to.userId?.trim() || null;
  if (!phone && !userId) return { ok: false, skipped: "no_recipient", windowOpen: false };
  const recipient: Recipient = { phone, userId };
  const staff = req.purpose === "staff_reply";

  const state = await deps.store.conversationState(recipient);
  const windowOpen = isWindowOpen(state?.lastCustomerMessageAt, now, staff ? 0 : WINDOW_SAFETY_MS);
  if (req.purpose === "campaign" && (state?.optedOut || state?.marketingOptOut)) {
    return { ok: false, skipped: "opted_out", windowOpen };
  }

  const text = req.text?.trim() || null;
  const template = req.template ?? null;
  const media = staff ? req.media ?? null : null;
  const opts: SendOptions | undefined =
    req.ref || req.replyToWamid
      ? { ...(req.ref ? { externalId: req.ref } : {}), ...(req.replyToWamid ? { replyToWamid: req.replyToWamid } : {}) }
      : undefined;

  // A staff reply never falls back to a template on its own: the person chose what to send.
  if (staff && !windowOpen && (text || media)) return { ok: false, skipped: "window_closed", windowOpen };

  let channel: OutboundChannel;
  let result: SendResult;
  if (windowOpen && media) {
    channel = media.kind;
    result = await sendMedia(deps.provider, recipient, media, opts);
  } else if (windowOpen && text) {
    channel = "text";
    result = await deps.provider.sendText(recipient, text, opts);
    if (!result.ok && result.windowClosed && template && !staff) {
      // The window closed between our check and the send.
      channel = "template";
      result = await deps.provider.sendTemplate(recipient, template, opts);
    }
  } else if (template) {
    channel = "template";
    result = await deps.provider.sendTemplate(recipient, template, opts);
  } else {
    return { ok: false, skipped: "nothing_to_send", windowOpen };
  }

  if (!result.ok) {
    return {
      ok: false,
      channel,
      errorCode: result.errorCode,
      errorMessage: result.errorMessage,
      retryable: result.retryable,
      windowClosed: result.windowClosed,
    };
  }

  const recordText =
    channel === "text"
      ? text
      : channel === "template"
        ? req.templateText?.trim() || templatePreview(template as TemplateMessage)
        : media?.caption?.trim() || null;

  let recorded = true;
  let messageId: string | null = null;
  try {
    const out = await deps.store.recordOutbound({
      kind: "outbound",
      sender: staff ? "staff" : "system",
      wa_id: phone,
      wa_user_id: userId,
      wamid: result.wamid,
      provider_message_id: result.providerMessageId,
      type: channel,
      text: recordText,
      status: result.status,
      sent_at: new Date(now).toISOString(),
      ...(staff
        ? {
            sent_by: req.sentBy ?? null,
            reply_to_wamid: req.replyToWamid ?? null,
            media_path: media?.path ?? null,
            media_mime: media?.mime ?? null,
          }
        : {}),
      raw: {
        purpose: req.purpose,
        ref: req.ref ?? null,
        template: channel === "template" ? template?.name ?? null : null,
        ...(req.meta ?? {}),
      },
    });
    const id = out && typeof out === "object" ? (out as Record<string, unknown>).message_id : null;
    messageId = typeof id === "string" ? id : null;
  } catch (error) {
    recorded = false;
    deps.log?.("outbound: sent but could not record the message", {
      purpose: req.purpose,
      ref: req.ref ?? null,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return {
    ok: true,
    channel,
    providerMessageId: result.providerMessageId,
    wamid: result.wamid,
    status: result.status,
    windowOpen,
    recorded,
    messageId,
  };
}
