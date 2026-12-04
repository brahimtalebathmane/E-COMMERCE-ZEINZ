/**
 * The webhook request cycle, independent of Deno so it can be tested in Node.
 *
 * Request path (what the provider waits for) — at most ONE database call:
 *   verify signature (no DB) → insert the raw event (duplicate id → 200) → 200.
 * Then, in the background, bounded per isolate:
 *   - bulk events (history sync) are NOT processed here: they stay queued and
 *     a drainer ingests them in batches, globally rate-limited (088);
 *   - live events are processed with at most MAX_CONCURRENT at a time; past
 *     MAX_QUEUED they are left for the stale sweep instead of piling up;
 *   - new customer messages start the bot (wa-bot decides whether to answer);
 *   - the stale sweep and the history drain run at most every SWEEP_EVERY_MS /
 *     DRAIN_EVERY_MS per isolate.
 * A circuit breaker answers 503 without touching the database for a while
 * after repeated storage failures, so a struggling database gets air; the
 * provider redelivers later.
 *
 * Incident 2026-11-27 12:35–12:55 UTC: a history re-sync (~5,000 events,
 * ~9,100 deliveries) cost ~5 REST calls per delivery (settings read, insert,
 * ingest, finish, sweep) and exhausted the database.
 */
import { processEvent, type InboxDeps, type EventOutcome, type InboxStore } from "./inbox.ts";
import type { WebhookEnvelope, WhatsAppProvider } from "./provider/types.ts";

export const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Live events taken over per sweep (processed one after the other inside one slot). */
export const STALE_EVENTS_PER_REQUEST = 20;
export const MAX_CONCURRENT = 4;
export const MAX_QUEUED = 64;
export const SWEEP_EVERY_MS = 60_000;
export const DRAIN_EVERY_MS = 2_000;
export const BREAKER_FAILURES = 3;
export const BREAKER_OPEN_MS = 20_000;

export type StoredEvent = { event_id: string; payload: unknown };

export interface EventStore {
  /** Inserts the event already claimed by this worker. "duplicate" when the id exists. */
  insert(envelope: WebhookEnvelope, payload: unknown): Promise<"inserted" | "duplicate">;
  /** processed = true sets processed_at; false keeps the event for a retry and records the error. */
  finish(eventId: string, result: { processed: boolean; error: string | null }): Promise<void>;
  /** Unprocessed live events whose worker died (never bulk events: 088). */
  claimStale(limit: number): Promise<StoredEvent[]>;
}

export type Logger = (message: string, fields?: Record<string, unknown>) => void;

/** A live customer message stored for the first time: the bot may answer it. */
export type NewCustomerMessage = {
  conversationId: string;
  messageId: string;
  sentAt: string;
  waId?: string | null;
  /** The webhook already showed "typing…" for it: wa-bot only refreshes it. */
  typingSent?: boolean;
  /** Id of a tapped button / list row: automation buttons are routed apart from the sales bot. */
  buttonPayload?: string | null;
  /** A 131060 placeholder: wa-bot waits for the real version instead of answering (see engine.ts). */
  unavailable?: boolean;
};

/**
 * Live inbound messages stored for the first time by these outcomes, or
 * upgraded from an "unsupported" placeholder to their real version (107) — not
 * redeliveries, echoes or history.
 */
export function newCustomerMessages(outcomes: EventOutcome[], typingSent = false): NewCustomerMessage[] {
  return outcomes.flatMap((o) =>
    o.kind === "message" && (o.inserted || o.upgraded === true) && o.messageKind === "inbound"
      ? [
          {
            conversationId: o.conversationId,
            messageId: o.messageId,
            sentAt: o.sentAt,
            waId: o.waId ?? null,
            typingSent,
            buttonPayload: o.buttonPayload ?? null,
            ...(o.inserted && o.unavailable === true ? { unavailable: true } : {}),
          },
        ]
      : [],
  );
}

/** Per-isolate state: breaker, concurrency, throttles. Create once per isolate. */
export type WebhookGuard = {
  breakerOpen(now: number): boolean;
  storageFailed(now: number): void;
  storageOk(): void;
  /** Runs `task` within the concurrency cap; false when the queue is full (task not run). */
  tryRun(task: () => Promise<void>): { accepted: boolean; done: Promise<void> };
  /** True at most once per interval (and never while a previous one runs). */
  shouldSweep(now: number): boolean;
  shouldDrain(now: number): boolean;
  drainFinished(): void;
  stats(): { running: number; queued: number; deferred: number };
};

export function createWebhookGuard(opts: { maxConcurrent?: number; maxQueued?: number; sweepEveryMs?: number; drainEveryMs?: number } = {}): WebhookGuard {
  const maxConcurrent = opts.maxConcurrent ?? MAX_CONCURRENT;
  const maxQueued = opts.maxQueued ?? MAX_QUEUED;
  const sweepEvery = opts.sweepEveryMs ?? SWEEP_EVERY_MS;
  const drainEvery = opts.drainEveryMs ?? DRAIN_EVERY_MS;
  let failures = 0;
  let openUntil = 0;
  let running = 0;
  let deferred = 0;
  const queue: Array<() => void> = [];
  let lastSweep = -Infinity;
  let lastDrain = -Infinity;
  let draining = false;

  const next = () => {
    if (running >= maxConcurrent) return;
    const start = queue.shift();
    if (start) start();
  };

  return {
    breakerOpen: (now) => now < openUntil,
    storageFailed(now) {
      failures += 1;
      if (failures >= BREAKER_FAILURES) {
        openUntil = now + BREAKER_OPEN_MS;
        failures = 0;
      }
    },
    storageOk() {
      failures = 0;
    },
    tryRun(task) {
      if (queue.length >= maxQueued) {
        deferred += 1;
        return { accepted: false, done: Promise.resolve() };
      }
      const done = new Promise<void>((resolve) => {
        queue.push(() => {
          running += 1;
          task()
            .catch(() => {})
            .finally(() => {
              running -= 1;
              resolve();
              next();
            });
        });
      });
      next();
      return { accepted: true, done };
    },
    shouldSweep(now) {
      if (now - lastSweep < sweepEvery) return false;
      lastSweep = now;
      return true;
    },
    shouldDrain(now) {
      if (draining || now - lastDrain < drainEvery) return false;
      lastDrain = now;
      draining = true;
      return true;
    },
    drainFinished() {
      draining = false;
    },
    stats: () => ({ running, queued: queue.length, deferred }),
  };
}

/** A value loaded at most once per ttl (per isolate); a failed load keeps the previous value. */
export function cachedValue<T>(load: () => Promise<T>, ttlMs: number, fallback: T, now: () => number = Date.now): () => Promise<T> {
  let value = fallback;
  let at = -Infinity;
  let inflight: Promise<T> | null = null;
  return async () => {
    if (now() - at < ttlMs) return value;
    if (inflight) return inflight;
    inflight = load()
      .then((v) => (value = v))
      .catch(() => value)
      .finally(() => {
        at = now();
        inflight = null;
      });
    return inflight;
  };
}

export type WebhookDeps = {
  /** null only for an unusable configuration (unknown provider): answer 503. Missing secrets give a provider whose signature check fails (401). */
  provider: WhatsAppProvider | null;
  events: EventStore;
  /** takeoverHours: a number, or a (cached) getter read only when a live event is processed. */
  inbox: { store: InboxStore; takeoverHours: number | (() => Promise<number>) };
  waitUntil: (promise: Promise<unknown>) => void;
  log: Logger;
  /** Starts the bot for new customer messages. Must not throw. */
  onCustomerMessages?: (messages: NewCustomerMessage[]) => Promise<void>;
  /**
   * Called with the raw body of every signed event, first thing after the
   * signature check (before storing it): shows "typing…" for a live customer
   * message, fire-and-forget, in memory only. True when it was shown. Must not throw or wait.
   */
  onSignedEvent?: (rawBody: string, receivedAt: number) => boolean;
  /** Every processed live event's outcomes (staff echoes teach the typing gate). Must not throw. */
  onOutcomes?: (outcomes: EventOutcome[]) => void;
  /** Ingests one batch of queued bulk (history) events. Must not throw. */
  drainBulk?: () => Promise<unknown>;
  /** Per-isolate guard; a fresh one per request when omitted (tests). */
  guard?: WebhookGuard;
  now?: () => number;
};

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1000);
}

/** Parses and applies one stored event, then records the result. Never throws. */
export async function processStoredEvent(
  eventId: string,
  rawBody: string,
  provider: WhatsAppProvider,
  deps: { events: EventStore; inbox: Omit<InboxDeps, "provider">; log: Logger },
): Promise<EventOutcome[]> {
  const outcomes: EventOutcome[] = [];
  const failures: string[] = [];
  for (const event of provider.parseWebhook(rawBody)) {
    try {
      outcomes.push(await processEvent(event, { ...deps.inbox, provider }));
    } catch (error) {
      failures.push(errorText(error));
    }
  }
  const warnings = outcomes
    .filter((o): o is Extract<EventOutcome, { kind: "ignored" }> => o.kind === "ignored")
    .map((o) => o.reason);
  try {
    await deps.events.finish(eventId, {
      processed: failures.length === 0,
      error: failures.length ? failures.join(" | ") : warnings.length ? `ignored: ${warnings.join(" | ")}` : null,
    });
  } catch (error) {
    deps.log("webhook: could not record the event result", { eventId, error: errorText(error) });
  }
  deps.log(failures.length ? "webhook: event failed, will retry" : "webhook: event processed", {
    eventId,
    outcomes: outcomes.map((o) =>
      o.kind === "message" ? `${o.messageKind}:${o.inserted ? "new" : o.upgraded ? "upgraded" : "dup"}${o.unavailable ? ":unavailable" : ""}${o.media ? `:${o.media}` : ""}` : o.kind === "status" ? `status:${o.changed}` : "ignored",
    ),
    failures: failures.length,
  });
  return outcomes;
}

async function takeoverHours(deps: WebhookDeps): Promise<number> {
  const t = deps.inbox.takeoverHours;
  return typeof t === "number" ? t : await t();
}

async function processLive(
  envelope: WebhookEnvelope,
  rawBody: string,
  provider: WhatsAppProvider,
  deps: WebhookDeps,
  guard: WebhookGuard,
  typingSent = false,
): Promise<void> {
  const inbox = { store: deps.inbox.store, takeoverHours: await takeoverHours(deps) };
  const outcomes = await processStoredEvent(envelope.eventId, rawBody, provider, { events: deps.events, inbox, log: deps.log });
  try {
    deps.onOutcomes?.(outcomes);
  } catch (error) {
    deps.log("webhook: outcome hook failed", { error: errorText(error) });
  }
  await startBot(newCustomerMessages(outcomes, typingSent), deps);
  if (!guard.shouldSweep((deps.now ?? Date.now)())) return;
  let stale: StoredEvent[] = [];
  try {
    stale = await deps.events.claimStale(STALE_EVENTS_PER_REQUEST);
  } catch (error) {
    deps.log("webhook: stale-event sweep failed", { error: errorText(error) });
  }
  for (const ev of stale) {
    const late = await processStoredEvent(ev.event_id, JSON.stringify(ev.payload), provider, { events: deps.events, inbox, log: deps.log });
    await startBot(newCustomerMessages(late), deps);
  }
}

async function startBot(messages: NewCustomerMessage[], deps: WebhookDeps): Promise<void> {
  if (!messages.length || !deps.onCustomerMessages) return;
  try {
    await deps.onCustomerMessages(messages);
  } catch (error) {
    deps.log("webhook: could not start the bot", { error: errorText(error) });
  }
}

function maybeDrain(deps: WebhookDeps, guard: WebhookGuard, now: number) {
  if (!deps.drainBulk || !guard.shouldDrain(now)) return;
  deps.waitUntil(
    deps
      .drainBulk()
      .catch((error) => deps.log("webhook: history drain crashed", { error: errorText(error) }))
      .finally(() => guard.drainFinished()),
  );
}

export async function handleWebhookRequest(req: Request, deps: WebhookDeps): Promise<Response> {
  if (req.method !== "POST") return json(405, { error: "method not allowed" });
  const provider = deps.provider;
  if (!provider) {
    deps.log("webhook: no usable provider configuration — answering 503");
    return json(503, { error: "not configured" });
  }
  const guard = deps.guard ?? createWebhookGuard();
  const now = (deps.now ?? Date.now)();
  if (guard.breakerOpen(now)) return json(503, { error: "busy, retry later" });

  const rawBody = new Uint8Array(await req.arrayBuffer());
  if (rawBody.length === 0) return json(400, { error: "empty body" });
  if (rawBody.length > MAX_BODY_BYTES) return json(413, { error: "body too large" });

  const signed = await provider.verifySignature({ rawBody, headers: req.headers }, now);
  if (!signed) {
    deps.log("webhook: rejected, bad or missing signature");
    return json(401, { error: "invalid signature" });
  }

  const text = new TextDecoder().decode(rawBody);
  // First thing after the signature: "typing…" for a live customer message (no await, no database).
  let typingSent = false;
  if (deps.onSignedEvent) {
    try {
      typingSent = deps.onSignedEvent(text, now);
    } catch (error) {
      deps.log("webhook: typing hook failed", { error: errorText(error) });
    }
  }
  const envelope = provider.readEnvelope(text);
  if (!envelope) return json(400, { error: "not an event" });

  let stored: "inserted" | "duplicate";
  try {
    stored = await deps.events.insert(envelope, JSON.parse(text));
    guard.storageOk();
  } catch (error) {
    guard.storageFailed((deps.now ?? Date.now)());
    deps.log("webhook: could not store the event — answering 503 so it is redelivered", {
      eventId: envelope.eventId,
      error: errorText(error),
    });
    return json(503, { error: "storage unavailable" });
  }
  if (stored === "duplicate") return json(200, { ok: true, duplicate: true });

  if (envelope.bulk) {
    // Queued: the drainer ingests it in a batch (one call per batch, globally throttled).
    maybeDrain(deps, guard, now);
    return json(200, { ok: true, queued: true });
  }

  const run = guard.tryRun(() => processLive(envelope, text, provider, deps, guard, typingSent));
  if (run.accepted) {
    deps.waitUntil(run.done);
  } else {
    deps.log("webhook: busy, event left for the stale sweep", { eventId: envelope.eventId, ...guard.stats() });
  }
  maybeDrain(deps, guard, now);
  return json(200, { ok: true });
}
