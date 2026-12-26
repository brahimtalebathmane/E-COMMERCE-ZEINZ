import "server-only";
import { normalizeEnv } from "@/lib/supabase/service";

/**
 * Server-side client for the `wa-send` Supabase Edge Function — the only way
 * the app sends WhatsApp messages since the Railway/Baileys worker was retired.
 * The provider's API key lives only in Supabase secrets; this side
 * authenticates with the service-role key (never exposed to the browser).
 */

export type WaTemplate = {
  name: string;
  language: string;
  bodyParams: string[];
  headerImageUrl?: string | null;
  /** 141: video header (wa-send accepts it since 141). */
  headerVideoUrl?: string | null;
  quickReplyPayloads?: string[];
};

export type WaSendPurpose = "order_confirmation" | "campaign" | "notification" | "staff_reply";

/** 122: staff replies may also be image / video / audio. */
export type WaSendChannel = "text" | "template" | "image" | "video" | "audio";

export type WaSendResult =
  | { ok: true; channel: WaSendChannel; providerMessageId: string; wamid: string | null; status: string; windowOpen: boolean; recorded: boolean; messageId?: string | null }
  | { ok: false; skipped: "opted_out" | "nothing_to_send" | "no_recipient" | "window_closed"; windowOpen: boolean }
  | { ok: false; skipped?: undefined; channel: WaSendChannel; errorCode: string | null; errorMessage: string; retryable: boolean; windowClosed: boolean };

export type WaTemplateInfo = {
  name: string;
  language: string;
  category: string;
  status: string;
  headerFormat: string | null;
  body: string | null;
  footer: string | null;
  buttons: Array<{ type: string; text: string | null }>;
  bodyParamCount: number;
};

export type WaNumberStatus = {
  phoneNumber: string | null;
  status: string | null;
  qualityRating: string | null;
  messagingLimit: string | null;
  verifiedName: string | null;
};

export class WaSendError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "WaSendError";
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;

function endpoint(): { url: string; key: string } {
  const base = normalizeEnv(process.env.NEXT_PUBLIC_SUPABASE_URL).replace(/\/$/, "");
  const key = normalizeEnv(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!base || !key) throw new WaSendError("wa-send not configured (Supabase URL or service key missing)", 0, false);
  return { url: `${base}/functions/v1/wa-send`, key };
}

export async function callWaSend<T>(body: Record<string, unknown>, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
  const { url, key } = endpoint();
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
  } catch (error) {
    throw new WaSendError(`wa-send unreachable: ${error instanceof Error ? error.message : String(error)}`, 0, true);
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const message = typeof json.error === "string" ? json.error : `wa-send returned ${res.status}`;
    throw new WaSendError(message, res.status, res.status === 429 || res.status >= 500);
  }
  return json as T;
}

export async function sendWhatsApp(request: {
  purpose: WaSendPurpose;
  to: { phone: string | null; userId?: string | null };
  text?: string | null;
  template?: WaTemplate | null;
  ref?: string | null;
  /** 145: the full text the inbox shows for a template (else wa-send builds a preview). */
  templateText?: string | null;
}): Promise<WaSendResult> {
  const { result } = await callWaSend<{ result: WaSendResult }>({ action: "send", ...request });
  return result;
}

export async function listApprovedTemplates(): Promise<WaTemplateInfo[]> {
  const { templates } = await callWaSend<{ templates: WaTemplateInfo[] }>({ action: "templates", statuses: ["APPROVED"] });
  return templates ?? [];
}

export async function getWhatsAppNumberStatus(): Promise<WaNumberStatus | null> {
  const { number } = await callWaSend<{ number: WaNumberStatus | null }>({ action: "status" }, 15_000);
  return number ?? null;
}
