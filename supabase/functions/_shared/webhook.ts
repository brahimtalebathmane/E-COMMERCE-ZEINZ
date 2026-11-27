/**
 * The webhook request cycle, independent of Deno so it can be tested in Node:
 *
 *   verify signature → store the raw event (duplicate id → 200, stop)
 *   → 200 at once → process in the background → mark processed
 *   → start the bot for new customer messages (wa-bot decides whether to answer)
 *   → take over a few stale events whose worker died.
 *
 * A storage failure before the 200 returns 500 so the provider retries; a
 * processing failure after it leaves the event unprocessed with its error,
 * and a later webhook retries it (wa_claim_stale_webhook_events).
 */
import { processEvent, type InboxDeps, type EventOutcome } from "./inbox.ts";
import type { WebhookEnvelope, WhatsAppProvider } from "./provider/types.ts";

export const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const STALE_EVENTS_PER_REQUEST = 5;

export type StoredEvent = { event_id: string; payload: unknown };

export interface EventStore {
  /** Inserts the event already claimed by this worker. "duplicate" when the id exists. */
  insert(envelope: WebhookEnvelope, payload: unknown): Promise<"inserted" | "duplicate">;
  /** processed = true sets processed_at; false keeps the event for a retry and records the error. */
  finish(eventId: string, result: { processed: boolean; error: string | null }): Promise<void>;
  claimStale(limit: number): Promise<StoredEvent[]>;
}

export type Logger = (message: string, fields?: Record<string, unknown>) => void;

/** A live customer message stored for the first time: the bot may answer it. */
export type NewCustomerMessage = { conversationId: string; messageId: string; sentAt: string };

/** Live inbound messages inserted by these outcomes (not redeliveries, echoes or history). */
export function newCustomerMessages(outcomes: EventOutcome[]): NewCustomerMessage[] {
  return outcomes.flatMap((o) =>
    o.kind === "message" && o.inserted && o.messageKind === "inbound"
      ? [{ conversationId: o.conversationId, messageId: o.messageId, sentAt: o.sentAt }]
      : [],
  );
}

export type WebhookDeps = {
  /** null only for an unusable configuration (unknown provider): answer 503. Missing secrets give a provider whose signature check fails (401). */
  provider: WhatsAppProvider | null;
  events: EventStore;
  inbox: Omit<InboxDeps, "provider">;
  waitUntil: (promise: Promise<unknown>) => void;
  log: Logger;
  /** Starts the bot for new customer messages. Must not throw. */
  onCustomerMessages?: (messages: NewCustomerMessage[]) => Promise<void>;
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
  deps: Pick<WebhookDeps, "events" | "inbox" | "log">,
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
      o.kind === "message" ? `${o.messageKind}:${o.inserted ? "new" : "dup"}${o.media ? `:${o.media}` : ""}` : o.kind === "status" ? `status:${o.changed}` : "ignored",
    ),
    failures: failures.length,
  });
  return outcomes;
}

async function background(
  envelope: WebhookEnvelope,
  rawBody: string,
  provider: WhatsAppProvider,
  deps: WebhookDeps,
): Promise<void> {
  const outcomes = await processStoredEvent(envelope.eventId, rawBody, provider, deps);
  await startBot(newCustomerMessages(outcomes), deps);
  let stale: StoredEvent[] = [];
  try {
    stale = await deps.events.claimStale(STALE_EVENTS_PER_REQUEST);
  } catch (error) {
    deps.log("webhook: stale-event sweep failed", { error: errorText(error) });
  }
  for (const ev of stale) {
    const late = await processStoredEvent(ev.event_id, JSON.stringify(ev.payload), provider, deps);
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

export async function handleWebhookRequest(req: Request, deps: WebhookDeps): Promise<Response> {
  if (req.method !== "POST") return json(405, { error: "method not allowed" });
  const provider = deps.provider;
  if (!provider) {
    deps.log("webhook: no usable provider configuration — answering 503");
    return json(503, { error: "not configured" });
  }

  const rawBody = new Uint8Array(await req.arrayBuffer());
  if (rawBody.length === 0) return json(400, { error: "empty body" });
  if (rawBody.length > MAX_BODY_BYTES) return json(413, { error: "body too large" });

  const signed = await provider.verifySignature({ rawBody, headers: req.headers }, (deps.now ?? Date.now)());
  if (!signed) {
    deps.log("webhook: rejected, bad or missing signature");
    return json(401, { error: "invalid signature" });
  }

  const text = new TextDecoder().decode(rawBody);
  const envelope = provider.readEnvelope(text);
  if (!envelope) return json(400, { error: "not an event" });

  let stored: "inserted" | "duplicate";
  try {
    stored = await deps.events.insert(envelope, JSON.parse(text));
  } catch (error) {
    deps.log("webhook: could not store the event — answering 500 so it is redelivered", {
      eventId: envelope.eventId,
      error: errorText(error),
    });
    return json(500, { error: "storage unavailable" });
  }
  if (stored === "duplicate") return json(200, { ok: true, duplicate: true });

  deps.waitUntil(
    background(envelope, text, provider, deps).catch((error) =>
      deps.log("webhook: background processing crashed", { eventId: envelope.eventId, error: errorText(error) }),
    ),
  );
  return json(200, { ok: true });
}
