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
  /** 22:00–07:59 Nouakchott (089). */
  handoff_message_night_ar?: string;
  handoff_message_night_fr?: string;
  /** Automatic follow-ups on (089; default off). */
  followups_enabled?: boolean;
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
  /** The ad's automatic welcome message, shown before the customer's first message (092). */
  ad_welcome?: string | null;
  /** The ad's text (ad_source.body, 095): names the product when the welcome text is Meta's generic one. */
  ad_body?: string | null;
  /** Product shown or ordered last in this chat (089). */
  product_id?: string | null;
  /** The customer stopped promotions (086): no upsell offer (091). */
  marketing_opt_out?: boolean;
};

/** One of the conversation's recent orders (wa_bot_context, 089). */
export type BotOrderRef = {
  id: string;
  product_id: string;
  quantity: number;
  status: string;
  created_at: string;
  total_price?: number;
  upsell_items?: Array<{ product_id?: string | null; name_ar?: string | null; quantity?: number | null; unit_price?: number | null; kind?: string | null }> | null;
};

/** An active "العروض التكميلية" offer (wa_upsell_offers_active, 091). */
export type BotUpsellOffer = {
  id: string;
  image_url: string | null;
  message: string;
  offer_product_id: string;
  special_price: number | null;
  trigger_product_ids: string[];
  updated_at: string;
};

/** The offer sent after this chat's order, still waiting for an answer (091). */
export type BotPendingUpsell = {
  id: string;
  product_id: string;
  product_name: string;
  unit_price: number;
  currency: string;
  order_id: string;
  order_total: number;
};

export type UpsellAnswer =
  | {
      ok: true;
      accepted: boolean;
      total?: number;
      currency?: string;
      product_name?: string;
      unit_price?: number;
      /** 117: the order's quantity after the answer, and whether the offer was one more piece of the ordered product. */
      quantity?: number;
      same_product?: boolean;
      order_id?: string;
    }
  | { ok: false; error: string };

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
  /** Messages we sent in this chat (bot, team, automatic), all time (089). */
  sent_count?: number;
  /** Captions of the product photos we sent (089). */
  photos_sent?: string[];
  /** Last 5 orders of this chat (089). */
  orders?: BotOrderRef[];
  /** Active upsell offers (091). */
  offers?: BotUpsellOffer[];
  /** The offer waiting for the customer's answer (091). */
  upsell?: BotPendingUpsell | null;
};

export type BotDryContext = { settings: BotSettings; rules: BotRule[]; products: BotProduct[] };

export type BotLatest = {
  settings: BotSettings | null;
  conversation: BotConversation;
  last_customer_at: string | null;
  /** wamid of the newest customer message (typing indicator, 091). */
  last_customer_wamid?: string | null;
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
  product_id: string;
}>;

export type ToolCallRecord = { name: string; input: unknown; ok: boolean; result: string };

export type BotRunRecord = {
  id: string;
  conversation_id: string | null;
  dry_run: boolean;
  trigger_message_id: string | null;
  model: string;
  effort: string | null;
  outcome: "replied" | "discarded" | "skipped" | "handoff" | "voice_note" | "fallback" | "failed" | "dry_run" | "no_reply";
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
  /** Milliseconds per stage (091). */
  timings?: Record<string, number>;
};

/** 150: a location the customer sent (WhatsApp location, or a Google Maps link). */
export type SharedLocation = {
  /** null: a Maps link without coordinates (url is the link itself). */
  lat: number | null;
  lng: number | null;
  name: string | null;
  /** https://maps.google.com/?q=LAT,LNG, or the customer's link when it gives no coordinates. */
  url: string;
  source: "location" | "link";
  link?: string;
};

/** 150: wa_conversations.pending_location — kept while we ask the product, or Nouakchott / interior. */
export type PendingLocation = SharedLocation & { message_id: string; far: boolean; at: string };

export interface BotStore {
  latest(conversationId: string): Promise<BotLatest | null>;
  /** 150: records that this customer message was handled as a location (false: already handled). */
  claimLocation?(messageId: string, conversationId: string, outcome: string): Promise<boolean>;
  /** 150: wa_conversations.pending_location. */
  pendingLocation?(conversationId: string): Promise<PendingLocation | null>;
  setPendingLocation?(conversationId: string, location: PendingLocation | null): Promise<void>;
  /** 150: the order's location (and, when its area was unknown, the area Nouakchott). */
  setOrderLocation?(orderId: string, location: SharedLocation): Promise<void>;
  /** 150: the product of our newest message that names one (wa_messages.raw.product_id: photo, offer…). */
  lastShownProduct?(conversationId: string): Promise<string | null>;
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
  /** Active transport companies of every wilaya (send_transport_list, section 6 of the 2026-12-04 brief). */
  transportCompanies?(): Promise<Array<{ wilaya: string; name_ar: string; name_fr?: string | null; sort_order: number | null }>>;
  /** Records the upsell as sent for this order (at most once); null = do not send (091). */
  upsellRecordSent?(offerId: string, orderId: string, conversationId: string): Promise<{ id: string; unit_price: number; currency: string } | null>;
  /** The customer's answer to the pending upsell; accept adds it to the same order (091). */
  upsellRespond?(eventId: string, accept: boolean): Promise<UpsellAnswer>;
  /** The bot's messages sent by this chat's fallback runs since `sinceIso` (retry_fallbacks). */
  fallbackMessageIds?(conversationId: string, sinceIso: string): Promise<string[]>;
  /**
   * Chats to retry: their latest run since `sinceIso` fell back, mode bot, not
   * opted out, no staff message after that fallback. Oldest fallback first.
   */
  retryCandidates?(sinceIso: string): Promise<Array<{ conversationId: string; fallbackAt: string }>>;
  /** Chats whose latest run could not be sent and got nothing since (resend-failed.ts); failures = failed runs in a row. */
  failedSends?(sinceIso: string): Promise<Array<{ conversationId: string; failedAt: string; firstFailedAt: string; failures: number; error: string | null }>>;
  /** The chat's order recorded since; waiting = pending and its summary was never sent. */
  unconfirmedOrder?(conversationId: string, sinceIso: string): Promise<{ id: string; waiting: boolean } | null>;
  /**
   * 153b: the postponed-orders RPCs the bot uses (order_customer_postpone,
   * order_postpone_customer_wrote, order_postpone_bot_close, order_postpone_reopen_for_bot).
   */
  postponeRpc?(fn: string, args: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  /** The latest live runs with one of these outcomes, newest first (the "model down" alert). */
  recentModelRuns?(limit: number, outcomes: string[]): Promise<Array<{ outcome: string; error: string | null }>>;
}

/** The one Messages API call the engine makes (the SDK in Deno, a fake in tests). */
export interface ModelClient {
  create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message>;
}

export type CreateOrderInput = {
  conversationId: string;
  /**
   * 140: every product of an order of several products, main first (absent for one
   * product: the same body as before). productId / quantity are always the first one.
   */
  items?: Array<{ productId: string; quantity: number }>;
  productId: string;
  quantity: number;
  customerName: string;
  area: string;
  address: string;
  phone: string;
};

/** One product line of an order as the app returns it (140). */
export type OrderLineResult = { productId: string; name: string; quantity: number; unitPrice: number; lineTotal: number };

export type CreateOrderResult =
  | {
      ok: true;
      orderId: string;
      unitPrice: number;
      total: number;
      currency: string;
      duplicate?: boolean;
      stationFee?: number;
      interior?: boolean;
      wilaya?: string | null;
      lines?: OrderLineResult[];
    }
  | { ok: false; error: string; orderId?: string };

export type EditOrderInput = { orderId: string; conversationId: string; quantity?: number | null; area?: string | null; address?: string | null };
export type EditOrderResult =
  | { ok: true; orderId: string; status: string; changed: Array<"quantity" | "place">; total: number; oldTotal: number; quantity: number; currency: string; deliveryAgentId: string | null; deliveryState: string | null }
  | { ok: false; error: string; status?: string };

export type AddItemInput = { orderId: string; conversationId: string; productId: string; quantity: number; requestKey: string };

export type AddItemResult =
  | {
      ok: true;
      orderId: string;
      status: string;
      total: number;
      currency: string;
      duplicate?: boolean;
      deliveryAgentId: string | null;
      deliveryState: string | null;
      added: { productId: string; name: string; quantity: number; unitPrice: number; lineQuantity: number; merged: boolean };
      lines: OrderLineResult[];
    }
  | { ok: false; error: string; status?: string };

/** The Next.js side (/api/internal/wa-bot): orders, Meta events, admin push. */
export interface AppClient {
  createOrder(input: CreateOrderInput): Promise<CreateOrderResult>;
  /** 140: another product (or more pieces) on the chat's open order (order_add_item, idempotent per requestKey). */
  addItem?(input: AddItemInput): Promise<AddItemResult>;
  /** 160: «تعديل الطلب»: the place and / or the main product's quantity (the order keeps its status). */
  editOrder?(input: EditOrderInput): Promise<EditOrderResult>;
  leadSubmitted(conversationId: string): Promise<{ state: string; reason?: string }>;
  /** kind "handoff": the chat went to a person; "notice": the team should know, the bot keeps going. */
  notifyHandoff(input: { conversationId: string; customerName: string | null; reason: string; kind?: "handoff" | "notice" | "voice" }): Promise<void>;
  /**
   * Automation: an order status change through the SAME path as the admin
   * panel (updateOrderStatusWithEffects: stock, treasury hooks, Meta events).
   */
  orderAction?(input: OrderActionInput): Promise<OrderActionResult>;
  /** Automation: the sale price through the same logic as the admin panel (B). */
  setPrice?(input: { orderId: string; total: number; agentId?: string | null; source: "agent" | "bot" }): Promise<{ ok: boolean; error?: string }>;
  /** Automation: a push to the team (OneSignal, like every admin push). */
  alert?(input: { title: string; body: string; orderId?: string | null; conversationId?: string | null; kind?: string | null }): Promise<void>;
  /** Report: refreshes ad_account_spend_daily for the day from Meta (/api/cron/ad-spend-sync). */
  syncAdSpend?(day: string): Promise<{ ok: boolean; error?: string }>;
}

export type OrderActionInput = {
  action: "confirm" | "ship" | "cancel";
  orderId: string;
  /** The delivery agent who did it (order_status_history + delivery events). */
  agentId?: string | null;
  cancelReason?: string | null;
  /** Who cancelled from WhatsApp (103): the customer's button or the agent; 160: «auto» = the 48 h automatic cancel. */
  cancelSource?: "customer" | "agent" | "auto" | null;
  cancelNote?: string | null;
  /** 160: the automatic cancellation (re-checked by the app just before; no CancelledLead if never confirmed). */
  autoCancel?: boolean;
};

export type OrderActionResult = { ok: true; status: string; unchanged?: boolean } | { ok: false; code?: string; error: string };
