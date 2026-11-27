/**
 * Pure helpers for the WhatsApp inbox pages (migration 085 tables). No I/O,
 * so the list and the conversation view share them and tests cover them.
 */

export const WA_CONVERSATION_SELECT =
  "id, wa_id, wa_user_id, customer_name, mode, human_until, ctwa_clid, ad_source, ad_referral_at, last_customer_message_at, last_message_at, last_message_preview, last_message_direction, last_message_sender, needs_attention, attention_reason, attention_at, opted_out, created_at";

export const WA_MESSAGE_SELECT =
  "id, conversation_id, direction, sender, type, text, media_path, media_mime, media_status, status, error, is_history, sent_at";

export type WaSender = "customer" | "bot" | "staff" | "system";

export type WaConversationRow = {
  id: string;
  wa_id: string | null;
  wa_user_id: string | null;
  customer_name: string | null;
  mode: "bot" | "human";
  human_until: string | null;
  ctwa_clid: string | null;
  ad_source: Record<string, unknown> | null;
  ad_referral_at: string | null;
  last_customer_message_at: string | null;
  last_message_at: string | null;
  last_message_preview: string | null;
  last_message_direction: "in" | "out" | null;
  last_message_sender: WaSender | null;
  needs_attention: boolean;
  attention_reason: string | null;
  attention_at: string | null;
  opted_out: boolean;
  created_at: string;
};

export type WaMessageRow = {
  id: string;
  conversation_id: string;
  direction: "in" | "out";
  sender: WaSender;
  type: string;
  text: string | null;
  media_path: string | null;
  media_mime: string | null;
  media_status: "pending" | "stored" | "failed" | "skipped" | null;
  status: string | null;
  error: string | null;
  is_history: boolean;
  sent_at: string;
};

/** A message row plus a short-lived signed URL for its stored media. */
export type WaMessageView = WaMessageRow & { media_url: string | null };

export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export type ModeState =
  | { kind: "bot" }
  | { kind: "human_until"; until: string }
  | { kind: "human_stopped" };

/**
 * What the bot may do in this chat. A takeover whose end has passed counts as
 * "bot" (the engine switches it back when it next runs).
 */
export function modeState(c: Pick<WaConversationRow, "mode" | "human_until">, nowMs: number): ModeState {
  if (c.mode !== "human") return { kind: "bot" };
  if (!c.human_until) return { kind: "human_stopped" };
  return Date.parse(c.human_until) > nowMs ? { kind: "human_until", until: c.human_until } : { kind: "bot" };
}

export type ServiceWindow = { open: true; until: string } | { open: false; never: boolean };

/** The 24h customer service window: opened only by a live customer message. */
export function serviceWindow(c: Pick<WaConversationRow, "last_customer_message_at">, nowMs: number): ServiceWindow {
  if (!c.last_customer_message_at) return { open: false, never: true };
  const until = Date.parse(c.last_customer_message_at) + SERVICE_WINDOW_MS;
  return until > nowMs ? { open: true, until: new Date(until).toISOString() } : { open: false, never: false };
}

/** "+222 33 71 39 57" for Mauritanian numbers, "+<digits>" otherwise. */
export function formatWaPhone(waId: string | null): string | null {
  if (!waId) return null;
  const m = /^222(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(waId);
  return m ? `+222 ${m[1]} ${m[2]} ${m[3]} ${m[4]}` : `+${waId}`;
}

export type InboxFilter = "all" | "attention" | "bot" | "human";

export function matchesInboxFilter(
  c: WaConversationRow,
  filter: InboxFilter,
  query: string,
  nowMs: number,
): boolean {
  if (filter === "attention" && !c.needs_attention) return false;
  if (filter === "bot" && modeState(c, nowMs).kind !== "bot") return false;
  if (filter === "human" && modeState(c, nowMs).kind === "bot") return false;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const digits = q.replace(/\D/g, "");
  if (digits.length >= 3 && c.wa_id?.includes(digits)) return true;
  return (c.customer_name ?? "").toLowerCase().includes(q);
}

/** Chats that need attention first (newest alert first), then by last message. */
export function sortConversations(rows: WaConversationRow[]): WaConversationRow[] {
  const t = (v: string | null) => (v ? Date.parse(v) : 0);
  return [...rows].sort((a, b) => {
    if (a.needs_attention !== b.needs_attention) return a.needs_attention ? -1 : 1;
    if (a.needs_attention && b.needs_attention) {
      const d = t(b.attention_at) - t(a.attention_at);
      if (d !== 0) return d;
    }
    return t(b.last_message_at) - t(a.last_message_at);
  });
}

/** The ad a conversation came from, when it has a referral. */
export function adSummary(adSource: Record<string, unknown> | null): {
  headline: string | null;
  sourceId: string | null;
  sourceUrl: string | null;
} | null {
  if (!adSource) return null;
  const s = (k: string) => (typeof adSource[k] === "string" && (adSource[k] as string).trim() ? (adSource[k] as string).trim() : null);
  return { headline: s("headline"), sourceId: s("source_id"), sourceUrl: s("source_url") };
}

/** Rows whose needs_attention just turned on: these ring the bell. */
export function newlyNeedingAttention(before: WaConversationRow | undefined, after: WaConversationRow): boolean {
  return after.needs_attention && !(before?.needs_attention ?? false);
}

/** The conversation-page actions and the columns each one writes. */
export type ConversationAction = "return_to_bot" | "stop_bot" | "mark_handled";

export function conversationActionPatch(action: ConversationAction): Record<string, unknown> {
  switch (action) {
    case "return_to_bot":
      return { mode: "bot", human_until: null, needs_attention: false, attention_reason: null, attention_at: null };
    case "stop_bot":
      return { mode: "human", human_until: null };
    case "mark_handled":
      return { needs_attention: false, attention_reason: null, attention_at: null };
  }
}
