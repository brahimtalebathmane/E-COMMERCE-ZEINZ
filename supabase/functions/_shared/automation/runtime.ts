/**
 * Builds the automation for wa-bot: the engine hooks (A confirmation buttons,
 * C negotiation), the HTTP handlers (button taps, agent messages, the tick,
 * price updates) — all reading automation_settings (cached 20 s per isolate).
 */
import type { EngineAutomation } from "../bot/engine.ts";
import type { AutomationHandlers } from "../bot/handler.ts";
import type { AppClient, BotStore } from "../bot/types.ts";
import type { WhatsAppProvider } from "../provider/types.ts";
import { handleCustomerButton, sendCancelQuestion, sendOrderConfirmation, sendOrderUpdated, type CustomerDeps } from "./customer.ts";
import { sendChatVideo } from "./video.ts";
import { AUTOMATION_OFF, encodePayload, type AutomationSettings } from "./logic.ts";
import type { AutomationDb, AutomationStore } from "./store.ts";
import { runAutomationTick, type TickDeps } from "./tick.ts";

export const SETTINGS_TTL_MS = 20_000;

export type RuntimeDeps = {
  store: AutomationStore;
  /** The same database for phase modules that call their own RPCs. */
  db?: AutomationDb;
  botStore: Pick<BotStore, "recordOutbound" | "upsellRespond">;
  provider: WhatsAppProvider;
  app: AppClient;
  now: () => number;
  log: (message: string, fields?: Record<string, unknown>) => void;
  /** The admin panel's address (links in the owner's report). */
  siteUrl?: string;
  /** Section 12: the wait for the usage video's "sent" status (tests shorten it). */
  sleep?: (ms: number) => Promise<void>;
  videoWaitMs?: number;
  /** Phase modules (agents, negotiation, report) plug in here. */
  extend?: (base: AutomationRuntime) => Partial<AutomationRuntime>;
};

export type AutomationRuntime = {
  settings: () => Promise<AutomationSettings>;
  /** Raw RPC access for phase modules (negotiation, report). */
  db?: AutomationDb;
  customer: CustomerDeps;
  engine: EngineAutomation;
  handlers: AutomationHandlers;
  tickPhases: NonNullable<TickDeps["phases"]>;
  siteUrl?: string;
};

export function createAutomationRuntime(deps: RuntimeDeps): AutomationRuntime {
  let cache: { at: number; value: AutomationSettings } | null = null;
  const settings = async (): Promise<AutomationSettings> => {
    if (cache && deps.now() - cache.at < SETTINGS_TTL_MS) return cache.value;
    try {
      const value = await deps.store.settings();
      cache = { at: deps.now(), value };
      return value;
    } catch (e) {
      deps.log("automation: settings unreadable, everything off", { error: e instanceof Error ? e.message : String(e) });
      return cache?.value ?? AUTOMATION_OFF;
    }
  };

  const customer: CustomerDeps = {
    store: deps.store,
    app: deps.app,
    provider: deps.provider,
    recordOutbound: (p) => deps.botStore.recordOutbound(p),
    now: deps.now,
    log: deps.log,
    upsellRespond: deps.botStore.upsellRespond?.bind(deps.botStore),
    sleep: deps.sleep,
    videoWaitMs: deps.videoWaitMs,
  };

  const runtime: AutomationRuntime = {
    settings,
    db: deps.db,
    customer,
    siteUrl: deps.siteUrl,
    tickPhases: [],
    engine: {
      settings,
      async confirmOrder(orderId, fallbackText) {
        const r = await sendOrderConfirmation(orderId, await settings(), customer, { fallbackText });
        return r.ok ? { ok: true, messageId: "messageId" in r ? r.messageId : null } : { ok: false, messageId: null, reason: r.reason, error: "error" in r ? r.error : undefined };
      },
      async locationResend(orderId, key) {
        const r = await sendOrderConfirmation(orderId, await settings(), customer, { locationKey: key });
        return r.ok ? { ok: true, messageId: "messageId" in r ? r.messageId : null } : { ok: false, messageId: null, reason: r.reason, error: "error" in r ? r.error : undefined };
      },
      async orderUpdated(orderId, fallbackText) {
        const r = await sendOrderUpdated(orderId, await settings(), customer, { fallbackText });
        return r.ok ? { ok: true, messageId: "messageId" in r ? r.messageId : null } : { ok: false, messageId: null, reason: r.reason, error: "error" in r ? r.error : undefined };
      },
      negotiation: null,
      cancel: {
        order: async (conversationId) => (await deps.store.customerOrder?.(conversationId)) ?? null,
        ask: async (conversationId) => {
          const r = await sendCancelQuestion(conversationId, await settings(), customer);
          return { ok: r.ok, messageId: r.messageId, reason: r.reason };
        },
      },
      video: {
        send: async (input) => sendChatVideo(input, await settings(), customer),
      },
      // 160: a typed «نعم / أكد / ok…» to our summary goes through the «تأكيد الطلب» button's own path.
      typedConfirm: async (input) =>
        handleCustomerButton(
          {
            conversationId: input.conversationId,
            waId: input.waId,
            payload: encodePayload({ kind: "confirm", orderId: input.orderId, choice: "ok" }),
            messageId: input.messageId,
          },
          await settings(),
          customer,
        ),
    },
    handlers: {
      button: async (input) => handleCustomerButton(input, await settings(), customer),
      agentMessage: async () => "agents_off",
      tick: async () => {
        // Fresh settings on every tick (the switches act within a minute),
        // read ONCE: the tick and its phases get this value, and the cache is
        // filled with it so the rest of this run (due add-on offers, …) does
        // not read automation_settings again. A read error still fails the tick.
        cache = null;
        const fresh = await deps.store.settings();
        cache = { at: deps.now(), value: fresh };
        const store = Object.create(deps.store, { settings: { value: async () => fresh } }) as typeof deps.store;
        return runAutomationTick({ ...customer, store, phases: runtime.tickPhases });
      },
      priceUpdated: async () => "agents_off",
    },
  };
  if (deps.extend) {
    const more = deps.extend(runtime);
    if (more.engine) runtime.engine = { ...runtime.engine, ...more.engine };
    if (more.handlers) runtime.handlers = { ...runtime.handlers, ...more.handlers };
    if (more.tickPhases) runtime.tickPhases.push(...more.tickPhases);
  }
  return runtime;
}
