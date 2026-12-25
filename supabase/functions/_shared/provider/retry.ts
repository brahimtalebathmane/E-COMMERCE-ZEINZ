/**
 * Sends that WhatsApp refuses for a moment (131000 "Something went wrong",
 * 131016 service unavailable, 130429 rate limit) are tried again here, for
 * EVERY kind of message: text, photo, video, buttons, lists, templates.
 *
 * On 2026-12-24 22:12 WhatsApp refused everything for about 20 seconds: the
 * customer who had just picked a transport company got neither the order
 * summary nor the plain text. The waits below ride out a short blip; a longer
 * outage is finished by the minute tick (bot/resend-failed.ts).
 *
 * Only an explicit refusal is tried again (nothing was sent, so no duplicate);
 * a network error is ambiguous and stays with the caller. After a send used up
 * its tries, the next sends get one try each for COOLDOWN_MS, so a long outage
 * never holds a run (or the minute tick) for minutes.
 */
import type { SendResult, WhatsAppProvider } from "./types.ts";

export const TRANSIENT_SEND_CODES = new Set(["131000", "131016", "130429"]);
export const SEND_RETRY_WAITS_MS = [2_000, 6_000];
export const SEND_RETRY_COOLDOWN_MS = 30_000;

/** An error text (bot_runs.error, a send reason) worth sending again later. */
export function isTransientSendError(error: string | null | undefined): boolean {
  return !!error && /\b(131000|131016|130429)\b|^429:|^5\d\d:|\bHTTP (429|5\d\d)\b|\bnetwork:/.test(error);
}

const SENDS = ["sendText", "sendImage", "sendVideo", "sendAudio", "sendDocument", "sendTemplate", "sendInteractive"] as const;

export function withSendRetry<P extends Partial<WhatsAppProvider>>(
  provider: P,
  deps: { sleep: (ms: number) => Promise<void>; now: () => number; log?: (message: string, fields?: Record<string, unknown>) => void },
): P {
  let coolUntil = 0;
  const refused = (r: SendResult) => !r.ok && TRANSIENT_SEND_CODES.has(String(r.errorCode ?? ""));
  const out = { ...provider } as Record<string, unknown>;
  for (const name of SENDS) {
    const original = (provider as Record<string, unknown>)[name] as ((...args: unknown[]) => Promise<SendResult>) | undefined;
    if (!original) continue;
    out[name] = async (...args: unknown[]): Promise<SendResult> => {
      let r = await original.apply(provider, args);
      if (!refused(r) || deps.now() < coolUntil) return r;
      for (const wait of SEND_RETRY_WAITS_MS) {
        await deps.sleep(wait);
        r = await original.apply(provider, args);
        if (!refused(r)) {
          deps.log?.("send: went through after a retry", { kind: name, ok: r.ok });
          return r;
        }
      }
      coolUntil = deps.now() + SEND_RETRY_COOLDOWN_MS;
      deps.log?.("send: WhatsApp keeps refusing", { kind: name, error: r.ok ? null : r.errorMessage });
      return r;
    };
  }
  return out as P;
}
