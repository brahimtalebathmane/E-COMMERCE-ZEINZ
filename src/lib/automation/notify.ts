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
import { buildWaMeLink } from "@/lib/whatsapp-inbox/wa-me";

const TTL_MS = 30_000;
let cache: { at: number; kinds: Record<string, unknown> | null } | null = null;

/** Kinds about a conversation (the push opens the chat); the others open the order. */
const CHAT_KINDS = new Set(["needs_attention", "voice", "bot_notice", "customer_problem"]);
/** Kinds whose push opens the customer's chat straight in the team's WhatsApp app (wa.me), when the number is known. */
const WA_ME_KINDS = new Set(["needs_attention", "voice", "customer_problem"]);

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

/** The page a push opens: wa.me for a voice note / needs-a-person push with a known number, the chat for chat kinds, else the order (opened in the orders page), else the chat, else the automation page. */
export function notifyLink(
  site: string,
  input: { kind?: string | null; orderId?: string | null; conversationId?: string | null; waId?: string | null },
): string {
  if (input.kind && WA_ME_KINDS.has(input.kind)) {
    const waMe = buildWaMeLink({ wa_id: input.waId });
    if (waMe) return waMe;
  }
  const chat = input.conversationId ? `${site}/admin/whatsapp/${input.conversationId}` : null;
  const order = input.orderId ? `${site}/admin/orders?open=${input.orderId}` : null;
  if (input.kind && CHAT_KINDS.has(input.kind)) return chat ?? order ?? `${site}/admin/whatsapp`;
  return order ?? chat ?? `${site}/admin/whatsapp/automation`;
}

/** Does this kind's push open wa.me (so the caller should look up the number)? */
export function wantsWaMe(kind: string | null | undefined): boolean {
  return !!kind && WA_ME_KINDS.has(kind);
}

/** The conversation's wa_id for a wa.me push; null on any problem (the push then opens the chat in ZEINZ). */
export async function conversationWaId(conversationId: string | null | undefined): Promise<string | null> {
  if (!conversationId) return null;
  try {
    const { data } = await createServiceClient().from("wa_conversations").select("wa_id").eq("id", conversationId).maybeSingle();
    const waId = (data as { wa_id?: unknown } | null)?.wa_id;
    return typeof waId === "string" ? waId : null;
  } catch {
    return null;
  }
}

/** The handoff push kinds (notify_handoff): a person is needed, a bot notice, a voice note. */
export function handoffKind(kind: unknown): "needs_attention" | "bot_notice" | "voice" {
  return kind === "notice" ? "bot_notice" : kind === "voice" ? "voice" : "needs_attention";
}

export { NOTIFY_KINDS };
