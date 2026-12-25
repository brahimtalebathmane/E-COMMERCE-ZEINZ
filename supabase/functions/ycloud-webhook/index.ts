/**
 * ycloud-webhook — receives WhatsApp events for the official number, stores
 * them (one insert in the request), processes live events in the background
 * with a concurrency cap, queues history sync for the throttled drainer, and
 * hands each new customer message to wa-bot. See _shared/webhook.ts.
 *
 * Deploy with JWT verification OFF: the provider cannot send a Supabase JWT;
 * the provider signature is the authentication (see _shared/provider).
 *
 * Secrets (Supabase → Edge Functions → Secrets):
 *   YCLOUD_API_KEY, YCLOUD_WEBHOOK_SECRET, WA_BUSINESS_PHONE (+22233713957)
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
 * The staff-takeover length is bot_settings.human_takeover_hours (default 12),
 * cached 60 s and read only when a live event is processed.
 */
import { createClient } from "npm:@supabase/supabase-js@2";
import { drainHistoryOnce } from "../_shared/history-drain.ts";
import { createProviderFromEnv, missingProviderSecrets, ProviderConfigError } from "../_shared/provider/index.ts";
import type { WhatsAppProvider } from "../_shared/provider/types.ts";
import { createEventStore, createHistoryStore, createInboxStore, type SupabaseLike } from "../_shared/supabase-stores.ts";
import { createTypingGate, type TypingSettings } from "../_shared/typing-gate.ts";
import type { EventOutcome } from "../_shared/inbox.ts";
import { cachedValue, createWebhookGuard, handleWebhookRequest, type NewCustomerMessage } from "../_shared/webhook.ts";
import { agentPhoneSet, routeMessage, type Route } from "../_shared/automation/route.ts";

const env = (name: string) => Deno.env.get(name);
const supabaseUrl = env("SUPABASE_URL") ?? "";
const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY") ?? "";

/** No database call may hang a worker: a slow database fails fast instead. */
const DB_TIMEOUT_MS = 6_000;
const timedFetch: typeof fetch = (input, init) => fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(DB_TIMEOUT_MS) });

const db = createClient(supabaseUrl, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: timedFetch },
});
const stores = db as unknown as SupabaseLike;

function log(message: string, fields?: Record<string, unknown>) {
  console.log(JSON.stringify({ fn: "ycloud-webhook", message, ...fields }));
}

let providerCache: { at: number; provider: WhatsAppProvider | null } | null = null;
function loadProvider(): WhatsAppProvider | null {
  // Re-read every 60 s so a secret added in the dashboard is picked up without a redeploy.
  if (providerCache && Date.now() - providerCache.at < 60_000) return providerCache.provider;
  const missing = missingProviderSecrets(env);
  if (missing.length) log("secrets missing", { missing });
  let provider: WhatsAppProvider | null;
  try {
    provider = createProviderFromEnv(env);
  } catch (error) {
    if (!(error instanceof ProviderConfigError)) throw error;
    log("provider not configured", { error: error.message });
    provider = null;
  }
  providerCache = { at: Date.now(), provider };
  return provider;
}

const DEFAULT_TAKEOVER_HOURS = 12;
/** bot_settings.human_takeover_hours, at most one read per 60 s per isolate. */
const takeoverHours = cachedValue(async () => {
  const { data, error } = await db.from("bot_settings").select("human_takeover_hours").maybeSingle();
  const h = Number((data as { human_takeover_hours?: unknown } | null)?.human_takeover_hours);
  if (error || !Number.isInteger(h) || h < 0) throw new Error("bot_settings unavailable");
  return h;
}, 60_000, DEFAULT_TAKEOVER_HOURS);

/**
 * "typing…" the moment a live customer message arrives: decided in memory
 * (cached bot_settings + chats known to be in staff takeover / opted out),
 * sent without waiting, before the event is stored or wa-bot is called.
 */
const TYPING_MAX_AGE_MS = 5 * 60 * 1000;
const typingGate = createTypingGate({
  load: async () => {
    const { data, error } = await db.from("bot_settings").select("enabled, whitelist_mode, whitelist_numbers").maybeSingle();
    if (error || !data) throw new Error(error?.message ?? "bot_settings unavailable");
    return data as TypingSettings;
  },
  onError: (error) => log("typing: settings load failed", { error: error instanceof Error ? error.message : String(error) }),
});
typingGate.warm();
// Opens the TLS connection to YCloud once per isolate; Deno's fetch keeps it alive for the typing calls.
fetch("https://api.ycloud.com/v2", { method: "HEAD", signal: AbortSignal.timeout(5_000) })
  .then((r) => r.body?.cancel())
  .catch(() => {});

function showTyping(rawBody: string, receivedAt: number): boolean {
  const provider = loadProvider();
  if (!provider?.typing) return false;
  const event = provider.parseWebhook(rawBody).find((e) => e.kind === "message" && e.message.kind === "inbound");
  const m = event?.kind === "message" ? event.message : null;
  if (!m?.wamid) return false;
  // A 131060 placeholder gets no immediate answer (wa-bot waits for the real version): no "typing…" for it.
  if (m.unavailable) return false;
  if (receivedAt - Date.parse(m.sentAt) > TYPING_MAX_AGE_MS) return false;
  const decision = typingGate.decide(m.customer.phone);
  if (decision !== "fire") {
    if (decision === "unknown") log("typing: settings not cached yet, left to wa-bot");
    return false;
  }
  const dispatchMs = Date.now() - receivedAt;
  EdgeRuntime.waitUntil(
    provider.typing(m.wamid).then((ok) =>
      log("typing: indicator", { ok, receipt_to_dispatch_ms: dispatchMs, receipt_to_sent_ms: Date.now() - receivedAt }),
    ),
  );
  return true;
}

/** A staff reply from the WhatsApp app hands the chat to the team: no indicator until the takeover ends. */
function learnFromOutcomes(outcomes: EventOutcome[]) {
  for (const o of outcomes) {
    if (o.kind === "message" && o.inserted && o.messageKind === "echo" && o.waId) {
      const waId = o.waId;
      void takeoverHours().then((h) => typingGate.block(waId, Date.now() + h * 3600 * 1000));
    }
  }
}

/**
 * Automation (track 1): numbers of active delivery agents while agent dispatch
 * is on — at most one read per 60 s per isolate, in the background (never in
 * the request). A failed read keeps the previous set.
 */
const agentPhones = cachedValue(async () => {
  const { data, error } = await db.rpc("automation_agent_phones");
  if (error) throw new Error(error.message);
  const set = agentPhoneSet(data);
  for (const phone of set) typingGate.block(phone, null);
  return set;
}, 60_000, new Set<string>());

/** Agent and automation-button messages go to their own wa-bot actions; a failure here never stops the bot. */
async function routeOf(m: NewCustomerMessage): Promise<Route> {
  try {
    return routeMessage(m, await agentPhones());
  } catch (error) {
    log("automation: routing failed, sales bot runs", { error: error instanceof Error ? error.message : String(error) });
    return "run";
  }
}

/**
 * POSTs one action to wa-bot, tried again on a network error, a timeout or a 5xx/429
 * (waits 1.5 s, then 4 s). Before this, a failed hand-off was only logged and the
 * customer's message went unanswered. wa-bot's run/button/agent actions are safe to
 * repeat: a run debounces and supersedes by sent_at, buttons and agent messages are
 * claimed by message id.
 */
const HANDOFF_WAITS_MS = [1_500, 4_000];
async function postToBot(body: Record<string, unknown>): Promise<Response | null> {
  let last: Response | null = null;
  for (let attempt = 0; attempt <= HANDOFF_WAITS_MS.length; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, HANDOFF_WAITS_MS[attempt - 1]));
    try {
      const res = await fetch(`${supabaseUrl}/functions/v1/wa-bot`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceKey}`, apikey: serviceKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status < 500 && res.status !== 429) return res;
      log("wa-bot hand-off failed, trying again", { action: body.action, conversationId: body.conversation_id, status: res.status, attempt });
      await res.body?.cancel();
      last = null;
    } catch (error) {
      log("wa-bot hand-off unreachable, trying again", { action: body.action, conversationId: body.conversation_id, attempt, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return last;
}

/**
 * 134: a hand-off that still failed after the retries is queued (kind wa_bot_post,
 * one per action + message) and replayed by the minute tick (netlify/lib/jobs.mjs),
 * so the customer is answered once wa-bot is back.
 */
async function queueHandoff(body: Record<string, unknown>): Promise<void> {
  try {
    const { error } = await db.rpc("jobs_enqueue", {
      p_kind: "wa_bot_post",
      p_payload: body,
      p_dedupe_key: `wa_bot_post:${String(body.action)}:${String(body.message_id ?? body.conversation_id)}`,
      p_delay_seconds: 30,
      p_max_attempts: 6,
    });
    if (error) throw new Error(error.message);
    log("wa-bot hand-off queued for the minute tick", { action: body.action, conversationId: body.conversation_id });
  } catch (error) {
    log("wa-bot hand-off could not be queued", { action: body.action, conversationId: body.conversation_id, error: error instanceof Error ? error.message : String(error) });
  }
}

async function startAutomation(m: NewCustomerMessage, route: Exclude<Route, "run">): Promise<void> {
  try {
    const handoff = {
      action: route === "agent" ? "agent_message" : "button",
      conversation_id: m.conversationId,
      message_id: m.messageId,
      sent_at: m.sentAt,
      wa_id: m.waId ?? null,
      payload: m.buttonPayload ?? null,
    };
    const res = await postToBot(handoff);
    if (!res) {
      log("automation: wa-bot unreachable after retries", { route, conversationId: m.conversationId });
      await queueHandoff(handoff);
      return;
    }
    if (res.status !== 202) log("automation: wa-bot did not accept", { route, conversationId: m.conversationId, status: res.status });
    await res.body?.cancel();
  } catch (error) {
    log("automation: wa-bot unreachable", { route, conversationId: m.conversationId, error: error instanceof Error ? error.message : String(error) });
  }
}

/** One wa-bot call per new customer message; wa-bot answers 202 at once (with its gate) and debounces. */
async function startBot(messages: NewCustomerMessage[]): Promise<void> {
  await Promise.all(
    messages.map(async (m) => {
      const route = await routeOf(m);
      if (route !== "run") return startAutomation(m, route);
      try {
        const handoff = {
          action: "run",
          conversation_id: m.conversationId,
          message_id: m.messageId,
          sent_at: m.sentAt,
          typing_sent: m.typingSent === true,
          ...(m.unavailable ? { unavailable: true } : {}),
        };
        const res = await postToBot(handoff);
        if (!res) {
          log("wa-bot unreachable after retries", { conversationId: m.conversationId });
          await queueHandoff(handoff);
          return;
        }
        if (res.status !== 202) log("wa-bot did not accept the run", { conversationId: m.conversationId, status: res.status });
        const body = (await res.json().catch(() => null)) as { gate?: { ok?: boolean; reason?: string; human_until?: string | null } } | null;
        // wa-bot tells whether the bot may answer this chat: the next message's indicator follows it.
        if (m.waId && body?.gate) {
          if (body.gate.ok) typingGate.unblock(m.waId);
          else if (body.gate.reason === "human_mode" || body.gate.reason === "opted_out") {
            const until = body.gate.human_until ? Date.parse(body.gate.human_until) : NaN;
            typingGate.block(m.waId, body.gate.reason === "human_mode" && Number.isFinite(until) ? until : null);
          }
        }
      } catch (error) {
        log("wa-bot unreachable", { conversationId: m.conversationId, error: error instanceof Error ? error.message : String(error) });
      }
    }),
  );
}

const events = createEventStore(stores);
const store = createInboxStore(stores);
const historyStore = createHistoryStore(stores);
const guard = createWebhookGuard();

Deno.serve((req) => {
  const provider = loadProvider();
  return handleWebhookRequest(req, {
    provider,
    events,
    inbox: { store, takeoverHours },
    waitUntil: (p) => EdgeRuntime.waitUntil(p),
    log,
    onCustomerMessages: startBot,
    onSignedEvent: showTyping,
    onOutcomes: learnFromOutcomes,
    drainBulk: provider ? () => drainHistoryOnce({ store: historyStore, provider, log }) : undefined,
    guard,
  });
});
