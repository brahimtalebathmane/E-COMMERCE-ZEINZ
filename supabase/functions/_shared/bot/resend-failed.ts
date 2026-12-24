/**
 * Replies WhatsApp refused (run outcome "failed" with a passing error) are sent
 * again by the minute tick until they arrive, instead of leaving the customer
 * in silence.
 *
 * Candidates (store.failedSends): the chat's latest run failed to send, mode
 * bot, not opted out, nothing sent to the customer since. The run itself
 * (runBot with resendFailed) takes the chat's lock and looks again, so
 * overlapping ticks or a new customer message never cause a second answer. An
 * order recorded by the failed run gets its summary and buttons; no second
 * order is created.
 *
 * Each failure is a new "failed" run: their count is the attempt number, and
 * RESEND_WAITS_MS the wait before the next one. After the last one the chat
 * stays flagged for the team, which is pushed once.
 */
import { isTransientSendError } from "../provider/retry.ts";
import { runBot, type BotDeps } from "./engine.ts";

const MIN = 60_000;
/** Wait after the 1st, 2nd, … failed run. */
export const RESEND_WAITS_MS = [30_000, MIN, 2 * MIN, 5 * MIN, 10 * MIN, 20 * MIN, 30 * MIN, 60 * MIN, 60 * MIN, 60 * MIN];
/** An order of the failed run was recorded at most this long before the run ended. */
export const ORDER_LOOKBACK_MS = 3 * MIN;
/** WhatsApp's 24 h window, with a margin. */
export const RESEND_WINDOW_MS = 23 * 60 * MIN;
export const RESEND_MAX_PER_TICK = 20;
/** The team is told at this attempt (about 3 minutes of silence), once. */
export const RESEND_ALERT_AT = 3;

export async function resendFailedReplies(
  deps: BotDeps,
  waitUntil: (p: Promise<unknown>) => void,
): Promise<{ due: number; started: number }> {
  if (!deps.store.failedSends) return { due: 0, started: 0 };
  const now = deps.now();
  const list = await deps.store.failedSends(new Date(now - RESEND_WINDOW_MS).toISOString());
  const due = list.filter((c) => {
    const wait = RESEND_WAITS_MS[c.failures - 1];
    return wait !== undefined && isTransientSendError(c.error) && now - Date.parse(c.failedAt) >= wait;
  });
  const batch = due.slice(0, RESEND_MAX_PER_TICK);
  for (const c of batch) {
    const { conversationId } = c;
    waitUntil(
      runBot({ conversationId, messageId: null, sentAt: null, resendFailed: { since: new Date(Date.parse(c.firstFailedAt) - ORDER_LOOKBACK_MS).toISOString() } }, deps)
        .then(async (r) => {
          deps.log("bot: resend finished", { conversationId, attempt: c.failures, outcome: r.outcome, reason: r.reason ?? null });
          if (r.outcome === "failed" && c.failures + 1 === RESEND_ALERT_AT) {
            await deps.app.notifyHandoff({
              conversationId,
              customerName: null,
              reason: "واتساب يرفض إرسال رد البوت، والمحاولة مستمرة آلياً",
              kind: "notice",
            });
          }
        })
        .catch((e) => deps.log("bot: resend crashed", { conversationId, error: e instanceof Error ? e.message : String(e) })),
    );
  }
  return { due: due.length, started: batch.length };
}
