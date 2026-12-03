/**
 * Section 9 of the owner brief (2026-12-03): which pushes the team gets.
 * Every push names its kind; automation_settings.notify_kinds (105) turns
 * each kind on or off (defaults: NOTIFY_KINDS). Each push opens the order or
 * the chat it is about.
 *
 * When the setting cannot be read (before 105, a database error) every push
 * goes as before: a read problem never silences an alert.
 */
import { createServiceClient } from "@/lib/supabase/service";
import { notifyOn, NOTIFY_KINDS } from "./logic";

const TTL_MS = 30_000;
let cache: { at: number; kinds: Record<string, unknown> | null } | null = null;

/** Kinds about a conversation (the push opens the chat); the others open the order. */
const CHAT_KINDS = new Set(["needs_attention", "voice", "bot_notice"]);

async function readKinds(): Promise<Record<string, unknown> | null | "unreadable"> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.kinds;
  try {
    const { data, error } = await createServiceClient().from("automation_settings").select("notify_kinds").eq("id", true).maybeSingle();
    if (error) return "unreadable";
    const raw = (data as { notify_kinds?: unknown } | null)?.notify_kinds;
    const kinds = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    cache = { at: Date.now(), kinds };
    return kinds;
  } catch {
    return "unreadable";
  }
}

/** Is this kind of push on? */
export async function notifyAllowed(kind: string | null | undefined): Promise<boolean> {
  const kinds = await readKinds();
  if (kinds === "unreadable") return true;
  return notifyOn(kinds, kind);
}

/** Only for tests: forget the cached setting. */
export function resetNotifyCache(): void {
  cache = null;
}

/** The page a push opens: the chat for chat kinds, else the order (opened in the orders page), else the chat, else the automation page. */
export function notifyLink(
  site: string,
  input: { kind?: string | null; orderId?: string | null; conversationId?: string | null },
): string {
  const chat = input.conversationId ? `${site}/admin/whatsapp/${input.conversationId}` : null;
  const order = input.orderId ? `${site}/admin/orders?open=${input.orderId}` : null;
  if (input.kind && CHAT_KINDS.has(input.kind)) return chat ?? order ?? `${site}/admin/whatsapp`;
  return order ?? chat ?? `${site}/admin/whatsapp/automation`;
}

/** The handoff push kinds (notify_handoff): a person is needed, a bot notice, a voice note. */
export function handoffKind(kind: unknown): "needs_attention" | "bot_notice" | "voice" {
  return kind === "notice" ? "bot_notice" : kind === "voice" ? "voice" : "needs_attention";
}

export { NOTIFY_KINDS };
