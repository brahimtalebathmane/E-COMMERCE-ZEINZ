/**
 * Shapes the wa-bot reads from the database (migration 087's wa_bot_* functions)
 * and the interfaces it depends on. Runtime-neutral: no Deno, no npm imports.
 */
import type Anthropic from "npm:@anthropic-ai/sdk@1.14.0";

export type BotModel = "claude-haiku-5-5" | "claude-sonnet-5-5";
export type BotEffort = "low" | "medium" | "high";
export type BotLanguage = "ar" | "fr";

export type BotSettings = {
  enabled: boolean;
  whitelist_mode: boolean;
  whitelist_numbers: string[];
  model: BotModel;
  effort: BotEffort;
  human_takeover_hours: number;
  debounce_seconds: number;
  max_history_messages: number;
  handoff_message_ar: string;
  handoff_message_fr: string;
  fallback_message_ar: string;
  fallback_message_fr: string;
  voice_note_message_ar: string;
  voice_note_message_fr: string;
};

export type BotConversation = {
  id: string;
  wa_id: string | null;
  wa_user_id: string | null;
  customer_name?: string | null;
  language: string | null;
  mode: "bot" | "human";
  human_until: string | null;
  opted_out: boolean;
  area?: string | null;
  ctwa_clid?: string | null;
  ad_referral_at?: string | null;
  lead_submitted_sent?: boolean;
  bot_last_input_at: string | null;
  ad_headline?: string | null;
};

export type BotRule = { id: string; title: string; content: string; category: string | null };

export type BotProduct = {
  id: string;
  name_ar: string;
  name_fr: string | null;
  price: number;
  old_price: number | null;
  currency: string;
  description: string | null;
  bot_notes: string | null;
  image_url: string | null;
  sort: number;
};

export type BotMessage = {
  id: string;
  direction: "in" | "out";
  sender: "customer" | "bot" | "staff" | "system";
  type: string;
  text: string | null;
  media_path: string | null;
  media_mime: string | null;
  media_status: string | null;
  sent_at: string;
  is_history: boolean;
};

export type BotContext = {
  settings: BotSettings;
  conversation: BotConversation;
  rules: BotRule[];
  products: BotProduct[];
  messages: BotMessage[];
};

export type BotDryContext = { settings: BotSettings; rules: BotRule[]; products: BotProduct[] };

export type BotLatest = {
  settings: BotSettings | null;
  conversation: BotConversation;
  last_customer_at: string | null;
  last_staff_at: string | null;
};

/** Only the keys present are changed (wa_bot_update_conversation). */
export type ConversationPatch = Partial<{
  mode: "bot" | "human";
  human_until: string | null;
  needs_attention: boolean;
  attention_reason: string | null;
  opted_out: boolean;
  area: string | null;
  language: BotLanguage;
  lead_submitted_sent: boolean;
  bot_last_input_at: string;
}>;

export type ToolCallRecord = { name: string; input: unknown; ok: boolean; result: string };

export type BotRunRecord = {
  id: string;
  conversation_id: string | null;
  dry_run: boolean;
  trigger_message_id: string | null;
  model: string;
  effort: string | null;
  outcome: "replied" | "discarded" | "skipped" | "handoff" | "voice_note" | "fallback" | "failed" | "dry_run";
  skip_reason: string | null;
  model_calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  latency_ms: number;
  tool_calls: ToolCallRecord[];
  stop_reason: string | null;
  error: string | null;
};

export interface BotStore {
  latest(conversationId: string): Promise<BotLatest | null>;
  context(conversationId: string, history: number): Promise<BotContext | null>;
  dryContext(): Promise<BotDryContext>;
  tryLock(conversationId: string, token: string, leaseSeconds: number): Promise<boolean>;
  unlock(conversationId: string, token: string): Promise<void>;
  updateConversation(conversationId: string, patch: ConversationPatch): Promise<void>;
  /** wa_ingest_message() with kind "outbound", sender "bot". Returns the message id. */
  recordOutbound(payload: Record<string, unknown>): Promise<string | null>;
  /** Inserts the run and links the bot's outbound messages to it. */
  recordRun(run: BotRunRecord, messageIds: string[]): Promise<void>;
  /** A short-lived URL the model can fetch for a stored customer image. */
  mediaUrl?(path: string): Promise<string | null>;
}

/** The one Messages API call the engine makes (the SDK in Deno, a fake in tests). */
export interface ModelClient {
  create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message>;
}

export type CreateOrderInput = {
  conversationId: string;
  productId: string;
  quantity: number;
  customerName: string;
  area: string;
  address: string;
  phone: string;
};

export type CreateOrderResult =
  | { ok: true; orderId: string; unitPrice: number; total: number; currency: string }
  | { ok: false; error: string };

/** The Next.js side (/api/internal/wa-bot): orders, Meta events, admin push. */
export interface AppClient {
  createOrder(input: CreateOrderInput): Promise<CreateOrderResult>;
  leadSubmitted(conversationId: string): Promise<{ state: string; reason?: string }>;
  notifyHandoff(input: { conversationId: string; customerName: string | null; reason: string }): Promise<void>;
}
