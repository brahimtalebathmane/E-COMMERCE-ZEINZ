/**
 * Every automatic message of the automation goes through autoSend():
 *   - test mode (and the bot's own whitelist mode): only whitelisted numbers;
 *   - an interactive message that WhatsApp refuses is sent again as plain
 *     text (the fallback text, else the body);
 *   - a closed 24 h window: the approved Utility template when one is given,
 *     else nothing is sent and the caller alerts the team;
 *   - every sent message is recorded in the inbox (sender "system").
 */
import type { InteractiveMessage, InteractiveSpec, Recipient, SendResult, TemplateMessage, WhatsAppProvider } from "../provider/types.ts";
import { fitsButtons, fitsRows, LIMITS, mayAutoSend, type AutomationSettings } from "./logic.ts";

export type SendDeps = {
  provider: Pick<WhatsAppProvider, "sendText"> & Partial<Pick<WhatsAppProvider, "sendInteractive" | "sendTemplate" | "sendVideo" | "sendDocument">>;
  recordOutbound: (payload: Record<string, unknown>) => Promise<string | null>;
  now: () => number;
  log: (message: string, fields?: Record<string, unknown>) => void;
};

export type AutoMessage = {
  to: Recipient;
  /** The text, or the body of the interactive message. */
  text: string;
  interactive?: InteractiveSpec | null;
  /** 118: a PDF, with `text` as its caption. Never replaced by a plain text. */
  document?: { url: string; filename: string } | null;
  /** Sent instead when the interactive message fails (default: the text). */
  fallbackText?: string;
  /**
   * 149: tried with `fallbackText` as its body when `interactive` is refused
   * (before the plain text), e.g. the reasons list → the old message with its button.
   */
  fallbackInteractive?: InteractiveSpec | null;
  /** Used only when WhatsApp says the 24 h window is closed. */
  template?: TemplateMessage | null;
  /** The window is known to be closed: send the template at once (no text attempt). */
  templateFirst?: boolean;
  purpose: string;
  externalId?: string;
  extraRaw?: Record<string, unknown>;
};

export type AutoResult =
  | { ok: true; wamid: string | null; messageId: string | null; via: "interactive" | "text" | "template" | "document" }
  | { ok: false; reason: "test_mode" | "window_closed" | "send_failed" | "no_recipient"; error?: string };

function validInteractive(m: AutoMessage["interactive"], body: string): boolean {
  if (!m) return false;
  if (Array.from(body).length > LIMITS.body) return false;
  if (m.type === "buttons") return fitsButtons(m.buttons.map((b) => b.title));
  return fitsRows(m.rows.map((r) => r.title)) && Array.from(m.button).length <= LIMITS.buttonTitle;
}

export async function autoSend(m: AutoMessage, settings: AutomationSettings, deps: SendDeps): Promise<AutoResult> {
  const phone = m.to.phone;
  if (!phone && !m.to.userId) return { ok: false, reason: "no_recipient" };
  if (!mayAutoSend(settings, phone)) {
    deps.log("automation: not sent (test mode)", { purpose: m.purpose });
    return { ok: false, reason: "test_mode" };
  }

  let r: SendResult | null = null;
  let via: "interactive" | "text" | "template" | "document" = "text";
  let text = m.text;
  if (m.templateFirst && m.template && deps.provider.sendTemplate) {
    // Same path as a 131047 answer, without the doomed text attempt.
    r = { ok: false, errorCode: "131047", errorMessage: "window closed (known)", retryable: false, windowClosed: true };
  }
  if (!r && m.document) {
    if (!deps.provider.sendDocument) return { ok: false, reason: "send_failed", error: "provider cannot send documents" };
    r = await deps.provider.sendDocument(m.to, m.document, m.text, { externalId: m.externalId });
    via = "document";
    text = `📄 ${m.document.filename}\n${m.text}`;
  }
  if (!r && m.interactive && deps.provider.sendInteractive && validInteractive(m.interactive, m.text)) {
    r = await deps.provider.sendInteractive(m.to, { ...m.interactive, body: m.text } as InteractiveMessage, { externalId: m.externalId });
    via = "interactive";
    if (!r.ok && !r.windowClosed) {
      deps.log("automation: interactive refused, sending plain text", { purpose: m.purpose, error: r.errorMessage });
      r = null;
    }
  }
  if (!r && m.fallbackInteractive && deps.provider.sendInteractive) {
    const body = m.fallbackText ?? m.text;
    if (validInteractive(m.fallbackInteractive, body)) {
      r = await deps.provider.sendInteractive(m.to, { ...m.fallbackInteractive, body } as InteractiveMessage, { externalId: m.externalId ? `${m.externalId}-b` : undefined });
      via = "interactive";
      text = body;
      if (!r.ok && !r.windowClosed) {
        deps.log("automation: fallback interactive refused, sending plain text", { purpose: m.purpose, error: r.errorMessage });
        r = null;
      }
    }
  }
  if (!r) {
    text = m.fallbackText ?? m.text;
    via = "text";
    r = await deps.provider.sendText(m.to, text, { externalId: m.externalId });
  }
  if (!r.ok && r.windowClosed) {
    if (m.template && deps.provider.sendTemplate) {
      const t = await deps.provider.sendTemplate(m.to, m.template, { externalId: m.externalId });
      if (t.ok) {
        r = t;
        via = "template";
        text = `[قالب ${m.template.name}] ${m.template.bodyParams.join(" | ")}`;
      } else {
        deps.log("automation: template refused", { purpose: m.purpose, template: m.template.name, error: t.errorMessage });
        return { ok: false, reason: "window_closed", error: t.errorMessage };
      }
    } else {
      return { ok: false, reason: "window_closed", error: r.errorMessage };
    }
  }
  if (!r.ok) {
    deps.log("automation: not sent", { purpose: m.purpose, error: r.errorMessage });
    return { ok: false, reason: "send_failed", error: r.errorMessage };
  }
  let messageId: string | null = null;
  try {
    messageId = await deps.recordOutbound({
      kind: "outbound",
      sender: "system",
      wa_id: phone,
      wa_user_id: m.to.userId,
      wamid: r.wamid,
      provider_message_id: r.providerMessageId,
      type: via === "interactive" ? "interactive" : "text",
      text,
      status: r.status,
      sent_at: new Date(deps.now()).toISOString(),
      raw: { purpose: m.purpose, automation: true, ...(m.extraRaw ?? {}) },
    });
  } catch (e) {
    deps.log("automation: sent but not recorded", { purpose: m.purpose, error: e instanceof Error ? e.message : String(e) });
  }
  return { ok: true, wamid: r.wamid, messageId, via };
}
