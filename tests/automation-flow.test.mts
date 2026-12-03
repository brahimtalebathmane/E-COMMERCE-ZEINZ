/**
 * Automation track 1 — the owner's end-to-end scenarios, in test mode with
 * whitelisted numbers, on PGlite built from the real migrations, with the real
 * engine, runtime and handlers. Only WhatsApp, the model and the Next.js app
 * are fakes (the app fake applies status changes through change_order_status
 * + automation_after_agent_transition, as applyAutomationOrderAction does
 * through updateOrderStatusWithEffects).
 *
 *   1. Nouakchott: order → reminder after 5 min → confirm button → offered to
 *      two agents → both accept at once, one wins → no answer → postponed →
 *      delivered with a different amount → price in treasury and profit.
 *   2. Interior: station fee, no amount question, agent owes no cash, wallet payment.
 *   3. Cancelled by the agent with a reason (CancelledLead).
 *   +  switches off / number not whitelisted = the old behaviour.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { freshDb, insertProduct } from "./pglite/harness.mjs";
import { pgliteSupabase } from "./support/pglite-supabase.mts";
import { createBotStore, type BotDb } from "../supabase/functions/_shared/bot/store.ts";
import { runBot, type BotDeps } from "../supabase/functions/_shared/bot/engine.ts";
import type { AppClient, OrderActionInput } from "../supabase/functions/_shared/bot/types.ts";
import type { InteractiveMessage, Recipient, SendResult, TemplateMessage } from "../supabase/functions/_shared/provider/types.ts";
import { createAutomationRuntime, type AutomationRuntime } from "../supabase/functions/_shared/automation/runtime.ts";
import { createAutomationStore, type AutomationDb } from "../supabase/functions/_shared/automation/store.ts";
import { extendAutomation } from "../supabase/functions/_shared/automation/extend.ts";
import { encodePayload, interiorPlaces, interiorWilaya } from "../supabase/functions/_shared/automation/logic.ts";

type Db = Awaited<ReturnType<typeof freshDb>>;
let db: Db;
let productId = "";
let country = "";
let agentA = "";
let agentB = "";
const CUSTOMER = "22236000001";
const STRANGER = "22236000077";
const PHONE_A = "22236000101";
const PHONE_B = "22236000102";
let seq = 0;

type Sent = { kind: "text" | "image" | "interactive" | "template"; to: string; body: string; interactive?: InteractiveMessage; template?: TemplateMessage };
let sent: Sent[] = [];
let modelSteps: Anthropic.ContentBlock[][] = [];
let modelRequests: Anthropic.MessageCreateParamsNonStreaming[] = [];
let metaEvents: Array<{ orderId: string; event: string }> = [];
let alerts: string[] = [];
let runtime: AutomationRuntime;
let bot: BotDeps;

const ok = (): SendResult => ({ ok: true, providerMessageId: `p-${++seq}`, wamid: `wamid.out-${seq}`, status: "accepted" });
const text = (t: string) => ({ type: "text", text: t, citations: null }) as unknown as Anthropic.ContentBlock;
const tool = (name: string, input: Record<string, unknown>) => ({ type: "tool_use", id: `tu_${++seq}`, name, input }) as unknown as Anthropic.ContentBlock;
const message = (content: Anthropic.ContentBlock[]) =>
  ({
    id: `m_${++seq}`,
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content,
    stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }) as unknown as Anthropic.Message;

const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await q<T>(sql, params))[0];
const to = (r: Recipient) => r.phone ?? r.userId ?? "";

const provider = {
  name: "fake",
  async sendText(r: Recipient, body: string) {
    sent.push({ kind: "text", to: to(r), body });
    return ok();
  },
  async sendImage(r: Recipient, url: string, caption?: string) {
    sent.push({ kind: "image", to: to(r), body: `${url}|${caption}` });
    return ok();
  },
  async sendInteractive(r: Recipient, m: InteractiveMessage) {
    sent.push({ kind: "interactive", to: to(r), body: m.body, interactive: m });
    return ok();
  },
  async sendTemplate(r: Recipient, t: TemplateMessage) {
    sent.push({ kind: "template", to: to(r), body: t.name, template: t });
    return ok();
  },
};

async function changeStatus(orderId: string, target: string): Promise<{ ok: boolean; unchanged: boolean }> {
  const { status } = await one<{ status: string }>(`select status from public.orders where id = $1`, [orderId]);
  if (status === target) return { ok: true, unchanged: true };
  try {
    await db.query(`select public.change_order_status($1, $2, $3)`, [orderId, status, target]);
  } catch {
    return { ok: false, unchanged: false };
  }
  if (target === "confirmed") metaEvents.push({ orderId, event: "purchase" });
  if (target === "cancelled") metaEvents.push({ orderId, event: "cancel" });
  return { ok: true, unchanged: false };
}

const app: AppClient = {
  async createOrder(input) {
    // Same extras as createBotOrder (automation D): interior → station fee as our cost, wallet payment.
    const places = interiorPlaces([]);
    const wilaya = interiorWilaya(input.area, places);
    const fee = wilaya ? 100 : 0;
    // 102: the customer pays the product only; the station fee is our cost (delivery_cost).
    const total = 1200 * input.quantity;
    const { id } = await one<{ id: string }>(
      `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, unit_price, quantity, status, source,
         manual_sale_channel, wa_conversation_id, delivery_area, delivery_address, is_interior, station_fee, payment_state, delivery_cost)
       values ($1, $2, 'MRU', $3, $4, $5, 1200, $6, 'pending', 'manual', 'whatsapp', $7, $8, $9, $10, $11, $12, $11) returning id`,
      [productId, country, input.customerName, input.phone, total, input.quantity, input.conversationId, input.area, input.address,
        wilaya ? true : null, wilaya ? fee : null, wilaya ? "awaiting_payment" : null],
    );
    return { ok: true, orderId: id, unitPrice: 1200, total, currency: "MRU", ...(fee ? { stationFee: fee, wilaya } : {}) };
  },
  async leadSubmitted() {
    return { state: "sent" };
  },
  async notifyHandoff(i) {
    alerts.push(`handoff: ${i.reason}`);
  },
  async orderAction(i: OrderActionInput) {
    const target = i.action === "confirm" ? "confirmed" : i.action === "ship" ? "shipped" : "cancelled";
    const r = await changeStatus(i.orderId, target);
    if (!r.ok) return { ok: false, error: "conflict" };
    if (!r.unchanged && i.agentId) {
      await db.query(`select public.automation_after_agent_transition($1, $2, $3, $4)`, [i.orderId, i.agentId, target, i.cancelReason ?? null]);
    }
    return { ok: true, status: target, unchanged: r.unchanged };
  },
  async setPrice(i) {
    const { r } = await one<{ r: { ok: boolean } }>(`select public.order_set_price($1, $2, null, $3, $4) as r`, [i.orderId, i.total, i.agentId ?? null, i.source]);
    return { ok: r.ok };
  },
  async alert(i) {
    alerts.push(i.body);
  },
};

async function ingest(wa: string, body: string, extra: Record<string, unknown> = {}) {
  const at = new Date(Date.now() - 1000).toISOString();
  const { r } = await one<{ r: { conversation_id: string; message_id: string } }>(`select public.wa_ingest_message($1::jsonb) as r`, [
    JSON.stringify({ kind: "inbound", wa_id: wa, wamid: `wamid.in-${++seq}`, type: "text", text: body, sent_at: at, ...extra }),
  ]);
  return { conversationId: r.conversation_id, messageId: r.message_id, sentAt: at };
}

async function tap(wa: string, title: string, payload: string) {
  return ingest(wa, title, { type: "interactive", button_payload: payload });
}

const agentSays = async (phone: string, body: string, payload: string | null = null) => {
  const m = payload ? await tap(phone, body, payload) : await ingest(phone, body);
  return runtime.handlers.agentMessage({ conversationId: m.conversationId, messageId: m.messageId, waId: phone, payload });
};

before(async () => {
  db = await freshDb();
  productId = await insertProduct(db, { slug: "watch-auto", iso: "MR", price: 1500 });
  await db.query(`update public.products set bot_enabled = true, discount_price = 1200 where id = $1`, [productId]);
  // A shop rule with the «no discount» line the negotiation patch replaces (read once: rules are cached 60 s).
  await db.query(`insert into public.bot_rules (title, content) values ('الأسعار', '- لا تعطِ أي تخفيض أبداً، ولا تذكر سعراً سابقاً')`);
  country = (await one<{ c: string }>(`select country_id as c from public.products where id = $1`, [productId])).c;
  await db.query(`select public.treasury_go_live($1, current_date, '[{"name":"Bankily","type":"mobile_wallet"}]'::jsonb, 'Default', null, '[]'::jsonb)`, [country]);
  const agent = async (name: string, phone: string) =>
    (await one<{ id: string }>(
      `insert into public.treasury_parties (country_id, name, type, whatsapp_phone, default_delivery_fee, dispatch_enabled) values ($1, $2, 'delivery_agent', $3, 150, true) returning id`,
      [country, name, phone],
    )).id;
  agentA = await agent("Ali", PHONE_A);
  agentB = await agent("Sidi", PHONE_B);

  const { client } = pgliteSupabase(db);
  const botStore = createBotStore(client as unknown as BotDb);
  runtime = createAutomationRuntime({
    store: createAutomationStore(client as unknown as AutomationDb),
    db: client as unknown as AutomationDb,
    botStore,
    provider: provider as never,
    app,
    now: () => Date.now(),
    log: () => {},
    extend: extendAutomation,
  });
  bot = {
    store: botStore,
    model: {
      create: async (params) => {
        modelRequests.push(structuredClone(params));
        return message(modelSteps.shift() ?? [text("حسناً")]);
      },
    },
    provider: provider as never,
    app,
    sleep: async () => {},
    now: () => Date.now(),
    newId: () => crypto.randomUUID(),
    log: () => {},
    automation: runtime.engine,
  };
});

after(async () => {
  await db.close();
});

beforeEach(async () => {
  sent = [];
  metaEvents = [];
  alerts = [];
  modelRequests = [];
  await db.query(`update public.bot_settings set enabled = true, whitelist_mode = true, whitelist_numbers = $1, debounce_seconds = 0`, [[CUSTOMER, STRANGER, PHONE_A, PHONE_B]]);
  await db.query(`update public.automation_settings set test_mode = true, confirm_buttons_enabled = true, confirm_reminders_enabled = true,
                    interior_fee_enabled = true, agents_dispatch_enabled = true, agents_dispatch_enabled_at = now() - interval '1 hour'`);
  await db.query(`update public.treasury_parties set is_available = false where type = 'delivery_agent'`);
  // Every order of a previous scenario is out of the way of this one.
  await db.query(`update public.orders set deleted_at = now() where deleted_at is null`);
  await runtime.handlers.tick(); // settings cache refresh
  sent = [];
});

/** A clean chat for the customer, then one new message from them. */
async function freshChat(body: string) {
  await db.query("delete from public.wa_messages where conversation_id in (select id from public.wa_conversations where wa_id = $1)", [CUSTOMER]);
  await db.query("update public.wa_conversations set bot_last_input_at = null where wa_id = $1", [CUSTOMER]);
  return ingest(CUSTOMER, body);
}

/** Customer sends the area, the bot creates the order: the summary goes with the two buttons. */
async function orderFrom(wa: string, area: string) {
  await db.query(`delete from public.wa_messages where conversation_id in (select id from public.wa_conversations where wa_id = $1)`, [wa]);
  await db.query(`update public.wa_conversations set bot_last_input_at = null, area = null where wa_id = $1`, [wa]);
  const m = await ingest(wa, area);
  modelSteps = [[tool("create_order", { product_id: productId, quantity: 1, area, summary_confirmed: true })], [text("*شكراً لتأكيد طلبك* ✅")]];
  const r = await runBot(m, bot);
  const order = await one<{ id: string; confirm_state: string | null; total_price: string; delivery_cost: string | null }>(
    `select id, confirm_state, total_price, delivery_cost from public.orders where wa_conversation_id = $1 and deleted_at is null order by created_at desc limit 1`,
    [m.conversationId],
  );
  return { ...m, run: r, orderId: order.id, order };
}

async function bothAgentsStart() {
  assert.equal(await agentSays(PHONE_A, "بدء"), "available");
  assert.equal(await agentSays(PHONE_B, "start"), "available");
  sent = [];
}

test("scenario 1 — Nouakchott: reminder, confirm, two agents race, no answer, postponed, delivered with another amount", async () => {
  const o = await orderFrom(CUSTOMER, "عرفات");
  assert.equal(o.run.outcome, "replied");
  const summary = sent.find((s) => s.kind === "interactive" && s.to === CUSTOMER);
  assert.ok(summary, "summary sent with buttons");
  assert.match(summary.body, /ملخص طلبك[\s\S]*1200 أوقية[\s\S]*عرفات/);
  assert.deepEqual(summary.interactive?.type === "buttons" ? summary.interactive.buttons.map((b) => b.title) : [], ["تأكيد الطلب ✅", "تعديل الطلب"]);
  assert.equal(sent.some((s) => s.kind === "text" && s.body.includes("شكراً لتأكيد طلبك")), false, "the summary replaced the bot's text");
  assert.equal(o.order.confirm_state, "awaiting");

  // 5 minutes without an answer → the first reminder, same buttons.
  await db.query(`update public.orders set confirm_sent_at = now() - interval '6 minutes' where id = $1`, [o.orderId]);
  sent = [];
  // Netlify may fire the minute tick more than once at the same time: the reminder still goes once.
  await Promise.all([runtime.handlers.tick(), runtime.handlers.tick()]);
  assert.equal(sent.filter((s) => s.to === CUSTOMER).length, 1, "one reminder despite two overlapping ticks");
  const reminder = sent.find((s) => s.to === CUSTOMER);
  assert.ok(reminder && reminder.kind === "interactive" && reminder.body.includes("تذكير"), "reminder 1");
  assert.equal((await one<{ s: string }>(`select confirm_state as s from public.orders where id = $1`, [o.orderId])).s, "reminded_1");

  // The customer taps «تأكيد الطلب ✅»: confirmed through the status path (Purchase).
  await bothAgentsStart();
  const okId = encodePayload({ kind: "confirm", orderId: o.orderId, choice: "ok" });
  assert.equal(await runtime.handlers.button({ conversationId: o.conversationId, waId: CUSTOMER, payload: okId }), "confirmed");
  assert.equal(await runtime.handlers.button({ conversationId: o.conversationId, waId: CUSTOMER, payload: okId }), "already_confirmed", "a second tap changes nothing");
  assert.deepEqual(metaEvents, [{ orderId: o.orderId, event: "purchase" }]);

  // The tick offers it to both available agents: product and destination only, never the phone.
  sent = [];
  await runtime.handlers.tick();
  const offers = sent.filter((s) => s.kind === "interactive" && s.body.includes("طلب جديد"));
  assert.deepEqual(offers.map((s) => s.to).sort(), [PHONE_A, PHONE_B]);
  assert.ok(offers.every((s) => !s.body.includes("36000001")), "no customer number in the offer");

  // Both accept at the same time: one wins.
  sent = [];
  const acc = encodePayload({ kind: "agent", orderId: o.orderId, action: "acc" });
  const results = await Promise.all([agentSays(PHONE_A, "أقبل الطلب", acc), agentSays(PHONE_B, "أقبل الطلب", acc)]);
  assert.deepEqual([...results].sort(), ["taken", "won"]);
  const winnerPhone = results[0] === "won" ? PHONE_A : PHONE_B;
  const loserPhone = winnerPhone === PHONE_A ? PHONE_B : PHONE_A;
  const winnerId = winnerPhone === PHONE_A ? agentA : agentB;
  assert.ok(sent.some((s) => s.to === loserPhone && s.body.includes("أخذه مندوب آخر")));
  const details = sent.find((s) => s.to === winnerPhone && s.kind === "interactive");
  assert.ok(details && details.body.includes("+22236000001") && details.interactive?.type === "list", "full details + status list");

  // «لم يرد»: one call attempt, the customer is told.
  sent = [];
  assert.equal(await agentSays(winnerPhone, "لم يرد", encodePayload({ kind: "agent", orderId: o.orderId, action: "na" })), "no_answer");
  assert.ok(sent.some((s) => s.to === CUSTOMER && s.body.includes("المندوب يحاول الاتصال بك")));
  assert.equal(Number((await one<{ n: number }>(`select call_attempts as n from public.orders where id = $1`, [o.orderId])).n), 1);

  // «مؤجل» → tomorrow 09:00; when it is due, the details go again to the same agent.
  assert.equal(await agentSays(winnerPhone, "مؤجل", encodePayload({ kind: "agent", orderId: o.orderId, action: "pp" })), "postpone_menu");
  assert.equal(await agentSays(winnerPhone, "غداً صباحاً", encodePayload({ kind: "agent_postpone", orderId: o.orderId, option: 2 })), "postponed");
  const pp = await one<{ s: string; u: Date }>(`select delivery_state as s, postponed_until as u from public.orders where id = $1`, [o.orderId]);
  assert.equal(pp.s, "postponed");
  assert.equal(new Date(pp.u).getUTCHours(), 9);
  await db.query(`update public.orders set postponed_until = now() - interval '1 minute' where id = $1`, [o.orderId]);
  sent = [];
  await runtime.handlers.tick();
  assert.ok(sent.some((s) => s.to === winnerPhone && s.body.includes("موعد الطلب المؤجل")));

  // «تم التسليم» with a different amount typed in Arabic digits.
  sent = [];
  assert.equal(await agentSays(winnerPhone, "تم التسليم", encodePayload({ kind: "agent", orderId: o.orderId, action: "dl" })), "amount_question");
  assert.ok(sent.some((s) => s.body.includes("المبلغ: *1200 أوقية*")));
  assert.equal(await agentSays(winnerPhone, "مبلغ مختلف", encodePayload({ kind: "agent", orderId: o.orderId, action: "amt_diff" })), "ask_amount");
  assert.equal(await agentSays(winnerPhone, "كذا"), "retry", "not a number: asked again");
  assert.equal(await agentSays(winnerPhone, "١٣٠٠ أوقية"), "confirm_amount");
  assert.equal(await agentSays(winnerPhone, "تأكيد", encodePayload({ kind: "agent_amount", orderId: o.orderId, amount: 1300 })), "delivered");
  assert.equal(await agentSays(winnerPhone, "تأكيد", encodePayload({ kind: "agent_amount", orderId: o.orderId, amount: 1300 })), "stale", "repeated tap");

  const row = await one<Record<string, unknown>>(`select status, delivery_state, total_price::float, unit_price::float, delivery_cost::float, delivery_agent_id from public.orders where id = $1`, [o.orderId]);
  assert.deepEqual(row, { status: "shipped", delivery_state: "delivered", total_price: 1300, unit_price: 1300, delivery_cost: 150, delivery_agent_id: winnerId });
  const hist = await one<{ a: string }>(`select changed_by_agent_id as a from public.order_status_history where order_id = $1 and new_status = 'shipped'`, [o.orderId]);
  assert.equal(hist.a, winnerId);
  const change = await one<Record<string, unknown>>(`select old_total::float, new_total::float, source, changed_by_agent_id from public.order_price_changes where order_id = $1`, [o.orderId]);
  assert.deepEqual(change, { old_total: 1200, new_total: 1300, source: "agent", changed_by_agent_id: winnerId });
  // Treasury: the agent owes the new amount; profit reads total_price and delivery_cost.
  const due = await one<Record<string, unknown>>(`select kind, total_price::float, delivery_cost::float from public.treasury_unsettled_orders where order_id = $1`, [o.orderId]);
  assert.deepEqual(due, { kind: "sale", total_price: 1300, delivery_cost: 150 });
  const held = await one<{ c: number }>(`select cash_held::float as c from public.treasury_agent_holdings where party_id = $1`, [winnerId]);
  assert.equal(held.c, 1300);
  // Purchase was already sent at confirmation: the difference is logged, never re-sent.
  assert.deepEqual(metaEvents.map((e) => e.event), ["purchase"]);
});

test("scenario 2 — interior: station fee, no amount question, the agent owes no cash, wallet payment", async () => {
  const o = await orderFrom(CUSTOMER, "كيفة");
  assert.equal(Number(o.order.total_price), 1200, "the customer pays the product only (102)");
  assert.equal(Number(o.order.delivery_cost), 100, "the station fee is our cost");
  const summary = sent.find((s) => s.kind === "interactive" && s.to === CUSTOMER);
  assert.match(summary?.body ?? "", /\*1200 أوقية\*/);
  assert.ok(!/رسوم المحطة|1 إلى 3 أيام/.test(summary?.body ?? ""), "no fee, no days");
  assert.match(summary?.body ?? "", /سيتم إيصال طلبك إلى محطة النقل خلال ساعات/);

  await bothAgentsStart();
  assert.equal(await runtime.handlers.button({ conversationId: o.conversationId, waId: CUSTOMER, payload: encodePayload({ kind: "confirm", orderId: o.orderId, choice: "ok" }) }), "confirmed");
  await runtime.handlers.tick();
  sent = [];
  assert.equal(await agentSays(PHONE_A, "أقبل", encodePayload({ kind: "agent", orderId: o.orderId, action: "acc" })), "won");
  assert.ok(sent.some((s) => s.to === PHONE_A && s.body.includes("رسوم المحطة") && s.body.includes("لا تستلم المبلغ")));
  sent = [];
  assert.equal(await agentSays(PHONE_A, "تم التسليم", encodePayload({ kind: "agent", orderId: o.orderId, action: "dl" })), "delivered", "no amount question");
  assert.ok(!sent.some((s) => s.body.includes("المبلغ:")));
  const cost = await one<{ c: number; t: number }>(`select delivery_cost::float as c, total_price::float as t from public.orders where id = $1`, [o.orderId]);
  assert.deepEqual(cost, { c: 250, t: 1200 }, "delivery_cost = agent fee 150 + station fee 100");
  const due = await one<{ kind: string }>(`select kind from public.treasury_unsettled_orders where order_id = $1`, [o.orderId]);
  assert.equal(due.kind, "return_fee", "fee-only line: the agent owes no cash");
  const held = await one<{ c: number }>(`select coalesce(sum(cash_held), 0)::float as c from public.treasury_agent_holdings where party_id = $1`, [agentA]);
  assert.equal(held.c, 0);
  const account = (await one<{ id: string }>(`select id from public.treasury_accounts where name = 'Bankily'`)).id;
  const pay = await one<{ r: { ok: boolean } }>(`select public.order_confirm_wallet_payment($1, $2) as r`, [o.orderId, account]);
  assert.equal(pay.r.ok, true);
  assert.equal((await one<{ s: string }>(`select payment_state as s from public.orders where id = $1`, [o.orderId])).s, "paid");
});

test("scenario 3 — cancelled by the agent with a reason (CancelledLead), a late tap is refused", async () => {
  const o = await orderFrom(CUSTOMER, "تفرغ زينة");
  await bothAgentsStart();
  await runtime.handlers.button({ conversationId: o.conversationId, waId: CUSTOMER, payload: encodePayload({ kind: "confirm", orderId: o.orderId, choice: "ok" }) });
  await runtime.handlers.tick();
  assert.equal(await agentSays(PHONE_B, "أقبل", encodePayload({ kind: "agent", orderId: o.orderId, action: "acc" })), "won");
  assert.equal(await agentSays(PHONE_A, "أقبل", encodePayload({ kind: "agent", orderId: o.orderId, action: "acc" })), "taken");
  assert.equal(await agentSays(PHONE_A, "ملغي", encodePayload({ kind: "agent", orderId: o.orderId, action: "cx" })), "not_yours");
  assert.equal(await agentSays(PHONE_B, "ملغي", encodePayload({ kind: "agent", orderId: o.orderId, action: "cx" })), "cancel_menu");
  assert.equal(await agentSays(PHONE_B, "السعر", encodePayload({ kind: "agent_cancel", orderId: o.orderId, reason: "price" })), "cancelled");
  assert.equal(await agentSays(PHONE_B, "تم التسليم", encodePayload({ kind: "agent", orderId: o.orderId, action: "dl" })), "stale");
  const row = await one<Record<string, unknown>>(`select status, delivery_state, cancel_reason from public.orders where id = $1`, [o.orderId]);
  assert.deepEqual(row, { status: "cancelled", delivery_state: "cancelled", cancel_reason: "price" });
  assert.deepEqual(metaEvents.map((e) => e.event), ["purchase", "cancel"]);
});

test("no agent available: the team is alerted; the edit button flags the chat", async () => {
  const o = await orderFrom(CUSTOMER, "عرفات");
  assert.equal(await runtime.handlers.button({ conversationId: o.conversationId, waId: CUSTOMER, payload: encodePayload({ kind: "confirm", orderId: o.orderId, choice: "edit" }) }), "edit_requested");
  const c = await one<{ n: boolean }>(`select needs_attention as n from public.wa_conversations where id = $1`, [o.conversationId]);
  assert.equal(c.n, true);
  const o2 = await orderFrom(CUSTOMER, "لكصر");
  await changeStatus(o2.orderId, "confirmed");
  await runtime.handlers.tick();
  assert.ok(alerts.some((a) => a.includes("لا يوجد مندوب متاح")));
});

test("test mode: a number not on the whitelist gets exactly the old reply; switches off = old behaviour", async () => {
  await db.query(`update public.bot_settings set whitelist_mode = false`);
  await db.query(`update public.bot_settings set whitelist_numbers = $1`, [[CUSTOMER, PHONE_A, PHONE_B]]);
  await runtime.handlers.tick();
  sent = [];
  const stranger = await orderFrom(STRANGER, "عرفات");
  assert.equal(stranger.run.outcome, "replied");
  assert.deepEqual(sent.filter((s) => s.to === STRANGER).map((s) => [s.kind, s.body]), [["text", "*شكراً لتأكيد طلبك* ✅"]]);
  assert.equal(stranger.order.confirm_state, null);

  await db.query(`update public.automation_settings set confirm_buttons_enabled = false, confirm_reminders_enabled = false, interior_fee_enabled = false, agents_dispatch_enabled = false`);
  await db.query(`update public.bot_settings set whitelist_mode = true`);
  await runtime.handlers.tick();
  sent = [];
  const off = await orderFrom(CUSTOMER, "عرفات");
  assert.deepEqual(sent.filter((s) => s.to === CUSTOMER).map((s) => s.kind), ["text"]);
  assert.equal(off.order.confirm_state, null);
  assert.equal(await agentSays(PHONE_A, "بدء"), "agents_off", "agents are not handled while dispatch is off");
});

test("G — daily report: sent to the owner once, at the hour, only while the switch is on", async () => {
  const hour = new Date().getUTCHours();
  await db.query(`update public.automation_settings set daily_report_enabled = false, owner_report_phone = $1, daily_report_hour = $2, last_report_on = null`, [CUSTOMER, hour]);
  await runtime.handlers.tick();
  assert.equal(sent.filter((s) => s.body.includes("ملخص اليوم")).length, 0, "off");
  await db.query(`update public.automation_settings set daily_report_enabled = true, daily_report_hour = $1`, [Math.min(hour + 1, 23)]);
  if (hour < 23) {
    await runtime.handlers.tick();
    assert.equal(sent.filter((s) => s.body.includes("ملخص اليوم")).length, 0, "not yet");
  }
  await db.query(`update public.automation_settings set daily_report_hour = $1`, [hour]);
  const r1 = await runtime.handlers.tick();
  await runtime.handlers.tick();
  const reports = sent.filter((s) => s.body.includes("ملخص اليوم"));
  assert.equal(reports.length, 1, JSON.stringify(r1));
  assert.equal(reports[0].to, CUSTOMER);
  assert.match(reports[0].body, /الطلبات: \d+ — مؤكدة \d+/);
  await db.query(`update public.automation_settings set daily_report_enabled = false, owner_report_phone = null, last_report_on = null`);
});

test("C — negotiation: the tool decides from the database, the rules are patched, the agreed price is saved (never below the last price)", async () => {
  await db.query(`update public.products set bot_last_price = 1100 where id = $1`, [productId]);
  await db.query(`update public.automation_settings set bot_negotiation_enabled = false`);
  await runtime.handlers.tick();
  // Switch off: no tool, rules untouched.
  let m = await freshChat("غالي");
  modelSteps = [[text("السعر 1200 أوقية مع ضمان")]];
  const first = await runBot(m, bot);
  assert.equal(first.outcome, "replied", JSON.stringify(first));
  assert.equal(modelRequests[0].tools?.some((t) => t.name === "check_price_offer"), false);

  await db.query(`update public.automation_settings set bot_negotiation_enabled = true`);
  await runtime.handlers.tick();
  modelRequests = [];
  m = await freshChat("نعطيك 1000");
  modelSteps = [[tool("check_price_offer", { product_id: productId, offered_price: 1000 })], [text("آخر سعر لدينا 1100 أوقية")]];
  assert.equal((await runBot(m, bot)).outcome, "replied");
  const req = modelRequests[0];
  assert.ok(req.tools?.some((t) => t.name === "check_price_offer"), "tool offered while on");
  const system = JSON.stringify(req.system);
  assert.ok(system.includes("التفاوض على السعر") && system.includes("إلا ما تعيده الأداة check_price_offer"), "rules patched");
  const toolResult = JSON.stringify(modelRequests[1].messages.at(-1));
  assert.match(toolResult, /say_last_price/);
  assert.match(toolResult, /1100/);

  m = await freshChat("طيب 1150");
  modelSteps = [[tool("check_price_offer", { product_id: productId, offered_price: 1150 })], [text("تم، السعر 1150 أوقية")]];
  await runBot(m, bot);
  const conv = (await one<{ id: string }>(`select id from public.wa_conversations where wa_id = $1`, [CUSTOMER])).id;
  const agreed = await one<{ p: string }>(`select public.wa_negotiation_agreed_price($1, $2) as p`, [conv, productId]);
  assert.equal(Number(agreed.p), 1150);
  m = await freshChat("500");
  modelSteps = [[tool("check_price_offer", { product_id: productId, offered_price: 500 })], [text("السعر 1200")]];
  await runBot(m, bot);
  assert.match(JSON.stringify(modelRequests.at(-1)?.messages.at(-1)), /hold_price/);
  const after = await one<{ p: string }>(`select public.wa_negotiation_agreed_price($1, $2) as p`, [conv, productId]);
  assert.equal(Number(after.p), 1150, "a low offer never lowers the agreed price");
  await db.query(`update public.automation_settings set bot_negotiation_enabled = false`);
  await db.query(`update public.products set bot_last_price = null where id = $1`, [productId]);
});
