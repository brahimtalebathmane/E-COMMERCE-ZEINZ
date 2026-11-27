/**
 * History sync (bulk) events are queued by the webhook with one insert each
 * and ingested here in batches: one call claims a batch (globally throttled in
 * SQL: at most one claim per interval for the whole project), one call ingests
 * it and marks the events processed. History never downloads media, never
 * opens a 24h window, never reads bot settings and never starts the bot.
 */
import { ingestPayload } from "./inbox.ts";
import type { WhatsAppProvider } from "./provider/types.ts";

export const HISTORY_BATCH = 100;
/** Global: at most one batch per interval → ≤ HISTORY_BATCH / interval events per second. */
export const HISTORY_MIN_INTERVAL_MS = 2_000;

export type ClaimedHistoryEvent = { event_id: string; payload: unknown };
export type HistoryBatchItem = { event_id: string; messages: Record<string, unknown>[] };

export interface HistoryStore {
  /** Claims queued history events; empty when another drainer claimed within the interval. */
  claim(limit: number, minIntervalMs: number): Promise<ClaimedHistoryEvent[]>;
  /** Ingests the messages and marks the events processed, in one call. */
  ingestBatch(items: HistoryBatchItem[]): Promise<{ ingested: number; failed: number }>;
}

export type DrainResult = { claimed: number; ingested: number; failed: number };

/** One batch. Never throws (a failure leaves the events claimed; they are reclaimed after 2 minutes). */
export async function drainHistoryOnce(deps: {
  store: HistoryStore;
  provider: Pick<WhatsAppProvider, "parseWebhook">;
  log: (message: string, fields?: Record<string, unknown>) => void;
  batch?: number;
  minIntervalMs?: number;
}): Promise<DrainResult> {
  try {
    const rows = await deps.store.claim(deps.batch ?? HISTORY_BATCH, deps.minIntervalMs ?? HISTORY_MIN_INTERVAL_MS);
    if (!rows.length) return { claimed: 0, ingested: 0, failed: 0 };
    const items: HistoryBatchItem[] = rows.map((r) => ({
      event_id: r.event_id,
      messages: deps.provider
        .parseWebhook(JSON.stringify(r.payload))
        .flatMap((e) => (e.kind === "message" && e.message.kind === "history" ? [ingestPayload(e.message, 0)] : [])),
    }));
    const res = await deps.store.ingestBatch(items);
    deps.log("history: batch ingested", { claimed: rows.length, ...res });
    return { claimed: rows.length, ...res };
  } catch (error) {
    deps.log("history: drain failed", { error: error instanceof Error ? error.message : String(error) });
    return { claimed: 0, ingested: 0, failed: 0 };
  }
}
