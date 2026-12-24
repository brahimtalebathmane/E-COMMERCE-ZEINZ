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
 *
 * The add-on offers wait automation_settings.upsell_delay_minutes after the
 * order is confirmed (117: the orders trigger stamps orders.upsell_due_at) and
 * go from the minute tick (automation_tick). { action: "upsell_confirmed",
 * order_id } still sends one at once.
 */
import Anthropic from "npm:@anthropic-ai/sdk@1.14.0";
import { createClient } from "npm:@supabase/supabase-js@2";
import { createAppClient } from "../_shared/bot/app-client.ts";
import type { BotDeps } from "../_shared/bot/engine.ts";
import { handleBotRequest } from "../_shared/bot/handler.ts";
import { createBotStore, type BotDb } from "../_shared/bot/store.ts";
import { createProviderFromEnv, ProviderConfigError } from "../_shared/provider/index.ts";
import { createServiceAuth } from "../_shared/service-auth.ts";
import { sendConfirmedUpsell, sendDueUpsells } from "../_shared/bot/upsell.ts";
import type { WhatsAppProvider } from "../_shared/provider/types.ts";
import { createAutomationRuntime, type AutomationRuntime } from "../_shared/automation/runtime.ts";
import { createAutomationStore, type AutomationDb } from "../_shared/automation/store.ts";
import { extendAutomation } from "../_shared/automation/extend.ts";
import { withSendRetry } from "../_shared/provider/retry.ts";
import { resendFailedReplies } from "../_shared/bot/resend-failed.ts";
import { resumeStuckHuman } from "../_shared/bot/human-resume.ts";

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

/** Photo checks, cached per URL for 10 minutes (one product photo is sent to many chats). */
const imageChecks = new Map<string, { ok: boolean; at: number }>();
const IMAGE_CHECK_TTL_MS = 10 * 60 * 1000;
const WHATSAPP_IMAGE_TYPES = new Set(["image/jpeg", "image/png"]);

/**
 * Can WhatsApp download this photo? A HEAD request (3 s): 200 and JPEG/PNG.
 * A network error or timeout on our side counts as OK (the send decides).
 */
async function imageOk(url: string): Promise<boolean> {
  const hit = imageChecks.get(url);
  if (hit && Date.now() - hit.at < IMAGE_CHECK_TTL_MS) return hit.ok;
  let ok = true;
  try {
    const res = await fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(3_000) });
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    // Missing / refused links (4xx) and non-JPEG/PNG files fail; a host that refuses HEAD (405) or is busy passes.
    const gone = res.status >= 400 && res.status < 500 && res.status !== 405 && res.status !== 429;
    ok = !gone && !(res.ok && type !== "" && !WHATSAPP_IMAGE_TYPES.has(type));
    if (!ok) log("bot: photo check failed", { url, status: res.status, contentType: type });
  } catch {
    ok = true;
  }
  imageChecks.set(url, { ok, at: Date.now() });
  return ok;
}

const automationStore = createAutomationStore(db as unknown as AutomationDb);
let automation: AutomationRuntime | null = null;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** One per isolate: the retry cooldown lives with it. */
let retryingProvider: WhatsAppProvider | null = null;

/** One runtime per isolate (its settings cache lives with it). */
function automationFor(provider: WhatsAppProvider): AutomationRuntime {
  automation ??= createAutomationRuntime({
    store: automationStore,
    db: db as unknown as AutomationDb,
    botStore: store,
    provider,
    app,
    now: () => Date.now(),
    log,
    siteUrl: env("ZEINZ_APP_URL") || "https://zeinee.com",
    extend: extendAutomation,
  });
  return automation;
}

function buildDeps(): { bot: BotDeps | null; missing: string[] } {
  const missing = REQUIRED.filter((name) => !env(name));
  if (missing.length) return { bot: null, missing };
  let provider;
  try {
    provider = retryingProvider ??= withSendRetry(createProviderFromEnv((name) => Deno.env.get(name)), { sleep, now: () => Date.now(), log });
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
      sleep,
      now: () => Date.now(),
      newId: () => crypto.randomUUID(),
      log,
      imageOk,
      automation: automationFor(provider).engine,
    },
  };
}

Deno.serve((req) => {
  const { bot, missing } = buildDeps();
  return handleBotRequest(req, {
    authorize,
    bot,
    followups: bot
      ? { store, provider: bot.provider, now: bot.now, newId: bot.newId, log, automation: bot.automation?.settings }
      : null,
    missing,
    waitUntil: (p) => EdgeRuntime.waitUntil(p),
    pingApp: () => app.ping(),
    upsellConfirmed: bot
      ? async (orderId) => sendConfirmedUpsell(orderId, db, bot, await (bot.automation?.settings() ?? Promise.resolve(undefined)))
      : undefined,
    automation: bot ? automationFor(bot.provider as WhatsAppProvider).handlers : null,
    resendFailed: bot ? () => resendFailedReplies(bot, (p) => EdgeRuntime.waitUntil(p)) : undefined,
    humanResume: bot ? () => resumeStuckHuman(db, bot, (p) => EdgeRuntime.waitUntil(p)) : undefined,
    upsellDue: bot
      ? async () =>
          sendDueUpsells(db, bot, await (bot.automation?.settings() ?? Promise.resolve(undefined)), (p) => EdgeRuntime.waitUntil(p))
      : undefined,
    log,
  });
});
