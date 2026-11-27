/**
 * One bot run for one conversation, runtime-neutral (Deno in production, Node
 * in tests with a fake model):
 *
 *   gate (kill switch, whitelist, opt-out, human takeover)
 *   → debounce (a newer customer message hands the turn to its own run)
 *   → per-conversation lease lock (wait for a running reply, exit if it covered us)
 *   → voice note? standard text + needs_attention, no model call
 *   → model + tools (max MAX_MODEL_CALLS calls; one retry on an API error, then
 *     the fallback text + needs_attention)
 *   → re-check before sending (a staff reply or a newer customer message wins)
 *   → send (photos, then text), record messages, run row, cost.
 */
import type Anthropic from "npm:@anthropic-ai/sdk@1.14.0";
import type { WhatsAppProvider } from "../provider/types.ts";
import { addUsage, callCostUsd, emptyUsage, readUsage, type UsageCounts } from "./cost.ts";
import { buildFacts, buildHistory, buildSystem, detectLanguage, imagesToShow } from "./prompt.ts";
import { TOOLS, ToolRunner, type ToolEffects } from "./tools.ts";
import type {
  AppClient,
  BotContext,
  BotConversation,
  BotLanguage,
  BotMessage,
  BotRunRecord,
  BotSettings,
  BotStore,
  ModelClient,
  ToolCallRecord,
} from "./types.ts";

export const MAX_MODEL_CALLS = 5;
export const MAX_TOKENS = 4000;
export const LOCK_LEASE_SECONDS = 150;
export const LOCK_WAIT_MS = 75_000;
export const LOCK_POLL_MS = 2_500;
export const MODEL_RETRY_DELAY_MS = 1_500;
export const MAX_REPLY_CHARS = 3_500;
/** A message older than this (a webhook event retried late) is left to the team. */
export const MAX_MESSAGE_AGE_MS = 30 * 60 * 1000;

export type Log = (message: string, fields?: Record<string, unknown>) => void;

export type BotDeps = {
  store: BotStore;
  model: ModelClient;
  provider: Pick<WhatsAppProvider, "sendText" | "sendImage">;
  app: AppClient;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  newId: () => string;
  log: Log;
};

export type RunInput = { conversationId: string; messageId: string | null; sentAt: string | null };

export type RunResult = { outcome: BotRunRecord["outcome"]; reason?: string; runId?: string; reply?: string };

type Gate = { ok: true; reactivate: boolean } | { ok: false; reason: string };

function digits(s: string): string {
  return s.replace(/\D/g, "");
}

export function isWhitelisted(waId: string | null, list: string[]): boolean {
  if (!waId) return false;
  return list.some((raw) => {
    const n = digits(raw);
    return n === waId || (n.length === 8 && `222${n}` === waId);
  });
}

/** May the bot answer this conversation now? */
export function gate(settings: BotSettings, conv: BotConversation, nowMs: number): Gate {
  if (!settings.enabled) return { ok: false, reason: "disabled" };
  if (conv.opted_out) return { ok: false, reason: "opted_out" };
  if (settings.whitelist_mode && !isWhitelisted(conv.wa_id, settings.whitelist_numbers ?? [])) {
    return { ok: false, reason: "not_whitelisted" };
  }
  if (conv.mode === "human") {
    // human_until null = handed off with no end: only a person brings the bot back.
    if (!conv.human_until || Date.parse(conv.human_until) > nowMs) return { ok: false, reason: "human_mode" };
    return { ok: true, reactivate: true };
  }
  return { ok: true, reactivate: false };
}

/** Customer messages after the last message we sent (bot, staff or automatic). */
export function unanswered(messages: BotMessage[]): BotMessage[] {
  let lastOut = -1;
  messages.forEach((m, i) => {
    if (m.direction === "out") lastOut = i;
  });
  return messages.slice(lastOut + 1).filter((m) => m.direction === "in");
}

const later = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && (!b || Date.parse(a) > Date.parse(b));

function errorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 1000);
}

function textOf(content: Anthropic.ContentBlock[]): string {
  return content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function settingText(settings: BotSettings, key: "handoff" | "fallback" | "voice_note", lang: BotLanguage): string {
  return (settings[`${key}_message_${lang}` as keyof BotSettings] as string) || (settings[`${key}_message_ar` as keyof BotSettings] as string);
}

export type Conversation = {
  reply: string;
  stopReason: string | null;
  modelCalls: number;
  usage: UsageCounts;
  costUsd: number;
  error: string | null;
  /** The model could not be reached twice in a row, or stopped without a usable answer. */
  failed: boolean;
};

/**
 * The model ↔ tools loop. Thinking and tool-use blocks go back unchanged; a
 * handoff ends the loop (nothing more to say).
 */
export async function converse(
  params: { settings: BotSettings; system: Anthropic.TextBlockParam[]; messages: Anthropic.MessageParam[] },
  tools: ToolRunner,
  deps: Pick<BotDeps, "model" | "sleep" | "log">,
): Promise<Conversation> {
  const messages = [...params.messages];
  let usage = emptyUsage();
  let cost = 0;
  let calls = 0;
  let stopReason: string | null = null;
  let error: string | null = null;

  while (calls < MAX_MODEL_CALLS) {
    const request: Anthropic.MessageCreateParamsNonStreaming = {
      model: params.settings.model,
      max_tokens: MAX_TOKENS,
      output_config: { effort: params.settings.effort },
      system: params.system,
      tools: TOOLS,
      messages,
    };
    let res: Anthropic.Message | null = null;
    for (let attempt = 1; attempt <= 2 && !res; attempt += 1) {
      try {
        res = await deps.model.create(request);
      } catch (e) {
        error = errorText(e);
        deps.log("bot: model call failed", { attempt, error });
        if (attempt === 1) await deps.sleep(MODEL_RETRY_DELAY_MS);
      }
    }
    if (!res) return { reply: "", stopReason, modelCalls: calls, usage, costUsd: cost, error, failed: true };
    error = null;
    calls += 1;
    const u = readUsage(res.usage);
    usage = addUsage(usage, u);
    cost += callCostUsd(params.settings.model, u);
    stopReason = res.stop_reason;
    messages.push({ role: "assistant", content: res.content });

    if (res.stop_reason === "tool_use") {
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const block of res.content) {
        if (block.type === "tool_use") results.push(await tools.run(block));
      }
      // All results in one user turn.
      messages.push({ role: "user", content: results });
      if (tools.effects.handoffReason) break;
      continue;
    }
    if (res.stop_reason === "refusal" || res.stop_reason === "max_tokens") {
      return { reply: textOf(res.content), stopReason, modelCalls: calls, usage, costUsd: cost, error: `stop: ${res.stop_reason}`, failed: true };
    }
    return { reply: textOf(res.content), stopReason, modelCalls: calls, usage, costUsd: cost, error: null, failed: false };
  }
  if (tools.effects.handoffReason) {
    return { reply: "", stopReason, modelCalls: calls, usage, costUsd: cost, error: null, failed: false };
  }
  return { reply: "", stopReason, modelCalls: calls, usage, costUsd: Math.round(cost * 1e6) / 1e6, error: "too many tool rounds", failed: true };
}

function runRecord(base: Partial<BotRunRecord> & Pick<BotRunRecord, "id" | "model" | "outcome">): BotRunRecord {
  return {
    conversation_id: null,
    dry_run: false,
    trigger_message_id: null,
    effort: null,
    skip_reason: null,
    model_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0,
    latency_ms: 0,
    tool_calls: [],
    stop_reason: null,
    error: null,
    ...base,
  };
}

function usageFields(c: Conversation) {
  return {
    model_calls: c.modelCalls,
    input_tokens: c.usage.input_tokens,
    output_tokens: c.usage.output_tokens,
    cache_read_tokens: c.usage.cache_read_input_tokens,
    cache_write_tokens: c.usage.cache_creation_input_tokens,
    cost_usd: Math.round(c.costUsd * 1e6) / 1e6,
    stop_reason: c.stopReason,
  };
}

/** Sends photos then text; records every accepted message. Returns the stored message ids, or the first error. */
async function deliver(
  conv: BotConversation,
  parts: { images: ToolEffects["images"]; text: string },
  runId: string,
  deps: BotDeps,
): Promise<{ messageIds: string[]; error: string | null }> {
  const to = { phone: conv.wa_id, userId: conv.wa_user_id };
  const messageIds: string[] = [];
  const record = async (kind: "text" | "image", text: string, r: { providerMessageId: string; wamid: string | null; status: string }) => {
    try {
      const id = await deps.store.recordOutbound({
        kind: "outbound",
        sender: "bot",
        wa_id: conv.wa_id,
        wa_user_id: conv.wa_user_id,
        wamid: r.wamid,
        provider_message_id: r.providerMessageId,
        type: kind,
        text,
        status: r.status,
        sent_at: new Date(deps.now()).toISOString(),
        raw: { purpose: "bot", run: runId },
      });
      if (id) messageIds.push(id);
    } catch (e) {
      deps.log("bot: sent but could not record the message", { conversationId: conv.id, error: errorText(e) });
    }
  };
  for (const img of parts.images) {
    const r = await deps.provider.sendImage(to, img.url, img.caption, { externalId: runId });
    if (r.ok) await record("image", img.caption, r);
    else deps.log("bot: photo not sent", { conversationId: conv.id, error: r.errorMessage });
  }
  const text = parts.text.slice(0, MAX_REPLY_CHARS);
  if (text) {
    const r = await deps.provider.sendText(to, text, { externalId: runId });
    if (!r.ok) return { messageIds, error: `${r.errorCode ?? "send"}: ${r.errorMessage}` };
    await record("text", text, r);
  }
  return { messageIds, error: null };
}

/** A live run for one inbound customer message (called by the webhook through wa-bot). */
export async function runBot(input: RunInput, deps: BotDeps): Promise<RunResult> {
  const started = deps.now();
  const convId = input.conversationId;
  const skip = (reason: string): RunResult => {
    deps.log("bot: skipped", { conversationId: convId, reason });
    return { outcome: "skipped", reason };
  };

  const first = await deps.store.latest(convId);
  if (!first?.settings) return skip("no_conversation");
  const g1 = gate(first.settings, first.conversation, started);
  if (!g1.ok) return skip(g1.reason);
  if (input.sentAt && started - Date.parse(input.sentAt) > MAX_MESSAGE_AGE_MS) return skip("too_old");
  if (input.sentAt && !later(input.sentAt, first.conversation.bot_last_input_at) && first.conversation.bot_last_input_at) {
    return skip("already_handled");
  }

  // Debounce: customers often send several short messages in a row.
  const debounceMs = Math.max(0, first.settings.debounce_seconds) * 1000;
  if (debounceMs) await deps.sleep(debounceMs);
  const afterWait = await deps.store.latest(convId);
  if (!afterWait?.settings) return skip("no_conversation");
  if (input.sentAt && later(afterWait.last_customer_at, input.sentAt)) return skip("superseded");

  const token = deps.newId();
  let locked = await deps.store.tryLock(convId, token, LOCK_LEASE_SECONDS);
  const lockDeadline = deps.now() + LOCK_WAIT_MS;
  while (!locked && deps.now() < lockDeadline) {
    await deps.sleep(LOCK_POLL_MS);
    locked = await deps.store.tryLock(convId, token, LOCK_LEASE_SECONDS);
  }
  if (!locked) return skip("lock_timeout");

  try {
    return await lockedRun(input, started, deps);
  } finally {
    await deps.store.unlock(convId, token).catch((e) => deps.log("bot: unlock failed", { conversationId: convId, error: errorText(e) }));
  }
}

async function lockedRun(input: RunInput, started: number, deps: BotDeps): Promise<RunResult> {
  const convId = input.conversationId;
  const runId = deps.newId();
  const skip = (reason: string): RunResult => {
    deps.log("bot: skipped", { conversationId: convId, reason });
    return { outcome: "skipped", reason };
  };

  const pre = await deps.store.latest(convId);
  if (!pre?.settings) return skip("no_conversation");
  const ctx: BotContext | null = await deps.store.context(convId, pre.settings.max_history_messages);
  if (!ctx) return skip("no_conversation");
  const { settings, conversation: conv } = ctx;
  const g = gate(settings, conv, deps.now());
  if (!g.ok) return skip(g.reason);

  const pending = unanswered(ctx.messages);
  if (pending.length === 0) return skip("nothing_to_answer");
  const newest = pending[pending.length - 1];
  if (conv.bot_last_input_at && !later(newest.sent_at, conv.bot_last_input_at)) return skip("already_handled");

  if (g.reactivate) await deps.store.updateConversation(convId, { mode: "bot", human_until: null });
  const language = detectLanguage(pending.map((m) => m.text), conv.language);
  const base = { id: runId, conversation_id: convId, trigger_message_id: input.messageId, model: settings.model, effort: settings.effort };
  const finish = async (record: BotRunRecord, messageIds: string[], patch: Parameters<BotStore["updateConversation"]>[1]) => {
    await deps.store.updateConversation(convId, { ...patch, bot_last_input_at: newest.sent_at, language });
    await deps.store.recordRun({ ...record, latency_ms: deps.now() - started }, messageIds).catch((e) =>
      deps.log("bot: could not record the run", { conversationId: convId, error: errorText(e) }),
    );
  };

  // Voice notes: the bot cannot listen. Ask for text and flag the chat.
  if (newest.type === "audio") {
    const text = settingText(settings, "voice_note", language);
    const sent = await deliver(conv, { images: [], text }, runId, deps);
    await finish(
      runRecord({ ...base, outcome: sent.error ? "failed" : "voice_note", error: sent.error }),
      sent.messageIds,
      { needs_attention: true, attention_reason: "رسالة صوتية من العميل" },
    );
    return { outcome: sent.error ? "failed" : "voice_note", runId, reply: text };
  }

  const imageUrls = new Map<string, string>();
  if (deps.store.mediaUrl) {
    for (const m of imagesToShow(ctx.messages)) {
      const url = await deps.store.mediaUrl(m.media_path as string).catch(() => null);
      if (url) imageUrls.set(m.id, url);
    }
  }
  const history = buildHistory(ctx.messages, imageUrls);
  const messages: Anthropic.MessageParam[] = [...history, { role: "system", content: buildFacts(conv, language, deps.now()) }];
  const tools = new ToolRunner({ dryRun: false, conversation: conv, products: ctx.products, store: deps.store, app: deps.app, log: deps.log });
  const result = await converse({ settings, system: buildSystem(ctx.rules, ctx.products), messages }, tools, deps);
  const fx = tools.effects;
  const toolCalls: ToolCallRecord[] = tools.calls;

  if (fx.handoffReason) {
    const text = settingText(settings, "handoff", language);
    const sent = await deliver(conv, { images: fx.images, text }, runId, deps);
    await finish(runRecord({ ...base, ...usageFields(result), outcome: "handoff", tool_calls: toolCalls, error: sent.error }), sent.messageIds, {});
    try {
      await deps.app.notifyHandoff({ conversationId: convId, customerName: conv.customer_name ?? null, reason: fx.handoffReason });
    } catch (e) {
      deps.log("bot: handoff push failed", { conversationId: convId, error: errorText(e) });
    }
    return { outcome: "handoff", runId, reply: text };
  }

  if (result.failed || !result.reply) {
    const text = settingText(settings, "fallback", language);
    const sent = await deliver(conv, { images: fx.images, text }, runId, deps);
    await finish(
      runRecord({ ...base, ...usageFields(result), outcome: "fallback", tool_calls: toolCalls, error: result.error ?? "empty reply" }),
      sent.messageIds,
      { needs_attention: true, attention_reason: "تعذر على البوت الرد" },
    );
    return { outcome: "fallback", runId, reply: text };
  }

  // Last look before sending: a person or a newer message may have taken over.
  const now = await deps.store.latest(convId);
  const staffReplied = later(now?.last_staff_at, new Date(started).toISOString());
  const newerMessage = later(now?.last_customer_at, newest.sent_at);
  const humanNow = now?.conversation.mode === "human";
  if (staffReplied || humanNow || (newerMessage && !fx.sideEffects)) {
    const reason = staffReplied ? "staff_replied" : humanNow ? "human_mode" : "newer_message";
    await deps.store.recordRun(
      runRecord({ ...base, ...usageFields(result), outcome: "discarded", skip_reason: reason, tool_calls: toolCalls, latency_ms: deps.now() - started }),
      [],
    ).catch((e) => deps.log("bot: could not record the run", { conversationId: convId, error: errorText(e) }));
    // A newer customer message: its own run answers everything, so the input is not marked handled.
    if (!newerMessage) await deps.store.updateConversation(convId, { bot_last_input_at: newest.sent_at });
    deps.log("bot: reply discarded", { conversationId: convId, reason });
    return { outcome: "discarded", reason, runId };
  }

  const sent = await deliver(conv, { images: fx.images, text: result.reply }, runId, deps);
  if (sent.error) {
    await finish(
      runRecord({ ...base, ...usageFields(result), outcome: "failed", tool_calls: toolCalls, error: sent.error }),
      sent.messageIds,
      { needs_attention: true, attention_reason: "تعذر إرسال رد البوت" },
    );
    return { outcome: "failed", reason: sent.error, runId };
  }
  await finish(runRecord({ ...base, ...usageFields(result), outcome: "replied", tool_calls: toolCalls }), sent.messageIds, {});
  return { outcome: "replied", runId, reply: result.reply };
}

export type TestTurn = { role: "customer" | "bot"; text: string };

export type TestResult = {
  reply: string;
  images: Array<{ url: string; caption: string }>;
  handoff: string | null;
  order: { total: number | null } | null;
  toolCalls: ToolCallRecord[];
  modelCalls: number;
  usage: UsageCounts;
  costUsd: number;
  error: string | null;
};

/** The admin test chat: same prompt, model and tools; nothing is sent or created. */
export async function testBot(
  input: { turns: TestTurn[]; customerName?: string | null; area?: string | null },
  deps: Omit<BotDeps, "provider">,
): Promise<TestResult> {
  const started = deps.now();
  const ctx = await deps.store.dryContext();
  const turns = input.turns.filter((t) => t.text.trim()).slice(-ctx.settings.max_history_messages);
  if (turns.length === 0 || turns[turns.length - 1].role !== "customer") {
    return { reply: "", images: [], handoff: null, order: null, toolCalls: [], modelCalls: 0, usage: emptyUsage(), costUsd: 0, error: "the last message must be the customer's" };
  }
  const messages: BotMessage[] = turns.map((t, i) => ({
    id: `t${i}`,
    direction: t.role === "customer" ? "in" : "out",
    sender: t.role === "customer" ? "customer" : "bot",
    type: "text",
    text: t.text,
    media_path: null,
    media_mime: null,
    media_status: null,
    sent_at: new Date(started - (turns.length - i) * 1000).toISOString(),
    is_history: false,
  }));
  const language = detectLanguage(unanswered(messages).map((m) => m.text), null);
  const conv = { id: "test", wa_id: "22200000000", customer_name: input.customerName ?? null, area: input.area ?? null, ad_headline: null, ctwa_clid: null, lead_submitted_sent: false };
  const tools = new ToolRunner({ dryRun: true, conversation: conv, products: ctx.products, store: deps.store, app: deps.app, log: deps.log });
  const result = await converse(
    {
      settings: ctx.settings,
      system: buildSystem(ctx.rules, ctx.products),
      messages: [...buildHistory(messages), { role: "system", content: buildFacts(conv, language, started, true) }],
    },
    tools,
    deps,
  );
  const fx = tools.effects;
  const reply = fx.handoffReason ? settingText(ctx.settings, "handoff", language) : result.failed || !result.reply ? settingText(ctx.settings, "fallback", language) : result.reply;
  await deps.store
    .recordRun(
      runRecord({
        id: deps.newId(),
        dry_run: true,
        model: ctx.settings.model,
        effort: ctx.settings.effort,
        outcome: "dry_run",
        ...usageFields(result),
        tool_calls: tools.calls,
        error: result.error,
        latency_ms: deps.now() - started,
      }),
      [],
    )
    .catch((e) => deps.log("bot: could not record the test run", { error: errorText(e) }));
  return {
    reply,
    images: fx.images.map((i) => ({ url: i.url, caption: i.caption })),
    handoff: fx.handoffReason,
    order: fx.orderId ? { total: fx.orderTotal } : null,
    toolCalls: tools.calls,
    modelCalls: result.modelCalls,
    usage: result.usage,
    costUsd: Math.round(result.costUsd * 1e6) / 1e6,
    error: result.error,
  };
}
