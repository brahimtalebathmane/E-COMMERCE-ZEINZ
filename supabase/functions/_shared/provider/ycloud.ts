/**
 * YCloud adapter — the ONLY file that knows the provider is YCloud.
 *
 * YCloud is used strictly as a pipe: send/receive WhatsApp messages through its
 * API and webhooks. None of its AI agent, inbox, contacts, campaigns or CTWA
 * tracking features are used.
 *
 * Shapes follow docs.ycloud.com (read 2026-11-26):
 * - Signature: header `YCloud-Signature: t=<unix seconds>,s=<hex>`; HMAC-SHA256
 *   with the endpoint secret over `<t>.<exact raw body>`; constant-time
 *   comparison; 300 s tolerance (the docs' own policy).
 * - Envelope: { id, type, apiVersion, createTime, <payload key> }.
 *   whatsapp.inbound_message.received → `whatsappInboundMessage`;
 *   whatsapp.smb.message.echoes / whatsapp.message.updated → `whatsappMessage`;
 *   whatsapp.smb.history → `whatsappInboundMessage` (customer → us) or
 *   `whatsappMessage` (us → customer), or neither (progress-only chunk).
 * - The customer's `from` may be missing; `fromUserId` (business-scoped user
 *   id) is then the only identity. Outbound objects use `recipientUserId`
 *   (legacy alias `toUserId`).
 * - Inbound media carry a `link` on api.ycloud.com, downloadable with the
 *   X-API-Key header for 30 days. There is no download-by-id endpoint.
 * - Send: POST https://api.ycloud.com/v2/whatsapp/messages/sendDirectly with
 *   header X-API-Key (no Bearer). Closed 24h window = WhatsApp error 131047.
 */
import type {
  DeliveryStatus,
  DownloadedMedia,
  NormalizedEvent,
  NormalizedMedia,
  NormalizedMessage,
  NormalizedReferral,
  Recipient,
  SendOptions,
  SendResult,
  TemplateInfo,
  WebhookEnvelope,
  WebhookRequest,
  WhatsAppProvider,
} from "./types.ts";

export const YCLOUD_SIGNATURE_HEADER = "YCloud-Signature";
export const YCLOUD_SIGNATURE_TOLERANCE_SEC = 300;
export const YCLOUD_API_BASE = "https://api.ycloud.com/v2";
/** History sync events (coexistence): bulk, queued; migration 088 matches this type too. */
export const YCLOUD_HISTORY_EVENT = "whatsapp.smb.history";
const MEDIA_HOST = "api.ycloud.com";
const WINDOW_CLOSED_CODE = "131047";

export type YCloudConfig = {
  apiKey: string;
  webhookSecret: string;
  /** Our business number, E.164 ("+22233713957"). */
  fromPhone: string;
  apiBase?: string;
  fetch?: typeof fetch;
};

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  if (typeof v === "string") {
    const t = v.trim();
    return t ? t : null;
  }
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

/** E.164 digits without "+": "+222 33 71 39 57" → "22233713957". Null when not a plausible number. */
export function phoneDigits(raw: unknown): string | null {
  const s = str(raw);
  if (!s) return null;
  const digits = s.replace(/\D/g, "");
  return /^[0-9]{8,15}$/.test(digits) ? digits : null;
}

function isoTime(...candidates: unknown[]): string | null {
  for (const c of candidates) {
    const s = str(c);
    if (!s) continue;
    const ms = Date.parse(s);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return null;
}

// ---------------------------------------------------------------- signature

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Parses `t=…,s=…[,s=…]`. Returns null when malformed. */
export function parseSignatureHeader(header: string | null): { t: string; signatures: string[] } | null {
  if (!header) return null;
  let t: string | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === "t") t = value;
    else if (key === "s" && value) signatures.push(value);
  }
  if (!t || !/^[0-9]{1,12}$/.test(t) || signatures.length === 0) return null;
  return { t, signatures };
}

async function hmacSha256(secret: string, parts: Uint8Array[]): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const total = parts.reduce((n, p) => n + p.length, 0);
  const data = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    data.set(p, offset);
    offset += p.length;
  }
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}

/** Exposed for tests: the signature YCloud would send for this body at time t. */
export async function signYCloudPayload(secret: string, t: string, rawBody: Uint8Array): Promise<string> {
  const mac = await hmacSha256(secret, [new TextEncoder().encode(`${t}.`), rawBody]);
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ------------------------------------------------------------------ parsing

function parseReferral(raw: unknown): NormalizedReferral | null {
  if (!isObject(raw)) return null;
  return {
    ctwaClid: str(raw.ctwa_clid),
    sourceId: str(raw.source_id),
    sourceUrl: str(raw.source_url),
    sourceType: str(raw.source_type),
    headline: str(raw.headline),
    raw,
  };
}

const MEDIA_TYPES = ["image", "video", "audio", "document", "sticker"] as const;

function parseMedia(type: string, msg: Json): NormalizedMedia | null {
  if (!(MEDIA_TYPES as readonly string[]).includes(type)) return null;
  const m = msg[type];
  if (!isObject(m)) return null;
  const link = str(m.link);
  if (!link) return null;
  return {
    ref: link,
    mimeType: str(m.mime_type),
    caption: str(m.caption),
    filename: str(m.filename),
  };
}

/** A readable text for every message type, so the inbox and the bot always have something to show. */
function renderText(type: string, msg: Json): string | null {
  const obj = isObject(msg[type]) ? (msg[type] as Json) : null;
  switch (type) {
    case "text":
      return obj ? str(obj.body) : null;
    case "image":
    case "video":
    case "document":
      return obj ? str(obj.caption) : null;
    case "location": {
      if (!obj) return null;
      const label = [str(obj.name), str(obj.address)].filter(Boolean).join(" — ");
      const coords = obj.latitude != null && obj.longitude != null ? `${obj.latitude},${obj.longitude}` : null;
      return [label || null, coords].filter(Boolean).join(" ") || null;
    }
    case "button":
      return obj ? str(obj.text) ?? str(obj.payload) : null;
    case "interactive": {
      if (!obj) return null;
      for (const key of ["button_reply", "list_reply"]) {
        const reply = obj[key];
        if (isObject(reply)) return str(reply.title) ?? str(reply.id);
      }
      const nfm = obj.nfm_reply;
      if (isObject(nfm)) return str(nfm.body) ?? str(nfm.response_json);
      return null;
    }
    case "reaction":
      return obj ? str(obj.emoji) : null;
    case "contacts": {
      const list = Array.isArray(msg.contacts) ? msg.contacts : [];
      const names = list
        .map((c) => (isObject(c) && isObject(c.name) ? str(c.name.formatted_name) : null))
        .filter(Boolean);
      return names.length ? names.join(", ") : null;
    }
    case "order":
      return obj ? str(obj.text) : null;
    default:
      return null;
  }
}

/** The id we gave the tapped reply button / list row. */
function interactiveReplyId(msg: Json): string | null {
  const obj = isObject(msg.interactive) ? msg.interactive : null;
  if (!obj) return null;
  for (const key of ["button_reply", "list_reply"]) {
    const reply = obj[key];
    if (isObject(reply)) return str(reply.id);
  }
  return null;
}

function replyTo(msg: Json): string | null {
  const ctx = msg.context;
  if (isObject(ctx)) return str(ctx.id) ?? str(ctx.wamid);
  if (msg.type === "reaction" && isObject(msg.reaction)) return str(msg.reaction.message_id);
  return null;
}

/** Meta's "This message is unavailable" placeholder (the real message follows with the same wamid). */
export const UNAVAILABLE_ERROR_CODE = "131060";

function isUnavailable(type: string, msg: Json): boolean {
  if (type !== "unsupported" || !Array.isArray(msg.errors)) return false;
  return msg.errors.some((e) => isObject(e) && String(e.code ?? "") === UNAVAILABLE_ERROR_CODE);
}

/** A message the customer sent us (live or history). */
function customerMessage(kind: "inbound" | "history", msg: Json, fallbackTime: string): NormalizedMessage | null {
  const type = str(msg.type) ?? "unknown";
  const phone = phoneDigits(msg.from);
  const userId = str(msg.fromUserId);
  if (!phone && !userId) return null;
  const profile = isObject(msg.customerProfile) ? msg.customerProfile : {};
  return {
    kind,
    direction: "in",
    customer: { phone, userId, name: str(profile.name) },
    providerMessageId: str(msg.id),
    wamid: str(msg.wamid),
    type,
    text: renderText(type, msg),
    media: parseMedia(type, msg),
    referral: parseReferral(msg.referral),
    replyToWamid: replyTo(msg),
    buttonPayload: type === "button" && isObject(msg.button) ? str(msg.button.payload) : type === "interactive" ? interactiveReplyId(msg) : null,
    sentAt: isoTime(msg.sendTime, msg.createTime) ?? fallbackTime,
    ...(isUnavailable(type, msg) ? { unavailable: true } : {}),
    raw: msg,
  };
}

/** A message we sent to the customer from the WhatsApp Business app (echo or history). */
function businessMessage(kind: "echo" | "history", msg: Json, fallbackTime: string): NormalizedMessage | null {
  const type = str(msg.type) ?? "unknown";
  const phone = phoneDigits(msg.to);
  const userId = str(msg.recipientUserId) ?? str(msg.toUserId);
  if (!phone && !userId) return null;
  return {
    kind,
    direction: "out",
    customer: { phone, userId, name: null },
    providerMessageId: str(msg.id),
    wamid: str(msg.wamid),
    type,
    text: renderText(type, msg),
    media: parseMedia(type, msg),
    referral: null,
    replyToWamid: replyTo(msg),
    buttonPayload: null,
    sentAt: isoTime(msg.sendTime, msg.createTime) ?? fallbackTime,
    raw: msg,
  };
}

const STATUSES: readonly DeliveryStatus[] = ["accepted", "sent", "delivered", "read", "failed"];

function statusEvent(msg: Json): NormalizedEvent {
  const status = str(msg.status) as DeliveryStatus | null;
  if (!status || !STATUSES.includes(status)) return { kind: "ignored", reason: `unknown status ${status ?? "none"}` };
  const api = isObject(msg.whatsappApiError) ? msg.whatsappApiError : null;
  const code = str(msg.errorCode) ?? (api ? str(api.code) : null);
  const message = str(msg.errorMessage) ?? (api ? str(api.message) : null);
  return {
    kind: "status",
    status: {
      providerMessageId: str(msg.id),
      wamid: str(msg.wamid),
      status,
      at:
        status === "read"
          ? isoTime(msg.readTime, msg.deliverTime, msg.sendTime)
          : status === "delivered"
            ? isoTime(msg.deliverTime, msg.sendTime)
            : isoTime(msg.sendTime, msg.createTime),
      error: status === "failed" ? [code, message].filter(Boolean).join(" ") || "failed" : null,
    },
  };
}

function parseEvent(body: Json): NormalizedEvent[] {
  const type = str(body.type) ?? "";
  const fallbackTime = isoTime(body.createTime) ?? new Date().toISOString();
  const inbound = isObject(body.whatsappInboundMessage) ? body.whatsappInboundMessage : null;
  const outbound = isObject(body.whatsappMessage) ? body.whatsappMessage : null;

  switch (type) {
    case "whatsapp.inbound_message.received": {
      if (!inbound) return [{ kind: "ignored", reason: "inbound event without whatsappInboundMessage" }];
      const m = customerMessage("inbound", inbound, fallbackTime);
      return [m ? { kind: "message", message: m } : { kind: "ignored", reason: "inbound message without customer identity" }];
    }
    case "whatsapp.smb.message.echoes": {
      if (!outbound) return [{ kind: "ignored", reason: "echo without whatsappMessage" }];
      const m = businessMessage("echo", outbound, fallbackTime);
      return [m ? { kind: "message", message: m } : { kind: "ignored", reason: "echo without customer identity" }];
    }
    case "whatsapp.message.updated": {
      if (!outbound) return [{ kind: "ignored", reason: "status event without whatsappMessage" }];
      return [statusEvent(outbound)];
    }
    case "whatsapp.smb.history": {
      const out: NormalizedEvent[] = [];
      if (inbound) {
        const m = customerMessage("history", inbound, fallbackTime);
        if (m) out.push({ kind: "message", message: m });
      }
      if (outbound) {
        const m = businessMessage("history", outbound, fallbackTime);
        if (m) out.push({ kind: "message", message: m });
      }
      return out.length ? out : [{ kind: "ignored", reason: "history chunk without a message (progress only)" }];
    }
    default:
      return [{ kind: "ignored", reason: `event type not handled: ${type || "none"}` }];
  }
}

// ------------------------------------------------------------------ sending

function recipientFields(to: Recipient): Json {
  const phone = phoneDigits(to.phone);
  if (phone) return { to: `+${phone}` };
  const userId = str(to.userId);
  if (userId) return { recipient: userId };
  throw new Error("recipient has neither phone nor user id");
}

/** Normalizes one template definition from GET /whatsapp/templates. */
function templateInfo(item: Json): TemplateInfo {
  const components = Array.isArray(item.components) ? item.components.filter(isObject) : [];
  const byType = (t: string) => components.find((c) => str(c.type)?.toUpperCase() === t) ?? null;
  const header = byType("HEADER");
  const body = byType("BODY");
  const footer = byType("FOOTER");
  const buttonsComponent = byType("BUTTONS");
  const bodyText = body ? str(body.text) : null;
  const vars = new Set((bodyText ?? "").match(/\{\{\s*\d+\s*\}\}/g)?.map((v) => v.replace(/\s/g, "")) ?? []);
  return {
    name: str(item.name) ?? "",
    language: str(item.language) ?? "",
    category: str(item.category) ?? "",
    status: str(item.status) ?? "",
    headerFormat: header ? (str(header.format)?.toUpperCase() ?? "TEXT") : null,
    body: bodyText,
    footer: footer ? str(footer.text) : null,
    buttons: (buttonsComponent && Array.isArray(buttonsComponent.buttons) ? buttonsComponent.buttons : [])
      .filter(isObject)
      .map((b) => ({ type: str(b.type)?.toUpperCase() ?? "", text: str(b.text) })),
    bodyParamCount: vars.size,
  };
}

function failure(code: string | null, message: string, retryable: boolean): SendResult {
  return { ok: false, errorCode: code, errorMessage: message, retryable, windowClosed: code === WINDOW_CLOSED_CODE };
}

// ------------------------------------------------------------------ adapter

/** How long one send may wait for YCloud before it is given up (ambiguous, never retried). */
export const SEND_TIMEOUT_MS = 20_000;

export function createYCloudProvider(config: YCloudConfig): WhatsAppProvider {
  const apiBase = (config.apiBase ?? YCLOUD_API_BASE).replace(/\/$/, "");
  const doFetch = config.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));

  /** Our business number as YCloud lists it (carries the WABA id). */
  async function ourNumber(): Promise<Json | null> {
    if (!config.apiKey) throw new Error("YCLOUD_API_KEY is not set");
    const res = await doFetch(`${apiBase}/whatsapp/phoneNumbers?limit=100`, { headers: { "X-API-Key": config.apiKey, Accept: "application/json" } });
    if (!res.ok) throw new Error(`phone number list failed: HTTP ${res.status}`);
    const json = (await res.json().catch(() => null)) as unknown;
    const items = isObject(json) && Array.isArray(json.items) ? json.items.filter(isObject) : [];
    const ours = phoneDigits(config.fromPhone);
    return items.find((p) => phoneDigits(p.phoneNumber) === ours) ?? null;
  }

  async function send(to: Recipient, body: Json, opts: SendOptions = {}): Promise<SendResult> {
    if (!config.apiKey || !config.fromPhone) {
      return failure(null, "provider not configured (API key or business phone missing)", false);
    }
    let payload: Json;
    try {
      payload = { from: config.fromPhone, ...recipientFields(to), ...body };
    } catch (error) {
      return failure(null, error instanceof Error ? error.message : String(error), false);
    }
    if (opts.replyToWamid) payload.context = { message_id: opts.replyToWamid };
    if (opts.externalId) payload.externalId = opts.externalId;

    let res: Response;
    try {
      res = await doFetch(`${apiBase}/whatsapp/messages/sendDirectly`, {
        method: "POST",
        headers: { "X-API-Key": config.apiKey, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
        // A send never hangs a run: after SEND_TIMEOUT_MS it is given up.
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
    } catch (error) {
      // Ambiguous: YCloud may already have accepted the message. Not retried here
      // (retryable=false) so the customer never gets it twice; a timeout is labelled
      // "timeout:" so the minute tick does not resend it either.
      const name = error instanceof Error ? error.name : "";
      if (name === "TimeoutError" || name === "AbortError") return failure(null, `timeout: no answer from YCloud in ${SEND_TIMEOUT_MS / 1000}s`, false);
      return failure(null, `network: ${error instanceof Error ? error.message : String(error)}`, false);
    }

    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }

    if (!res.ok) {
      const err = isObject(json) && isObject(json.error) ? json.error : {};
      const api = isObject(err.whatsappApiError) ? err.whatsappApiError : null;
      const code = (api ? str(api.code) : null) ?? str(err.code) ?? String(res.status);
      const message = (api ? str(api.message) : null) ?? str(err.message) ?? `HTTP ${res.status}`;
      return failure(code, message, res.status === 429 || res.status >= 500);
    }

    const msg = isObject(json) ? json : {};
    const status = str(msg.status) ?? "accepted";
    if (status === "failed") {
      const api = isObject(msg.whatsappApiError) ? msg.whatsappApiError : null;
      const code = str(msg.errorCode) ?? (api ? str(api.code) : null);
      return failure(code, str(msg.errorMessage) ?? (api ? str(api.message) : null) ?? "failed", false);
    }
    const id = str(msg.id);
    if (!id) return failure(null, "provider returned no message id", false);
    return { ok: true, providerMessageId: id, wamid: str(msg.wamid), status };
  }

  return {
    name: "ycloud",

    async verifySignature(req: WebhookRequest, nowMs: number = Date.now()): Promise<boolean> {
      if (!config.webhookSecret) return false;
      const parsed = parseSignatureHeader(req.headers.get(YCLOUD_SIGNATURE_HEADER));
      if (!parsed) return false;
      const ageSec = Math.abs(Math.floor(nowMs / 1000) - Number(parsed.t));
      if (!Number.isFinite(ageSec) || ageSec > YCLOUD_SIGNATURE_TOLERANCE_SEC) return false;
      const expected = await hmacSha256(config.webhookSecret, [
        new TextEncoder().encode(`${parsed.t}.`),
        req.rawBody,
      ]);
      let ok = false;
      for (const s of parsed.signatures) {
        const given = hexToBytes(s);
        if (given && timingSafeEqual(expected, given)) ok = true;
      }
      return ok;
    },

    readEnvelope(rawBody: string): WebhookEnvelope | null {
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return null;
      }
      if (!isObject(body)) return null;
      const eventId = str(body.id);
      const eventType = str(body.type);
      if (!eventId || !eventType) return null;
      return {
        eventId,
        eventType,
        occurredAt: isoTime(body.createTime),
        ...(eventType === YCLOUD_HISTORY_EVENT ? { bulk: true } : {}),
      };
    },

    parseWebhook(rawBody: string): NormalizedEvent[] {
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return [{ kind: "ignored", reason: "body is not JSON" }];
      }
      if (!isObject(body)) return [{ kind: "ignored", reason: "body is not an object" }];
      return parseEvent(body);
    },

    sendText(to, text, opts) {
      const body = text.trim();
      if (!body) return Promise.resolve(failure(null, "empty text", false));
      return send(to, { type: "text", text: { body } }, opts);
    },

    sendImage(to, imageUrl, caption, opts) {
      const image: Json = { link: imageUrl };
      if (caption?.trim()) image.caption = caption.trim();
      return send(to, { type: "image", image }, opts);
    },

    sendVideo(to, v, caption, opts) {
      const video: Json = v.mediaId ? { id: v.mediaId } : { link: v.url };
      if (caption?.trim()) video.caption = caption.trim();
      return send(to, { type: "video", video }, opts);
    },

    async sendAudio(to, a, opts = {}) {
      const ref: Json = a.mediaId ? { id: a.mediaId } : a.url ? { link: a.url } : {};
      if (!ref.id && !ref.link) return failure(null, "audio url or media id required", false);
      const { voice, ...sendOpts } = opts;
      if (!voice) return send(to, { type: "audio", audio: ref }, sendOpts);
      const first = await send(to, { type: "audio", audio: { ...ref, voice: true } }, sendOpts);
      // A 4xx that names the voice field (unknown / invalid parameter): send again without it.
      if (!first.ok && !first.retryable && !first.windowClosed && /voice|unknown|invalid|parameter|100\b/i.test(`${first.errorCode ?? ""} ${first.errorMessage}`)) {
        console.log(JSON.stringify({ fn: "provider", message: "ycloud: audio voice flag refused, resending without it", error: first.errorMessage.slice(0, 200), code: first.errorCode }));
        return send(to, { type: "audio", audio: ref }, sendOpts);
      }
      return first;
    },

    sendDocument(to, d, caption, opts) {
      const document: Json = { link: d.url, filename: d.filename };
      if (caption?.trim()) document.caption = caption.trim();
      return send(to, { type: "document", document }, opts);
    },

    sendTemplate(to, t, opts) {
      const components: Json[] = [];
      if (t.headerDocument) {
        const document: Json = { link: t.headerDocument.url, filename: t.headerDocument.filename };
        components.push({ type: "header", parameters: [{ type: "document", document }] });
      }
      if (t.headerImageUrl) {
        components.push({ type: "header", parameters: [{ type: "image", image: { link: t.headerImageUrl } }] });
      }
      if (t.headerVideoUrl) {
        components.push({ type: "header", parameters: [{ type: "video", video: { link: t.headerVideoUrl } }] });
      }
      if (t.bodyParams.length) {
        components.push({ type: "body", parameters: t.bodyParams.map((p) => ({ type: "text", text: p })) });
      }
      (t.quickReplyPayloads ?? []).forEach((payload, index) => {
        if (payload) {
          components.push({ type: "button", sub_type: "quick_reply", index: String(index), parameters: [{ type: "payload", payload }] });
        }
      });
      if (t.copyCode?.code) {
        components.push({
          type: "button",
          sub_type: "copy_code",
          index: String(t.copyCode.index ?? 0),
          parameters: [{ type: "coupon_code", coupon_code: t.copyCode.code }],
        });
      }
      const template: Json = { name: t.name, language: { code: t.language, policy: "deterministic" } };
      if (components.length) template.components = components;
      return send(to, { type: "template", template }, opts);
    },

    sendInteractive(to, m, opts) {
      const body = m.body.trim();
      if (!body) return Promise.resolve(failure(null, "empty text", false));
      const interactive: Json =
        m.type === "buttons"
          ? {
              type: "button",
              body: { text: body },
              action: { buttons: m.buttons.map((b) => ({ type: "reply", reply: { id: b.id, title: b.title } })) },
            }
          : {
              type: "list",
              body: { text: body },
              action: {
                button: m.button,
                sections: [
                  {
                    ...(m.sectionTitle ? { title: m.sectionTitle } : {}),
                    rows: m.rows.map((r) => ({ id: r.id, title: r.title, ...(r.description ? { description: r.description } : {}) })),
                  },
                ],
              },
            };
      if (m.footer?.trim()) interactive.footer = { text: m.footer.trim() };
      return send(to, { type: "interactive", interactive }, opts);
    },

    async listTemplates(statuses) {
      if (!config.apiKey) throw new Error("YCLOUD_API_KEY is not set");
      const out: TemplateInfo[] = [];
      // At most 5 pages of 100: far more templates than one business uses.
      for (let page = 1; page <= 5; page += 1) {
        const qs = new URLSearchParams({ page: String(page), limit: "100" });
        if (statuses?.length) qs.set("filter.status", statuses.join(","));
        const res = await doFetch(`${apiBase}/whatsapp/templates?${qs}`, { headers: { "X-API-Key": config.apiKey, Accept: "application/json" } });
        if (!res.ok) throw new Error(`template list failed: HTTP ${res.status}`);
        const json = (await res.json().catch(() => null)) as unknown;
        const items = isObject(json) && Array.isArray(json.items) ? json.items : [];
        for (const item of items) if (isObject(item)) out.push(templateInfo(item));
        if (items.length < 100) break;
      }
      return out;
    },

    async getNumberStatus() {
      const match = await ourNumber();
      if (!match) return null;
      return {
        phoneNumber: str(match.phoneNumber),
        status: str(match.status),
        qualityRating: str(match.qualityRating),
        messagingLimit: str(match.messagingLimit),
        verifiedName: str(match.verifiedName),
      };
    },

    async createTemplate(def) {
      const number = await ourNumber();
      const wabaId = number ? str(number.wabaId) : null;
      if (!wabaId) return { ok: false, error: "business number not found on the YCloud account" };
      const components: Json[] = [];
      if (def.headerImageExampleUrl) {
        components.push({ type: "HEADER", format: "IMAGE", example: { header_url: [def.headerImageExampleUrl] } });
      }
      if (def.headerVideoExampleUrl) {
        components.push({ type: "HEADER", format: "VIDEO", example: { header_url: [def.headerVideoExampleUrl] } });
      }
      if (def.headerDocumentExampleUrl) {
        components.push({ type: "HEADER", format: "DOCUMENT", example: { header_url: [def.headerDocumentExampleUrl] } });
      }
      const body: Json = { type: "BODY", text: def.body };
      if (def.bodyExamples.length) body.example = { body_text: [def.bodyExamples] };
      components.push(body);
      if (def.footer) components.push({ type: "FOOTER", text: def.footer });
      const buttons: Json[] = [];
      if (def.copyCodeExample) buttons.push({ type: "COPY_CODE", example: [def.copyCodeExample] });
      for (const text of def.quickReplies ?? []) buttons.push({ type: "QUICK_REPLY", text });
      if (buttons.length) components.push({ type: "BUTTONS", buttons });
      const res = await doFetch(`${apiBase}/whatsapp/templates`, {
        method: "POST",
        headers: { "X-API-Key": config.apiKey, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ wabaId, name: def.name, language: def.language, category: def.category, components }),
      });
      const json = (await res.json().catch(() => null)) as unknown;
      if (!res.ok) {
        const err = isObject(json) && isObject(json.error) ? json.error : {};
        const api = isObject(err.whatsappApiError) ? err.whatsappApiError : null;
        const detail = [str(err.code), str(err.message), api ? str(api.error_user_msg) ?? str(api.message) : null].filter(Boolean).join(" · ");
        return { ok: false, error: detail || `HTTP ${res.status}` };
      }
      const t = isObject(json) ? json : {};
      return { ok: true, status: str(t.status) ?? "UNKNOWN", reason: str(t.reason) };
    },

    async typing(inboundWamid: string): Promise<boolean> {
      if (!config.apiKey || !inboundWamid) return false;
      try {
        const res = await doFetch(`${apiBase}/whatsapp/inboundMessages/${encodeURIComponent(inboundWamid)}/typing`, {
          method: "POST",
          headers: { "X-API-Key": config.apiKey, Accept: "application/json" },
          signal: AbortSignal.timeout(5_000),
        });
        await res.body?.cancel();
        return res.ok;
      } catch {
        return false;
      }
    },

    async downloadMedia(mediaRef: string): Promise<DownloadedMedia> {
      if (!config.apiKey) throw new Error("YCLOUD_API_KEY is not set");
      let url: URL;
      try {
        url = new URL(mediaRef);
      } catch {
        throw new Error("media reference is not a URL");
      }
      // The API key is only ever sent to YCloud's own media host.
      if (url.protocol !== "https:" || url.hostname !== MEDIA_HOST) {
        throw new Error(`refusing to download media from ${url.hostname}`);
      }
      const res = await doFetch(url.toString(), { headers: { "X-API-Key": config.apiKey } });
      if (!res.ok) throw new Error(`media download failed: HTTP ${res.status}`);
      const mimeType = res.headers.get("content-type")?.split(";")[0].trim() || null;
      return { bytes: new Uint8Array(await res.arrayBuffer()), mimeType };
    },
  };
}
