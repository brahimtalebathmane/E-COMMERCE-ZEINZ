/**
 * Automation storage: one RPC per call (migrations 098–101), service role
 * only. Typed structurally so Node tests can use a fake.
 */
import { readSettings, type AgentOrder, type AutomationSettings, type OrderBrief, type PaymentAccount } from "./logic.ts";
import type { OrderLine } from "./lines.ts";

type DbError = { message: string } | null;
export type AutomationDb = { rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: DbError }> };

export type ConfirmDue = { id: string; status: string; confirm_state: string | null; confirm_sent_at: string | null; confirm_reminders: number };

export type Agent = {
  id: string;
  name: string;
  whatsapp_phone: string | null;
  default_delivery_fee: number | null;
  is_available: boolean;
  dispatch_enabled: boolean;
  is_active: boolean;
  /** 109: languages he delivers in (ar / fr). Absent = ar. */
  delivery_languages?: string[];
};

/** 154: the delivery zone of an order and the agent on it (agent null: nobody on the zone). */
export type ZoneAgent = { zone_id: string; zone_name: string; agent_id: string | null; agent: Agent | null };

export type AgentSession = { order_id: string; kind: "amount" | "date"; failures: number } | null;

export type DispatchDue = {
  /** Confirmed orders nobody was offered yet. */
  to_offer: string[];
  /** Offered orders nobody took within the timeout (not alerted yet). */
  timed_out: string[];
  /** Postponed orders whose time came (not re-sent yet). */
  postponed_due: string[];
};

/** 116: record_delivery_collection — the order delivered and its money in the treasury, in one transaction. */
export type CollectionResult =
  | { ok: true; unchanged: boolean; amount: number; account: string }
  | { ok: false; error: string };

export type InteriorPayDue = { id: string; action: "ask" | "alert"; asks: number };

export type ClaimResult = "won" | "taken" | "not_open" | "withdrawn";

export type ReofferPrepare =
  | { ok: true; previous_agent_id: string | null; from_state: string | null }
  | { ok: false; error: "not_found" | "not_open" | "changed" | "rate_limited"; retry_in?: number };

export type AgentOpenOrder = {
  id: string;
  short_code: string | null;
  product_name: string;
  customer_name: string | null;
  delivery_area: string | null;
  delivery_state: string | null;
  postponed_until: string | null;
  /** 140: every line, the order's total and the main quantity. */
  items?: OrderLine[] | null;
  total_price?: number | null;
  quantity?: number | null;
};

export type CustomerOrder = {
  id: string;
  status: string;
  short_code: string | null;
  product_name: string;
  delivery_state: string | null;
  /** 140: every line of the order. */
  items?: OrderLine[] | null;
};

export type PostponedDue = {
  id: string;
  short_code: string | null;
  delivery_agent_id: string | null;
  delivery_state: string | null;
  product_name: string;
  wa_conversation_id: string | null;
};

/** 141: marketing_promo_respond's answer. */
export type PromoAnswer = {
  ok: boolean;
  reason?: string;
  changed?: boolean;
  answer?: "ordered" | "declined";
  previous?: string | null;
  campaign_id?: string;
  product_id?: string;
  available?: boolean;
  product_name_ar?: string | null;
  product_name_fr?: string | null;
  conversation_id?: string | null;
  mode?: string | null;
  human_until?: string | null;
  language?: string | null;
  customer_name?: string | null;
  /** 149: the campaign's price (else the catalog price), quoted by the «اطلب الآن» answer. */
  promo_price?: number | string | null;
};

/** 149: marketing_promo_decline_reason's answer. */
export type PromoReasonAnswer = {
  ok: boolean;
  reason?: string;
  changed?: boolean;
  campaign_id?: string;
  conversation_id?: string | null;
  mode?: string | null;
  human_until?: string | null;
  language?: string | null;
};

/** 146: marketing_promo_video_view's answer. */
export type PromoVideoView = {
  ok: boolean;
  reason?: string;
  first?: boolean;
  campaign_id?: string;
  product_id?: string | null;
  video_url?: string | null;
  language?: string | null;
  conversation_id?: string | null;
  mode?: string | null;
  human_until?: string | null;
};

export interface AutomationStore {
  settings(): Promise<AutomationSettings>;
  orderBrief(orderId: string): Promise<OrderBrief | null>;
  setConfirmState(orderId: string, from: string[] | null, to: string, countReminder?: boolean): Promise<boolean>;
  confirmDue(limit: number): Promise<ConfirmDue[]>;
  flagOrder(orderId: string, reason: string): Promise<void>;
  /** wa_conversations.language of a chat (102). */
  conversationLanguage?(conversationId: string): Promise<string | null>;
  /** 141: a tap on «اطلب الآن» / «لست مهتمًا» under a promo campaign (marketing_promo_respond). */
  promoRespond?(recipientId: string, waId: string | null, answer: "ordered" | "declined"): Promise<PromoAnswer>;
  /** 149: the reason picked after «لست مهتمًا» (marketing_promo_decline_reason). */
  promoDeclineReason?(recipientId: string, waId: string | null, reason: "price" | "later" | "question"): Promise<PromoReasonAnswer>;
  /** 149: «إيقاف كل العروض» picked in the reasons list: recorded on the decline it answers. */
  promoStopReason?(waId: string | null): Promise<boolean>;
  /** 146: a tap on «شاهد الفيديو» (marketing_promo_video_view): first = not the same event again. */
  promoVideoView?(recipientId: string, waId: string | null, eventKey: string | null): Promise<PromoVideoView>;
  // phase 2 (099)
  agentByPhone?(phone: string): Promise<Agent | null>;
  agentById?(agentId: string): Promise<Agent | null>;
  openOffers?(): Promise<string[]>;
  messageText?(messageId: string): Promise<string | null>;
  setAgentAvailable?(agentId: string, available: boolean): Promise<void>;
  resetAvailability?(): Promise<number>;
  availableAgents?(): Promise<Agent[]>;
  agentOrder?(orderId: string): Promise<AgentOrder | null>;
  dispatchDue?(limit: number): Promise<DispatchDue>;
  recordOffer?(orderId: string, agentId: string | null, wamid: string | null, error: string | null): Promise<void>;
  markOffered?(orderId: string): Promise<boolean>;
  markDispatchAlerted?(orderId: string): Promise<boolean>;
  claim?(orderId: string, agentId: string): Promise<ClaimResult>;
  rejectOffer?(orderId: string, agentId: string): Promise<void>;
  setDeliveryState?(orderId: string, agentId: string, from: string[], to: string, extra?: Record<string, unknown>): Promise<boolean>;
  markPostponedNotified?(orderId: string): Promise<boolean>;
  /** 116: the active treasury accounts of the order's country (the payment methods shown to the agent). */
  paymentAccounts?(orderId: string): Promise<PaymentAccount[]>;
  recordCollection?(orderId: string, accountId: string, agentId: string): Promise<CollectionResult>;
  /** 119: next re-ask of an interior order's wallet payment in `minutes` (reset: the count starts again). */
  interiorPaySchedule?(orderId: string, minutes: number, reset: boolean): Promise<boolean>;
  /** 119: due re-asks, claimed once (ask while fewer than `max` were sent, then one alert). */
  interiorPayDueClaim?(limit: number, max: number, minutes: number): Promise<InteriorPayDue[]>;
  session?(agentId: string): Promise<AgentSession>;
  setSession?(agentId: string, session: AgentSession): Promise<void>;
  /** The agents whose offers for this order are still unanswered (to tell them it is gone). */
  // brief 2026-12-03 (103)
  agentOpenOrders?(agentId: string): Promise<AgentOpenOrder[]>;
  dispatchableAgents?(): Promise<Agent[]>;
  linkAgentMessage?(wamid: string, agentId: string, orderId: string): Promise<void>;
  agentInbound?(messageId: string, agentId: string): Promise<{ text: string | null; reply_order_id: string | null } | null>;
  noteRequest?(agentId: string, orderId: string): Promise<void>;
  notePending?(agentId: string): Promise<string | null>;
  noteSave?(agentId: string, orderId: string, note: string): Promise<boolean>;
  markCancelSource?(orderId: string, source: "customer" | "agent", note?: string | null): Promise<void>;
  afterCustomerCancel?(orderId: string): Promise<{ ok: boolean; agent_id: string | null; delivery_state: string | null }>;
  /** 153b: the customer cancels an order they had postponed: closed «مغلق: لم يكتمل» (no CancelledLead). */
  closePostponed?(conversationId: string): Promise<boolean>;
  customerOrder?(conversationId: string): Promise<CustomerOrder | null>;
  /** 106: the product's usage video for a chat / an order (null: none, or before 106). */
  usageVideo?(productId: string, conversationId: string): Promise<UsageVideo | null>;
  usageVideoOrder?(orderId: string): Promise<(UsageVideo & { order_sent: boolean }) | null>;
  usageVideoMark?(orderId: string): Promise<boolean>;
  /** 140: the usage video of every product of the order that has one (main first); throws on a read error. */
  usageVideosOrder?(orderId: string): Promise<Array<UsageVideo & { order_sent: boolean }>>;
  messageStatus?(wamid: string): Promise<string | null>;
  postponedDueClaim?(limit: number): Promise<PostponedDue[]>;
  // 108: staff re-offer, withdrawal, auto re-offer on «بدء العمل»
  reofferPrepare?(orderId: string, userId: string | null, expectedAgentId: string | null): Promise<ReofferPrepare>;
  reofferLog?(orderId: string, userId: string | null, label: "re-offered" | "auto re-offered on availability" | "language override", detail: Record<string, unknown>): Promise<void>;
  agentWithdrawn?(orderId: string, agentId: string): Promise<boolean>;
  reofferCandidates?(agentId: string, limit: number): Promise<string[]>;
  /** 109: the same, only orders whose customer_language is one of `languages`. */
  reofferCandidatesLang?(agentId: string, limit: number, languages: string[]): Promise<string[]>;
  /** 154: the order's delivery zone and its agent (null: the address is in no zone). */
  zoneAgent?(orderId: string): Promise<ZoneAgent | null>;
  /** 154: gives the order to the zone's agent (dispatch_claim_order) and records the zone. */
  zoneAssign?(orderId: string, agentId: string, zoneId: string): Promise<ClaimResult>;
  /** 154: orders of his zones still on offer with nobody holding them (on «بدء العمل»). */
  zoneCandidates?(agentId: string, limit: number, languages: string[]): Promise<string[]>;
  // phase 4 (101)
  dailyReport?(day: string): Promise<Record<string, unknown>>;
  /** 105: the rebuilt report (sections); null before 105. */
  dailyReportV2?(day: string): Promise<Record<string, unknown> | null>;
  markReportSent?(day: string): Promise<boolean>;
  /** 118: the answer to the invoice's two buttons; null when the order is not this chat's. */
  invoiceFeedback?(orderId: string, conversationId: string, status: "satisfied" | "problem"): Promise<InvoiceFeedback | null>;
  /** wa_bot_update_conversation: the same patch the bot's handoff uses (mode, human_until, needs_attention…). */
  patchConversation?(conversationId: string, patch: Record<string, unknown>): Promise<void>;
}

export type InvoiceFeedback = { changed: boolean; language: string; code: string | null; customer_name: string | null; product_name: string | null };

export type UsageVideo = { product_id: string; name_ar: string; url: string; media_id: string | null; already_sent: boolean };

async function call<T>(db: AutomationDb, fn: string, args: Record<string, unknown> = {}): Promise<T | null> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return (data ?? null) as T | null;
}

function num(v: unknown): number {
  return Number(v ?? 0);
}

export function createAutomationStore(db: AutomationDb): AutomationStore {
  return {
    async settings() {
      return readSettings(await call(db, "automation_settings_get"));
    },
    async orderBrief(orderId) {
      const r = await call<OrderBrief>(db, "automation_order_brief", { p_order: orderId });
      if (!r?.id) return null;
      return { ...r, total_price: num(r.total_price), quantity: num(r.quantity) || 1, station_fee: r.station_fee === null ? null : num(r.station_fee) };
    },
    async setConfirmState(orderId, from, to, countReminder = false) {
      return (await call<boolean>(db, "automation_set_confirm_state", { p_order: orderId, p_from: from, p_to: to, p_count_reminder: countReminder })) === true;
    },
    async confirmDue(limit) {
      return (await call<ConfirmDue[]>(db, "automation_confirm_due", { p_limit: limit })) ?? [];
    },
    async flagOrder(orderId, reason) {
      await call(db, "automation_flag_order", { p_order: orderId, p_reason: reason });
    },
    async promoVideoView(recipientId, waId, eventKey) {
      return (await call<PromoVideoView>(db, "marketing_promo_video_view", { p_recipient: recipientId, p_wa_id: waId, p_event: eventKey })) ?? { ok: false, reason: "no_answer" };
    },
    async promoRespond(recipientId, waId, answer) {
      return (await call<PromoAnswer>(db, "marketing_promo_respond", { p_recipient: recipientId, p_wa_id: waId, p_answer: answer })) ?? { ok: false, reason: "no_answer" };
    },
    async promoDeclineReason(recipientId, waId, reason) {
      return (await call<PromoReasonAnswer>(db, "marketing_promo_decline_reason", { p_recipient: recipientId, p_wa_id: waId, p_reason: reason })) ?? { ok: false, reason: "no_answer" };
    },
    async promoStopReason(waId) {
      return (await call<boolean>(db, "marketing_promo_stop_reason", { p_wa_id: waId })) === true;
    },
    async conversationLanguage(conversationId) {
      const r = await call<{ language: string | null }>(db, "automation_conversation_brief", { p_conversation: conversationId });
      return r?.language ?? null;
    },
    async agentByPhone(phone) {
      const r = await call<Agent>(db, "automation_agent_by_phone", { p_phone: phone });
      return r?.id ? r : null;
    },
    async agentById(agentId) {
      const r = await call<Agent>(db, "automation_agent_by_id", { p_agent: agentId });
      return r?.id ? r : null;
    },
    async openOffers() {
      return (await call<string[]>(db, "automation_open_offers")) ?? [];
    },
    async messageText(messageId) {
      return await call<string>(db, "automation_message_text", { p_message: messageId });
    },
    async setAgentAvailable(agentId, available) {
      await call(db, "automation_agent_set_available", { p_agent: agentId, p_available: available });
    },
    async resetAvailability() {
      return num(await call(db, "automation_agents_reset_availability"));
    },
    async availableAgents() {
      return (await call<Agent[]>(db, "automation_available_agents")) ?? [];
    },
    async agentOrder(orderId) {
      const r = await call<AgentOrder>(db, "automation_agent_order", { p_order: orderId });
      if (!r?.id) return null;
      return { ...r, total_price: num(r.total_price), quantity: num(r.quantity) || 1, call_attempts: num(r.call_attempts), station_fee: r.station_fee === null ? null : num(r.station_fee) };
    },
    async dispatchDue(limit) {
      const r = await call<DispatchDue>(db, "automation_dispatch_due", { p_limit: limit });
      return { to_offer: r?.to_offer ?? [], timed_out: r?.timed_out ?? [], postponed_due: r?.postponed_due ?? [] };
    },
    async recordOffer(orderId, agentId, wamid, error) {
      await call(db, "automation_record_offer", { p_order: orderId, p_agent: agentId, p_wamid: wamid, p_error: error });
    },
    async markOffered(orderId) {
      return (await call<boolean>(db, "automation_mark_offered", { p_order: orderId })) === true;
    },
    async markDispatchAlerted(orderId) {
      return (await call<boolean>(db, "automation_mark_dispatch_alerted", { p_order: orderId })) === true;
    },
    async claim(orderId, agentId) {
      const r = await call<string>(db, "dispatch_claim_order", { p_order: orderId, p_agent: agentId });
      return r === "won" || r === "taken" || r === "withdrawn" ? r : "not_open";
    },
    async rejectOffer(orderId, agentId) {
      await call(db, "automation_reject_offer", { p_order: orderId, p_agent: agentId });
    },
    async setDeliveryState(orderId, agentId, from, to, extra = {}) {
      return (await call<boolean>(db, "automation_set_delivery_state", { p_order: orderId, p_agent: agentId, p_from: from, p_to: to, p_extra: extra })) === true;
    },
    async markPostponedNotified(orderId) {
      return (await call<boolean>(db, "automation_mark_postponed_notified", { p_order: orderId })) === true;
    },
    async paymentAccounts(orderId) {
      return (await call<PaymentAccount[]>(db, "delivery_payment_accounts", { p_order: orderId })) ?? [];
    },
    async recordCollection(orderId, accountId, agentId) {
      const r = await call<Record<string, unknown>>(db, "record_delivery_collection", { p_order: orderId, p_account: accountId, p_agent: agentId });
      if (r?.ok !== true) return { ok: false, error: String(r?.error ?? "failed") };
      return { ok: true, unchanged: r.unchanged === true, amount: num(r.amount), account: String(r.account ?? "") };
    },
    async interiorPaySchedule(orderId, minutes, reset) {
      return (await call<boolean>(db, "automation_interior_pay_schedule", { p_order: orderId, p_minutes: minutes, p_reset: reset })) === true;
    },
    async interiorPayDueClaim(limit, max, minutes) {
      const r = await call<InteriorPayDue[]>(db, "automation_interior_pay_due_claim", { p_limit: limit, p_max: max, p_minutes: minutes });
      return (r ?? []).filter((x) => x?.id && (x.action === "ask" || x.action === "alert")).map((x) => ({ id: x.id, action: x.action, asks: num(x.asks) }));
    },
    async session(agentId) {
      const r = await call<{ order_id: string; kind: "amount" | "date"; failures: number }>(db, "automation_agent_session_get", { p_agent: agentId });
      return r?.order_id ? { order_id: r.order_id, kind: r.kind, failures: num(r.failures) } : null;
    },
    async setSession(agentId, session) {
      await call(db, "automation_agent_session_set", {
        p_agent: agentId,
        p_order: session?.order_id ?? null,
        p_kind: session?.kind ?? null,
        p_failures: session?.failures ?? 0,
      });
    },
    async agentOpenOrders(agentId) {
      const r = (await call<AgentOpenOrder[]>(db, "automation_agent_open_orders", { p_agent: agentId })) ?? [];
      return r.map((x) => ({
        ...x,
        ...(x.total_price !== undefined && x.total_price !== null ? { total_price: num(x.total_price) } : {}),
        ...(x.quantity !== undefined && x.quantity !== null ? { quantity: num(x.quantity) || 1 } : {}),
      }));
    },
    async dispatchableAgents() {
      return (await call<Agent[]>(db, "automation_dispatchable_agents")) ?? [];
    },
    async linkAgentMessage(wamid, agentId, orderId) {
      await call(db, "automation_agent_link", { p_wamid: wamid, p_agent: agentId, p_order: orderId });
    },
    async agentInbound(messageId, agentId) {
      const r = await call<{ text: string | null; reply_order_id: string | null }>(db, "automation_agent_inbound", { p_message: messageId, p_agent: agentId });
      return r ? { text: r.text ?? null, reply_order_id: r.reply_order_id ?? null } : null;
    },
    async noteRequest(agentId, orderId) {
      await call(db, "automation_agent_note_request", { p_agent: agentId, p_order: orderId });
    },
    async notePending(agentId) {
      return (await call<string>(db, "automation_agent_note_get", { p_agent: agentId })) ?? null;
    },
    async noteSave(agentId, orderId, note) {
      return (await call<boolean>(db, "automation_agent_note_save", { p_agent: agentId, p_order: orderId, p_note: note })) === true;
    },
    async markCancelSource(orderId, source, note = null) {
      await call(db, "automation_mark_cancel_source", { p_order: orderId, p_source: source, p_note: note });
    },
    async closePostponed(conversationId) {
      const r = await call<{ ok?: boolean }>(db, "order_postpone_bot_close", { p_conversation: conversationId });
      return r?.ok === true;
    },
    async afterCustomerCancel(orderId) {
      const r = await call<{ ok: boolean; agent_id: string | null; delivery_state: string | null }>(db, "automation_after_customer_cancel", { p_order: orderId });
      return { ok: r?.ok === true, agent_id: r?.agent_id ?? null, delivery_state: r?.delivery_state ?? null };
    },
    async customerOrder(conversationId) {
      const r = await call<CustomerOrder>(db, "automation_customer_order", { p_conversation: conversationId });
      return r?.id ? r : null;
    },
    async postponedDueClaim(limit) {
      return (await call<PostponedDue[]>(db, "automation_postponed_due_claim", { p_limit: limit })) ?? [];
    },
    async reofferPrepare(orderId, userId, expectedAgentId) {
      const r = await call<Record<string, unknown>>(db, "automation_reoffer_prepare", { p_order: orderId, p_user: userId, p_expected_agent: expectedAgentId });
      if (r?.ok === true) {
        return { ok: true, previous_agent_id: (r.previous_agent_id as string | null) ?? null, from_state: (r.from_state as string | null) ?? null };
      }
      const error = String(r?.error ?? "not_found");
      return {
        ok: false,
        error: error === "not_open" || error === "changed" || error === "rate_limited" ? error : "not_found",
        ...(r?.retry_in !== undefined && r?.retry_in !== null ? { retry_in: num(r.retry_in) } : {}),
      };
    },
    async reofferLog(orderId, userId, label, detail) {
      await call(db, "automation_reoffer_log", { p_order: orderId, p_user: userId, p_label: label, p_detail: detail });
    },
    async agentWithdrawn(orderId, agentId) {
      return (await call<boolean>(db, "automation_agent_withdrawn", { p_order: orderId, p_agent: agentId })) === true;
    },
    async reofferCandidates(agentId, limit) {
      return (await call<string[]>(db, "automation_reoffer_candidates", { p_agent: agentId, p_limit: limit })) ?? [];
    },
    async reofferCandidatesLang(agentId, limit, languages) {
      return (await call<string[]>(db, "automation_reoffer_candidates_lang", { p_agent: agentId, p_limit: limit, p_languages: languages })) ?? [];
    },
    async zoneAgent(orderId) {
      const r = await call<ZoneAgent>(db, "automation_zone_agent", { p_order: orderId });
      return r?.zone_id ? r : null;
    },
    async zoneAssign(orderId, agentId, zoneId) {
      return ((await call<string>(db, "automation_zone_assign", { p_order: orderId, p_agent: agentId, p_zone: zoneId })) ?? "not_open") as ClaimResult;
    },
    async zoneCandidates(agentId, limit, languages) {
      return (await call<string[]>(db, "automation_zone_candidates", { p_agent: agentId, p_limit: limit, p_languages: languages })) ?? [];
    },
    async usageVideo(productId, conversationId) {
      const r = await call<UsageVideo>(db, "automation_usage_video", { p_product: productId, p_conversation: conversationId });
      return r?.url ? r : null;
    },
    async usageVideoOrder(orderId) {
      const r = await call<UsageVideo & { order_sent: boolean }>(db, "automation_usage_video_order", { p_order: orderId });
      return r?.url ? r : null;
    },
    async usageVideosOrder(orderId) {
      const r = await call<Array<UsageVideo & { order_sent: boolean }>>(db, "automation_usage_videos_order", { p_order: orderId });
      return (Array.isArray(r) ? r : []).filter((v) => !!v?.url);
    },
    async usageVideoMark(orderId) {
      return (await call<boolean>(db, "automation_usage_video_mark", { p_order: orderId })) === true;
    },
    async messageStatus(wamid) {
      return await call<string>(db, "automation_message_status", { p_wamid: wamid });
    },
    async dailyReport(day) {
      return (await call<Record<string, unknown>>(db, "automation_daily_report", { p_day: day })) ?? {};
    },
    async dailyReportV2(day) {
      try {
        return await call<Record<string, unknown>>(db, "automation_daily_report_v2", { p_day: day });
      } catch {
        // Before 105 (or on a report error): the tick falls back to the first report.
        return null;
      }
    },
    async invoiceFeedback(orderId, conversationId, status) {
      const r = await call<InvoiceFeedback & { ok: boolean }>(db, "wa_invoice_feedback", { p_order: orderId, p_conversation: conversationId, p_status: status });
      return r?.ok ? r : null;
    },
    async patchConversation(conversationId, patch) {
      await call(db, "wa_bot_update_conversation", { p_conversation: conversationId, p_patch: patch });
    },
    async markReportSent(day) {
      return (await call<boolean>(db, "automation_mark_report_sent", { p_day: day })) === true;
    },
  };
}
