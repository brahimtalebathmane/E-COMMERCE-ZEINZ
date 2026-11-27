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
import { cachedValue, createWebhookGuard, handleWebhookRequest, type NewCustomerMessage } from "../_shared/webhook.ts";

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

/** One wa-bot call per new customer message; wa-bot answers 202 at once and debounces. */
async function startBot(messages: NewCustomerMessage[]): Promise<void> {
  await Promise.all(
    messages.map(async (m) => {
      try {
        const res = await fetch(`${supabaseUrl}/functions/v1/wa-bot`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceKey}`, apikey: serviceKey },
          body: JSON.stringify({ action: "run", conversation_id: m.conversationId, message_id: m.messageId, sent_at: m.sentAt }),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.status !== 202) log("wa-bot did not accept the run", { conversationId: m.conversationId, status: res.status });
        await res.body?.cancel();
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
    drainBulk: provider ? () => drainHistoryOnce({ store: historyStore, provider, log }) : undefined,
    guard,
  });
});
