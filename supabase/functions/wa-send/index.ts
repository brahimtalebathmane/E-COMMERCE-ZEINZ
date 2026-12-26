/**
 * wa-send — business-initiated WhatsApp sends through the official API.
 * See _shared/wa-send-handler.ts for the actions.
 *
 * Deploy WITH JWT verification: the gateway checks the token signature and
 * the handler accepts only the service_role claim (Next.js server, Netlify
 * scheduler). Anon keys and user sessions get 403.
 *
 * Secrets: YCLOUD_API_KEY, WA_BUSINESS_PHONE (shared with ycloud-webhook).
 * 141: the daily cap is marketing_settings.daily_cap (owner, marketing page),
 * never above Meta's current tier minus a reserve for order / invoice messages;
 * sending hours 09–21 Nouakchott; YELLOW / RED quality pauses every campaign and
 * the team gets one push (ZEINZ_APP_URL, default https://zeinee.com).
 */
import { createClient } from "npm:@supabase/supabase-js@2";
import { runCampaignTick } from "../_shared/campaigns.ts";
import { createAppClient } from "../_shared/bot/app-client.ts";
import { createServiceAuth } from "../_shared/service-auth.ts";
import { createProviderFromEnv, ProviderConfigError } from "../_shared/provider/index.ts";
import type { NumberStatus, WhatsAppProvider } from "../_shared/provider/types.ts";
import { createCampaignStore, createOutboundStore, type SupabaseLike } from "../_shared/supabase-stores.ts";
import { handleWaSendRequest } from "../_shared/wa-send-handler.ts";
import { mediaFix, MEDIA_BUCKET_PUBLIC } from "../_shared/media/fix.ts";

const env = (name: string) => Deno.env.get(name);

const db = createClient(env("SUPABASE_URL") ?? "", env("SUPABASE_SERVICE_ROLE_KEY") ?? "", {
  auth: { persistSession: false, autoRefreshToken: false },
}) as unknown as SupabaseLike;
const storage = createClient(env("SUPABASE_URL") ?? "", env("SUPABASE_SERVICE_ROLE_KEY") ?? "", {
  auth: { persistSession: false, autoRefreshToken: false },
});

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

const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const authorize = createServiceAuth({ ownKey: serviceKey, supabaseUrl: env("SUPABASE_URL") ?? "" });
const app = createAppClient({ baseUrl: (env("ZEINZ_APP_URL") ?? "").trim() || "https://zeinee.com", serviceKey });

/** The number's standing, at most one provider call per 5 minutes per isolate. */
const STATUS_TTL_MS = 5 * 60 * 1000;
let statusCache: { at: number; value: NumberStatus | null } | null = null;
async function numberStatus(provider: WhatsAppProvider): Promise<NumberStatus | null> {
  if (statusCache && Date.now() - statusCache.at < STATUS_TTL_MS) return statusCache.value;
  const value = await provider.getNumberStatus();
  statusCache = { at: Date.now(), value };
  return value;
}

async function qualityAlert(quality: string | null, paused: number): Promise<void> {
  const label = quality === "RED" ? "حمراء" : "صفراء";
  await app.alert?.({
    title: "توقف الحملات",
    body: `جودة رقم واتساب أصبحت ${label}. أوقفنا ${paused} حملة تلقائياً، والاستئناف يدوي من صفحة التسويق.`,
    kind: "marketing_quality",
  });
}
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
      ? () =>
          runCampaignTick({
            store: campaignStore,
            outbound: { provider, store: outboundStore, log },
            numberStatus: () => numberStatus(provider),
            onQualityAlert: qualityAlert,
            log,
          })
      : undefined,
    authorize,
    mediaFix: (url, apply) =>
      mediaFix(url, apply, {
        supabaseUrl: env("SUPABASE_URL") ?? "",
        upload: async (path, bytes, contentType) => {
          const { error } = await storage.storage.from(MEDIA_BUCKET_PUBLIC).upload(path, bytes, { contentType, upsert: false, cacheControl: "31536000" });
          if (error) throw new Error(`upload failed: ${error.message}`);
        },
      }),
    log,
  });
});
