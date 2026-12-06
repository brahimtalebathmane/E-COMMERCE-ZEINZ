/**
 * retry_fallbacks: the bot answers again the chats it left on its fallback
 * text (a model outage: no credit, a bad key…), once the team has fixed it.
 *
 * Candidates (store.retryCandidates): the chat's latest run of the last 24 h
 * fell back, mode bot, not opted out, no staff message after that fallback.
 * At most RETRY_MAX chats per call, oldest fallback first; each run starts
 * RETRY_GAP_MS after the previous one (runs may overlap: each chat has its own
 * lock). runBot({ retryFallback: true }) answers the customer messages before
 * the fallback text, sends nothing if the model fails again, and clears
 * needs_attention when it replies.
 *
 * Two runs in a row that fall back again (the model is still down) stop the
 * batch: the chats not started stay candidates for the next press.
 */
import { RETRY_WINDOW_MS, runBot, type BotDeps, type RunResult } from "./engine.ts";

export const RETRY_MAX = 50;
export const RETRY_GAP_MS = 3_000;
/** Runs that fell back again, in a row, that stop the batch. */
export const RETRY_STOP_AFTER = 2;

export type RetrySummary = {
  candidates: number;
  started: number;
  stoppedEarly: boolean;
  outcomes: Record<string, number>;
};

export async function retryCandidates(deps: Pick<BotDeps, "store" | "now">): Promise<Array<{ conversationId: string; fallbackAt: string }>> {
  if (!deps.store.retryCandidates) throw new Error("retry candidates not supported by this store");
  return deps.store.retryCandidates(new Date(deps.now() - RETRY_WINDOW_MS).toISOString());
}

export async function retryFallbacks(
  deps: BotDeps,
  candidates: Array<{ conversationId: string }>,
  opts: { max?: number; gapMs?: number } = {},
): Promise<RetrySummary> {
  const list = candidates.slice(0, opts.max ?? RETRY_MAX);
  const gap = opts.gapMs ?? RETRY_GAP_MS;
  const outcomes: Record<string, number> = {};
  const runs: Promise<void>[] = [];
  let fallbacksInRow = 0;
  let stoppedEarly = false;

  const done = (r: RunResult) => {
    const key = r.reason ? `${r.outcome}:${r.reason}` : r.outcome;
    outcomes[key] = (outcomes[key] ?? 0) + 1;
    // Only runs that reached the model count (a skip says nothing about it).
    if (r.outcome === "fallback") fallbacksInRow += 1;
    else if (r.outcome !== "skipped") fallbacksInRow = 0;
  };

  for (let i = 0; i < list.length; i += 1) {
    if (i > 0) await deps.sleep(gap);
    // Checked after the wait: the runs started before it have had time to end.
    if (fallbacksInRow >= RETRY_STOP_AFTER) {
      stoppedEarly = true;
      break;
    }
    const { conversationId } = list[i];
    runs.push(
      runBot({ conversationId, messageId: null, sentAt: null, retryFallback: true }, deps)
        .then(done)
        .catch((e) => {
          outcomes.crashed = (outcomes.crashed ?? 0) + 1;
          deps.log("bot: retry run crashed", { conversationId, error: e instanceof Error ? e.message : String(e) });
        }),
    );
  }
  await Promise.all(runs);
  const summary = { candidates: candidates.length, started: runs.length, stoppedEarly, outcomes };
  deps.log("bot: retry_fallbacks finished", summary);
  return summary;
}
