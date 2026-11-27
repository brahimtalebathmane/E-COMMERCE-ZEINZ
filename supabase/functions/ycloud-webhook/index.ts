/**
 * ycloud-webhook — receives WhatsApp events for the official number and
 * stores them (Phase 1: store only, no replies).
 *
 * Deploy with JWT verification OFF: the provider cannot send a Supabase JWT;
 * the provider signature is the authentication (see _shared/provider).
 *
 * Secrets (Supabase → Edge Functions → Secrets):
 *   YCLOUD_API_KEY, YCLOUD_WEBHOOK_SECRET, WA_BUSINESS_PHONE (+22233713957)
 *   WA_HUMAN_TAKEOVER_HOURS (optional, default 12; replaced by bot_settings in Phase 2)
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
 */
import { createClient } from "npm:@supabase/supabase-js@2";
import { createProviderFromEnv, missingProviderSecrets, ProviderConfigError } from "../_shared/provider/index.ts";
import type { WhatsAppProvider } from "../_shared/provider/types.ts";
import { createEventStore, createInboxStore, type SupabaseLike } from "../_shared/supabase-stores.ts";
import { handleWebhookRequest } from "../_shared/webhook.ts";

const env = (name: string) => Deno.env.get(name);

const db = createClient(env("SUPABASE_URL") ?? "", env("SUPABASE_SERVICE_ROLE_KEY") ?? "", {
  auth: { persistSession: false, autoRefreshToken: false },
}) as unknown as SupabaseLike;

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

const takeover = Number.parseInt(env("WA_HUMAN_TAKEOVER_HOURS") ?? "", 10);
const takeoverHours = Number.isFinite(takeover) && takeover >= 0 ? takeover : 12;

const events = createEventStore(db);
const store = createInboxStore(db);

Deno.serve((req) =>
  handleWebhookRequest(req, {
    // Read per request so a secret added in the dashboard is picked up
    // without a redeploy.
    provider: loadProvider(),
    events,
    inbox: { store, takeoverHours },
    waitUntil: (p) => EdgeRuntime.waitUntil(p),
    log,
  }),
);
