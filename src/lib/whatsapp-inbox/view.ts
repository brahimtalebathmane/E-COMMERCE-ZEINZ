/**
 * Pure helpers for the WhatsApp inbox pages (migration 085 tables). No I/O,
 * so the list and the conversation view share them and tests cover them.
 */

export const WA_CONVERSATION_SELECT =
  "id, wa_id, wa_user_id, customer_name, mode, human_until, ctwa_clid, ad_source, ad_referral_at, last_customer_message_at, last_message_at, last_message_preview, last_message_direction, last_message_sender, needs_attention, attention_reason, attention_at, opted_out, created_at";

export const WA_MESSAGE_SELECT =
  "id, conversation_id, direction, sender, type, text, media_path, media_mime, media_status, status, error, is_history, sent_at, wamid, reply_to_wamid, sent_by, raw_reaction:raw->reaction, raw_revoke:raw->revoke, raw_edit:raw->edit, raw_duration:raw->duration_sec, raw_purpose:raw->>purpose, raw_client:raw->>client_id, raw_template:raw->>template";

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
  /** 122: WhatsApp ids for quoting, the staff member who sent it, and small raw fields. */
  wamid?: string | null;
  reply_to_wamid?: string | null;
  sent_by?: string | null;
  raw_reaction?: { emoji?: string; message_id?: string } | null;
  raw_revoke?: { originalMessageId?: string } | null;
  raw_edit?: { originalMessageId?: string; message?: { text?: { body?: string } } } | null;
  raw_duration?: number | null;
  raw_purpose?: string | null;
  raw_client?: string | null;
  raw_template?: string | null;
};

/** A message row plus a short-lived signed URL for its stored media. */
export type WaMessageView = WaMessageRow & { media_url: string | null };

/**
 * 122: a realtime payload carries the whole row (raw included) instead of the
 * aliased raw_* fields of WA_MESSAGE_SELECT: derive them so both look alike.
 */
export function messageRowFromRealtime(row: Record<string, unknown>): WaMessageRow {
  const raw = row.raw && typeof row.raw === "object" ? (row.raw as Record<string, unknown>) : {};
  const obj = (v: unknown) => (v && typeof v === "object" ? (v as never) : null);
  const s = (v: unknown) => (typeof v === "string" ? v : null);
  const { raw: _raw, ...rest } = row;
  void _raw;
  return {
    ...(rest as unknown as WaMessageRow),
    raw_reaction: obj(raw.reaction),
    raw_revoke: obj(raw.revoke),
    raw_edit: obj(raw.edit),
    raw_duration: typeof raw.duration_sec === "number" ? raw.duration_sec : null,
    raw_purpose: s(raw.purpose),
    raw_client: s(raw.client_id),
    raw_template: s(raw.template),
  };
}

const TZ = "Africa/Nouakchott";
const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const hmFmt = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
const weekdayFmt = new Intl.DateTimeFormat("ar", { timeZone: TZ, weekday: "long" });
const dateFmt = new Intl.DateTimeFormat("ar-u-nu-latn", { timeZone: TZ, day: "numeric", month: "numeric", year: "numeric" });
const longDateFmt = new Intl.DateTimeFormat("ar-u-nu-latn", { timeZone: TZ, day: "numeric", month: "long", year: "numeric" });

/** YYYY-MM-DD in Nouakchott (the business clock). */
export function waDayKey(iso: string | number | Date): string {
  return dayFmt.format(new Date(iso));
}

/** "14:30" */
export function waClock(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : hmFmt.format(d);
}

function daysBetween(dayA: string, dayB: string): number {
  return Math.round((Date.parse(`${dayA}T00:00:00Z`) - Date.parse(`${dayB}T00:00:00Z`)) / 86_400_000);
}

/** Inbox row time, as WhatsApp: the hour today, «أمس», the weekday within a week, then the date. */
export function waListTime(iso: string | null | undefined, nowMs: number, yesterday: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const diff = daysBetween(waDayKey(nowMs), waDayKey(d));
  if (diff <= 0) return hmFmt.format(d);
  if (diff === 1) return yesterday;
  if (diff < 7) return weekdayFmt.format(d);
  return dateFmt.format(d);
}

/** Day separator in a chat: «اليوم», «أمس», the weekday within a week, then the full date. */
export function waDayLabel(dayKey: string, nowMs: number, today: string, yesterday: string): string {
  const diff = daysBetween(waDayKey(nowMs), dayKey);
  if (diff <= 0) return today;
  if (diff === 1) return yesterday;
  const d = new Date(`${dayKey}T12:00:00Z`);
  if (diff < 7) return weekdayFmt.format(d);
  return longDateFmt.format(d);
}

/** A stable avatar hue (0–359) from the number or id. */
export function avatarHue(seed: string | null | undefined): number {
  let h = 0;
  for (const ch of seed ?? "") h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 360;
}

/** One or two initials from the name (Arabic or Latin), else the last two digits of the number. */
export function avatarInitials(name: string | null | undefined, waId: string | null | undefined): string {
  const words = (name ?? "").trim().split(/\s+/).filter((w) => /\p{L}/u.test(w));
  if (words.length >= 2) return (Array.from(words[0])[0] + Array.from(words[1])[0]).toUpperCase();
  if (words.length === 1) return Array.from(words[0]).slice(0, 2).join("").toUpperCase();
  return (waId ?? "").slice(-2) || "?";
}

/** The media kind of a last-message preview such as "[audio]" (wa_ingest_message writes "[type]" when there is no text). */
export function previewKind(preview: string | null | undefined): string | null {
  const m = /^\[([a-z_]+)\]$/.exec((preview ?? "").trim());
  return m ? m[1] : null;
}

/** "1:05" */
export function formatDuration(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return "0:00";
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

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
