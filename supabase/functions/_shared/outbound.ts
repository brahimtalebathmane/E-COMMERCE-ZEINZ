/**
 * Business-initiated sends (order confirmations, campaigns), provider- and
 * storage-agnostic so the Node test runner covers them.
 *
 * Rules:
 * - Free text only while the customer's 24h service window is open (with a
 *   10-minute safety margin); otherwise the approved template.
 * - If WhatsApp still answers "window closed" (131047) for the text, the
 *   template is sent instead, once.
 * - Campaigns skip customers who opted out (promotions or all messages).
 *   Transactional messages (an order the customer just placed) are not skipped.
 * - Every accepted send is recorded in wa_messages with its ids, so the
 *   inbox shows it, delivery statuses update it, and an echo of it can never
 *   be mistaken for a staff reply.
 */
import type { Recipient, SendResult, TemplateMessage, WhatsAppProvider } from "./provider/types.ts";

export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const WINDOW_SAFETY_MS = 10 * 60 * 1000;

export type OutboundPurpose = "order_confirmation" | "campaign" | "notification";

export type OutboundRequest = {
  purpose: OutboundPurpose;
  to: Recipient;
  /** Sent only inside the 24h window. */
  text?: string | null;
  /** Sent outside the window (or when there is no text). */
  template?: TemplateMessage | null;
  /** Our reference (order id, campaign recipient id) for the provider and the record. */
  ref?: string | null;
};

export type ConversationState = {
  lastCustomerMessageAt: string | null;
  optedOut: boolean;
  marketingOptOut: boolean;
};

export type OutboundSkip = "opted_out" | "nothing_to_send" | "no_recipient";

export type OutboundResult =
  | {
      ok: true;
      channel: "text" | "template";
      providerMessageId: string;
      wamid: string | null;
      status: string;
      windowOpen: boolean;
      recorded: boolean;
    }
  | { ok: false; skipped: OutboundSkip; windowOpen: boolean }
  | {
      ok: false;
      skipped?: undefined;
      channel: "text" | "template";
      errorCode: string | null;
      errorMessage: string;
      retryable: boolean;
      windowClosed: boolean;
    };

export interface OutboundStore {
  conversationState(recipient: Recipient): Promise<ConversationState | null>;
  /** wa_ingest_message() with kind "outbound". */
  recordOutbound(payload: Record<string, unknown>): Promise<void>;
}

export type OutboundDeps = {
  provider: Pick<WhatsAppProvider, "sendText" | "sendTemplate">;
  store: OutboundStore;
  now?: () => number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
};

export function isWindowOpen(lastCustomerMessageAt: string | null | undefined, nowMs: number): boolean {
  if (!lastCustomerMessageAt) return false;
  const last = Date.parse(lastCustomerMessageAt);
  return Number.isFinite(last) && last + SERVICE_WINDOW_MS - WINDOW_SAFETY_MS > nowMs;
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

export async function sendOutbound(req: OutboundRequest, deps: OutboundDeps): Promise<OutboundResult> {
  const now = (deps.now ?? Date.now)();
  const phone = digitsOrNull(req.to.phone);
  const userId = req.to.userId?.trim() || null;
  if (!phone && !userId) return { ok: false, skipped: "no_recipient", windowOpen: false };
  const recipient: Recipient = { phone, userId };

  const state = await deps.store.conversationState(recipient);
  const windowOpen = isWindowOpen(state?.lastCustomerMessageAt, now);
  if (req.purpose === "campaign" && (state?.optedOut || state?.marketingOptOut)) {
    return { ok: false, skipped: "opted_out", windowOpen };
  }

  const text = req.text?.trim() || null;
  const template = req.template ?? null;
  const opts = req.ref ? { externalId: req.ref } : undefined;

  let channel: "text" | "template";
  let result: SendResult;
  if (windowOpen && text) {
    channel = "text";
    result = await deps.provider.sendText(recipient, text, opts);
    if (!result.ok && result.windowClosed && template) {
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

  let recorded = true;
  try {
    await deps.store.recordOutbound({
      kind: "outbound",
      sender: "system",
      wa_id: phone,
      wa_user_id: userId,
      wamid: result.wamid,
      provider_message_id: result.providerMessageId,
      type: channel,
      text: channel === "text" ? text : templatePreview(template as TemplateMessage),
      status: result.status,
      sent_at: new Date(now).toISOString(),
      raw: { purpose: req.purpose, ref: req.ref ?? null, template: channel === "template" ? template?.name ?? null : null },
    });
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
  };
}
