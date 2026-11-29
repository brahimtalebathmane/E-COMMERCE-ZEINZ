/**
 * wa-send — business-initiated WhatsApp sends through the official API.
 * See _shared/wa-send-handler.ts for the actions.
 *
 * Deploy WITH JWT verification: the gateway checks the token signature and
 * the handler accepts only the service_role claim (Next.js server, Netlify
 * scheduler). Anon keys and user sessions get 403.
 *
 * Secrets: YCLOUD_API_KEY, WA_BUSINESS_PHONE (shared with ycloud-webhook),
 * WA_CAMPAIGN_DAILY_CAP (optional, default 250).
 */
import { createClient } from "npm:@supabase/supabase-js@2";
import { CAMPAIGN_DAILY_CAP_DEFAULT, runCampaignTick } from "../_shared/campaigns.ts";
import { createProviderFromEnv, ProviderConfigError } from "../_shared/provider/index.ts";
import type { WhatsAppProvider } from "../_shared/provider/types.ts";
import { createCampaignStore, createOutboundStore, type SupabaseLike } from "../_shared/supabase-stores.ts";
import { handleWaSendRequest } from "../_shared/wa-send-handler.ts";

const env = (name: string) => Deno.env.get(name);

const db = createClient(env("SUPABASE_URL") ?? "", env("SUPABASE_SERVICE_ROLE_KEY") ?? "", {
  auth: { persistSession: false, autoRefreshToken: false },
}) as unknown as SupabaseLike;

function log(message: string, fields?: Record<string, unknown>) {
  console.log(JSON.stringify({ fn: "wa-send", message, ...fields }));
}

function loadProvider(): WhatsAppProvider | null {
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

const cap = Number.parseInt(env("WA_CAMPAIGN_DAILY_CAP") ?? "", 10);
const dailyCap = Number.isFinite(cap) && cap >= 0 ? cap : CAMPAIGN_DAILY_CAP_DEFAULT;
const outboundStore = createOutboundStore(db);
const campaignStore = createCampaignStore(db);

const EXPECTED_SECRETS = ["YCLOUD_API_KEY", "YCLOUD_WEBHOOK_SECRET", "WA_BUSINESS_PHONE", "ANTHROPIC_API_KEY"];

Deno.serve((req) => {
  const provider = loadProvider();
  return handleWaSendRequest(req, {
    provider,
    missingSecrets: () => EXPECTED_SECRETS.filter((name) => !(env(name) ?? "").trim()),
    outbound: { store: outboundStore, log },
    campaignTick: provider
      ? () => runCampaignTick({ store: campaignStore, outbound: { provider, store: outboundStore, log }, dailyCap, log })
      : undefined,
    log,
  });
});
