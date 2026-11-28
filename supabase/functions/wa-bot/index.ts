/**
 * wa-bot — the WhatsApp sales bot (Claude + tools). See _shared/bot/.
 *
 * Deploy with JWT verification OFF: the Edge runtime's service key may not be
 * a JWT the gateway accepts. The handler admits only our own backend
 * (ycloud-webhook, the Next.js admin test chat) — see _shared/service-auth.ts.
 *
 * Secrets: ANTHROPIC_API_KEY, YCLOUD_API_KEY, WA_BUSINESS_PHONE (shared),
 * ZEINZ_APP_URL (optional, default https://zeinee.com — the Next.js app that
 * creates orders and sends Meta events / push).
 * SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
 */
import Anthropic from "npm:@anthropic-ai/sdk@1.14.0";
import { createClient } from "npm:@supabase/supabase-js@2";
import { createAppClient } from "../_shared/bot/app-client.ts";
import type { BotDeps } from "../_shared/bot/engine.ts";
import { handleBotRequest } from "../_shared/bot/handler.ts";
import { createBotStore, type BotDb } from "../_shared/bot/store.ts";
import { createProviderFromEnv, ProviderConfigError } from "../_shared/provider/index.ts";
import { createServiceAuth } from "../_shared/service-auth.ts";

const env = (name: string) => (Deno.env.get(name) ?? "").trim();
const REQUIRED = ["ANTHROPIC_API_KEY", "YCLOUD_API_KEY", "WA_BUSINESS_PHONE"];

const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
const authorize = createServiceAuth({ ownKey: serviceKey, supabaseUrl: env("SUPABASE_URL") });
const db = createClient(env("SUPABASE_URL"), serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
}) as unknown as BotDb;
const store = createBotStore(db);
const app = createAppClient({ baseUrl: env("ZEINZ_APP_URL") || "https://zeinee.com", serviceKey });

function log(message: string, fields?: Record<string, unknown>) {
  console.log(JSON.stringify({ fn: "wa-bot", message, ...fields }));
}

function buildDeps(): { bot: BotDeps | null; missing: string[] } {
  const missing = REQUIRED.filter((name) => !env(name));
  if (missing.length) return { bot: null, missing };
  let provider;
  try {
    provider = createProviderFromEnv((name) => Deno.env.get(name));
  } catch (error) {
    if (error instanceof ProviderConfigError) return { bot: null, missing: [error.message] };
    throw error;
  }
  const anthropic = new Anthropic({ apiKey: env("ANTHROPIC_API_KEY"), maxRetries: 1, timeout: 60_000 });
  return {
    missing,
    bot: {
      store,
      model: { create: (params) => anthropic.messages.create(params) },
      provider,
      app,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => Date.now(),
      newId: () => crypto.randomUUID(),
      log,
    },
  };
}

Deno.serve((req) => {
  const { bot, missing } = buildDeps();
  return handleBotRequest(req, {
    authorize,
    bot,
    followups: bot ? { store, provider: bot.provider, now: bot.now, newId: bot.newId, log } : null,
    missing,
    waitUntil: (p) => EdgeRuntime.waitUntil(p),
    pingApp: () => app.ping(),
    log,
  });
});
