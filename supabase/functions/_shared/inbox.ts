/**
 * Turns normalized provider events into rows: conversations, messages, media,
 * delivery statuses. Provider-agnostic and storage-agnostic (the store is
 * injected), so the Node test runner covers it without Deno or a database.
 *
 * Nothing here sends a message; the webhook starts the bot from the outcomes.
 */
import type { NormalizedEvent, NormalizedMessage, NormalizedStatus, WhatsAppProvider } from "./provider/types.ts";

/** Storage bucket for customer and staff media (private; see migration 085). */
export const MEDIA_BUCKET = "wa-media";

/** Larger media is not copied (WhatsApp allows up to 100 MB documents; Edge Functions have little memory). */
export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;

/**
 * inserted: a new row. upgraded (107): the stored row was an "unsupported"
 * placeholder and this event is its real version (same wamid) — treated like a
 * new message (the bot runs, media is copied).
 */
export type IngestResult = { conversationId: string; messageId: string; inserted: boolean; upgraded?: boolean };

export type MediaPatch = {
  media_path: string | null;
  media_status: "stored" | "failed" | "skipped";
  media_mime: string | null;
  error: string | null;
};

export interface InboxStore {
  /** wa_ingest_message(): atomic and idempotent by wamid / provider id. */
  ingestMessage(payload: Record<string, unknown>): Promise<IngestResult>;
  /** wa_apply_message_status(): returns the number of messages changed (0 when unknown or older). */
  applyStatus(status: NormalizedStatus): Promise<number>;
  setMedia(messageId: string, patch: MediaPatch): Promise<void>;
  uploadMedia(path: string, bytes: Uint8Array, mimeType: string): Promise<void>;
}

export type InboxDeps = {
  store: InboxStore;
  provider: Pick<WhatsAppProvider, "downloadMedia">;
  /** Hours the bot stays silent after a staff reply from the app. */
  takeoverHours: number;
};

export type EventOutcome =
  | {
      kind: "message";
      inserted: boolean;
      /** The stored "unsupported" placeholder was replaced by this real version (107). */
      upgraded?: boolean;
      /** A 131060 "unavailable" placeholder: the real version usually follows with the same wamid. */
      unavailable?: boolean;
      messageKind: NormalizedMessage["kind"];
      /** The customer's WhatsApp number (digits), when known. */
      waId?: string | null;
      conversationId: string;
      messageId: string;
      sentAt: string;
      media?: MediaPatch["media_status"];
      /** Id of a tapped button / list row (automation routing), else null. */
      buttonPayload?: string | null;
    }
  | { kind: "status"; changed: number }
  | { kind: "ignored"; reason: string };

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/amr": "amr",
  "video/mp4": "mp4",
  "video/3gpp": "3gp",
  "application/pdf": "pdf",
};

export function extensionFor(mimeType: string | null): string {
  if (!mimeType) return "bin";
  const base = mimeType.split(";")[0].trim().toLowerCase();
  return EXTENSIONS[base] ?? "bin";
}

/** The jsonb argument of wa_ingest_message(). */
export function ingestPayload(m: NormalizedMessage, takeoverHours: number): Record<string, unknown> {
  return {
    kind: m.kind,
    direction: m.direction,
    wa_id: m.customer.phone,
    wa_user_id: m.customer.userId,
    customer_name: m.customer.name,
    wamid: m.wamid,
    provider_message_id: m.providerMessageId,
    type: m.type,
    text: m.text,
    media_mime: m.media?.mimeType ?? null,
    has_media: m.media != null,
    reply_to_wamid: m.replyToWamid,
    button_payload: m.buttonPayload,
    sent_at: m.sentAt,
    raw: m.raw,
    referral: m.referral ? m.referral.raw : null,
    takeover_hours: takeoverHours,
  };
}

async function storeMedia(deps: InboxDeps, m: NormalizedMessage, ids: IngestResult): Promise<MediaPatch["media_status"]> {
  if (!m.media) return "skipped";
  let patch: MediaPatch;
  try {
    const file = await deps.provider.downloadMedia(m.media.ref);
    const mime = file.mimeType ?? m.media.mimeType ?? "application/octet-stream";
    if (file.bytes.length > MAX_MEDIA_BYTES) {
      patch = { media_path: null, media_status: "skipped", media_mime: mime, error: `media too large (${file.bytes.length} bytes)` };
    } else {
      const path = `${ids.conversationId}/${ids.messageId}.${extensionFor(mime)}`;
      await deps.store.uploadMedia(path, file.bytes, mime);
      patch = { media_path: path, media_status: "stored", media_mime: mime, error: null };
    }
  } catch (error) {
    patch = {
      media_path: null,
      media_status: "failed",
      media_mime: m.media.mimeType,
      error: `media: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
    };
  }
  await deps.store.setMedia(ids.messageId, patch);
  return patch.media_status;
}

/**
 * Applies one normalized event. Throws only on a storage error (so the
 * webhook event stays unprocessed and is retried); a media download failure
 * is recorded on the message instead.
 */
export async function processEvent(event: NormalizedEvent, deps: InboxDeps): Promise<EventOutcome> {
  if (event.kind === "ignored") return event;
  if (event.kind === "status") {
    return { kind: "status", changed: await deps.store.applyStatus(event.status) };
  }
  const m = event.message;
  const ids = await deps.store.ingestMessage(ingestPayload(m, deps.takeoverHours));
  const outcome: EventOutcome = {
    kind: "message",
    inserted: ids.inserted,
    ...(ids.upgraded ? { upgraded: true } : {}),
    ...(m.unavailable ? { unavailable: true } : {}),
    messageKind: m.kind,
    waId: m.customer.phone,
    conversationId: ids.conversationId,
    messageId: ids.messageId,
    sentAt: m.sentAt,
    buttonPayload: m.buttonPayload,
  };
  // History media is not copied (migration 085 marks it skipped); a
  // redelivered message already had its media handled the first time
  // (an upgraded placeholder never had any).
  if ((ids.inserted || ids.upgraded) && m.media && m.kind !== "history") {
    outcome.media = await storeMedia(deps, m, ids);
  }
  return outcome;
}
