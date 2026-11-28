/**
 * Decides, in memory only, whether ycloud-webhook shows "typing…" for a live
 * customer message the moment it arrives (before storing it or calling
 * wa-bot). No database call on that path:
 *
 *   - bot_settings (kill switch, whitelist mode + numbers) are cached per
 *     isolate and refreshed in the background (stale-while-revalidate);
 *   - chats the bot must not answer (staff takeover, opted out) are learned
 *     from staff echoes and from wa-bot's answer to each run, and expire.
 *
 * Cold settings (first request of an isolate): no indicator from the webhook;
 * wa-bot then shows it itself at the start of its run. A cold chat entry:
 * the indicator is shown when the bot is on and the number passes the whitelist.
 */

export type TypingSettings = { enabled: boolean; whitelist_mode: boolean; whitelist_numbers: string[] };

export const TYPING_SETTINGS_TTL_MS = 30_000;
/** How long an "open-ended" block (takeover with no end, opt-out) is trusted before wa-bot confirms it again. */
export const TYPING_BLOCK_MAX_MS = 6 * 60 * 60 * 1000;
const MAX_BLOCKED = 5_000;

function digits(s: string): string {
  return s.replace(/\D/g, "");
}

/** E.164 digits, "+…", spaces, or 8-digit local Mauritanian entries. */
export function isWhitelisted(waId: string | null, list: string[]): boolean {
  if (!waId) return false;
  return list.some((raw) => {
    const n = digits(raw);
    return n === waId || (n.length === 8 && `222${n}` === waId);
  });
}

export type TypingDecision = "fire" | "skip" | "unknown";

export type TypingGate = {
  /** "unknown": settings not loaded yet in this isolate (a background load starts). */
  decide(waId: string | null): TypingDecision;
  /** The bot must not answer this chat until `untilMs` (or for TYPING_BLOCK_MAX_MS when null). */
  block(waId: string, untilMs: number | null): void;
  unblock(waId: string): void;
  /** Loads the settings in the background if they are missing or stale. */
  warm(): void;
};

export function createTypingGate(opts: { load: () => Promise<TypingSettings>; now?: () => number; ttlMs?: number; onError?: (error: unknown) => void }): TypingGate {
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? TYPING_SETTINGS_TTL_MS;
  let settings: { at: number; value: TypingSettings } | null = null;
  let loading: Promise<void> | null = null;
  const blocked = new Map<string, number>();

  const warm = () => {
    if (loading || (settings && now() - settings.at < ttl)) return;
    loading = opts
      .load()
      .then((value) => {
        settings = { at: now(), value };
      })
      .catch((error) => opts.onError?.(error))
      .finally(() => {
        loading = null;
      });
  };

  return {
    decide(waId) {
      warm();
      if (!settings) return "unknown";
      const s = settings.value;
      if (!s.enabled) return "skip";
      if (s.whitelist_mode && !isWhitelisted(waId, s.whitelist_numbers ?? [])) return "skip";
      if (waId) {
        const until = blocked.get(waId);
        if (until !== undefined) {
          if (until > now()) return "skip";
          blocked.delete(waId);
        }
      }
      return "fire";
    },
    block(waId, untilMs) {
      const cap = now() + TYPING_BLOCK_MAX_MS;
      if (blocked.size >= MAX_BLOCKED) blocked.clear();
      blocked.set(waId, untilMs === null ? cap : Math.min(untilMs, cap));
    },
    unblock(waId) {
      blocked.delete(waId);
    },
    warm,
  };
}
