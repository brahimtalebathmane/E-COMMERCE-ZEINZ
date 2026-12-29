/**
 * wa-bot's HTTP surface, for our own backend only (`authorize`: the caller's
 * key is this runtime's service key, or Supabase accepts it as a service-role
 * credential — see _shared/service-auth.ts):
 *
 *   run       { conversation_id, message_id?, sent_at?, typing_sent?, unavailable? }  → 202, runs in the background
 *             (called by ycloud-webhook for each new customer message; unavailable = a 131060
 *             placeholder: wait 60 s for its real version, see engine.ts)
 *   test      { turns: [{ role: "customer"|"bot", text }], customer_name?, area? } → the reply
 *             (the admin test chat; nothing is sent or created)
 *   ping_app  → checks that the Next.js internal endpoint accepts our calls
 *   followups_tick → sends the due automatic follow-ups (Netlify, every 10 min); a summary
 *   upsell_confirmed { order_id } → 202; the add-on offer of one confirmed order, at once
 *             (097's trigger called it; since 117 the offers wait upsell_delay_minutes and go
 *             from automation_tick — see upsell.ts)
 *   automation_tick → the minute tick (Netlify); also sends the add-on offers that are due (117)
 *   resend_to_agents { order_id, user_id?, expected_agent_id?, ignore_language? } → 200 { ok, sent | error }
 *             (staff «إعادة الإرسال للمندوبين», 108; see automation/agents.ts resendOrder)
 *   retry_fallbacks { count_only? } → count_only: 200 { count, total }; else 202 { count, total }, the
 *             bot answers again (in the background, 3 s apart, at most 50) the chats it left on its
 *             fallback text in the last 24 h (see retry-fallbacks.ts)
 *   payment_template { create? } → 200 { templates, created }: status of "zeina_payment_number"
 *             (ar/fr); create submits the missing languages to WhatsApp (see payment-number.ts)
 *   report_template { create? } → 200 { templates, created }: status of the owner's report template
 *             "zeina_daily_report" (ar); create submits it to WhatsApp (see automation/report.ts)
 *   payment_number_send { conversation_id, language? } → 200 { ok, channel, error }: sends the
 *             payment number to that chat as the bot's send_payment_number tool does
 *   invoice_template { create? } → 200 { ok, templates, created }: the same for "zeinz_order_invoice"
 *             (ar, fr; PDF header — see automation/invoice.ts)
 *   invoice_send { order_id, user_id? } → 200 { ok, status, error }: staff «إعادة إرسال الفاتورة» (118)
 */
import { gate, runBot, testBot, type BotDeps, type RunResult, type TestTurn } from "./engine.ts";
import type { BotLatest } from "./types.ts";
import { runFollowups, type FollowupDeps } from "./followups.ts";
import { RETRY_MAX, retryCandidates, retryFallbacks } from "./retry-fallbacks.ts";
import type { ConfirmedUpsellResult } from "./upsell.ts";
import { ensurePaymentTemplate, sendPaymentNumber } from "./payment-number.ts";
import { ensureReportTemplate } from "../automation/report.ts";

export type BotHandlerDeps = {
  /** True only for our own backend (webhook, Next.js server). */
  authorize: (headers: Headers) => Promise<boolean>;
  /** null when a secret is missing (the names are in `missing`). */
  bot: BotDeps | null;
  /** The follow-up sender (same store and provider as the bot). */
  followups?: FollowupDeps | null;
  missing: string[];
  waitUntil: (p: Promise<unknown>) => void;
  pingApp: () => Promise<{ ok: boolean; status: number; detail?: string }>;
  log: BotDeps["log"];
  /** Sends (or records why not) the add-on offer of a confirmed order (097). */
  upsellConfirmed?: (orderId: string) => Promise<ConfirmedUpsellResult>;
  /** Automation track 1 (see _shared/automation). */
  automation?: AutomationHandlers | null;
  /** 110: chats stuck in human mode go back to the bot (run on every automation tick). */
  humanResume?: () => Promise<Record<string, unknown>>;
  /** Replies WhatsApp refused, sent again (run on every automation tick, before anything else). */
  resendFailed?: () => Promise<Record<string, unknown>>;
  /** 117: the add-on offers whose delay has passed (run on every automation tick). */
  upsellDue?: () => Promise<Record<string, unknown>>;
};

export type AutomationHandlers = {
  /** A customer tapped one of our buttons (routed by ycloud-webhook). */
  button: (input: { conversationId: string; waId: string | null; payload: string | null; messageId?: string | null }) => Promise<string>;
  /** A message from a delivery agent's number (never the sales bot). */
  agentMessage: (input: { conversationId: string; messageId: string | null; waId: string | null; payload: string | null }) => Promise<string>;
  /** The minute tick (Netlify scheduled function). */
  tick: () => Promise<Record<string, unknown>>;
  /** The app changed an order's price: tell its agent (automation B/F). */
  priceUpdated: (orderId: string) => Promise<string>;
  /** 108: staff «إعادة الإرسال للمندوبين» (synchronous: the panel shows how many agents got it). */
  resend?: (input: { orderId: string; userId: string | null; expectedAgentId: string | null; ignoreLanguage?: boolean }) => Promise<Record<string, unknown>>;
  /** 118: sends an order's invoice now (synchronous: the panel shows the result). */
  invoiceSend?: (input: { orderId: string; userId: string | null }) => Promise<Record<string, unknown>>;
  /** 118: the invoice templates' status; create submits the missing languages. */
  invoiceTemplate?: (create: boolean) => Promise<Record<string, unknown>>;
  /** 153b: the postponed order's one reminder, sent now from the panel (it IS the one reminder). */
  postponeSend?: (input: { postponementId: string; userId: string | null }) => Promise<Record<string, unknown>>;
  /** 153b: zeinz_postponed_reminder's status; create submits the missing languages. */
  postponeTemplate?: (create: boolean) => Promise<Record<string, unknown>>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TEST_TURNS = 40;
const MAX_TEST_TEXT = 2000;

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseTurns(raw: unknown): TestTurn[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return "turns must be a non-empty array";
  if (raw.length > MAX_TEST_TURNS) return `at most ${MAX_TEST_TURNS} turns`;
  const turns: TestTurn[] = [];
  for (const t of raw) {
    if (!isRecord(t) || (t.role !== "customer" && t.role !== "bot") || typeof t.text !== "string") return "each turn needs role customer|bot and text";
    turns.push({ role: t.role, text: t.text.slice(0, MAX_TEST_TEXT) });
  }
  return turns;
}

export async function handleBotRequest(req: Request, deps: BotHandlerDeps): Promise<Response> {
  if (req.method !== "POST") return json(405, { error: "method not allowed" });
  if (!(await deps.authorize(req.headers))) return json(403, { error: "forbidden" });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "invalid JSON" });
  }
  if (!isRecord(body)) return json(400, { error: "invalid body" });

  if (body.action === "ping_app") {
    const r = await deps.pingApp();
    return json(200, { app: r, missingSecrets: deps.missing });
  }
  if (!deps.bot) return json(503, { error: "not configured", missingSecrets: deps.missing });
  const bot = deps.bot;

  if (body.action === "run") {
    const conversationId = typeof body.conversation_id === "string" ? body.conversation_id : "";
    if (!UUID.test(conversationId)) return json(400, { error: "conversation_id required" });
    const messageId = typeof body.message_id === "string" && UUID.test(body.message_id) ? body.message_id : null;
    const sentAt = typeof body.sent_at === "string" && Number.isFinite(Date.parse(body.sent_at)) ? body.sent_at : null;
    const typingSent = body.typing_sent === true;
    const unavailable = body.unavailable === true;
    // The gate read happens here (the run reuses it): the webhook learns whether this chat may get "typing…".
    let latest: BotLatest | null | undefined;
    try {
      latest = await bot.store.latest(conversationId);
    } catch (e) {
      latest = undefined;
      bot.log("bot: gate read failed, the run reads it again", { conversationId, error: e instanceof Error ? e.message : String(e) });
    }
    let g = latest?.settings ? gate(latest.settings, latest.conversation, bot.now()) : null;
    // The owner's report number: the run skips it; "opted_out" keeps the webhook from showing "typing…" there.
    if (latest?.conversation && bot.automation?.owner && (await bot.automation.owner.is(latest.conversation.wa_id).catch(() => false))) {
      g = { ok: false, reason: "opted_out" };
    }
    deps.waitUntil(
      runBot({ conversationId, messageId, sentAt, typingSent, ...(unavailable ? { unavailable } : {}) }, bot, latest)
        .then((r: RunResult) => bot.log("bot: run finished", { conversationId, outcome: r.outcome, reason: r.reason ?? null, runId: r.runId ?? null }))
        .catch((e) => bot.log("bot: run crashed", { conversationId, error: e instanceof Error ? e.message : String(e) })),
    );
    return json(202, {
      accepted: true,
      gate: g ? { ok: g.ok, reason: g.ok ? null : g.reason, human_until: latest?.conversation.human_until ?? null } : null,
    });
  }

  if (body.action === "upsell_confirmed") {
    const orderId = typeof body.order_id === "string" ? body.order_id : "";
    if (!UUID.test(orderId)) return json(400, { error: "order_id required" });
    const send = deps.upsellConfirmed;
    if (!send) return json(503, { error: "not configured" });
    deps.waitUntil(
      send(orderId)
        .then((r) => bot.log("upsell: done", { orderId, outcome: r.outcome }))
        .catch((e) => bot.log("upsell: failed", { orderId, error: e instanceof Error ? e.message : String(e) })),
    );
    return json(202, { accepted: true });
  }

  if (body.action === "button" || body.action === "agent_message") {
    const a = deps.automation;
    if (!a) return json(503, { error: "not configured" });
    const conversationId = typeof body.conversation_id === "string" ? body.conversation_id : "";
    if (!UUID.test(conversationId)) return json(400, { error: "conversation_id required" });
    const waId = typeof body.wa_id === "string" && /^[0-9]{8,15}$/.test(body.wa_id) ? body.wa_id : null;
    const payload = typeof body.payload === "string" ? body.payload.slice(0, 200) : null;
    const messageId = typeof body.message_id === "string" && UUID.test(body.message_id) ? body.message_id : null;
    const action = body.action;
    const sentAt = typeof body.sent_at === "string" && Number.isFinite(Date.parse(body.sent_at)) ? body.sent_at : null;
    deps.waitUntil(
      (action === "button" ? a.button({ conversationId, waId, payload, messageId }) : a.agentMessage({ conversationId, messageId, waId, payload }))
        .then(async (outcome) => {
          bot.log("automation: handled", { action, conversationId, outcome });
          // 141: «اطلب الآن» on a promo campaign (or a promo tap that is not ours): the sales bot answers now.
          if (action === "button" && (outcome === "promo_run_bot" || outcome === "promo_not_ours")) {
            const r: RunResult = await runBot({ conversationId, messageId, sentAt }, bot);
            bot.log("bot: run finished", { conversationId, outcome: r.outcome, reason: r.reason ?? null, runId: r.runId ?? null, after: outcome });
          }
        })
        .catch((e) => bot.log("automation: handler failed", { action, conversationId, error: e instanceof Error ? e.message : String(e) })),
    );
    return json(202, { accepted: true });
  }

  if (body.action === "automation_tick") {
    if (!deps.automation) return json(503, { error: "not configured" });
    // First, and on its own: a slow or failing tick never holds back a customer waiting for a refused reply.
    let resend: Record<string, unknown> | null = null;
    if (deps.resendFailed) {
      resend = await deps.resendFailed().catch((e) => {
        bot.log("bot: resend tick failed", { error: e instanceof Error ? e.message : String(e) });
        return { error: true };
      });
    }
    try {
      const summary = await deps.automation.tick();
      let human: Record<string, unknown> | null = null;
      if (deps.humanResume) {
        human = await deps.humanResume().catch((e) => {
          bot.log("human resume: failed", { error: e instanceof Error ? e.message : String(e) });
          return { error: true };
        });
      }
      let upsell: Record<string, unknown> | null = null;
      if (deps.upsellDue) {
        upsell = await deps.upsellDue().catch((e) => {
          bot.log("upsell: due tick failed", { error: e instanceof Error ? e.message : String(e) });
          return { error: true };
        });
      }
      return json(200, { ok: true, ...summary, ...(resend ? { resend } : {}), ...(human ? { human } : {}), ...(upsell ? { upsell } : {}) });
    } catch (e) {
      bot.log("automation: tick failed", { error: e instanceof Error ? e.message : String(e) });
      return json(500, { error: "tick failed" });
    }
  }

  if (body.action === "agent_price_update") {
    const orderId = typeof body.order_id === "string" ? body.order_id : "";
    if (!UUID.test(orderId)) return json(400, { error: "order_id required" });
    if (!deps.automation) return json(503, { error: "not configured" });
    const a = deps.automation;
    deps.waitUntil(
      a.priceUpdated(orderId)
        .then((outcome) => bot.log("automation: price update", { orderId, outcome }))
        .catch((e) => bot.log("automation: price update failed", { orderId, error: e instanceof Error ? e.message : String(e) })),
    );
    return json(202, { accepted: true });
  }

  if (body.action === "resend_to_agents") {
    const orderId = typeof body.order_id === "string" ? body.order_id : "";
    if (!UUID.test(orderId)) return json(400, { error: "order_id required" });
    const userId = typeof body.user_id === "string" && UUID.test(body.user_id) ? body.user_id : null;
    const expectedAgentId = typeof body.expected_agent_id === "string" && UUID.test(body.expected_agent_id) ? body.expected_agent_id : null;
    const resend = deps.automation?.resend;
    if (!resend) return json(503, { error: "not configured" });
    try {
      const r = await resend({ orderId, userId, expectedAgentId, ignoreLanguage: body.ignore_language === true });
      bot.log("automation: re-offered", { orderId, ...r });
      return json(200, r);
    } catch (e) {
      bot.log("automation: re-offer failed", { orderId, error: e instanceof Error ? e.message : String(e) });
      return json(500, { error: "re-offer failed" });
    }
  }

  if (body.action === "invoice_send") {
    const orderId = typeof body.order_id === "string" ? body.order_id : "";
    if (!UUID.test(orderId)) return json(400, { error: "order_id required" });
    const userId = typeof body.user_id === "string" && UUID.test(body.user_id) ? body.user_id : null;
    if (!deps.automation?.invoiceSend) return json(503, { error: "not configured" });
    try {
      return json(200, await deps.automation.invoiceSend({ orderId, userId }));
    } catch (e) {
      bot.log("invoice: manual send failed", { orderId, error: e instanceof Error ? e.message : String(e) });
      return json(500, { error: "invoice send failed" });
    }
  }

  if (body.action === "invoice_template") {
    if (!deps.automation?.invoiceTemplate) return json(503, { error: "not configured" });
    try {
      const r = await deps.automation.invoiceTemplate(body.create === true);
      bot.log("invoice: template", { create: body.create === true, ...r });
      return json(200, r);
    } catch (e) {
      return json(502, { error: e instanceof Error ? e.message : String(e) });
    }
  }

  if (body.action === "postpone_send") {
    const postponementId = typeof body.postponement_id === "string" ? body.postponement_id : "";
    if (!UUID.test(postponementId)) return json(400, { error: "postponement_id required" });
    const userId = typeof body.user_id === "string" && UUID.test(body.user_id) ? body.user_id : null;
    if (!deps.automation?.postponeSend) return json(503, { error: "not configured" });
    try {
      return json(200, await deps.automation.postponeSend({ postponementId, userId }));
    } catch (e) {
      bot.log("postpone: manual send failed", { postponementId, error: e instanceof Error ? e.message : String(e) });
      return json(500, { error: "postpone send failed" });
    }
  }

  if (body.action === "postpone_template") {
    if (!deps.automation?.postponeTemplate) return json(503, { error: "not configured" });
    try {
      const r = await deps.automation.postponeTemplate(body.create === true);
      bot.log("postpone: template", { create: body.create === true, ...r });
      return json(200, r);
    } catch (e) {
      return json(502, { error: e instanceof Error ? e.message : String(e) });
    }
  }

  if (body.action === "retry_fallbacks") {
    // count_only: the admin button shows how many chats it would retry. Otherwise 202, runs in the background.
    let candidates: Array<{ conversationId: string; fallbackAt: string }>;
    try {
      candidates = await retryCandidates(bot);
    } catch (e) {
      bot.log("bot: retry candidates failed", { error: e instanceof Error ? e.message : String(e) });
      return json(500, { error: "retry candidates failed" });
    }
    const count = Math.min(candidates.length, RETRY_MAX);
    if (body.count_only === true) return json(200, { ok: true, count, total: candidates.length });
    if (count > 0) {
      deps.waitUntil(
        retryFallbacks(bot, candidates).catch((e) => bot.log("bot: retry_fallbacks crashed", { error: e instanceof Error ? e.message : String(e) })),
      );
    }
    return json(202, { accepted: true, count, total: candidates.length });
  }

  if (body.action === "followups_tick") {
    if (!deps.followups) return json(503, { error: "not configured" });
    try {
      const r = await runFollowups(deps.followups);
      return json(200, { ok: true, ...r });
    } catch (e) {
      bot.log("followup: tick failed", { error: e instanceof Error ? e.message : String(e) });
      return json(500, { error: "followups failed" });
    }
  }

  if (body.action === "payment_template") {
    // The copy-button template's status per language; create: true submits the missing languages.
    const { listTemplates, createTemplate } = bot.provider;
    if (!listTemplates || !createTemplate) return json(501, { error: "provider cannot manage templates" });
    try {
      const r = await ensurePaymentTemplate(
        { listTemplates: listTemplates.bind(bot.provider), createTemplate: createTemplate.bind(bot.provider) },
        body.create === true,
      );
      bot.log("bot: payment template", { create: body.create === true, ...r });
      return json(200, { ok: true, ...r });
    } catch (e) {
      return json(502, { error: e instanceof Error ? e.message : String(e) });
    }
  }

  if (body.action === "report_template") {
    // The owner's daily-report template (zeina_daily_report, ar); create: true submits it if missing.
    const { listTemplates, createTemplate } = bot.provider;
    if (!listTemplates || !createTemplate) return json(501, { error: "provider cannot manage templates" });
    try {
      const r = await ensureReportTemplate(
        { listTemplates: listTemplates.bind(bot.provider), createTemplate: createTemplate.bind(bot.provider) },
        body.create === true,
      );
      bot.log("report: template", { create: body.create === true, ...r });
      return json(200, { ok: true, ...r });
    } catch (e) {
      return json(502, { error: e instanceof Error ? e.message : String(e) });
    }
  }

  if (body.action === "payment_number_send") {
    // Sends the payment number to one chat, as the tool does (a test by the team).
    const conversationId = typeof body.conversation_id === "string" ? body.conversation_id : "";
    if (!UUID.test(conversationId)) return json(400, { error: "conversation_id required" });
    const ctx = await bot.store.context(conversationId, 1);
    if (!ctx) return json(404, { error: "conversation not found" });
    const language = body.language === "fr" || body.language === "ar" ? body.language : ctx.conversation.language;
    const r = await sendPaymentNumber(ctx.conversation, language, ctx.rules, null, bot);
    bot.log("bot: payment number test", { conversationId, ...r });
    return json(200, { ...r });
  }

  if (body.action === "test") {
    const turns = parseTurns(body.turns);
    if (typeof turns === "string") return json(400, { error: turns });
    const customerName = typeof body.customer_name === "string" ? body.customer_name.slice(0, 100) : null;
    const area = typeof body.area === "string" ? body.area.slice(0, 200) : null;
    try {
      const r = await testBot({ turns, customerName, area }, bot);
      return json(200, { ok: true, ...r });
    } catch (e) {
      bot.log("bot: test failed", { error: e instanceof Error ? e.message : String(e) });
      return json(500, { error: "test failed" });
    }
  }

  return json(400, { error: "unknown action" });
}
