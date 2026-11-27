/**
 * ycloud-webhook — receives WhatsApp events for the official number, stores
 * them, and hands each new customer message to wa-bot (which decides whether
 * to answer: kill switch, whitelist, human takeover).
 *
 * Deploy with JWT verification OFF: the provider cannot send a Supabase JWT;
 * the provider signature is the authentication (see _shared/provider).
 *
 * Secrets (Supabase → Edge Functions → Secrets):
 *   YCLOUD_API_KEY, YCLOUD_WEBHOOK_SECRET, WA_BUSINESS_PHONE (+22233713957)
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
 * The staff-takeover length is bot_settings.human_takeover_hours (default 12).
 */
import { createClient } from "npm:@supabase/supabase-js@2";
import { createProviderFromEnv, missingProviderSecrets, ProviderConfigError } from "../_shared/provider/index.ts";
import type { WhatsAppProvider } from "../_shared/provider/types.ts";
import { createEventStore, createInboxStore, type SupabaseLike } from "../_shared/supabase-stores.ts";
import { handleWebhookRequest, type NewCustomerMessage } from "../_shared/webhook.ts";

const env = (name: string) => Deno.env.get(name);
const supabaseUrl = env("SUPABASE_URL") ?? "";
const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const db = createClient(supabaseUrl, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const stores = db as unknown as SupabaseLike;

function log(message: string, fields?: Record<string, unknown>) {
  console.log(JSON.stringify({ fn: "ycloud-webhook", message, ...fields }));
}

function loadProvider(): WhatsAppProvider | null {
  const missing = missingProviderSecrets(env);
  // Without the webhook secret every request is answered 401 (the provider
  // retries non-2xx answers, so nothing is lost while the secret is added).
  if (missing.length) log("secrets missing", { missing });
  try {
    return createProviderFromEnv(env);
  } catch (error) {
    if (error instanceof ProviderConfigError) {
      log("provider not configured", { error: error.message });
      return null;
    }
    throw error;
  }
}

const DEFAULT_TAKEOVER_HOURS = 12;

async function takeoverHours(): Promise<number> {
  try {
    const { data } = await db.from("bot_settings").select("human_takeover_hours").maybeSingle();
    const h = Number((data as { human_takeover_hours?: unknown } | null)?.human_takeover_hours);
    return Number.isInteger(h) && h >= 0 ? h : DEFAULT_TAKEOVER_HOURS;
  } catch {
    return DEFAULT_TAKEOVER_HOURS;
  }
}

/** One wa-bot call per new customer message; wa-bot answers 202 at once and debounces. */
async function startBot(messages: NewCustomerMessage[]): Promise<void> {
  await Promise.all(
    messages.map(async (m) => {
      try {
        const res = await fetch(`${supabaseUrl}/functions/v1/wa-bot`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceKey}`, apikey: serviceKey },
          body: JSON.stringify({ action: "run", conversation_id: m.conversationId, message_id: m.messageId, sent_at: m.sentAt }),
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

Deno.serve(async (req) =>
  handleWebhookRequest(req, {
    // Read per request so a secret added in the dashboard is picked up
    // without a redeploy.
    provider: loadProvider(),
    events,
    inbox: { store, takeoverHours: req.method === "POST" ? await takeoverHours() : DEFAULT_TAKEOVER_HOURS },
    waitUntil: (p) => EdgeRuntime.waitUntil(p),
    log,
    onCustomerMessages: startBot,
  }),
);
