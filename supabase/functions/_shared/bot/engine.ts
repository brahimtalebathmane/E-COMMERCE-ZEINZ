/**
 * One bot run for one conversation, runtime-neutral (Deno in production, Node
 * in tests with a fake model):
 *
 *   gate (kill switch, whitelist, opt-out, human takeover)
 *   → debounce (a newer customer message hands the turn to its own run)
 *   → per-conversation lease lock (wait for a running reply, exit if it covered us)
 *   → voice note after the chat started? standard text + needs_attention, no
 *     model call (as the first message: the model answers, chat flagged)
 *   → model + tools (max MAX_MODEL_CALLS calls; one retry on an API error, then
 *     the fallback text + needs_attention)
 *   → reply check (WhatsApp bold, no English / banned phrases; one more try)
 *   → first reply without a photo? the product's photo is added
 *   → no_reply? nothing sent
 *   → re-check before sending (a staff reply or a newer customer message wins)
 *   → send (one photo + short text as one captioned image, else photos then
 *     text), record messages, run row, cost, team notices.
 */
import type Anthropic from "npm:@anthropic-ai/sdk@1.14.0";
import type { InteractiveMessage, InteractiveSpec, WhatsAppProvider } from "../provider/types.ts";
import { isTransientSendError, TRANSIENT_SEND_CODES } from "../provider/retry.ts";
import { matchWilaya, TRANSPORT_TOOL, transportListSpec } from "./transport.ts";
import {
  applyRulePatches,
  AUTOMATION_OFF,
  encodePayload,
  switchRulePatches,
  endsWithConfirmQuestion,
  mayAutoSend,
  typedConfirm,
  upsellButtonsBody,
  type AutomationSettings,
} from "../automation/logic.ts";
import { t } from "../automation/texts.ts";
import { addUsage, callCostUsd, emptyUsage, readUsage, type UsageCounts } from "./cost.ts";
import { buildFacts, buildHistory, buildSystem, detectLanguage, imagesToShow, isNight, withHistoryBreakpoint, type FactsExtras } from "./prompt.ts";
import { cleanReply, replyProblem } from "./reply-check.ts";
import { adProductId, isProductNameOnly, normalizeForMatch, productMentioned, productMessageNames } from "./rules-text.ts";
import { CANCEL_TOOL, CLOSE_POSTPONED_TOOL, POSTPONE_TOOL, SUMMARY_TOOL, TOOLS, ToolRunner, UPDATE_ORDER_TOOL, VIDEO_TOOL, type ToolEffects } from "./tools.ts";
import {
  conversationQuantity,
  createLocationOrder,
  isFar,
  LOCATION_TEXTS,
  locationProductId,
  locationStore,
  newestLocation,
  NOUAKCHOTT_AREA,
  openOrderFor,
  productInCustomerMessages,
  resolveLocation,
  saysNouakchott,
  usablePending,
  whereButtons,
} from "./location.ts";
import { PAYMENT_TOOL, sendPaymentNumber } from "./payment-number.ts";
import type {
  AppClient,
  BotContext,
  BotConversation,
  BotLanguage,
  BotLatest,
  BotMessage,
  BotProduct,
  BotRule,
  BotRunRecord,
  BotSettings,
  BotStore,
  BotUpsellOffer,
  ModelClient,
  PendingLocation,
  SharedLocation,
  ToolCallRecord,
} from "./types.ts";

export const MAX_MODEL_CALLS = 5;
/**
 * Replies are short, but thinking counts too: a long Hassaniya message used all
 * 1600 tokens on 2026-11-29 (fallback). Output tokens are billed as used.
 */
export const MAX_TOKENS = 4096;
export const LOCK_LEASE_SECONDS = 150;
export const LOCK_WAIT_MS = 75_000;
export const LOCK_POLL_MS = 500;
/** The typing indicator lasts 25 s: refreshed a little before. */
export const TYPING_REFRESH_MS = 20_000;
export const MODEL_RETRY_DELAY_MS = 1_500;
export const MAX_REPLY_CHARS = 3_500;
/** WhatsApp's limit for an image caption: one photo and a reply this short go as one message. */
export const MAX_CAPTION_CHARS = 1_024;
/** Words of the shop's first reply; with no photo sent yet, the engine adds the product photo itself. */
export const FIRST_REPLY_MARKER = "متجر زينة";
/** A message older than this (a webhook event retried late) is left to the team. */
export const MAX_MESSAGE_AGE_MS = 30 * 60 * 1000;

export type Log = (message: string, fields?: Record<string, unknown>) => void;

export type BotDeps = {
  store: BotStore;
  model: ModelClient;
  provider: Pick<WhatsAppProvider, "sendText" | "sendImage"> &
    Partial<Pick<WhatsAppProvider, "typing" | "sendInteractive" | "sendTemplate" | "listTemplates" | "createTemplate">>;
  app: AppClient;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  newId: () => string;
  log: Log;
  /** Can WhatsApp download this photo (reachable JPEG/PNG)? Absent = not checked. */
  imageOk?: (url: string) => Promise<boolean>;
  /** Automation track 1 (switches in automation_settings). Absent or all off = the bot behaves as before. */
  automation?: EngineAutomation;
};

export type EngineAutomation = {
  settings: () => Promise<AutomationSettings>;
  /** Summary + confirmation buttons for the order the bot just created; the fallback text goes if the buttons cannot. */
  confirmOrder: (orderId: string, fallbackText?: string) => Promise<{ ok: boolean; messageId: string | null; reason?: string; error?: string }>;
  /** Extra tools (negotiation) and their runner; null when off. */
  negotiation?: NegotiationHooks | null;
  /**
   * Section 5 (customer_cancel_enabled): the chat's open order the customer
   * may cancel, and the question with «نعم، ألغِ طلبي» / «لا، أريده».
   */
  cancel?: {
    order: (conversationId: string) => Promise<{ id: string; status: string; short_code: string | null; product_name: string } | null>;
    ask: (conversationId: string) => Promise<{ ok: boolean; messageId: string | null; reason?: string }>;
  } | null;
  /** Section 12 (usage_video_enabled): sends the product's usage video now; the result goes to the model. */
  video?: {
    send: (input: { conversationId: string; productId: string; to: { phone: string | null; userId: string | null }; language: string | null }) => Promise<{ ok: boolean; result: string }>;
  } | null;
  /** automation_settings.owner_report_phone: never answered by the bot; handle() serves the report button. */
  owner?: {
    is: (waId: string | null) => Promise<boolean>;
    handle: (input: { conversationId: string; messageId: string | null }) => Promise<string>;
  } | null;
  /** 117: the customer accepted an add-on offer (accept_upsell): tell the agent holding the order. */
  addOnAccepted?: (orderId: string) => Promise<string>;
  /**
   * 140: add_to_order changed an open order: the new products' usage videos, then
   * the updated summary (pending: with the confirmation buttons; confirmed: without).
   */
  orderUpdated?: (orderId: string, fallbackText?: string) => Promise<{ ok: boolean; messageId: string | null; reason?: string; error?: string }>;
  /** 140: add_to_order changed an order an agent accepted: ONE message with every product and the new amount. */
  itemsAdded?: (orderId: string) => Promise<string>;
  /**
   * 150: a new location on an open order — pending: the summary again (usage video, summary
   * with the buttons; key = the location message); confirmed: the agent holding it is told.
   */
  locationResend?: (orderId: string, key: string) => Promise<{ ok: boolean; messageId: string | null; reason?: string; error?: string }>;
  locationToAgent?: (orderId: string) => Promise<string>;
  /** 160: update_order changed an order an agent holds: one message with the order as it is now. */
  orderEdited?: (orderId: string) => Promise<string>;
  agentNotice?: (orderId: string, agentId: string, text: string) => Promise<string>;
  /** 160: a typed «yes» to our summary: the same path as the «تأكيد الطلب» button (outcome of the tap). */
  typedConfirm?: (input: { conversationId: string; waId: string | null; orderId: string; messageId: string | null }) => Promise<string>;
};

export type NegotiationHooks = {
  tool: Anthropic.Tool;
  run: (conversationId: string, area: string | null, input: Record<string, unknown>) => Promise<{ ok: boolean; result: string }>;
  rulesPatch: (rules: BotRule[], settings: AutomationSettings) => BotRule[];
};

export const SEND_RETRY_DELAY_MS = 1_500;

export type RunInput = {
  conversationId: string;
  messageId: string | null;
  sentAt: string | null;
  /** ycloud-webhook already showed "typing…" on arrival: the run only refreshes it. */
  typingSent?: boolean;
  /**
   * The message is Meta's 131060 placeholder ("This message is unavailable",
   * type unsupported). Never answered at once: the run waits
   * UNAVAILABLE_WAIT_MS; if the real version (same wamid) arrived meanwhile,
   * its own run answers and this one does nothing; if it is still unsupported,
   * a neutral greeting is sent (no model call).
   */
  unavailable?: boolean;
  /**
   * Retry of a chat whose last run fell back (action retry_fallbacks): the
   * bot's fallback messages of the last RETRY_WINDOW_MS are left out (so the
   * customer messages before them are unanswered again), already_handled is
   * not checked, and a failed model call sends nothing (no second "sorry").
   */
  retryFallback?: boolean;
  /**
   * The minute tick sends again a reply WhatsApp refused (resend-failed.ts):
   * already_handled is not checked; an order the failed run recorded gets its
   * summary, without a model call. `since`: a little before the first failure.
   */
  resendFailed?: { since: string };
};

/** wa_conversations.attention_reason of a reply that could not be sent (cleared once a resend arrives). */
export const SEND_FAILED_REASON = "تعذر إرسال رد البوت";

/** How far back retry_fallbacks looks for fallback runs. */
export const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Model errors that will not go away by themselves (no credit, bad key): the owner is told. */
export const MODEL_DOWN_ERROR = /credit balance|\b401\b|authentication_error|invalid x-api-key/i;

/** How long a 131060 placeholder waits for its real version (usually ~10 s). */
export const UNAVAILABLE_WAIT_MS = 60_000;
/** Sent when the real version never came (never "لم تصلنا رسالتك"). */
export const UNAVAILABLE_GREETING = "مرحباً بك، كيف يمكننا مساعدتك؟";
/** First line of the product question (also how the engine knows it was already sent). */
const UNAVAILABLE_ASK = { ar: "مرحباً بك في متجر زينة ✅", fr: "Bienvenue chez Zeina ✅" } as const;

/**
 * The customer's message never reached us (131060). When the product is not
 * known, ask which one and list what we sell, so the customer only has to
 * write a name; otherwise (product known, an order, list already sent) the
 * neutral greeting. Never says that the message did not arrive.
 */
export function unavailableReply(
  ctx: Pick<BotContext, "conversation" | "rules" | "products" | "messages" | "orders">,
  language: BotLanguage,
): string {
  const asked = ctx.messages.some((m) => m.direction === "out" && Object.values(UNAVAILABLE_ASK).some((t) => (m.text ?? "").startsWith(t)));
  if (asked || ctx.orders?.length || !ctx.products.length || conversationProduct(ctx.conversation, ctx.rules, ctx.products)) {
    return UNAVAILABLE_GREETING;
  }
  const names = productMessageNames(ctx.rules, ctx.products);
  const fr = language === "fr";
  const lines = ctx.products
    // Shop rule: a French message holds no Arabic name.
    .filter((p) => !fr || !!p.name_fr?.trim())
    .slice(0, 15)
    .map((p) => `• ${fr ? p.name_fr : (names.get(p.id) ?? p.name_ar)}: ${p.price} ${fr ? "MRU" : "أوقية"}`);
  return [
    UNAVAILABLE_ASK[fr ? "fr" : "ar"],
    fr ? "*Quel produit vous intéresse ?*" : "*أي منتج يهمك؟*",
    ...lines,
    fr ? "Écrivez son nom pour recevoir la photo et les détails" : "اكتب اسمه لنرسل لك صورته وتفاصيله",
  ].join("\n");
}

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

/**
 * Customer messages after the last message we sent (bot, staff or automatic).
 * `ignoreOut`: our messages that do not count as an answer (the fallback texts, on a retry).
 */
export function unanswered(messages: BotMessage[], ignoreOut?: ReadonlySet<string>): BotMessage[] {
  let lastOut = -1;
  messages.forEach((m, i) => {
    if (m.direction === "out" && !ignoreOut?.has(m.id)) lastOut = i;
  });
  return messages.slice(lastOut + 1).filter((m) => m.direction === "in");
}

/**
 * The words the customer wrote, for the language of the reply. A tapped list
 * row or button carries OUR title: on 2026-12-24 a French customer tapped
 * «سونف», the chat turned Arabic, the French confirmation was refused twice
 * and the "sorry" text went out instead. A tap keeps the chat's language.
 */
export function ownWords(m: Pick<BotMessage, "type" | "text">): string | null {
  return m.type === "interactive" || m.type === "button" ? null : m.text;
}

/** An unanswered message this much older than the newest one is a past visit, not part of today's question. */
export const STALE_PENDING_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Drops the unanswered messages of a past visit. On 2026-12-25 a product name
 * tapped on an ad in October (imported history, never answered here) was read
 * together with the name tapped that day: "two products", handed to the team.
 */
export function withoutStalePending(messages: BotMessage[]): BotMessage[] {
  const pending = unanswered(messages);
  const newest = pending[pending.length - 1];
  if (!newest) return messages;
  const stale = new Set(pending.filter((m) => Date.parse(newest.sent_at) - Date.parse(m.sent_at) > STALE_PENDING_MS).map((m) => m.id));
  return stale.size ? messages.filter((m) => !stale.has(m.id)) : messages;
}

const later = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && (!b || Date.parse(a) > Date.parse(b));

/** Lone UTF-16 surrogates (an emoji cut in half) make the API reject the whole request body. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Every string in a request made well-formed (lone surrogates → U+FFFD). */
export function wellFormed<T>(value: T): T {
  if (typeof value === "string") return value.replace(LONE_SURROGATE, "�") as T;
  if (Array.isArray(value)) return value.map((v) => wellFormed(v)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = wellFormed(v);
    return out as T;
  }
  return value;
}

/** At most `max` characters, never cutting an emoji in half. */
export function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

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

function settingText(settings: BotSettings, key: "handoff" | "fallback" | "voice_note", lang: BotLanguage, nowMs?: number): string {
  // 22:00–07:59 in Nouakchott the handoff text says when the team answers.
  if (key === "handoff" && nowMs !== undefined && isNight(nowMs)) {
    const night = (lang === "fr" ? settings.handoff_message_night_fr : settings.handoff_message_night_ar) || settings.handoff_message_night_ar;
    if (night) return night;
  }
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
  /** The messages sent plus the model's turns (to ask again after a rejected reply). */
  transcript?: Anthropic.MessageParam[];
};

export type ReplyCheck = { language: BotLanguage; customerName?: string | null; products: BotProduct[] };

function mergeRuns(a: Conversation, b: Conversation): Conversation {
  return {
    ...b,
    modelCalls: a.modelCalls + b.modelCalls,
    usage: addUsage(a.usage, b.usage),
    costUsd: a.costUsd + b.costUsd,
  };
}

/** Times the model is asked again when it ends its turn without any text. */
export const EMPTY_REPLY_RETRIES = 2;
const REPLY_REMINDER = "(Shop system, not the customer.) Your last turn had no text, so nothing was sent. Write the reply to the customer now, as text.";

/** The reminder goes inside the last message: no extra turn, so the order of roles stays valid. */
function withReplyReminder(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const last = messages[messages.length - 1];
  if (!last || last.role === "assistant") return messages;
  const content =
    typeof last.content === "string" ? `${last.content}\n\n${REPLY_REMINDER}` : [...last.content, { type: "text" as const, text: REPLY_REMINDER }];
  // Asked a second time: the reminder is already there.
  if (JSON.stringify(last.content).includes(REPLY_REMINDER)) return messages;
  return [...messages.slice(0, -1), { ...last, content } as Anthropic.MessageParam];
}

/**
 * converse() + the check before sending: the reply is cleaned (WhatsApp bold,
 * blank lines); a reply that breaks a hard rule is sent back to the model once
 * with the problem; a second bad reply fails (the caller sends the fallback).
 */
export async function converseChecked(
  params: Parameters<typeof converse>[0],
  tools: ToolRunner,
  deps: Pick<BotDeps, "model" | "sleep" | "log">,
  check: ReplyCheck,
): Promise<Conversation> {
  let first = await converse(params, tools, deps);
  const done = () => tools.effects.handoffReason || tools.effects.noReplyReason;
  // The model sometimes ends its turn with thinking only and no text ("empty
  // reply": 34 fallback texts from 2026-11-29 to 2026-12-21). Asked again.
  for (let retry = 1; retry <= EMPTY_REPLY_RETRIES && !first.failed && !done() && !first.reply; retry += 1) {
    deps.log("bot: empty reply, asking again", { retry });
    tools.calls.push({ name: "empty_reply", input: { retry }, ok: false, result: "" });
    // Without the empty turn: the same request, tool results included (no tool runs twice).
    const asked = first.transcript ? first.transcript.slice(0, -1) : params.messages;
    first = mergeRuns(first, await converse({ ...params, messages: withReplyReminder(asked) }, tools, deps));
  }
  if (first.failed || done() || !first.reply) return { ...first, reply: cleanReply(first.reply) };
  const reply = cleanReply(first.reply);
  const problem = replyProblem(reply, check);
  if (!problem) return { ...first, reply };

  deps.log("bot: reply rejected by the check, asking again", { problem });
  tools.calls.push({ name: "reply_check", input: { problem }, ok: false, result: reply.slice(0, 500) });
  const again = await converse(
    {
      ...params,
      messages: [
        ...(first.transcript ?? params.messages),
        // A user turn, not a system one: the API refuses a system message right
        // after an assistant reply (4 fallbacks on 2026-11-28).
        {
          role: "user",
          content: `(Shop system, not the customer.) Your last reply was NOT sent: ${problem}. Write the whole reply again for the customer, following the shop rules exactly.`,
        },
      ],
    },
    tools,
    deps,
  );
  const merged = mergeRuns(first, again);
  if (again.failed || done() || !again.reply) return { ...merged, reply: cleanReply(again.reply) };
  const second = cleanReply(again.reply);
  const problem2 = replyProblem(second, check);
  if (problem2) {
    tools.calls.push({ name: "reply_check", input: { problem: problem2 }, ok: false, result: second.slice(0, 500) });
    return { ...merged, reply: "", failed: true, error: `reply check: ${problem2}` };
  }
  return { ...merged, reply: second };
}

/**
 * The model ↔ tools loop. Thinking and tool-use blocks go back unchanged; a
 * handoff ends the loop (nothing more to say).
 */
export async function converse(
  params: { settings: BotSettings; system: Anthropic.TextBlockParam[]; messages: Anthropic.MessageParam[]; tools?: Anthropic.Tool[] },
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
      tools: params.tools ?? TOOLS,
      messages,
    };
    let res: Anthropic.Message | null = null;
    for (let attempt = 1; attempt <= 2 && !res; attempt += 1) {
      try {
        res = await deps.model.create(wellFormed(request));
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
      const results = await tools.runAll(res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use"));
      // All results in one user turn.
      messages.push({ role: "user", content: results });
      if (tools.effects.handoffReason || tools.effects.noReplyReason) break;
      continue;
    }
    if (res.stop_reason === "refusal" || res.stop_reason === "max_tokens") {
      return { reply: textOf(res.content), stopReason, modelCalls: calls, usage, costUsd: cost, error: `stop: ${res.stop_reason}`, failed: true };
    }
    return { reply: textOf(res.content), stopReason, modelCalls: calls, usage, costUsd: cost, error: null, failed: false, transcript: messages };
  }
  if (tools.effects.handoffReason || tools.effects.noReplyReason) {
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

/**
 * Sends the reply; records every accepted message. One photo with a reply of at
 * most MAX_CAPTION_CHARS goes as one image whose caption is the reply (as the
 * team sends the first reply by hand); otherwise photos, then the text.
 * Returns the stored message ids, or the first error.
 */
async function deliver(
  conv: BotConversation,
  parts: {
    images: ToolEffects["images"];
    text: string;
    separate?: boolean;
    /** Send the text as these reply buttons (automation); plain text if WhatsApp refuses them. */
    buttons?: InteractiveSpec | null;
    /** The plain text sent when the buttons are refused (default: the text). */
    fallbackText?: string;
  },
  runId: string,
  deps: BotDeps,
  onFirstSend?: () => void,
  purpose: "bot" | "upsell" = "bot",
): Promise<{ messageIds: string[]; error: string | null }> {
  const to = { phone: conv.wa_id, userId: conv.wa_user_id };
  const messageIds: string[] = [];
  // Recording a sent message does not hold up the next send.
  const records: Promise<void>[] = [];
  const sent = () => onFirstSend?.();
  const record = (kind: "text" | "image", text: string, r: { providerMessageId: string; wamid: string | null; status: string }, productId?: string) => {
    sent();
    records.push(recordOne(kind, text, r, productId));
  };
  const recordOne = async (
    kind: "text" | "image",
    text: string,
    r: { providerMessageId: string; wamid: string | null; status: string },
    productId?: string,
  ) => {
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
        raw: { purpose, run: runId, ...(productId ? { product_id: productId } : {}) },
      });
      if (id) messageIds.push(id);
    } catch (e) {
      deps.log("bot: sent but could not record the message", { conversationId: conv.id, error: errorText(e) });
    }
  };
  let text = clip(parts.text, MAX_REPLY_CHARS);
  const done = async (error: string | null) => {
    await Promise.all(records);
    return { messageIds, error };
  };
  // One retry for WhatsApp's transient errors (131000 "Something went wrong" lost a reply on 2026-11-28).
  const retrying = async <R extends { ok: boolean; retryable?: boolean; errorCode?: string | null }>(send: () => Promise<R>): Promise<R> => {
    const r = await send();
    if (r.ok || !(r.retryable || TRANSIENT_SEND_CODES.has(String(r.errorCode ?? "")))) return r;
    await deps.sleep(SEND_RETRY_DELAY_MS);
    return send();
  };
  // A photo WhatsApp cannot download fails AFTER it was accepted, taking its
  // caption (the whole first reply) with it: 16 first replies were lost on
  // 2026-11-29 to one broken product photo link. Photos are checked first; a
  // bad one is dropped and the text goes alone.
  const images: ToolEffects["images"] = [];
  for (const img of parts.images) {
    if (!deps.imageOk || (await deps.imageOk(img.url).catch(() => true))) images.push(img);
    else deps.log("bot: product photo unreachable, sending the text without it", { conversationId: conv.id, url: img.url });
  }
  parts = { ...parts, images };
  if (!parts.separate && parts.images.length === 1 && text && text.length <= MAX_CAPTION_CHARS) {
    const img = parts.images[0];
    const r = await retrying(() => deps.provider.sendImage(to, img.url, text, { externalId: runId }));
    if (r.ok) {
      record("image", text, r, img.productId);
      return done(null);
    }
    // The photo was refused: the text still goes, alone.
    deps.log("bot: photo with caption not sent", { conversationId: conv.id, error: r.errorMessage });
  } else {
    for (const img of parts.images) {
      const r = await retrying(() => deps.provider.sendImage(to, img.url, img.caption || undefined, { externalId: runId }));
      if (r.ok) record("image", img.caption, r, img.productId);
      else deps.log("bot: photo not sent", { conversationId: conv.id, error: r.errorMessage });
    }
  }
  if (text && parts.buttons && deps.provider.sendInteractive && text.length <= MAX_CAPTION_CHARS) {
    const interactive = { ...parts.buttons, body: text };
    const r = await deps.provider.sendInteractive(to, interactive, { externalId: runId });
    if (r.ok) {
      sent();
      records.push(recordOne("text", text, r));
      return done(null);
    }
    // Rule: an interactive message WhatsApp refuses goes again as the same plain text.
    deps.log("bot: buttons refused, sending plain text", { conversationId: conv.id, error: r.errorMessage });
    if (parts.fallbackText) text = clip(parts.fallbackText, MAX_REPLY_CHARS);
  }
  if (text) {
    const r = await retrying(() => deps.provider.sendText(to, text, { externalId: runId }));
    if (!r.ok) return done(`${r.errorCode ?? "send"}: ${r.errorMessage}`);
    record("text", text, r);
  }
  return done(null);
}

/** "typing…" right away, refreshed until stop() (WhatsApp drops it after 25 s or on our reply). */
function startTyping(deps: BotDeps, wamid: string | null | undefined, conversationId: string, alreadySent = false): () => void {
  const typing = deps.provider.typing;
  if (!wamid || !typing) return () => {};
  let stopped = false;
  const fire = () =>
    typing(wamid).then((ok) => {
      if (!ok) deps.log("bot: typing indicator refused", { conversationId });
    });
  if (!alreadySent) void fire();
  const timer = setInterval(() => {
    if (!stopped) void fire();
  }, TYPING_REFRESH_MS);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** Runs that called the model (voice notes, skips and dry runs do not): the "model down" streak. */
export const MODEL_RUN_OUTCOMES: BotRunRecord["outcome"][] = ["replied", "handoff", "no_reply", "fallback", "discarded", "failed"];

/**
 * After a fallback: one push to the owner when the last two model runs both
 * failed with "credit balance" or 401 and the run before them did not (one
 * push per outage, not one per message). Never throws.
 */
export async function alertIfModelDown(deps: Pick<BotDeps, "store" | "app" | "log">, error: string | null): Promise<boolean> {
  if (!error || !MODEL_DOWN_ERROR.test(error) || !deps.store.recentModelRuns || !deps.app.alert) return false;
  try {
    const runs = await deps.store.recentModelRuns(3, MODEL_RUN_OUTCOMES);
    const down = (r: { error: string | null } | undefined) => !!r?.error && MODEL_DOWN_ERROR.test(r.error);
    if (!(down(runs[0]) && down(runs[1]) && !down(runs[2]))) return false;
    const credit = /credit balance/i.test(error);
    await deps.app.alert({
      title: credit ? "رصيد Claude نفد" : "مفتاح Claude مرفوض (401)",
      body: credit
        ? "فشل البوت مرتين متتاليتين: رصيد Anthropic غير كافٍ. اشحن الرصيد ثم اضغط «إعادة رد البوت على المحادثات المتعثرة»."
        : "فشل البوت مرتين متتاليتين: مفتاح ANTHROPIC_API_KEY مرفوض. حدّث المفتاح ثم اضغط «إعادة رد البوت على المحادثات المتعثرة».",
      kind: "bot_model_down",
    });
    deps.log("bot: model down alert sent", { error: error.slice(0, 200) });
    return true;
  } catch (e) {
    deps.log("bot: model down alert failed", { error: errorText(e) });
    return false;
  }
}

/** Milliseconds since the run started, per stage (stored in bot_runs.timings and logged). */
export type Timings = Record<string, number>;

/** A live run for one inbound customer message (called by the webhook through wa-bot). */
export async function runBot(input: RunInput, deps: BotDeps, prefetched?: BotLatest | null): Promise<RunResult> {
  const started = deps.now();
  const convId = input.conversationId;
  const timings: Timings = {};
  const mark = (stage: string) => {
    timings[stage] = deps.now() - started;
  };
  const skip = (reason: string): RunResult => {
    deps.log("bot: skipped", { conversationId: convId, reason, timings });
    return { outcome: "skipped", reason };
  };

  // The handler may have read it already (to tell the webhook the gate).
  const first = prefetched !== undefined ? prefetched : await deps.store.latest(convId);
  mark("gate_ms");
  if (!first?.settings) return skip("no_conversation");
  // The owner's report number: no bot run, no needs_attention; the message stays in the inbox.
  const owner = deps.automation?.owner;
  if (owner && (await owner.is(first.conversation.wa_id).catch(() => false))) {
    if (input.messageId && !input.retryFallback) {
      const outcome = await owner.handle({ conversationId: convId, messageId: input.messageId }).catch((e) => `failed: ${errorText(e)}`);
      deps.log("bot: owner message", { conversationId: convId, outcome });
    }
    return skip("owner");
  }
  const g1 = gate(first.settings, first.conversation, started);
  if (!g1.ok) return skip(g1.reason);
  if (input.sentAt && started - Date.parse(input.sentAt) > MAX_MESSAGE_AGE_MS) return skip("too_old");
  if (!input.retryFallback && !input.resendFailed && input.sentAt && !later(input.sentAt, first.conversation.bot_last_input_at) && first.conversation.bot_last_input_at) {
    return skip("already_handled");
  }

  // A 131060 placeholder: wait for its real version (no "typing…", no lock held while waiting).
  if (input.unavailable) {
    deps.log("bot: unavailable message, waiting for its real version", { conversationId: convId, messageId: input.messageId });
    await deps.sleep(UNAVAILABLE_WAIT_MS);
    mark("unavailable_wait_ms");
  }

  // The bot will answer: "typing…" now, before the debounce, until the reply is sent.
  const stopTyping = input.unavailable ? () => {} : startTyping(deps, first.last_customer_wamid, convId, input.typingSent === true);
  try {
    // Debounce: customers often send several short messages in a row (a newer one takes the turn).
    const debounceMs = input.unavailable || input.retryFallback || input.resendFailed ? 0 : Math.max(0, first.settings.debounce_seconds) * 1000;
    if (debounceMs) await deps.sleep(debounceMs);
    mark("debounce_ms");

    const token = deps.newId();
    let locked = await deps.store.tryLock(convId, token, LOCK_LEASE_SECONDS);
    const lockDeadline = deps.now() + LOCK_WAIT_MS;
    while (!locked && deps.now() < lockDeadline) {
      await deps.sleep(LOCK_POLL_MS);
      locked = await deps.store.tryLock(convId, token, LOCK_LEASE_SECONDS);
    }
    mark("lock_ms");
    if (!locked) return skip("lock_timeout");

    try {
      return await lockedRun(input, started, deps, first.settings.max_history_messages, timings, stopTyping, first.last_customer_wamid ?? null);
    } finally {
      await deps.store.unlock(convId, token).catch((e) => deps.log("bot: unlock failed", { conversationId: convId, error: errorText(e) }));
    }
  } finally {
    stopTyping();
  }
}

async function lockedRun(
  input: RunInput,
  started: number,
  deps: BotDeps,
  historySize: number,
  timings: Timings,
  stopTyping: () => void,
  customerWamid: string | null = null,
): Promise<RunResult> {
  const convId = input.conversationId;
  const runId = deps.newId();
  const mark = (stage: string) => {
    timings[stage] = deps.now() - started;
  };
  const skip = (reason: string): RunResult => {
    deps.log("bot: skipped", { conversationId: convId, reason, timings });
    return { outcome: "skipped", reason };
  };

  const loaded: BotContext | null = await deps.store.context(convId, historySize);
  mark("context_ms");
  if (!loaded) return skip("no_conversation");
  // A retry: the fallback texts the bot sent are not an answer, nor part of the history the model sees.
  let fallbackIds = new Set<string>();
  if (input.retryFallback) {
    if (!deps.store.fallbackMessageIds) return skip("retry_unsupported");
    fallbackIds = new Set(await deps.store.fallbackMessageIds(convId, new Date(deps.now() - RETRY_WINDOW_MS).toISOString()));
  }
  // A deleted message ("revoke") is not something to answer, nor part of the chat.
  const ctx: BotContext = { ...loaded, messages: withoutStalePending(loaded.messages.filter((m) => m.type !== "revoke" && !fallbackIds.has(m.id))) };
  const { settings, conversation: conv } = ctx;
  const g = gate(settings, conv, deps.now());
  if (!g.ok) return skip(g.reason);

  const pending = unanswered(ctx.messages, fallbackIds);
  let resendOrder: { id: string; waiting: boolean } | null = null;
  if (input.resendFailed && deps.automation && deps.store.unconfirmedOrder) {
    const s = await deps.automation.settings().catch(() => AUTOMATION_OFF);
    if (s.confirm_buttons_enabled && mayAutoSend(s, conv.wa_id)) resendOrder = await deps.store.unconfirmedOrder(convId, input.resendFailed.since);
  }
  if (pending.length === 0 && !resendOrder) {
    // Answered in part (a photo went, its text did not): the chat stays flagged for the team, no more tries.
    if (input.resendFailed) {
      await deps.store.recordRun(
        runRecord({ id: runId, conversation_id: convId, model: settings.model, effort: settings.effort, outcome: "no_reply", skip_reason: "already_answered" }),
        [],
      );
    }
    return skip("nothing_to_answer");
  }
  // An order whose video went but not its summary has no unanswered message: the last customer message stands in.
  const newest = pending[pending.length - 1] ?? ctx.messages.filter((m) => m.direction === "in").pop();
  if (!newest) return skip("nothing_to_answer");
  // A newer customer message arrived during the debounce: its own run answers everything.
  if (input.sentAt && later(newest.sent_at, input.sentAt)) return skip("superseded");
  if (!input.retryFallback && !input.resendFailed && conv.bot_last_input_at && !later(newest.sent_at, conv.bot_last_input_at)) return skip("already_handled");

  const background: Promise<unknown>[] = [];
  if (g.reactivate) background.push(deps.store.updateConversation(convId, { mode: "bot", human_until: null }));
  const language = detectLanguage(pending.map(ownWords), conv.language);
  const base = { id: runId, conversation_id: convId, trigger_message_id: input.messageId, model: settings.model, effort: settings.effort };
  const finish = async (record: BotRunRecord, messageIds: string[], patch: Parameters<BotStore["updateConversation"]>[1]) => {
    mark("total_ms");
    deps.log("bot: run timings", { conversationId: convId, runId, outcome: record.outcome, timings });
    await Promise.all([
      deps.store.updateConversation(convId, { ...patch, bot_last_input_at: newest.sent_at, language }),
      deps.store
        .recordRun({ ...record, latency_ms: deps.now() - started, timings }, messageIds)
        .catch((e) => deps.log("bot: could not record the run", { conversationId: convId, error: errorText(e) })),
      ...background.map((p) => p.catch((e) => deps.log("bot: background step failed", { conversationId: convId, error: errorText(e) }))),
    ]);
  };
  const send = async (parts: Parameters<typeof deliver>[1]) => {
    const r = await deliver(conv, parts, runId, deps, () => {
      if (timings.first_send_ms === undefined) mark("first_send_ms");
    });
    mark("sent_ms");
    stopTyping();
    return r;
  };

  // The 131060 placeholder after its wait: upgraded → its own run answers; still unsupported → greeting.
  if (input.unavailable) {
    const target = input.messageId ? ctx.messages.find((m) => m.id === input.messageId) : newest;
    if (!target || target.type !== "unsupported") return skip("unavailable_upgraded");
    if (target.id !== newest.id) return skip("superseded");
    const reply = unavailableReply(ctx, language);
    const sent = await send({ images: [], text: reply });
    const outcome = sent.error ? "failed" : "replied";
    // The team can read the message in the WhatsApp app (the plain greeting is flagged by a trigger, 112).
    const flag =
      reply === UNAVAILABLE_GREETING
        ? {}
        : { needs_attention: true, attention_reason: "تعذر على البوت قراءة رسائل الزبون (واتساب لم يرسلها): اقرأها في تطبيق واتساب ورد عليه" };
    await finish(runRecord({ ...base, outcome, error: sent.error }), sent.messageIds, flag);
    return { outcome, runId, reply };
  }

  // On a retry the fallback texts do not count: a chat whose only message from us was a fallback is a first contact.
  const sentCount =
    ctx.sent_count !== undefined ? Math.max(0, ctx.sent_count - fallbackIds.size) : ctx.messages.filter((m) => m.direction === "out").length;
  const firstContact = sentCount === 0;
  const voice = newest.type === "audio";
  const voiceFlag = voice ? { needs_attention: true, attention_reason: "رسالة صوتية من العميل" } : {};
  // Section 9: a voice note needs a person to listen to it (push kind «voice», on/off in the automation page).
  if (voice && !input.resendFailed) {
    background.push(
      deps.app.notifyHandoff({ conversationId: convId, customerName: conv.customer_name ?? null, reason: "رسالة صوتية تحتاج من يسمعها", kind: "voice" }),
    );
  }

  // The refused reply was the confirmation of an order already recorded: only its summary goes again.
  if (resendOrder && deps.automation) {
    if (!resendOrder.waiting) {
      // The team already took the order further (call, cancel…): nothing more to say.
      await finish(runRecord({ ...base, outcome: "no_reply", skip_reason: "order_moved_on" }), [], {});
      return { outcome: "no_reply", reason: "order_moved_on", runId };
    }
    const c = await deps.automation
      .confirmOrder(resendOrder.id)
      .catch((e) => ({ ok: false, messageId: null, reason: errorText(e), error: errorText(e) }));
    stopTyping();
    const error = c.ok ? null : (c.error ?? c.reason ?? "send_failed");
    await finish(
      runRecord({ ...base, outcome: c.ok ? "replied" : "failed", error }),
      c.messageId ? [c.messageId] : [],
      c.ok ? { needs_attention: false, attention_reason: null } : { needs_attention: true, attention_reason: SEND_FAILED_REASON },
    );
    return { outcome: c.ok ? "replied" : "failed", runId, ...(error ? { reason: error } : {}) };
  }

  // Voice notes: the bot cannot listen. Once the chat has started, ask for text
  // (fixed message, no model call). As the very first message, the model still
  // answers so the customer gets the photo and the price (the rules add a line
  // asking them to write). Flagged for the team either way.
  if (voice && !firstContact) {
    const text = settingText(settings, "voice_note", language);
    const sent = await send({ images: [], text });
    await finish(
      runRecord({ ...base, outcome: sent.error ? "failed" : "voice_note", error: sent.error }),
      sent.messageIds,
      voiceFlag,
    );
    return { outcome: sent.error ? "failed" : "voice_note", runId, reply: text };
  }

  // 153b: the customer wrote again after postponing an order that was not confirmed: the same
  // order resumes the normal confirmation flow (pending, no reminder until the summary goes again).
  const postponeRpc = deps.store.postponeRpc?.bind(deps.store) ?? null;
  const postponeNotes: string[] = [];
  if (postponeRpc && !input.resendFailed && newest?.sent_at && (ctx.orders ?? []).some((o) => o.status === "customer_postponed" || o.status === "no_answer")) {
    const r = await postponeRpc("order_postpone_customer_wrote", { p_conversation: convId, p_message_at: newest.sent_at }).catch((e) => {
      deps.log("bot: postponed order not resumed", { conversationId: convId, error: errorText(e) });
      return null;
    });
    if (r?.resumed === true && typeof r.order_id === "string") {
      for (const o of ctx.orders ?? []) if (o.id === r.order_id) o.status = "pending";
      postponeNotes.push(
        r.from === "no_answer"
          ? `We called the customer about their order ${String(r.order_id).slice(0, 8).toUpperCase()} and they did not answer. They wrote again, so it is open again (pending, not confirmed). Answer what they wrote, briefly, then ask «هل نؤكد طلبك؟» (French: «Confirmons-nous votre commande ?»). If they give a day or time for the delivery: call postpone_order with it. If they no longer want it: call close_postponed_order. Never create a new order for it and never insist.`
          : `The customer had postponed their order ${String(r.order_id).slice(0, 8).toUpperCase()} (reason: ${String(r.reason ?? "other")})${r.later_asked === true ? "; we asked them which day suits them" : ""}. They wrote again, so it is open again (pending, not confirmed). Answer what they wrote, briefly. If they want it delivered now (or name today/tomorrow): call send_order_summary. If they give another day or postpone again: call postpone_order with that day. If they no longer want it: call close_postponed_order. Never create a new order for it and never insist.`,
      );
    }
  }

  // Automation switches (all off when unreadable); new behaviour only where test mode allows this number.
  const auto = deps.automation ? await deps.automation.settings().catch(() => AUTOMATION_OFF) : AUTOMATION_OFF;
  const autoHere = mayAutoSend(auto, conv.wa_id);
  const negotiation = auto.bot_negotiation_enabled && autoHere ? (deps.automation?.negotiation ?? null) : null;
  const cancelHooks = auto.customer_cancel_enabled && autoHere ? (deps.automation?.cancel ?? null) : null;
  const videoHooks = auto.usage_video_enabled && autoHere ? (deps.automation?.video ?? null) : null;
  // The rule sentences replaced while a switch is on (103), only where the automation may act.
  const rules = autoHere ? applyRulePatches(ctx.rules, switchRulePatches(auto)) : ctx.rules;
  let cancelAsked = false;

  // 160: a typed «نعم / أكد / تمام / ok / oui…» right after our summary, a reminder or «هل نؤكد؟»
  // confirms through the «تأكيد الطلب» button's own path (no model call). With a question, an
  // objection, a delay or a negation the model answers and asks «هل نؤكد طلبك؟» again.
  if (
    postponeRpc &&
    autoHere &&
    auto.confirm_buttons_enabled &&
    deps.automation?.typedConfirm &&
    !input.resendFailed &&
    !voice &&
    pending.length > 0 &&
    pending.every((m) => m.direction === "in" && m.type === "text")
  ) {
    const verdict = typedConfirm(pending.map((m) => m.text ?? "").join(" "));
    if (verdict) {
      const target = await postponeRpc("order_typed_confirm_target", { p_conversation: convId }).catch((e) => {
        deps.log("bot: typed confirm target unreadable", { conversationId: convId, error: errorText(e) });
        return null;
      });
      if (target?.asks === true && typeof target.order_id === "string") {
        if (verdict === "yes") {
          const outcome = await deps.automation
            .typedConfirm({ conversationId: convId, waId: conv.wa_id, orderId: target.order_id, messageId: newest.id })
            .catch((e) => `failed: ${errorText(e)}`);
          deps.log("bot: typed confirmation", { conversationId: convId, orderId: target.order_id, outcome });
          if (outcome === "confirmed" || outcome === "already_confirmed") {
            stopTyping();
            await finish(runRecord({ ...base, outcome: "replied", skip_reason: "typed_confirm" }), [], {});
            return { outcome: "replied", reason: "typed_confirm", runId };
          }
        } else {
          postponeNotes.push(
            "The customer's message reads like agreement to their pending order but also has a question, an objection, a delay or a negation: do not treat it as a confirmation. Answer it briefly, then end with «هل نؤكد طلبك؟» (French: «Confirmons-nous votre commande ?»).",
          );
        }
      }
    }
  }

  // 150: a location (or a Google Maps link) records the order in code, without the model.
  const locStore = locationStore(deps.store);
  const locHooks = auto.confirm_buttons_enabled && autoHere && deps.automation ? deps.automation : null;
  /** A kept location the model's create_order gets (the product was asked, or the phone is not local). */
  let keptForModel: PendingLocation | null = null;
  if (locStore && locHooks && !input.resendFailed) {
    const nowIso = () => new Date(deps.now()).toISOString();
    const done = async (
      outcome: "replied" | "failed" | "no_reply",
      sent: { messageIds: string[]; error: string | null },
      reason: string,
      patch: Parameters<BotStore["updateConversation"]>[1] = {},
    ): Promise<RunResult> => {
      stopTyping();
      const failed = outcome === "failed";
      await finish(
        runRecord({ ...base, outcome, error: sent.error, ...(outcome === "no_reply" ? { skip_reason: reason } : {}) }),
        sent.messageIds,
        failed ? { ...patch, needs_attention: true, attention_reason: SEND_FAILED_REASON } : patch,
      );
      deps.log("bot: location turn", { conversationId: convId, outcome, reason });
      return { outcome, runId, reason };
    };
    const summaryResult = (c: { ok: boolean; messageId: string | null; reason?: string; error?: string }) => ({
      messageIds: c.messageId ? [c.messageId] : [],
      error: c.ok ? null : (c.error ?? c.reason ?? "send_failed"),
    });
    const locationRun = async (): Promise<RunResult | null> => {
      const found = newestLocation(pending);
      const kept = usablePending(await locStore.pendingLocation(convId).catch(() => null), deps.now());
      let loc: SharedLocation;
      let messageId: string;
      let fromKept = false;
      if (found) {
        messageId = found.message.id;
        // The same WhatsApp message is handled once (a webhook delivered twice, a retried run).
        if (!(await locStore.claimLocation(messageId, convId, "received"))) {
          return done("no_reply", { messageIds: [], error: null }, "location_already_handled");
        }
        loc = await resolveLocation(found.location);
        if (isFar(loc)) {
          // More than 40 km from Nouakchott: nothing recorded; «inside Nouakchott or the interior?».
          await locStore.setPendingLocation(convId, { ...loc, message_id: messageId, far: true, at: nowIso() });
          const sent = await send({ images: [], text: LOCATION_TEXTS[language].askWhere, buttons: whereButtons(language) });
          return done(sent.error ? "failed" : "replied", sent, "location_far");
        }
      } else if (kept) {
        if (kept.far && !pending.some((m) => m.direction === "in" && saysNouakchott(m.text))) return null;
        loc = kept;
        messageId = kept.message_id;
        fromKept = true;
      } else {
        return null;
      }

      // The product: the customer's answer to «which product?» first, then the chat's context.
      const lastShown = await locStore.lastShownProduct(convId).catch(() => null);
      const productId =
        (fromKept && !kept?.far ? productInCustomerMessages(pending, ctx.rules, ctx.products, 5) : null) ?? locationProductId(ctx, lastShown);
      const keep = () => locStore.setPendingLocation(convId, { ...loc, message_id: messageId, far: false, at: (fromKept && kept?.at) || nowIso() });
      // The language of the chat before the summary goes (sendOrderConfirmation reads it from the database).
      if (language !== conv.language) await deps.store.updateConversation(convId, { language }).catch(() => undefined);

      const open = openOrderFor(ctx.orders ?? [], productId, deps.now());
      const updateOpen = async (orderId: string, status: string): Promise<RunResult> => {
        await locStore.setOrderLocation(orderId, loc);
        await locStore.setPendingLocation(convId, null).catch(() => undefined);
        if (status === "pending") {
          const resend = locHooks.locationResend ?? ((id: string) => locHooks.confirmOrder(id));
          const c = await resend(orderId, messageId.slice(0, 8)).catch((e) => ({ ok: false, messageId: null, reason: errorText(e), error: errorText(e) }));
          return done(c.ok ? "replied" : "failed", summaryResult(c), "location_updated_pending");
        }
        const agent = locHooks.locationToAgent ? await locHooks.locationToAgent(orderId).catch((e) => `failed: ${errorText(e)}`) : "off";
        deps.log("bot: location sent to the agent", { conversationId: convId, orderId, agent });
        const sent = await send({ images: [], text: LOCATION_TEXTS[language].updated });
        return done(sent.error ? "failed" : "replied", sent, "location_updated_confirmed");
      };
      if (open) return updateOpen(open.id, open.status);

      if (!productId) {
        // Product unknown: keep the location, ask the product only.
        if (fromKept) return null; // asked already: the model answers (it knows the location is kept)
        await keep();
        const sent = await send({ images: [], text: LOCATION_TEXTS[language].askProduct });
        return done(sent.error ? "failed" : "replied", sent, "location_ask_product");
      }

      const created = await createLocationOrder({ ctx, productId, quantity: conversationQuantity(ctx.messages), location: loc, app: deps.app }).catch(
        (e) => ({ ok: false as const, error: errorText(e) }),
      );
      if (!created.ok) {
        if (created.error === "open_order" && "orderId" in created && created.orderId) return updateOpen(created.orderId, "pending");
        // Not a Mauritanian number, or the app refused: the model takes it from here, the location kept for its order.
        deps.log("bot: location order not created, the model answers", { conversationId: convId, error: created.error });
        await keep().catch(() => undefined);
        return null;
      }
      await locStore.setOrderLocation(created.orderId, loc);
      await locStore.setPendingLocation(convId, null).catch(() => undefined);
      const c = created.duplicate && locHooks.locationResend
        ? await locHooks.locationResend(created.orderId, messageId.slice(0, 8)).catch((e) => ({ ok: false, messageId: null, reason: errorText(e), error: errorText(e) }))
        : await locHooks.confirmOrder(created.orderId).catch((e) => ({ ok: false, messageId: null, reason: errorText(e), error: errorText(e) }));
      return done(c.ok ? "replied" : "failed", summaryResult(c), created.duplicate ? "location_order_again" : "location_order", {
        product_id: productId,
        ...(conv.area?.trim() ? {} : { area: NOUAKCHOTT_AREA }),
      });
    };
    const handled = await locationRun().catch((e) => {
      deps.log("bot: location turn failed, the model answers", { conversationId: convId, error: errorText(e) });
      return null;
    });
    if (handled) return handled;
    const kept = usablePending(await locStore.pendingLocation(convId).catch(() => null), deps.now());
    keptForModel = kept && !kept.far ? kept : null;
  }

  const imageUrls = new Map<string, string>();
  if (deps.store.mediaUrl) {
    const mediaUrl = deps.store.mediaUrl.bind(deps.store);
    await Promise.all(
      imagesToShow(ctx.messages).map(async (m) => {
        const url = await mediaUrl(m.media_path as string).catch(() => null);
        if (url) imageUrls.set(m.id, url);
      }),
    );
  }
  const history = withHistoryBreakpoint(buildHistory(ctx.messages, imageUrls));
  const extras = factsExtras(ctx, sentCount, conversationProduct(conv, ctx.rules, ctx.products));
  extras.automationNotes = automationNotes(auto, autoHere, negotiation !== null, cancelHooks !== null, videoHooks !== null);
  // 153b: postponing an order not confirmed yet (one reminder by the shop, never a call).
  const postponeTarget = () =>
    [...(ctx.orders ?? [])]
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      .find((o) => o.status === "pending" || o.status === "customer_postponed" || o.status === "no_answer") ?? null;
  const postponeHere = postponeRpc !== null && autoHere;
  // 160: update_order, where the automation may act (the summary and the agent's notice go from it).
  const editHere = postponeHere && auto.confirm_buttons_enabled;
  if (postponeHere) {
    extras.automationNotes.push(
      "A customer whose order is NOT confirmed yet and who says they will call or write later, the money is not ready, they are travelling or they want to ask someone first: call postpone_order (with the day/time if they said one), then reply with one short friendly line (no pressure, no promise of a call).",
      "A customer with NO order yet who is not decided: if they name a later time (tomorrow, end of the month, after payday…), call create_order, then postpone_order with that time (one reminder goes then). If they are only undecided or want to see the shop first: do not create an order; record their area if they gave it (record_area) and answer.",
      ...postponeNotes,
    );
  }
  let summaryFor: string | null = null;
  if (keptForModel) {
    extras.automationNotes.push(
      `The customer already sent their delivery location (Nouakchott${keptForModel.name ? `, ${keptForModel.name}` : ""}); the shop keeps it for the order. Never ask for their area, district, city or location again, nor «Nouakchott or the interior?». Once the product is known, call create_order with area «${NOUAKCHOTT_AREA}» (the location is added to the order and the summary by the shop).`,
    );
  }
  const messages: Anthropic.MessageParam[] = [...history, { role: "system", content: buildFacts(conv, language, deps.now(), extras) }];
  // Section 6 (2026-12-04): send_transport_list attaches the wilaya's companies as a list to the reply.
  let transportList: InteractiveSpec | null = null;
  /** send_payment_number: the number (copy button) goes right after the reply. */
  let paymentAsked = false;
  const transportCompanies = deps.store.transportCompanies?.bind(deps.store) ?? null;
  const tools: ToolRunner = new ToolRunner({
    dryRun: false,
    conversation: conv,
    products: ctx.products,
    orders: ctx.orders ?? [],
    upsell: ctx.upsell ?? null,
    now: deps.now,
    store: deps.store,
    app: deps.app,
    log: deps.log,
    handoffRefusal: () => {
      const names = productMessageNames(ctx.rules, ctx.products);
      if (!pending.every((m) => m.type === "text" && isProductNameOnly(m.text, ctx.products, names))) return null;
      return `the customer only sent a product's name (the ready-made message of an ad). This is a new customer interest, not an order of two products. Send the shop's reply for the latest product they named («${newest.text}»), with its photo and price.`;
    },
    noReplyRefusal: () => noReplyRefusal(pending, firstContact, (ctx.orders ?? []).some((o) => o.status !== "cancelled")),
    addOnAccepted: deps.automation?.addOnAccepted,
    // add_to_order: one request key per customer message and product (a retried run adds nothing twice).
    requestKeyBase: newest.id,
    // 153b: a closed («مغلق: لم يكتمل») or postponed order of this chat comes back instead of a duplicate.
    reopenOrder: postponeRpc
      ? async (productIds: string[]) => {
          const r = await postponeRpc("order_postpone_reopen_for_bot", { p_conversation: convId, p_products: productIds });
          return r?.ok === true && typeof r.order_id === "string" ? r.order_id : null;
        }
      : undefined,
    extraTool: negotiation ? { name: negotiation.tool.name, run: (input) => negotiation.run(convId, conv.area ?? null, input) } : null,
    extraTools: [
      {
        name: PAYMENT_TOOL.name,
        run: async () => {
          paymentAsked = true;
          return {
            ok: true,
            result: "Our payment number (with a copy button) is sent right after your reply. Write your reply without the number and without the list of payment apps.",
          };
        },
      },
      // 160: «تعديل الطلب»: the place / the quantity / the delivery time of a confirmed order, applied by the bot.
      ...(editHere && deps.app.editOrder
        ? [
            {
              name: UPDATE_ORDER_TOOL.name,
              run: async (input: Record<string, unknown>) => {
                const open = [...(ctx.orders ?? [])]
                  .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
                  .find((o) => ["pending", "no_answer", "customer_postponed", "confirmed"].includes(o.status));
                const orderId = tools.effects.orderId && tools.effects.orderId !== "TEST" ? tools.effects.orderId : open?.id;
                if (!orderId) return { ok: false, result: "No open order in this chat. If they want to order, follow the shop rules (create_order)." };
                const status = (ctx.orders ?? []).find((o) => o.id === orderId)?.status ?? "pending";
                const quantity = Number.isInteger(input.quantity) ? Number(input.quantity) : null;
                const area = typeof input.area === "string" ? input.area : null;
                const address = typeof input.address === "string" ? input.address : null;
                const deliverAt = typeof input.deliver_at === "string" ? input.deliver_at.trim() : "";
                const said: string[] = [];
                if (quantity !== null || area || address) {
                  const r = await deps.app.editOrder!({ orderId, conversationId: convId, quantity, area, address }).catch((e) => ({ ok: false as const, error: errorText(e) }));
                  if (!r.ok) {
                    deps.log("bot: update_order refused", { orderId, error: r.error });
                    if (r.error === "order_not_open") return { ok: false, result: "This order is delivered or closed: it cannot be changed. Answer the customer kindly." };
                    if (r.error === "bad_quantity") return { ok: false, result: `The quantity must be between 1 and ${20}.` };
                    return { ok: false, result: "The change could not be saved. Tell the customer the team will update it, and call notify_team." };
                  }
                  tools.effects.sideEffects = true;
                  if (r.changed.length) {
                    const held = !!r.deliveryAgentId && ["accepted", "no_answer", "postponed"].includes(r.deliveryState ?? "");
                    if (r.status === "confirmed") {
                      if (held) await deps.automation?.orderEdited?.(orderId).catch(() => undefined);
                      await deps.automation?.orderUpdated?.(orderId).catch(() => undefined);
                    } else if (r.changed.includes("place") && !r.changed.includes("quantity")) {
                      await deps.automation?.locationResend?.(orderId, `edit-${newest.id}`).catch(() => undefined);
                    } else {
                      await deps.automation?.orderUpdated?.(orderId).catch(() => undefined);
                    }
                    said.push(
                      `Saved: ${r.changed.includes("quantity") ? `${r.quantity} pieces, new total ${r.total} ${r.currency}` : ""}${r.changed.length === 2 ? "; " : ""}${r.changed.includes("place") ? "the new place" : ""}. The shop sends the updated summary right after your reply${r.status === "confirmed" ? " (the order stays confirmed, no new confirmation is needed)" : " (with the «تأكيد الطلب» button)"}.`,
                    );
                  } else said.push("Nothing changed (same place and quantity).");
                }
                if (deliverAt) {
                  if (status !== "confirmed") return { ok: false, result: "This order is not confirmed yet: use postpone_order for the delivery time." };
                  const m = deliverAt.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}):(\d{2}))?/);
                  if (!m) return { ok: false, result: "Give deliver_at as YYYY-MM-DD HH:MM (Nouakchott time)." };
                  const at = `${m[1]}T${String(m[2] ?? "10").padStart(2, "0")}:${m[3] ?? "00"}:00Z`;
                  const r = await postponeRpc?.("order_staff_postpone", { p_order: orderId, p_until: at, p_user: null }).catch((e): Record<string, unknown> => ({ ok: false, error: errorText(e) }));
                  if (r?.ok !== true) {
                    if (r?.error === "past" || r?.error === "too_far") return { ok: false, result: "That time is in the past or more than 60 days away: ask the customer for another day." };
                    return { ok: false, result: "The new time could not be saved. Tell the customer the team will arrange it, and call notify_team." };
                  }
                  tools.effects.sideEffects = true;
                  if (typeof r.delivery_agent_id === "string") {
                    await deps.automation
                      ?.agentNotice?.(orderId, r.delivery_agent_id, `🕒 الزبون يريد التوصيل في ${m[1]} ${String(m[2] ?? "10").padStart(2, "0")}:${m[3] ?? "00"} (بتوقيت نواكشوط). يصلك تذكير في الموعد.`)
                      .catch(() => undefined);
                  }
                  said.push("The new delivery time is saved (the order stays confirmed; the delivery agent is told and reminded then).");
                }
                if (!said.length) return { ok: false, result: "Give what changes: area/address, quantity or (confirmed order) deliver_at." };
                return { ok: true, result: `${said.join(" ")} Reply with one short line.` };
              },
            },
          ]
        : []),
      ...(transportCompanies
        ? [
            {
              name: TRANSPORT_TOOL.name,
              run: async (input: Record<string, unknown>) => {
                const asked = typeof input.wilaya === "string" ? input.wilaya.trim() : "";
                if (!asked) return { ok: false, result: "Give the customer's wilaya." };
                const all = await transportCompanies();
                const wilaya = matchWilaya(asked, [...new Set(all.map((c) => c.wilaya))]);
                const list = wilaya ? all.filter((c) => c.wilaya === wilaya) : [];
                if (!wilaya || !list.length) {
                  return { ok: false, result: `No transport company list for «${asked}». Ask the customer which transport company they use (no list).` };
                }
                transportList = transportListSpec(list, language === "fr" ? "fr" : "ar");
                return {
                  ok: true,
                  result: `The list of ${list.length} companies for ${wilaya} (plus «other») is attached to your reply. Write one short line asking them to pick their transport company; do not list the names yourself.`,
                };
              },
            },
          ]
        : []),
      ...(videoHooks
        ? [
            {
              name: VIDEO_TOOL.name,
              run: async (input: Record<string, unknown>) => {
                const productId = typeof input.product_id === "string" ? input.product_id.trim() : "";
                if (!ctx.products.some((p) => p.id === productId)) return { ok: false, result: "No product with this id in the catalog." };
                return videoHooks
                  .send({ conversationId: convId, productId, to: { phone: conv.wa_id, userId: conv.wa_user_id }, language: conv.language ?? null })
                  .catch(() => ({ ok: false, result: "The video could not be sent. Send the photo instead (send_product_image)." }));
              },
            },
          ]
        : []),
      ...(postponeHere && postponeRpc
        ? [
            {
              name: POSTPONE_TOOL.name,
              run: async (input: Record<string, unknown>) => {
                const target = tools.effects.orderId && tools.effects.orderId !== "TEST" ? { id: tools.effects.orderId, status: "pending" } : postponeTarget();
                if (!target) return { ok: false, result: "No open order that is not confirmed yet in this chat: nothing to postpone. Just answer the customer." };
                const reason = typeof input.reason === "string" ? input.reason : "other";
                const when = typeof input.when === "string" ? input.when : "unset";
                let at: string | null = null;
                if (when === "exact") {
                  const m = typeof input.at === "string" ? input.at.trim().match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}):(\d{2}))?/) : null;
                  if (!m) return { ok: false, result: "with when=exact give at as YYYY-MM-DD HH:MM (Nouakchott time), or use another when." };
                  // Nouakchott is UTC+0 all year.
                  at = `${m[1]}T${String(m[2] ?? "10").padStart(2, "0")}:${m[3] ?? "00"}:00Z`;
                }
                const r = await postponeRpc("order_customer_postpone", {
                  p_order: target.id,
                  p_reason: reason,
                  p_due_kind: when,
                  p_due_at: at,
                  p_note: typeof input.note === "string" ? input.note.slice(0, 300) : null,
                  p_source: "bot",
                  p_user: null,
                }).catch((e): Record<string, unknown> => ({ ok: false, error: errorText(e) }));
                if (r?.ok !== true) {
                  const err = String(r?.error ?? "failed");
                  if (err === "past" || err === "too_far") return { ok: false, result: "That time is in the past or more than 60 days away: ask nothing, use when=unset." };
                  if (err === "not_open") return { ok: false, result: "This order is already confirmed (the delivery agent arranges the time with the customer) or closed: do not postpone it. Just answer." };
                  return { ok: false, result: "The postponement could not be recorded. Answer the customer kindly; the team will follow up." };
                }
                for (const o of ctx.orders ?? []) if (o.id === target.id) o.status = "customer_postponed";
                tools.effects.sideEffects = true;
                return {
                  ok: true,
                  result: `Postponed. The shop will send them one short reminder around ${String(r.remind_at ?? "").slice(0, 16).replace("T", " ")} (Nouakchott time); nothing else is sent. Reply with one short friendly line (e.g. no problem, we keep your order and will remind you), no question, no pressure, no promise of a call.`,
                };
              },
            },
            {
              name: CLOSE_POSTPONED_TOOL.name,
              run: async () => {
                const r = await postponeRpc("order_postpone_bot_close", { p_conversation: convId }).catch((e): Record<string, unknown> => ({ ok: false, error: errorText(e) }));
                if (r?.ok !== true) return { ok: false, result: "No postponed order to close in this chat. Just answer the customer." };
                // 160: it ends as «ملغى» with its reason, through the app's normal cancel path.
                const cancel = deps.app.orderAction
                  ? await deps.app
                      .orderAction({ action: "cancel", orderId: String(r.order_id), cancelSource: "customer", cancelReason: "changed_mind", cancelNote: "الزبون لم يعد يريده (للبوت)" })
                      .catch((e) => ({ ok: false as const, error: errorText(e) }))
                  : { ok: false as const, error: "no app" };
                if (!cancel.ok) {
                  deps.log("bot: close postponed order refused", { orderId: r.order_id, error: "error" in cancel ? cancel.error : null });
                  return { ok: false, result: "The order could not be closed now; the team will follow up. Reply with one short polite line." };
                }
                for (const o of ctx.orders ?? []) if (o.id === r.order_id) o.status = "cancelled";
                tools.effects.sideEffects = true;
                return { ok: true, result: "Cancelled as they asked. Reply with one short polite line; they can write to us any time for a new order." };
              },
            },
            {
              name: SUMMARY_TOOL.name,
              run: async () => {
                const o = [...(ctx.orders ?? [])]
                  .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
                  .find((x) => x.status === "pending");
                if (!o) return { ok: false, result: "No pending order in this chat. If they want to order, follow the shop rules (create_order)." };
                summaryFor = o.id;
                return { ok: true, result: "The shop sends the order summary with the confirmation button right after your reply. Keep your reply to one short line." };
              },
            },
          ]
        : []),
      ...(cancelHooks
      ? [
          {
            name: CANCEL_TOOL.name,
            run: async () => {
              const o = await cancelHooks.order(convId).catch(() => null);
              if (!o) return { ok: false, result: "No open order in this chat. Ask which order they mean, or call handoff_to_human." };
              if (o.status === "shipped") return { ok: false, result: "This order was already delivered: call handoff_to_human (return or complaint)." };
              cancelAsked = true;
              return {
                ok: true,
                result: "The shop sends the cancel question with the two buttons right after your reply. Reply with one short neutral sentence only (no question, no confirmation that it is cancelled).",
              };
            },
          },
        ]
      : []),
    ],
  });
  let modelMs = 0;
  const model: ModelClient = {
    create: async (params) => {
      const t0 = deps.now();
      try {
        return await deps.model.create(params);
      } finally {
        modelMs += deps.now() - t0;
      }
    },
  };
  const result = await converseChecked(
    {
      settings,
      system: buildSystem(negotiation ? negotiation.rulesPatch(rules, auto) : rules, ctx.products),
      messages,
      tools: [...TOOLS, PAYMENT_TOOL, ...(negotiation ? [negotiation.tool] : []), ...(cancelHooks ? [CANCEL_TOOL] : []), ...(videoHooks ? [VIDEO_TOOL] : []), ...(transportCompanies ? [TRANSPORT_TOOL] : []), ...(postponeHere ? [POSTPONE_TOOL, CLOSE_POSTPONED_TOOL, SUMMARY_TOOL] : []), ...(editHere && deps.app.editOrder ? [UPDATE_ORDER_TOOL] : [])],
    },
    tools,
    { ...deps, model },
    { language, customerName: conv.customer_name, products: ctx.products },
  );
  mark("reply_ready_ms");
  timings.model_ms = modelMs;
  background.push(...tools.background);
  const fx = tools.effects;
  // 150: the order the model created gets the location the customer sent before (product asked, or phone).
  if (keptForModel && locStore && fx.orderId && fx.orderId !== "TEST") {
    await locStore.setOrderLocation(fx.orderId, keptForModel).catch((e) => deps.log("bot: location not added to the order", { conversationId: convId, error: errorText(e) }));
    await locStore.setPendingLocation(convId, null).catch(() => undefined);
  }
  const toolCalls: ToolCallRecord[] = tools.calls;
  if (firstContact) await addForgottenPhoto(tools, result.reply, ctx.rules, ctx.products);
  // 140: products added to an open order (not the one created in this reply, whose first summary covers them).
  const updatedOrder = !fx.orderId && fx.itemsAdded ? fx.itemsAdded.orderId : null;
  // 153b: a reopened order, or a resumed one the customer wants now: its summary with «تأكيد الطلب».
  const againOrder: string | null = fx.orderId ? null : (fx.reopenedOrderId ?? summaryFor);
  const summaryHooks = auto.confirm_buttons_enabled && autoHere && deps.automation ? deps.automation : null;
  /** The shop's summary of the order this reply created or changed (null: none to send). */
  const shopSummary = (fallbackText?: string) => {
    if (!summaryHooks) return null;
    if (fx.orderId) return summaryHooks.confirmOrder(fx.orderId, fallbackText);
    if (againOrder) return summaryHooks.confirmOrder(againOrder, fallbackText);
    if (updatedOrder && summaryHooks.orderUpdated) return summaryHooks.orderUpdated(updatedOrder, fallbackText);
    return null;
  };
  /** The agent holding a changed order hears it once, whatever happens to the reply. */
  const tellAgent = async () => {
    if (!updatedOrder || !deps.automation?.itemsAdded) return;
    const outcome = await deps.automation.itemsAdded(updatedOrder).catch((e) => `failed: ${errorText(e)}`);
    deps.log("bot: agent told about the added products", { conversationId: convId, orderId: updatedOrder, outcome });
  };
  background.push(tellAgent());

  const tellTeam = async () => {
    for (const reason of fx.notices) {
      await deps.app
        .notifyHandoff({ conversationId: convId, customerName: conv.customer_name ?? null, reason, kind: "notice" })
        .catch((e) => deps.log("bot: team notice push failed", { conversationId: convId, error: errorText(e) }));
    }
  };

  if (fx.handoffReason) {
    const text = settingText(settings, "handoff", language, deps.now());
    const sent = await send({ images: fx.images, text });
    await finish(runRecord({ ...base, ...usageFields(result), outcome: "handoff", tool_calls: toolCalls, error: sent.error }), sent.messageIds, voiceFlag);
    // Daytime (08:00–21:59 Nouakchott): "typing…" after the handoff text, so the customer sees the team is coming.
    // Best effort: a provider without it or a failed call changes nothing.
    if (!isNight(deps.now()) && customerWamid && deps.provider.typing) {
      await deps.provider.typing(customerWamid).catch(() => false);
    }
    try {
      await deps.app.notifyHandoff({ conversationId: convId, customerName: conv.customer_name ?? null, reason: fx.handoffReason });
    } catch (e) {
      deps.log("bot: handoff push failed", { conversationId: convId, error: errorText(e) });
    }
    return { outcome: "handoff", runId, reply: text };
  }

  // The model chose not to answer (a second thanks, an emoji after the order): nothing is sent.
  if (fx.noReplyReason && !result.failed) {
    stopTyping();
    await finish(
      runRecord({ ...base, ...usageFields(result), outcome: "no_reply", skip_reason: fx.noReplyReason, tool_calls: toolCalls }),
      [],
      voiceFlag,
    );
    await tellTeam();
    return { outcome: "no_reply", reason: fx.noReplyReason, runId };
  }

  const unusableSummary = result.failed || !result.reply ? shopSummary() : null;
  if (unusableSummary) {
    // The order is recorded (or changed) and only the model's own wording was unusable: the
    // customer gets the shop's order summary, never the "sorry" text.
    const error = result.error ?? "empty reply";
    const c = await unusableSummary.catch((e) => ({ ok: false, messageId: null, reason: errorText(e), error: errorText(e) }));
    stopTyping();
    deps.log("bot: reply unusable after an order, summary sent instead", { conversationId: convId, ok: c.ok, error });
    const sendError = c.ok ? null : (c.error ?? c.reason ?? "send_failed");
    if (c.ok || isTransientSendError(sendError)) {
      await finish(
        runRecord({ ...base, ...usageFields(result), outcome: c.ok ? "replied" : "failed", tool_calls: toolCalls, error: sendError ?? error }),
        c.messageId ? [c.messageId] : [],
        c.ok ? voiceFlag : { needs_attention: true, attention_reason: SEND_FAILED_REASON },
      );
      await tellTeam();
      return { outcome: c.ok ? "replied" : "failed", runId, ...(sendError ? { reason: sendError } : {}) };
    }
  }

  if (result.failed || !result.reply) {
    const error = result.error ?? "empty reply";
    if (input.retryFallback) {
      // The customer already got the fallback text once: nothing is sent; the chat stays a retry candidate.
      stopTyping();
      await finish(
        runRecord({ ...base, ...usageFields(result), outcome: "fallback", skip_reason: "retry_failed", tool_calls: toolCalls, error }),
        [],
        { needs_attention: true, attention_reason: "تعذر على البوت الرد" },
      );
      await tellTeam();
      await alertIfModelDown(deps, error);
      return { outcome: "fallback", reason: "retry_failed", runId };
    }
    const text = settingText(settings, "fallback", language);
    const sent = await send({ images: fx.images, text });
    await finish(
      runRecord({ ...base, ...usageFields(result), outcome: "fallback", tool_calls: toolCalls, error }),
      sent.messageIds,
      { needs_attention: true, attention_reason: "تعذر على البوت الرد" },
    );
    await tellTeam();
    await alertIfModelDown(deps, error);
    return { outcome: "fallback", runId, reply: text };
  }

  // Last look before sending: a person or a newer message may have taken over.
  const now = await deps.store.latest(convId);
  mark("recheck_ms");
  const staffReplied = later(now?.last_staff_at, new Date(started).toISOString());
  const newerMessage = later(now?.last_customer_at, newest.sent_at);
  const humanNow = now?.conversation.mode === "human";
  if (staffReplied || humanNow || (newerMessage && !fx.sideEffects)) {
    const reason = staffReplied ? "staff_replied" : humanNow ? "human_mode" : "newer_message";
    stopTyping();
    mark("total_ms");
    await Promise.all([
      deps.store
        .recordRun(
          runRecord({ ...base, ...usageFields(result), outcome: "discarded", skip_reason: reason, tool_calls: toolCalls, latency_ms: deps.now() - started, timings }),
          [],
        )
        .catch((e) => deps.log("bot: could not record the run", { conversationId: convId, error: errorText(e) })),
      // A newer customer message: its own run answers everything, so the input is not marked handled.
      newerMessage ? Promise.resolve() : deps.store.updateConversation(convId, { bot_last_input_at: newest.sent_at }),
      ...background.map((p) => p.catch(() => undefined)),
    ]);
    deps.log("bot: reply discarded", { conversationId: convId, reason, timings });
    return { outcome: "discarded", reason, runId };
  }

  let sent: { messageIds: string[]; error: string | null };
  if (summaryHooks && (fx.orderId || againOrder || (updatedOrder && summaryHooks.orderUpdated))) {
    // Automation A: the order summary with "تأكيد الطلب ✅" / "تعديل الطلب" replaces the bot's
    // confirmation text (which goes instead if the buttons cannot be sent). 140: after add_to_order,
    // the updated summary (a confirmed order: without the buttons).
    const photos = fx.images.length ? await send({ images: fx.images, text: "" }) : { messageIds: [], error: null };
    const c = await (shopSummary(result.reply) ?? Promise.resolve({ ok: false, messageId: null, reason: "no_summary" }))
      .catch((e) => ({ ok: false, messageId: null, reason: errorText(e) }));
    stopTyping();
    if (c.ok) sent = { messageIds: [...photos.messageIds, ...(c.messageId ? [c.messageId] : [])], error: null };
    else {
      deps.log("bot: confirmation buttons not sent, plain reply instead", { conversationId: convId, reason: c.reason ?? null });
      const plain = await send({ images: [], text: result.reply });
      sent = { messageIds: [...photos.messageIds, ...plain.messageIds], error: plain.error };
    }
  } else {
    // Automation A.4: «هل نؤكد طلبك؟» at the end of a reply → "نعم، أكّد طلبي" / "عندي سؤال".
    const askButtons = auto.confirm_buttons_enabled && autoHere && !fx.orderId && endsWithConfirmQuestion(result.reply);
    sent = await send({
      images: fx.images,
      text: result.reply,
      buttons: transportList
        ? transportList
        : askButtons
        ? {
            type: "buttons",
            buttons: [
              { id: encodePayload({ kind: "say", what: "yes" }), title: t(language).buttons.sayYes },
              { id: encodePayload({ kind: "say", what: "question" }), title: t(language).buttons.sayQuestion },
            ],
          }
        : null,
    });
  }
  // send_payment_number: the template with the copy button, else the rules' «أرقام الدفع» text.
  if (paymentAsked && !sent.error) {
    const pay = await sendPaymentNumber(conv, language, ctx.rules, runId, deps).catch((e) => ({
      ok: false,
      channel: null,
      messageId: null,
      error: errorText(e),
    }));
    if (pay.messageId) sent = { ...sent, messageIds: [...sent.messageIds, pay.messageId] };
    if (pay.ok) deps.log("bot: payment number sent", { conversationId: convId, channel: pay.channel });
    else deps.log("bot: payment number not sent", { conversationId: convId, error: pay.error });
  }
  // Section 5: the cancel question goes right after the reply (the cancellation happens only on the tap).
  if (cancelAsked && cancelHooks && !sent.error) {
    const q = await cancelHooks.ask(convId).catch((e) => ({ ok: false, messageId: null, reason: errorText(e) }));
    if (!q.ok) {
      deps.log("bot: cancel question not sent", { conversationId: convId, reason: q.reason ?? null });
      await deps.app
        .notifyHandoff({ conversationId: convId, customerName: conv.customer_name ?? null, reason: "الزبون يريد إلغاء طلبه (تعذر إرسال زرّي الإلغاء)", kind: "notice" })
        .catch(() => undefined);
    }
  }
  if (sent.error) {
    await finish(
      runRecord({ ...base, ...usageFields(result), outcome: "failed", tool_calls: toolCalls, error: sent.error }),
      sent.messageIds,
      { needs_attention: true, attention_reason: SEND_FAILED_REASON },
    );
    return { outcome: "failed", reason: sent.error, runId };
  }

  // The add-on offer is never sent during the chat: it goes once the team
  // confirms the order (trigger 097 -> wa-bot action "upsell_confirmed", upsell.ts).
  // A retried chat that got its answer no longer waits for the team (a voice note still does).
  const repliedPatch = (input.retryFallback || input.resendFailed) && !voice ? { needs_attention: false, attention_reason: null } : voiceFlag;
  await finish(runRecord({ ...base, ...usageFields(result), outcome: "replied", tool_calls: toolCalls }), sent.messageIds, repliedPatch);
  await tellTeam();
  return { outcome: "replied", runId, reply: result.reply };
}

/**
 * The offer for an ordered product: the most specific (fewest trigger
 * products), then the latest edited. Never a product the bot cannot sell now.
 * An offer of the ordered product itself ("one more piece", 117) matches only
 * an order of quantity 1.
 */
export function pickUpsell(
  offers: BotUpsellOffer[],
  orderedProductId: string,
  products: BotProduct[],
  orderedQuantity = 1,
): BotUpsellOffer | null {
  const sellable = new Set(products.map((p) => p.id));
  const matches = offers.filter(
    (o) =>
      o.trigger_product_ids.includes(orderedProductId) &&
      sellable.has(o.offer_product_id) &&
      (o.offer_product_id !== orderedProductId || orderedQuantity === 1),
  );
  matches.sort(
    (a, b) => a.trigger_product_ids.length - b.trigger_product_ids.length || Date.parse(b.updated_at) - Date.parse(a.updated_at),
  );
  return matches[0] ?? null;
}

/** True when the only reason no offer matched is the quantity: a same-product offer exists but the order is not 1 piece. */
export function upsellBlockedByQuantity(
  offers: BotUpsellOffer[],
  orderedProductId: string,
  products: BotProduct[],
  orderedQuantity: number,
): boolean {
  if (orderedQuantity === 1) return false;
  const sellable = new Set(products.map((p) => p.id));
  return offers.some(
    (o) => o.trigger_product_ids.includes(orderedProductId) && o.offer_product_id === orderedProductId && sellable.has(o.offer_product_id),
  );
}

/** The offer's text: the team's message, the price (and the usual one when lower), free delivery, the question. */
export function upsellText(message: string, price: number, usualPrice: number, language: BotLanguage): string {
  const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2));
  const lines = [message.trim(), ""];
  if (language === "fr") {
    lines.push(`💰 *${fmt(price)} MRU*${usualPrice > price ? ` au lieu de ${fmt(usualPrice)} MRU` : ""}`);
    lines.push("🚚 Livraison gratuite, avec votre commande");
    lines.push("*On l'ajoute à votre commande ?* Répondez \"oui\"");
  } else {
    lines.push(`💰 *${fmt(price)} أوقية*${usualPrice > price ? ` بدل ${fmt(usualPrice)} أوقية` : ""}`);
    lines.push("🚚 التوصيل مجاني مع طلبك");
    lines.push("*هل نضيفه إلى طلبك؟* اكتب \"نعم\"");
  }
  return lines.join("\n");
}

/**
 * Records the offer for this order (at most once), then sends the photo, then
 * the text. null = not recorded (already offered, order no longer open).
 * Called only after the team confirmed the order (upsell.ts, 097).
 */
export async function sendUpsell(
  conv: BotConversation,
  offer: BotUpsellOffer,
  product: BotProduct,
  orderId: string,
  language: BotLanguage,
  runId: string,
  deps: Pick<BotDeps, "store" | "provider" | "sleep" | "now" | "log" | "imageOk">,
  auto: AutomationSettings = AUTOMATION_OFF,
): Promise<{ offerId: string; eventId: string; price: number; messageIds: string[]; error: string | null } | null> {
  if (!deps.store.upsellRecordSent) return null;
  const recorded = await deps.store.upsellRecordSent(offer.id, orderId, conv.id);
  if (!recorded) return null;
  const imageUrl = offer.image_url || product.image_url;
  const text = upsellText(offer.message, recorded.unit_price, product.price, language);
  // Automation A.5: «اكتب "نعم"» becomes two buttons answered through the same wa_upsell_events logic.
  const withButtons = auto.upsell_buttons_enabled && mayAutoSend(auto, conv.wa_id);
  const sent = await deliver(
    conv,
    {
      images: imageUrl ? [{ url: imageUrl, caption: "", productId: product.id }] : [],
      text: withButtons ? upsellButtonsBody(text) : text,
      fallbackText: text,
      separate: true,
      buttons: withButtons
        ? {
            type: "buttons",
            buttons: [
              { id: encodePayload({ kind: "upsell", eventId: recorded.id, accept: true }), title: t(language).buttons.upsellYes },
              { id: encodePayload({ kind: "upsell", eventId: recorded.id, accept: false }), title: t(language).buttons.upsellNo },
            ],
          }
        : null,
    },
    runId,
    deps as BotDeps,
    undefined,
    "upsell",
  );
  if (sent.error) deps.log("bot: upsell not sent", { conversationId: conv.id, error: sent.error });
  return { offerId: offer.id, eventId: recorded.id, price: recorded.unit_price, messageIds: sent.messageIds, error: sent.error };
}

/** Words of a message that only acknowledges (Arabic, Hassaniya, French, English), compared after normalizing. */
const ACK_WORDS = new Set(
  [
    "ok", "okay", "oki", "okey", "okk", "merci", "d'accord", "dac", "parfait", "thanks", "thank", "you",
    "اوكي", "اوك", "وكي", "وكى", "طيب", "تمام", "زين", "مزيان", "شكرا", "مشكور", "مشكورين", "بارك", "الله", "فيك", "فيكم",
    "جزاك", "جزاكم", "خيرا", "ان", "شاء", "انشاء", "انشالله", "بحول", "يبارك", "ننتظركم", "ننتظر",
  ].map((w) => w.normalize("NFC")),
);

/** A reaction, a sticker, emojis only, or a few "ok / thanks / إن شاء الله" words, with no question. */
export function isAcknowledgement(m: Pick<BotMessage, "type" | "text">): boolean {
  if (m.type === "reaction" || m.type === "sticker") return true;
  if (m.type !== "text") return false;
  const raw = (m.text ?? "").trim();
  if (!raw || /[?؟]/.test(raw)) return !raw;
  const words = normalizeForMatch(raw)
    .toLowerCase()
    .replace(/[أإآ]/g, "ا")
    .split(/[^\p{L}']+/u)
    .filter(Boolean);
  if (!words.length) return true; // emojis / punctuation only
  return words.length <= 6 && words.every((w) => ACK_WORDS.has(w));
}

/**
 * Why the bot may NOT stay silent now (null = it may): never on the first
 * reply; only when every new customer message is an acknowledgement, and,
 * before any order, only for a lone reaction / sticker / emoji (the shop rules
 * answer a "thanks" before the order).
 */
export function noReplyRefusal(pending: Pick<BotMessage, "type" | "text">[], firstContact: boolean, hasOrder = true): string | null {
  if (firstContact) return "this is the first reply of the conversation; send the first reply of the shop rules";
  if (!pending.every(isAcknowledgement)) return "the customer's message needs an answer";
  const silentOnly = pending.every((m) => m.type !== "text" || !normalizeForMatch(m.text).replace(/[^\p{L}]/gu, ""));
  if (!hasOrder && !silentOnly) return "no order yet: answer as the shop rules say";
  return null;
}

/**
 * The product this chat is about: the one recorded on the conversation, else
 * the one the ad names (welcome text, headline, body), as "<name> (id …)".
 */
export function conversationProduct(
  conv: Pick<BotConversation, "product_id" | "ad_welcome" | "ad_headline" | "ad_body">,
  rules: BotRule[],
  products: BotProduct[],
): string | null {
  const names = productMessageNames(rules, products);
  const id =
    (conv.product_id && products.some((p) => p.id === conv.product_id) ? conv.product_id : null) ??
    adProductId([conv.ad_welcome, conv.ad_headline, conv.ad_body], products, names);
  const p = id ? products.find((x) => x.id === id) : null;
  return p ? `${names.get(p.id) ?? p.name_ar} (catalog: ${p.name_ar}, id ${p.id})` : null;
}

/** The order's state for the model (pending = open, nothing added): add_to_order goes to an open order only. */
const STATUS_FACT: Record<string, string> = {
  pending: " (pending, open)",
  confirmed: " (confirmed, open)",
  shipped: " (delivered)",
  cancelled: " (cancelled)",
  internal_return: " (returned)",
  // 153b
  customer_postponed: " (postponed, not confirmed: one reminder will go, never insist)",
  no_answer: " (not confirmed: we called and they did not answer; if they write, answer and ask whether to confirm)",
};

/** Facts for the model: how many messages we sent, which photos, which orders. */
function factsExtras(
  ctx: Pick<BotContext, "photos_sent" | "orders" | "products" | "upsell">,
  sentCount: number,
  product: string | null = null,
): FactsExtras {
  const name = (id: string) => ctx.products.find((p) => p.id === id)?.name_ar ?? "منتج غير متاح الآن";
  return {
    product,
    sentCount,
    photosSent: (ctx.photos_sent ?? []).map((t) => clip(t.replace(/\s+/g, " ").trim(), 60)).filter(Boolean),
    orders: (ctx.orders ?? []).map((o) => {
      const extra = (o.upsell_items ?? [])
        .filter((i) => !!i && (i.name_ar || i.product_id))
        .map((i) => ` + ${i.name_ar ?? name(i.product_id ?? "")} × ${i.quantity ?? 1}`)
        .join("");
      const total = o.total_price !== undefined && o.total_price !== null ? `, total ${o.total_price}` : "";
      return `${name(o.product_id)} × ${o.quantity}${extra}${total}, ${o.created_at.slice(0, 16).replace("T", " ")}${STATUS_FACT[o.status] ?? ""}`;
    }),
    upsell: ctx.upsell
      ? `${ctx.upsell.product_name} for ${ctx.upsell.unit_price} ${ctx.upsell.currency}, free delivery, to add to the order ${ctx.upsell.order_id.slice(0, 8).toUpperCase()} (total now ${ctx.upsell.order_total} ${ctx.upsell.currency})`
      : null,
  };
}

/** Facts lines for the switches that change what the bot says (none while they are off). */
export function automationNotes(auto: AutomationSettings, here: boolean, negotiation: boolean, cancel = false, video = false): string[] {
  if (!here) return [];
  const notes: string[] = [];
  if (auto.interior_fee_enabled) {
    notes.push(
      "Delivery is free to every wilaya: an interior customer pays the product price only, nothing else (the station fee is paid by the shop, never mention it as something the customer pays). If an interior customer asks when it arrives: the order reaches the transport station within hours (never give a number of days).",
    );
  }
  // 140: one order, several products.
  notes.push(
    "One order holds every product the customer asked for: create_order with all of them in items. A customer with a pending or confirmed order who clearly asks for another product or more pieces: add_to_order (same order, never a second one). Asking about a product, its price or a photo is not a request to add it: never add a product the customer did not clearly ask for.",
  );
  if (auto.confirm_buttons_enabled) {
    notes.push("After create_order, the shop sends the order summary with a confirmation button itself: keep your own reply to the confirmation text of the shop rules.");
    notes.push("After add_to_order, the shop sends the updated summary itself: keep your own reply to one short line.");
  }
  if (negotiation) {
    notes.push("Price objections and price offers follow the negotiation rule: call check_price_offer and say exactly what it returns. Never quote any other lower price.");
  }
  if (cancel) {
    notes.push("A customer who clearly wants to cancel an order not yet delivered: call request_order_cancellation (not handoff_to_human). A delivered order (return, complaint): handoff_to_human.");
  }
  if (video) {
    notes.push("A customer who asks for a video or how to use the product: call send_product_video (the product's usage video). After create_order, the shop sends the usage video before the summary itself: never call send_product_video for that.");
  }
  return notes;
}

/**
 * Safety net for the first reply: nothing sent before, no photo asked for, and
 * the reply is the shop's first reply ("متجر زينة") naming a product → that
 * product's photo is added (logged as auto_product_image).
 */
async function addForgottenPhoto(tools: ToolRunner, reply: string, rules: BotRule[], products: BotProduct[]): Promise<void> {
  if (!reply || !reply.includes(FIRST_REPLY_MARKER)) return;
  if (tools.effects.images.length || tools.effects.handoffReason || tools.effects.noReplyReason) return;
  if (tools.calls.some((c) => c.name === "send_product_image")) return;
  const id = productMentioned(reply, products, productMessageNames(rules, products));
  if (id) await tools.autoImage(id);
}

export type TestTurn = { role: "customer" | "bot"; text: string };

export type TestResult = {
  reply: string;
  images: Array<{ url: string; caption: string }>;
  handoff: string | null;
  /** no_reply: the bot chose to send nothing. */
  noReply: string | null;
  /** notify_team lines. */
  notices: string[];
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
    return { reply: "", images: [], handoff: null, noReply: null, notices: [], order: null, toolCalls: [], modelCalls: 0, usage: emptyUsage(), costUsd: 0, error: "the last message must be the customer's" };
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
  // A valid local number, so create_order works without asking for one.
  const conv = { id: "test", wa_id: "22236000000", customer_name: input.customerName ?? null, area: input.area ?? null, ad_headline: null, ctwa_clid: null, lead_submitted_sent: false };
  const tools = new ToolRunner({ dryRun: true, conversation: conv, products: ctx.products, store: deps.store, app: deps.app, log: deps.log });
  const sentCount = messages.filter((m) => m.direction === "out").length;
  const result = await converseChecked(
    {
      settings: ctx.settings,
      system: buildSystem(ctx.rules, ctx.products),
      messages: [
        ...buildHistory(messages),
        { role: "system", content: buildFacts(conv, language, started, { sentCount, photosSent: [], orders: [] }, true) },
      ],
    },
    tools,
    deps,
    { language, customerName: conv.customer_name, products: ctx.products },
  );
  const fx = tools.effects;
  if (sentCount === 0) await addForgottenPhoto(tools, result.reply, ctx.rules, ctx.products);
  const reply = fx.handoffReason
    ? settingText(ctx.settings, "handoff", language, started)
    : fx.noReplyReason && !result.failed
      ? ""
      : result.failed || !result.reply
        ? settingText(ctx.settings, "fallback", language)
        : result.reply;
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
    noReply: fx.noReplyReason,
    notices: fx.notices,
    order: fx.orderId ? { total: fx.orderTotal } : null,
    toolCalls: tools.calls,
    modelCalls: result.modelCalls,
    usage: result.usage,
    costUsd: Math.round(result.costUsd * 1e6) / 1e6,
    error: result.error,
  };
}
