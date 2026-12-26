/**
 * The WhatsApp provider boundary.
 *
 * Everything outside `provider/<name>.ts` speaks only these types. Switching
 * from YCloud to another provider means writing one new adapter file that
 * implements `WhatsAppProvider`; nothing else may know which provider is used.
 *
 * Runtime-neutral on purpose (no Deno or Node APIs, only fetch and WebCrypto):
 * the Edge Function runs it on Deno, the repo's Node test runner tests it.
 */

/** The request as received, before anything parsed it. The body is the exact bytes: signatures are computed over them. */
export type WebhookRequest = {
  rawBody: Uint8Array;
  headers: Headers;
};

/** The provider's event wrapper: enough to store and deduplicate an event before parsing it. */
export type WebhookEnvelope = {
  /** Provider event id. A redelivery of the same event carries the same id. */
  eventId: string;
  /** Provider event type, kept verbatim for storage and diagnostics. */
  eventType: string;
  occurredAt: string | null;
  /** History sync and other bulk imports: queued and ingested slowly, never in the request. */
  bulk?: boolean;
};

/** Who the customer is. WhatsApp may omit the phone and send only a user id (usernames). */
export type Customer = {
  /** E.164 digits without "+", e.g. "22233713957"; null when WhatsApp sent no phone. */
  phone: string | null;
  /** WhatsApp business-scoped user id; null when absent. */
  userId: string | null;
  /** WhatsApp profile name, only on messages the customer sent. */
  name: string | null;
};

export type NormalizedMedia = {
  /** Opaque reference passed back to `downloadMedia`. */
  ref: string;
  mimeType: string | null;
  caption: string | null;
  filename: string | null;
};

/** Click-to-WhatsApp ad referral, as attached to the first message after an ad click. */
export type NormalizedReferral = {
  ctwaClid: string | null;
  sourceId: string | null;
  sourceUrl: string | null;
  sourceType: string | null;
  headline: string | null;
  /** The referral object exactly as the provider sent it. */
  raw: Record<string, unknown>;
};

/**
 * inbound = a live customer message; echo = sent by staff from the WhatsApp
 * Business app (coexistence); history = imported from the app's history sync
 * (context only — never triggers anything, never opens a 24h window).
 */
export type MessageKind = "inbound" | "echo" | "history";

export type NormalizedMessage = {
  kind: MessageKind;
  direction: "in" | "out";
  customer: Customer;
  /** Provider message id. */
  providerMessageId: string | null;
  /** WhatsApp message id (wamid). */
  wamid: string | null;
  /** WhatsApp message type: text, image, audio, video, document, sticker, location, … */
  type: string;
  /** Text body, caption, or a readable rendering (location, button, reaction…). */
  text: string | null;
  media: NormalizedMedia | null;
  referral: NormalizedReferral | null;
  replyToWamid: string | null;
  /** Payload of a tapped template quick-reply button (inbound type "button"), or the id of a tapped interactive reply button / list row (type "interactive"), else null. */
  buttonPayload: string | null;
  /** ISO time WhatsApp says the message was sent. */
  sentAt: string;
  /**
   * WhatsApp delivered a placeholder (type "unsupported", error 131060 "This
   * message is unavailable"); the real message with the same wamid usually
   * follows ~10 s later (typical for the first message after an ad click).
   */
  unavailable?: boolean;
  /** The provider's message object, stored as-is for diagnostics. Never read outside the adapter. */
  raw: Record<string, unknown>;
};

export type DeliveryStatus = "accepted" | "sent" | "delivered" | "read" | "failed";

export type NormalizedStatus = {
  providerMessageId: string | null;
  wamid: string | null;
  status: DeliveryStatus;
  at: string | null;
  /** "<code> <message>" when failed. */
  error: string | null;
};

export type NormalizedEvent =
  | { kind: "message"; message: NormalizedMessage }
  | { kind: "status"; status: NormalizedStatus }
  | { kind: "ignored"; reason: string };

/** Where a message goes. `phone` is preferred; `userId` is used when there is no phone. */
export type Recipient = {
  phone: string | null;
  userId: string | null;
};

export type SendOptions = {
  /** Quote a previous message. */
  replyToWamid?: string;
  /** Our own reference, echoed back by the provider where it supports it. */
  externalId?: string;
};

export type SendResult =
  | { ok: true; providerMessageId: string; wamid: string | null; status: string }
  | {
      ok: false;
      errorCode: string | null;
      errorMessage: string;
      /** Worth one retry (rate limit, 5xx, network). */
      retryable: boolean;
      /** The 24h customer service window is closed: only a template can be sent. */
      windowClosed: boolean;
    };

export type DownloadedMedia = {
  bytes: Uint8Array;
  mimeType: string | null;
};

/** An approved WhatsApp template to send, with its variable values. */
export type TemplateMessage = {
  name: string;
  /** Template language code, e.g. "ar". */
  language: string;
  /** Values for {{1}}, {{2}}, … of the body, in order. */
  bodyParams: string[];
  /** For templates whose header is an image. */
  headerImageUrl?: string | null;
  /** 141: for templates whose header is a video (MP4, H.264, ≤ 16 MB). */
  headerVideoUrl?: string | null;
  /** 118: for templates whose header is a document (PDF). */
  headerDocument?: { url: string; filename: string } | null;
  /** Payloads for the template's quick-reply buttons, by button index (0, 1, …). */
  quickReplyPayloads?: string[];
  /** The value of the template's COPY_CODE button ("copy code"), with that button's index (default 0). */
  copyCode?: { code: string; index?: number } | null;
};

/** WhatsApp interactive message: up to 3 reply buttons, or a list of up to 10 rows. */
export type InteractiveMessage =
  | { type: "buttons"; body: string; buttons: Array<{ id: string; title: string }>; footer?: string | null }
  | {
      type: "list";
      body: string;
      /** The button that opens the list (≤ 20 characters). */
      button: string;
      rows: Array<{ id: string; title: string; description?: string | null }>;
      sectionTitle?: string | null;
      footer?: string | null;
    };

/** An interactive message without its body text (the body is given apart). */
export type InteractiveSpec = InteractiveMessage extends infer T ? (T extends unknown ? Omit<T, "body"> : never) : never;

/** A template as the provider reports it (only what the admin and the sender need). */
export type TemplateInfo = {
  name: string;
  language: string;
  /** MARKETING, UTILITY or AUTHENTICATION. */
  category: string;
  /** APPROVED, PENDING, REJECTED, PAUSED, … */
  status: string;
  /** TEXT, IMAGE, VIDEO, DOCUMENT, … or null when there is no header. */
  headerFormat: string | null;
  body: string | null;
  footer: string | null;
  buttons: Array<{ type: string; text: string | null }>;
  /** Number of distinct {{n}} variables in the body. */
  bodyParamCount: number;
};

/** A template to submit for WhatsApp review. */
export type TemplateDefinition = {
  name: string;
  language: string;
  category: "MARKETING" | "UTILITY";
  /** Optional image header, with a public sample image (.jpg/.jpeg/.png). */
  headerImageExampleUrl?: string | null;
  /** 141: a video header, with a public sample MP4. */
  headerVideoExampleUrl?: string | null;
  /** 118: a document header, with a sample PDF WhatsApp can download. */
  headerDocumentExampleUrl?: string | null;
  body: string;
  /** One sample value per body variable, in order. */
  bodyExamples: string[];
  footer?: string | null;
  quickReplies?: string[];
  /** A COPY_CODE button (WhatsApp sets its text), with a sample code. MARKETING only. */
  copyCodeExample?: string | null;
};

export type CreateTemplateResult =
  | { ok: true; status: string; reason: string | null }
  | { ok: false; error: string };

/** The business number's standing with WhatsApp. */
export type NumberStatus = {
  phoneNumber: string | null;
  /** CONNECTED, FLAGGED, RATE_LIMITED, … */
  status: string | null;
  /** GREEN, YELLOW, RED, UNKNOWN. */
  qualityRating: string | null;
  /** Business-initiated conversations per 24 h, e.g. TIER_250, TIER_1K. */
  messagingLimit: string | null;
  verifiedName: string | null;
};

export interface WhatsAppProvider {
  readonly name: string;
  /** True only for a request the provider really signed, recently. */
  verifySignature(req: WebhookRequest, nowMs?: number): Promise<boolean>;
  /** The event id/type, or null when the body is not one of this provider's events. */
  readEnvelope(rawBody: string): WebhookEnvelope | null;
  /** Every message / status the event carries, normalized. Never throws on unknown shapes: returns `ignored`. */
  parseWebhook(rawBody: string): NormalizedEvent[];
  sendText(to: Recipient, text: string, opts?: SendOptions): Promise<SendResult>;
  sendImage(to: Recipient, imageUrl: string, caption?: string, opts?: SendOptions): Promise<SendResult>;
  /** A video (≤ 16 MB) by provider media id when there is one, else by link. */
  sendVideo?(to: Recipient, video: { url: string; mediaId?: string | null }, caption?: string, opts?: SendOptions): Promise<SendResult>;
  /**
   * 122: an audio file by link (or provider media id). voice=true asks WhatsApp to
   * show it as a voice note (needs OGG/OPUS mono); providers that refuse the flag
   * resend without it (an ogg/opus file still shows as a voice note).
   */
  sendAudio?(to: Recipient, audio: { url?: string; mediaId?: string | null }, opts?: SendOptions & { voice?: boolean }): Promise<SendResult>;
  /** A document (PDF) by link (only inside the 24 h window). */
  sendDocument?(to: Recipient, document: { url: string; filename: string }, caption?: string, opts?: SendOptions): Promise<SendResult>;
  sendTemplate(to: Recipient, template: TemplateMessage, opts?: SendOptions): Promise<SendResult>;
  /** Reply buttons or a list (only inside the 24 h window). */
  sendInteractive?(to: Recipient, message: InteractiveMessage, opts?: SendOptions): Promise<SendResult>;
  /** Marks the inbound message read and shows "typing…" (dismissed on our reply or after 25 s). Never throws. */
  typing?(inboundWamid: string): Promise<boolean>;
  /** Downloads inbound media by the reference `parseWebhook` returned. */
  downloadMedia(mediaRef: string): Promise<DownloadedMedia>;
  /** Templates of the business account, optionally only those with one of these statuses. */
  listTemplates(statuses?: string[]): Promise<TemplateInfo[]>;
  /** The business number's status, quality and messaging limit; null when the provider does not list it. */
  getNumberStatus(): Promise<NumberStatus | null>;
  /** Submits a template for WhatsApp review on the business number's account. */
  createTemplate(def: TemplateDefinition): Promise<CreateTemplateResult>;
}
