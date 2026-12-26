/**
 * wa-send: the only door for business-initiated WhatsApp sends.
 *
 * Callers: the Next.js server (order confirmations, campaign admin) and the
 * Netlify scheduler (campaign ticks), all with the service-role key. The
 * function is deployed WITH JWT verification, so the gateway has already
 * checked the token's signature; here we only require its role claim to be
 * service_role (the anon key and user sessions are refused).
 *
 * Actions:
 *   send            { purpose, to: { phone, userId? }, text?, template?, ref?,
 *                     media?, replyToWamid?, sentBy?, meta?, templateText? }
 *                   media / replyToWamid / sentBy: purpose "staff_reply" (122) —
 *                   a reply typed in the admin inbox, recorded as sender "staff".
 *   templates       { statuses?: string[] }   approved templates by default
 *   status          {}                        the business number's standing
 *   campaign_tick   {}                        sends the next campaign batch (see campaigns.ts)
 *   config          {}                        names of expected secrets that are missing
 *   template_create { template }              submits a template for WhatsApp review
 */
import { sendOutbound, type OutboundDeps, type OutboundMedia, type OutboundPurpose, type OutboundRequest } from "./outbound.ts";
import type { TemplateDefinition, TemplateMessage, WhatsAppProvider } from "./provider/types.ts";

export type CampaignTick = () => Promise<Record<string, unknown>>;

export type WaSendDeps = {
  provider: WhatsAppProvider | null;
  outbound: Omit<OutboundDeps, "provider">;
  campaignTick?: CampaignTick;
  /** Names (never values) of the expected secrets that are not set. */
  missingSecrets?: () => string[];
  log: (message: string, fields?: Record<string, unknown>) => void;
  /**
   * 141: a caller whose token is not a service_role JWT (a Supabase secret key,
   * e.g. the Vault key pg_net uses) is still accepted when this says it is our
   * own backend (service-auth.ts). Absent = JWT role claim only, as before.
   */
  authorize?: (headers: Headers) => Promise<boolean>;
  /** 146: check a stored campaign / usage video; with apply, save a Fast Start copy. */
  mediaFix?: (url: string, apply: boolean) => Promise<unknown>;
};

/** Validates a template submission; returns an error message or the definition. */
export function parseTemplateDefinition(raw: unknown): TemplateDefinition | string {
  if (!isRecord(raw)) return "template must be an object";
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const language = typeof raw.language === "string" ? raw.language.trim() : "";
  const category = raw.category === "MARKETING" || raw.category === "UTILITY" ? raw.category : null;
  const body = typeof raw.body === "string" ? raw.body.trim() : "";
  if (!/^[a-z0-9_]{1,512}$/.test(name)) return "name invalid";
  if (!/^[a-zA-Z_]{2,10}$/.test(language)) return "language invalid";
  if (!category) return "category must be MARKETING or UTILITY";
  if (!body || body.length > 1024) return "body required (max 1024)";
  const vars = [...new Set((body.match(/\{\{(\d+)\}\}/g) ?? []).map((v) => Number(v.slice(2, -2))))].sort((x, y) => x - y);
  if (vars.some((v, i) => v !== i + 1)) return "body variables must be {{1}}, {{2}}, … in sequence";
  const examples = Array.isArray(raw.bodyExamples) ? raw.bodyExamples : [];
  if (examples.length !== vars.length || examples.some((e) => typeof e !== "string" || !e.trim())) {
    return "bodyExamples must give one sample per variable";
  }
  const header = raw.headerImageExampleUrl;
  if (header != null && (typeof header !== "string" || !/^https:\/\/\S+\.(jpe?g|png)(\?\S*)?$/i.test(header))) {
    return "headerImageExampleUrl must be an https .jpg/.jpeg/.png URL";
  }
  const video = raw.headerVideoExampleUrl;
  if (video != null && (typeof video !== "string" || !/^https:\/\/\S+\.mp4(\?\S*)?$/i.test(video))) {
    return "headerVideoExampleUrl must be an https .mp4 URL";
  }
  if (header != null && video != null) return "one header only (image or video)";
  const footer = raw.footer;
  if (footer != null && (typeof footer !== "string" || footer.length > 60 || /\{\{/.test(footer))) return "footer max 60 chars, no variables";
  const quick = raw.quickReplies ?? [];
  if (!Array.isArray(quick) || quick.length > 10 || quick.some((q) => typeof q !== "string" || !q.trim() || q.length > 25)) {
    return "quickReplies: at most 10 texts of at most 25 characters";
  }
  return {
    name,
    language,
    category,
    body,
    bodyExamples: (examples as string[]).map((e) => e.trim()),
    headerImageExampleUrl: (header as string | null | undefined) ?? null,
    headerVideoExampleUrl: (video as string | null | undefined) ?? null,
    footer: (footer as string | null | undefined) ?? null,
    quickReplies: (quick as string[]).map((q) => q.trim()),
  };
}

const PURPOSES: readonly OutboundPurpose[] = ["order_confirmation", "campaign", "notification", "staff_reply"];
const MEDIA_KINDS: readonly OutboundMedia["kind"][] = ["image", "video", "audio"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CAPTION = 1024;

/** 122: the media part of a staff reply; returns an error message or the media. */
export function parseMedia(raw: unknown): OutboundMedia | string | null {
  if (raw == null) return null;
  if (!isRecord(raw)) return "media must be an object";
  const kind = raw.kind as OutboundMedia["kind"];
  if (!MEDIA_KINDS.includes(kind)) return "media.kind must be image, video or audio";
  if (typeof raw.url !== "string" || !/^https:\/\/\S+$/.test(raw.url)) return "media.url must be https";
  if (raw.caption != null && (typeof raw.caption !== "string" || raw.caption.length > MAX_CAPTION)) return `media.caption max ${MAX_CAPTION}`;
  const path = typeof raw.path === "string" && /^outbound\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|png|mp4|3gp|ogg)$/i.test(raw.path) ? raw.path : null;
  const mime = typeof raw.mime === "string" && /^(image|video|audio)\/[a-z0-9.+-]+$/i.test(raw.mime) ? raw.mime : null;
  return {
    kind,
    url: raw.url,
    caption: kind === "audio" ? null : ((raw.caption as string | null | undefined) ?? null),
    voice: kind === "audio" && raw.voice === true,
    path,
    mime,
  };
}
const MAX_TEXT = 4096;
const MAX_PARAM = 1024;

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** The role claim of a Bearer JWT (signature already verified by the gateway). */
export function roleFromAuthorization(header: string | null): string | null {
  const m = /^Bearer\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(header?.trim() ?? "");
  if (!m) return null;
  try {
    const b64 = m[2].replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(m[2].length / 4) * 4, "=");
    const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
    return typeof payload?.role === "string" ? payload.role : null;
  } catch {
    return null;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Validates the template part of a send request; returns an error message or the template. */
export function parseTemplate(raw: unknown): TemplateMessage | string | null {
  if (raw == null) return null;
  if (!isRecord(raw)) return "template must be an object";
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const language = typeof raw.language === "string" ? raw.language.trim() : "";
  if (!/^[a-z0-9_]{1,512}$/.test(name)) return "template.name invalid";
  if (!/^[a-zA-Z_]{2,10}$/.test(language)) return "template.language invalid";
  const params = raw.bodyParams ?? [];
  if (!Array.isArray(params) || params.length > 20 || params.some((p) => typeof p !== "string" || p.length > MAX_PARAM)) {
    return "template.bodyParams must be at most 20 strings";
  }
  // WhatsApp rejects empty variables and variables with newlines/tabs or 4+ spaces.
  const bodyParams = (params as string[]).map((p) => p.replace(/[\r\n\t]+/g, " ").replace(/ {4,}/g, "   ").trim() || "-");
  let headerImageUrl: string | null = null;
  if (raw.headerImageUrl != null) {
    if (typeof raw.headerImageUrl !== "string" || !/^https:\/\/\S+$/.test(raw.headerImageUrl)) return "template.headerImageUrl must be https";
    headerImageUrl = raw.headerImageUrl;
  }
  let headerVideoUrl: string | null = null;
  if (raw.headerVideoUrl != null) {
    if (typeof raw.headerVideoUrl !== "string" || !/^https:\/\/\S+$/.test(raw.headerVideoUrl)) return "template.headerVideoUrl must be https";
    headerVideoUrl = raw.headerVideoUrl;
  }
  if (headerImageUrl && headerVideoUrl) return "template: one header only (image or video)";
  const payloads = raw.quickReplyPayloads ?? [];
  if (!Array.isArray(payloads) || payloads.length > 10 || payloads.some((p) => typeof p !== "string" || p.length > 256)) {
    return "template.quickReplyPayloads must be at most 10 strings";
  }
  return { name, language, bodyParams, headerImageUrl, headerVideoUrl, quickReplyPayloads: payloads as string[] };
}

export function parseSendRequest(body: Record<string, unknown>): OutboundRequest | string {
  const purpose = body.purpose as OutboundPurpose;
  if (!PURPOSES.includes(purpose)) return "purpose invalid";
  const to = isRecord(body.to) ? body.to : {};
  const phone = typeof to.phone === "string" ? to.phone : null;
  const userId = typeof to.userId === "string" ? to.userId : null;
  if (!phone && !userId) return "to.phone or to.userId required";
  let text: string | null = null;
  if (body.text != null) {
    if (typeof body.text !== "string" || body.text.length > MAX_TEXT) return `text must be a string of at most ${MAX_TEXT} characters`;
    text = body.text;
  }
  const template = parseTemplate(body.template);
  if (typeof template === "string") return template;
  const media = purpose === "staff_reply" ? parseMedia(body.media) : null;
  if (typeof media === "string") return media;
  if (!text && !template && !media) return "text, media or template required";
  const ref = typeof body.ref === "string" ? body.ref.slice(0, 200) : null;
  const replyToWamid = typeof body.replyToWamid === "string" && body.replyToWamid.trim() ? body.replyToWamid.trim().slice(0, 200) : null;
  const sentBy = typeof body.sentBy === "string" && UUID_RE.test(body.sentBy) ? body.sentBy : null;
  if (purpose === "staff_reply" && !sentBy) return "sentBy required for staff_reply";
  const meta = purpose === "staff_reply" && isRecord(body.meta) ? pickMeta(body.meta) : null;
  const templateText = typeof body.templateText === "string" ? body.templateText.slice(0, MAX_TEXT) : null;
  return { purpose, to: { phone, userId }, text, template, ref, media, replyToWamid, sentBy, meta, templateText };
}

/** Only small, known fields go to wa_messages.raw. */
function pickMeta(m: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof m.duration_sec === "number" && Number.isFinite(m.duration_sec)) out.duration_sec = Math.max(0, Math.round(m.duration_sec));
  if (typeof m.client_id === "string") out.client_id = m.client_id.slice(0, 64);
  if (typeof m.width === "number" && Number.isFinite(m.width)) out.width = Math.round(m.width);
  if (typeof m.height === "number" && Number.isFinite(m.height)) out.height = Math.round(m.height);
  return out;
}

export async function handleWaSendRequest(req: Request, deps: WaSendDeps): Promise<Response> {
  if (req.method !== "POST") return json(405, { error: "method not allowed" });
  const role = roleFromAuthorization(req.headers.get("Authorization"));
  if (role !== "service_role") {
    const backend = deps.authorize ? await deps.authorize(req.headers).catch(() => false) : false;
    if (!backend) return role ? json(403, { error: "forbidden" }) : json(401, { error: "missing token" });
  }
  if (!deps.provider) return json(503, { error: "provider not configured" });

  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!isRecord(parsed)) return json(400, { error: "body must be an object" });
    body = parsed;
  } catch {
    return json(400, { error: "body is not JSON" });
  }

  try {
    switch (body.action) {
      case "send": {
        const parsed = parseSendRequest(body);
        if (typeof parsed === "string") return json(400, { error: parsed });
        const result = await sendOutbound(parsed, { ...deps.outbound, provider: deps.provider });
        deps.log("wa-send: send", {
          purpose: parsed.purpose,
          ref: parsed.ref,
          ok: result.ok,
          channel: "channel" in result ? result.channel : null,
          skipped: !result.ok ? result.skipped ?? null : null,
          errorCode: !result.ok && !result.skipped ? result.errorCode : null,
        });
        return json(200, { result });
      }
      case "templates": {
        const statuses = Array.isArray(body.statuses) && body.statuses.every((s) => typeof s === "string")
          ? (body.statuses as string[])
          : ["APPROVED"];
        return json(200, { templates: await deps.provider.listTemplates(statuses) });
      }
      case "status":
        return json(200, { number: await deps.provider.getNumberStatus() });
      case "config":
        return json(200, { missingSecrets: deps.missingSecrets?.() ?? [] });
      case "template_create": {
        const def = parseTemplateDefinition(body.template);
        if (typeof def === "string") return json(400, { error: def });
        const created = await deps.provider.createTemplate(def);
        deps.log("wa-send: template_create", { name: def.name, ok: created.ok, status: created.ok ? created.status : null });
        return json(200, { result: created });
      }
      case "media_fix": {
        if (!deps.mediaFix) return json(501, { error: "media fix not available" });
        const urls = Array.isArray(body.urls) ? body.urls.filter((u): u is string => typeof u === "string").slice(0, 20) : [];
        if (!urls.length) return json(400, { error: "urls required" });
        const results = [];
        for (const url of urls) {
          try {
            results.push({ ok: true, ...(await deps.mediaFix(url, body.apply === true) as Record<string, unknown>) });
          } catch (e) {
            results.push({ ok: false, url, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
          }
        }
        deps.log("wa-send: media_fix", { count: urls.length, apply: body.apply === true });
        return json(200, { results });
      }
      case "campaign_tick":
        if (!deps.campaignTick) return json(501, { error: "campaign sender not available" });
        return json(200, { tick: await deps.campaignTick() });
      default:
        return json(400, { error: "unknown action" });
    }
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    deps.log("wa-send: failed", { action: String(body.action), error: message });
    return json(502, { error: message });
  }
}
