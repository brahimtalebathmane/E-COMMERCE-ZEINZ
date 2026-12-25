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
import { ensureOwner, freshDb, insertProduct, OWNER_ID } from "./pglite/harness.mjs";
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
/** More customers (one open order per chat): whitelisted in beforeEach. */
const CUSTOMERS = ["22236000003", "22236000004", "22236000005"];
let seq = 0;
/** The fake WhatsApp reports a video as sent after 30 ms (false: never, the summary waits out its limit). */
let videoStatusComes = true;

type Sent = { kind: "text" | "image" | "interactive" | "template" | "video"; to: string; body: string; interactive?: InteractiveMessage; template?: TemplateMessage };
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
  async sendVideo(r: Recipient, v: { url: string; mediaId?: string | null }, caption?: string) {
    sent.push({ kind: "video", to: to(r), body: `${v.url}|${caption}` });
    const res = ok();
    if (videoStatusComes) setTimeout(() => void db.query(`select public.wa_apply_message_status($1, null, 'sent', now(), null)`, [res.wamid]).catch(() => undefined), 30);
    return res;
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
    // As createBotOrder: the price agreed by check_price_offer (never for the interior, 104).
    const deal = wilaya ? null : (await one<{ p: string | null }>(`select public.wa_negotiation_agreed_price($1, $2) as p`, [input.conversationId, productId])).p;
    const unit = deal !== null && Number(deal) > 0 && Number(deal) < 1200 ? Number(deal) : 1200;
    // 102: the customer pays the product only; the station fee is our cost (delivery_cost).
    const total = unit * input.quantity;
    const { id } = await one<{ id: string }>(
      `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, unit_price, quantity, status, source,
         manual_sale_channel, wa_conversation_id, delivery_area, delivery_address, is_interior, station_fee, payment_state, delivery_cost)
       values ($1, $2, 'MRU', $3, $4, $5, $13, $6, 'pending', 'manual', 'whatsapp', $7, $8, $9, $10, $11, $12, $11) returning id`,
      [productId, country, input.customerName, input.phone, total, input.quantity, input.conversationId, input.area, input.address,
        wilaya ? true : null, wilaya ? fee : null, wilaya ? "awaiting_payment" : null, unit],
    );
    return { ok: true, orderId: id, unitPrice: unit, total, currency: "MRU", ...(fee ? { stationFee: fee, wilaya } : {}) };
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
  await ensureOwner(db);
  productId = await insertProduct(db, { slug: "watch-auto", iso: "MR", price: 1500 });
  await db.query(`update public.products set bot_enabled = true, discount_price = 1200 where id = $1`, [productId]);
  // A shop rule with the «no discount» line the negotiation patch replaces (read once: rules are cached 60 s).
  await db.query(`insert into public.bot_rules (title, content) values ('الأسعار', '- لا تعطِ أي تخفيض أبداً، ولا تذكر سعراً سابقاً')`);
  country = (await one<{ c: string }>(`select country_id as c from public.products where id = $1`, [productId])).c;
  await db.query(`select public.treasury_go_live($1, current_date, '[{"name":"Bankily","type":"mobile_wallet"}]'::jsonb, 'Default', null, '[]'::jsonb, p_user => '${OWNER_ID}')`, [country]);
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
    siteUrl: "https://example.test",
    videoWaitMs: 400,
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
  await db.query(`update public.bot_settings set enabled = true, whitelist_mode = true, whitelist_numbers = $1, debounce_seconds = 0`, [[CUSTOMER, STRANGER, PHONE_A, PHONE_B, ...CUSTOMERS]]);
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

/** The body, button titles and ids of the last buttons message sent to this number. */
function lastButtons(phone: string): { body: string; titles: string[]; ids: string[] } {
  const m = [...sent].reverse().find((s) => s.to === phone && s.kind === "interactive" && s.interactive?.type === "buttons");
  assert.ok(m, `buttons to ${phone}`);
  const b = m.interactive?.type === "buttons" ? m.interactive.buttons : [];
  return { body: m.body, titles: b.map((x) => x.title), ids: b.map((x) => x.id) };
}

/** The wamid of the last message about this order sent to this agent (to reply to it). */
async function agentWamid(phone: string, orderId: string): Promise<string> {
  const r = await one<{ w: string }>(
    `select l.wamid as w from public.agent_message_links l join public.treasury_parties p on p.id = l.agent_id
      where p.whatsapp_phone = $1 and l.order_id = $2 order by l.created_at desc limit 1`,
    [phone, orderId],
  );
  assert.ok(r?.w, "linked message");
  return r.w;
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

  // «مؤجل» → the agent types the day and time (103); confirmed by a button naming the order.
  sent = [];
  assert.equal(await agentSays(winnerPhone, "مؤجل", encodePayload({ kind: "agent", orderId: o.orderId, action: "pp" })), "ask_date");
  assert.ok(sent.some((s) => s.to === winnerPhone && s.body.includes("متى؟ اكتب اليوم والوقت")));
  sent = [];
  assert.equal(await agentSays(winnerPhone, "غدوه 9 الصبح"), "confirm_date");
  const ask = lastButtons(winnerPhone);
  assert.match(ask.body, /^تأجيل #A\d+، /);
  assert.deepEqual(ask.titles, ["تأكيد", "تعديل", "ليس هذا الطلب"]);
  assert.equal(await agentSays(winnerPhone, "تأكيد", ask.ids[0]), "postponed");
  const pp = await one<{ s: string; u: Date }>(`select delivery_state as s, postponed_until as u from public.orders where id = $1`, [o.orderId]);
  assert.equal(pp.s, "postponed");
  assert.equal(new Date(pp.u).getUTCHours(), 9);
  await db.query(`update public.orders set postponed_until = now() - interval '1 minute' where id = $1`, [o.orderId]);
  sent = [];
  alerts = [];
  await Promise.all([runtime.handlers.tick(), runtime.handlers.tick()]);
  assert.equal(sent.filter((s) => s.to === winnerPhone && s.body.includes("موعد الطلب المؤجل")).length, 1, "re-sent once despite two ticks");
  assert.equal(alerts.filter((a) => a.includes("حان موعد الطلب المؤجل")).length, 1, "the team is told once");

  // «تم التسليم» (116): the amount and «how did the customer pay?»; a different amount typed in Arabic digits.
  sent = [];
  assert.equal(await agentSays(winnerPhone, "تم التسليم", encodePayload({ kind: "agent", orderId: o.orderId, action: "dl" })), "ask_payment");
  assert.ok(sent.some((s) => s.body.includes("المبلغ: *1200 أوقية*")));
  assert.deepEqual(lastButtons(winnerPhone).titles, ["Bankily", "مبلغ مختلف"], "the treasury accounts, then «مبلغ مختلف»");
  assert.equal(await agentSays(winnerPhone, "مبلغ مختلف", encodePayload({ kind: "agent", orderId: o.orderId, action: "amt_diff" })), "ask_amount");
  assert.equal(await agentSays(winnerPhone, "كذا"), "retry", "not a number: asked again");
  assert.equal(await agentSays(winnerPhone, "١٣٠٠ أوقية"), "confirm_amount");
  sent = [];
  assert.equal(await agentSays(winnerPhone, "تأكيد", encodePayload({ kind: "agent_amount", orderId: o.orderId, amount: 1300 })), "ask_payment", "the new amount, then how the customer paid");
  assert.ok(sent.some((s) => s.body.includes("المبلغ: *1300 أوقية*")));
  const payWith = lastButtons(winnerPhone);
  alerts = [];
  assert.equal(await agentSays(winnerPhone, "Bankily", payWith.ids[0]), "delivered");
  assert.ok(alerts.some((a) => a.startsWith("✅ تم تسليم #") && a.includes("1300 أوقية (Bankily)")), alerts.join(" | "));
  assert.equal(await agentSays(winnerPhone, "Bankily", payWith.ids[0]), "stale", "repeated tap");
  assert.equal(await agentSays(winnerPhone, "تأكيد", encodePayload({ kind: "agent_amount", orderId: o.orderId, amount: 1300 })), "stale", "a late amount tap");

  const row = await one<Record<string, unknown>>(`select status, delivery_state, total_price::float, unit_price::float, delivery_cost::float, delivery_agent_id from public.orders where id = $1`, [o.orderId]);
  assert.deepEqual(row, { status: "shipped", delivery_state: "delivered", total_price: 1300, unit_price: 1300, delivery_cost: 150, delivery_agent_id: winnerId });
  const hist = await one<{ a: string }>(`select changed_by_agent_id as a from public.order_status_history where order_id = $1 and new_status = 'shipped'`, [o.orderId]);
  assert.equal(hist.a, winnerId);
  const change = await one<Record<string, unknown>>(`select old_total::float, new_total::float, source, changed_by_agent_id from public.order_price_changes where order_id = $1`, [o.orderId]);
  assert.deepEqual(change, { old_total: 1200, new_total: 1300, source: "agent", changed_by_agent_id: winnerId });
  // Treasury (116): the money is on the chosen account at once; the agent only has his fee to receive.
  const collected = await one<Record<string, unknown>>(
    `select t.amount::float, a.name from public.treasury_transactions t join public.treasury_accounts a on a.id = t.account_id
      where t.order_id = $1 and t.kind = 'collection'`, [o.orderId]);
  assert.deepEqual(collected, { amount: 1300, name: "Bankily" });
  const due = await one<Record<string, unknown>>(`select kind, total_price::float, delivery_cost::float from public.treasury_unsettled_orders where order_id = $1`, [o.orderId]);
  assert.deepEqual(due, { kind: "return_fee", total_price: 1300, delivery_cost: 150 });
  const held = await one<{ c: number }>(`select coalesce(sum(cash_held), 0)::float as c from public.treasury_agent_holdings where party_id = $1`, [winnerId]);
  assert.equal(held.c, 0, "no cash left with the agent");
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
  // 119: no amount question; the agent says which account the wallet payment reached, or «لم يدفع بعد».
  const interiorAsk = lastButtons(PHONE_A);
  assert.ok(!interiorAsk.titles.includes("مبلغ مختلف"), "no amount question");
  assert.ok(interiorAsk.titles.includes("لم يدفع بعد"));
  const cost = await one<{ c: number; t: number }>(`select delivery_cost::float as c, total_price::float as t from public.orders where id = $1`, [o.orderId]);
  assert.deepEqual(cost, { c: 250, t: 1200 }, "delivery_cost = agent fee 150 + station fee 100");
  const due = await one<{ kind: string }>(`select kind from public.treasury_unsettled_orders where order_id = $1`, [o.orderId]);
  assert.equal(due.kind, "interior_payment", "119: the wallet payment waits for confirmation; the agent owes no cash");
  const held = await one<{ c: number }>(`select coalesce(sum(cash_held), 0)::float as c from public.treasury_agent_holdings where party_id = $1`, [agentA]);
  assert.equal(held.c, 0);
  const account = (await one<{ id: string }>(`select id from public.treasury_accounts where name = 'Bankily'`)).id;
  const pay = await one<{ r: { ok: boolean } }>(`select public.order_confirm_wallet_payment($1, $2) as r`, [o.orderId, account]);
  assert.equal(pay.r.ok, true);
  assert.equal((await one<{ s: string }>(`select payment_state as s from public.orders where id = $1`, [o.orderId])).s, "paid");
  const paidDue = await one<{ kind: string }>(`select kind from public.treasury_unsettled_orders where order_id = $1`, [o.orderId]);
  assert.equal(paidDue.kind, "return_fee", "once paid, only the agent's fee is left");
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
  sent = [];
  assert.equal(await agentSays(PHONE_B, "السعر", encodePayload({ kind: "agent_cancel", orderId: o.orderId, reason: "price" })), "cancelled");
  assert.ok(sent.some((s) => s.to === PHONE_B && s.body.includes("اكتب ملاحظة قصيرة عن سبب الإلغاء")));
  assert.equal(await agentSays(PHONE_B, "قال إن السعر أغلى من السوق"), "note_saved");
  assert.equal(await agentSays(PHONE_B, "تم التسليم", encodePayload({ kind: "agent", orderId: o.orderId, action: "dl" })), "stale");
  const row = await one<Record<string, unknown>>(`select status, delivery_state, cancel_reason, cancel_source, cancel_note from public.orders where id = $1`, [o.orderId]);
  assert.deepEqual(row, { status: "cancelled", delivery_state: "cancelled", cancel_reason: "price", cancel_source: "agent", cancel_note: "قال إن السعر أغلى من السوق" });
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
  // 105: the rebuilt report — open problems and the link to the panel page.
  assert.match(reports[0].body, /مشاكل مفتوحة|لا مشاكل مفتوحة/);
  assert.match(reports[0].body, /\/admin\/whatsapp\/report\?day=\d{4}-\d{2}-\d{2}/);
  await db.query(`update public.automation_settings set daily_report_enabled = false, owner_report_phone = null, last_report_on = null`);
});

/** A clean chat with no place, no language and no negotiation for this number. */
async function cleanNegotiationChat(wa: string, body: string, language: string | null = null) {
  await db.query(`delete from public.wa_messages where conversation_id in (select id from public.wa_conversations where wa_id = $1)`, [wa]);
  await db.query(`delete from public.wa_negotiations where conversation_id in (select id from public.wa_conversations where wa_id = $1)`, [wa]);
  await db.query(`update public.wa_conversations set bot_last_input_at = null, area = null, language = $2 where wa_id = $1`, [wa, language]);
  const m = await ingest(wa, body);
  await db.query(`update public.wa_conversations set language = $2 where id = $1`, [m.conversationId, language]);
  return m;
}

/** The next customer turn in the same chat (the previous answer is older). */
async function nextTurn(wa: string, body: string) {
  await db.query(`update public.wa_messages set sent_at = sent_at - interval '1 minute' where conversation_id in (select id from public.wa_conversations where wa_id = $1)`, [wa]);
  return ingest(wa, body);
}

const lastToolResult = () => JSON.stringify(modelRequests.at(-1)?.messages.at(-1));

test("C — negotiation (104): asked where first, a discount with its reason recorded on the order, interior none, once per chat, French", async () => {
  await db.query(`update public.products set bot_last_price = 1100 where id = $1`, [productId]);
  await db.query(`update public.automation_settings set bot_negotiation_enabled = false`);
  await runtime.handlers.tick();
  // Switch off: no tool, rules untouched.
  let m = await cleanNegotiationChat(CUSTOMER, "واعر");
  modelSteps = [[text("السعر 1200 أوقية مع ضمان")]];
  assert.equal((await runBot(m, bot)).outcome, "replied");
  assert.equal(modelRequests.at(-1)?.tools?.some((t) => t.name === "check_price_offer"), false);

  await db.query(`update public.automation_settings set bot_negotiation_enabled = true`);
  await runtime.handlers.tick();
  try {
    // Arabic, Nouakchott: «واعر» → asked where → «عرفات» → the reason, the order at 1100, the summary at 1100.
    modelRequests = [];
    m = await cleanNegotiationChat(CUSTOMER, "واعر");
    modelSteps = [[tool("check_price_offer", { product_id: productId })], [text("أين أنت؟ في نواكشوط أم في الداخل؟ حتى أعرف هل أستطيع أن أخفض لك السعر")]];
    await runBot(m, bot);
    const system = JSON.stringify(modelRequests[0].system);
    assert.ok(system.includes("ask_location") && system.includes("اسم المكان يعني التأكيد"), "the 104 rule text");
    assert.match(lastToolResult(), /ask_location/);
    assert.match(lastToolResult(), /أين أنت؟ في نواكشوط أم في الداخل؟ حتى أعرف هل أستطيع أن أخفض لك السعر/);

    sent = [];
    m = await nextTurn(CUSTOMER, "عرفات");
    modelSteps = [
      [tool("check_price_offer", { product_id: productId, area: "عرفات" })],
      [tool("create_order", { product_id: productId, quantity: 1, area: "عرفات", summary_confirmed: true })],
      [text("بما أنك في عرفات، سنخفض لك السعر إلى 1100 أوقية")],
    ];
    await runBot(m, bot);
    const discount = JSON.stringify(modelRequests.at(-2)?.messages.at(-1));
    assert.match(discount, /give_discount_with_reason/);
    assert.match(discount, /بما أنك في نواكشوط، سنخصم لك رسوم محطة النقل 100 أوقية، فيصبح السعر 1100 أوقية/);
    assert.match(discount, /create_order now/);
    const order = await one<{ t: number; u: number }>(
      `select total_price::float as t, unit_price::float as u from public.orders where wa_conversation_id = $1 and deleted_at is null order by created_at desc limit 1`,
      [m.conversationId],
    );
    assert.deepEqual(order, { t: 1100, u: 1100 }, "the order at the discounted price");
    const summary = sent.find((s) => s.to === CUSTOMER && s.kind === "interactive");
    assert.match(summary?.body ?? "", /\*1100 أوقية\*/);

    // A second request in the same chat → «هذا آخر سعر», no second discount.
    m = await nextTurn(CUSTOMER, "نقص شوية");
    modelSteps = [[tool("check_price_offer", { product_id: productId, offered_price: 1000 })], [text("هذا آخر سعر")]];
    await runBot(m, bot);
    assert.match(lastToolResult(), /already_discounted/);
    assert.match(lastToolResult(), /بما أنك في نواكشوط، سنخصم لك رسوم محطة النقل 100 أوقية، فيصبح السعر 1100 أوقية/);
    assert.match(lastToolResult(), /no second discount in this chat/);

    // An offer above the last price, district known: still exactly the station fee off; the customer's number does not move it.
    m = await cleanNegotiationChat(CUSTOMERS[2], "نعطيك 1150");
    await db.query(`update public.wa_conversations set area = 'تفرغ زينة' where id = $1`, [m.conversationId]);
    modelSteps = [[tool("check_price_offer", { product_id: productId, offered_price: 1150 })], [text("تم")]];
    await runBot(m, bot);
    assert.match(lastToolResult(), /give_discount_with_reason/);
    assert.match(lastToolResult(), /بما أنك في نواكشوط، سنخصم لك رسوم محطة النقل 100 أوقية، فيصبح السعر 1100 أوقية/);
    const agreed = await one<{ p: string }>(`select public.wa_negotiation_agreed_price($1, $2) as p`, [m.conversationId, productId]);
    assert.equal(Number(agreed.p), 1100);

    // Interior: no discount, the station fee is ours; the order at the product price.
    m = await cleanNegotiationChat(CUSTOMERS[0], "غالي");
    modelSteps = [[tool("check_price_offer", { product_id: productId, area: "كيفة", offered_price: 1100 })], [text("التوصيل مجاني")]];
    await runBot(m, bot);
    assert.match(lastToolResult(), /interior_no_discount/);
    assert.match(lastToolResult(), /التوصيل إليك مجاني، ونحن من يدفع رسوم محطة النقل عنك، لذلك 1200 أوقية هو السعر النهائي/);
    assert.equal((await one<{ p: string | null }>(`select public.wa_negotiation_agreed_price($1, $2) as p`, [m.conversationId, productId])).p, null);

    // French chat: the French sentences.
    m = await cleanNegotiationChat(CUSTOMERS[1], "c'est cher", "fr");
    modelSteps = [[tool("check_price_offer", { product_id: productId })], [text("Où êtes-vous ?")]];
    await runBot(m, bot);
    assert.match(lastToolResult(), /Où êtes-vous \? À Nouakchott ou à l'intérieur du pays \?/);
    m = await nextTurn(CUSTOMERS[1], "Tevragh Zeina");
    modelSteps = [[tool("check_price_offer", { product_id: productId, area: "Tevragh Zeina" })], [text("ok")]];
    await runBot(m, bot);
    assert.match(lastToolResult(), /Comme vous êtes à Nouakchott, nous vous retirons les frais de la gare de transport, 100 MRU, le prix devient donc 1100 MRU/);
  } finally {
    await db.query(`update public.automation_settings set bot_negotiation_enabled = false`);
    await db.query(`update public.products set bot_last_price = null where id = $1`, [productId]);
  }
});

test("agents (103): three interleaved orders — a reply ties the amount to its order, a date goes to the asked order, «ليس هذا الطلب» records nothing", async () => {
  await bothAgentsStart();
  await db.query(`update public.treasury_parties set is_available = false where id = $1`, [agentB]);
  const ids: string[] = [];
  for (const [i, area] of ["عرفات", "تفرغ زينة", "السبخة"].entries()) {
    const o = await orderFrom(CUSTOMERS[i], area);
    await runtime.handlers.button({ conversationId: o.conversationId, waId: CUSTOMERS[i], payload: encodePayload({ kind: "confirm", orderId: o.orderId, choice: "ok" }) });
    await runtime.handlers.tick();
    assert.equal(await agentSays(PHONE_A, "أقبل", encodePayload({ kind: "agent", orderId: o.orderId, action: "acc" })), "won");
    ids.push(o.orderId);
  }
  const [o1, o2, o3] = ids;
  const codes = (await q<{ id: string; c: string }>(`select id, short_code as c from public.orders where id = any($1)`, [ids])).reduce<Record<string, string>>((m, r) => ({ ...m, [r.id]: r.c }), {});
  // Every agent message about an order starts with its code.
  assert.ok(sent.some((s) => s.to === PHONE_A && s.body.startsWith(`#${codes[o2]}، `)));

  // «طلباتي»: the three, one row each.
  sent = [];
  assert.equal(await agentSays(PHONE_A, "طلباتي"), "mine");
  const mine = [...sent].reverse().find((s) => s.to === PHONE_A && s.interactive?.type === "list");
  assert.equal(mine?.interactive?.type === "list" ? mine.interactive.rows.length : 0, 3);

  // He asks to postpone order 3 (a date session on o3)…
  assert.equal(await agentSays(PHONE_A, "مؤجل", encodePayload({ kind: "agent", orderId: o3, action: "pp" })), "ask_date");
  // …then, at the same time, replies «1300» to order 1's message: the amount goes to order 1, not order 3.
  sent = [];
  const w1 = await agentWamid(PHONE_A, o1);
  const m = await ingest(PHONE_A, "1300", { reply_to_wamid: w1 });
  assert.equal(await runtime.handlers.agentMessage({ conversationId: m.conversationId, messageId: m.messageId, waId: PHONE_A, payload: null }), "confirm_amount");
  const amt = lastButtons(PHONE_A);
  assert.match(amt.body, new RegExp(`^1300 أوقية لطلب #${codes[o1]}، `));
  assert.deepEqual(amt.titles, ["تأكيد", "ليس هذا الطلب", "إعادة الكتابة"]);
  // Then he types the date with no reply: it goes to order 3 (the open question).
  sent = [];
  assert.equal(await agentSays(PHONE_A, "الخميس 7 مساءً"), "confirm_date");
  const date = lastButtons(PHONE_A);
  assert.match(date.body, new RegExp(`^تأجيل #${codes[o3]}، .* إلى \\*الخميس \\d+ \\S+، 19:00\\*؟$`));
  // «ليس هذا الطلب» on the amount: nothing recorded, the list comes back.
  sent = [];
  assert.equal(await agentSays(PHONE_A, "ليس هذا الطلب", amt.ids[1]), "mine");
  assert.equal(Number((await one<{ t: number }>(`select total_price::float as t from public.orders where id = $1`, [o1])).t), 1200);
  // Confirm both, each on its own order.
  assert.equal(await agentSays(PHONE_A, "تأكيد", date.ids[0]), "postponed");
  assert.equal(await agentSays(PHONE_A, "تم التسليم", encodePayload({ kind: "agent", orderId: o1, action: "dl" })), "ask_payment");
  assert.equal(await agentSays(PHONE_A, "تأكيد", amt.ids[0]), "ask_payment", "the typed amount, then how the customer paid (116)");
  const pay1 = lastButtons(PHONE_A);
  assert.equal(await agentSays(PHONE_A, pay1.titles[0], pay1.ids[0]), "delivered");
  const rows = await q<{ id: string; status: string; d: string; t: number }>(`select id, status, delivery_state as d, total_price::float as t from public.orders where id = any($1)`, [ids]);
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.deepEqual([by[o1].status, by[o1].d, by[o1].t], ["shipped", "delivered", 1300]);
  assert.deepEqual([by[o2].status, by[o2].d, by[o2].t], ["confirmed", "accepted", 1200], "untouched");
  assert.deepEqual([by[o3].status, by[o3].d, by[o3].t], ["confirmed", "postponed", 1200]);
  // Twice not understood → the team is told (parse_failed), the session is dropped.
  alerts = [];
  assert.equal(await agentSays(PHONE_A, "مؤجل", encodePayload({ kind: "agent", orderId: o2, action: "pp" })), "ask_date");
  assert.equal(await agentSays(PHONE_A, "بعد 200 ساعة"), "retry", "too far: asked again with the limit");
  assert.ok(sent.some((s) => s.to === PHONE_A && s.body.includes("بعد 7 أيام")));
  assert.equal(await agentSays(PHONE_A, "مممم"), "gave_up");
  assert.ok(alerts.some((a) => a.includes("موعد التأجيل") && a.includes(`#${codes[o2]}`)));
});

test("agents (103): open-order limit — an agent at the limit gets no new offer", async () => {
  await db.query(`update public.automation_settings set max_open_orders_per_agent = 1`);
  await runtime.handlers.tick();
  try {
    await bothAgentsStart();
    const a = await orderFrom(CUSTOMER, "عرفات");
    await runtime.handlers.button({ conversationId: a.conversationId, waId: CUSTOMER, payload: encodePayload({ kind: "confirm", orderId: a.orderId, choice: "ok" }) });
    await runtime.handlers.tick();
    assert.equal(await agentSays(PHONE_A, "أقبل", encodePayload({ kind: "agent", orderId: a.orderId, action: "acc" })), "won");
    const b = await orderFrom(CUSTOMERS[0], "عرفات");
    await runtime.handlers.button({ conversationId: b.conversationId, waId: CUSTOMERS[0], payload: encodePayload({ kind: "confirm", orderId: b.orderId, choice: "ok" }) });
    sent = [];
    await runtime.handlers.tick();
    const offers = sent.filter((s) => s.body.includes("طلب جديد")).map((s) => s.to);
    assert.deepEqual(offers, [PHONE_B], "only the agent under the limit");
  } finally {
    await db.query(`update public.automation_settings set max_open_orders_per_agent = 5`);
    await runtime.handlers.tick();
  }
});

test("customer cancel (103): two buttons, cancelled through the status path, the agent who accepted is told; off = old handoff", async () => {
  // Off: the bot is not offered the tool, the rule texts are not patched.
  const o = await orderFrom(CUSTOMER, "عرفات");
  await bothAgentsStart();
  await runtime.handlers.button({ conversationId: o.conversationId, waId: CUSTOMER, payload: encodePayload({ kind: "confirm", orderId: o.orderId, choice: "ok" }) });
  await runtime.handlers.tick();
  assert.equal(await agentSays(PHONE_A, "أقبل", encodePayload({ kind: "agent", orderId: o.orderId, action: "acc" })), "won");
  modelRequests = [];
  const m0 = await freshChat("أريد إلغاء طلبي");
  modelSteps = [[text("حسناً")]];
  await runBot(m0, bot);
  assert.ok(modelRequests.length > 0, "the bot ran");
  assert.ok(!modelRequests.at(-1)?.tools?.some((t) => t.name === "request_order_cancellation"), "no tool while off");

  await db.query(`update public.automation_settings set customer_cancel_enabled = true`);
  await runtime.handlers.tick();
  try {
    sent = [];
    modelRequests = [];
    const m = await freshChat("ألغوا الطلب من فضلكم");
    modelSteps = [[tool("request_order_cancellation", { reason: "غيّر رأيه" })], [text("حسناً 🌷")]];
    await runBot(m, bot);
    assert.ok(modelRequests[0]?.tools?.some((t) => t.name === "request_order_cancellation"));
    const q1 = lastButtons(CUSTOMER);
    assert.deepEqual(q1.titles, ["نعم، ألغِ طلبي", "لا، أريده"]);
    assert.match(q1.body, /هل تريد إلغاء طلبك #A\d+/);
    // «لا، أريده»: nothing changes.
    assert.equal(await runtime.handlers.button({ conversationId: o.conversationId, waId: CUSTOMER, payload: q1.ids[1] }), "cancel_kept");
    assert.equal((await one<{ s: string }>(`select status as s from public.orders where id = $1`, [o.orderId])).s, "confirmed");
    // «نعم»: cancelled (CancelledLead), the agent told, the team told; a second tap changes nothing.
    sent = [];
    alerts = [];
    metaEvents = [];
    assert.equal(await runtime.handlers.button({ conversationId: o.conversationId, waId: CUSTOMER, payload: q1.ids[0] }), "cancelled");
    assert.equal(await runtime.handlers.button({ conversationId: o.conversationId, waId: CUSTOMER, payload: q1.ids[0] }), "cancel_already");
    assert.deepEqual(metaEvents.map((e) => e.event), ["cancel"]);
    const row = await one<Record<string, unknown>>(`select status, delivery_state, cancel_source, cancel_note from public.orders where id = $1`, [o.orderId]);
    assert.deepEqual(row, { status: "cancelled", delivery_state: "cancelled", cancel_source: "customer", cancel_note: "ألغاه الزبون عبر واتساب" });
    assert.ok(sent.some((s) => s.to === PHONE_A && /^❌ أُلغي الطلب #A\d+: .*، /.test(s.body)), "the agent is told");
    assert.ok(alerts.some((a) => a.includes("الزبون ألغى") && a.includes("بعد قبول المندوب")));
    // A late status tap by the agent: refused, told it is cancelled.
    sent = [];
    assert.equal(await agentSays(PHONE_A, "تم التسليم", encodePayload({ kind: "agent", orderId: o.orderId, action: "dl" })), "stale");
    assert.ok(sent.some((s) => s.to === PHONE_A && s.body.startsWith("❌ أُلغي الطلب")));
  } finally {
    await db.query(`update public.automation_settings set customer_cancel_enabled = false`);
    await runtime.handlers.tick();
  }
});

test("staff postponement (103): the push goes once at its time, with or without an agent", async () => {
  const o = await orderFrom(CUSTOMER, "عرفات");
  const r = await one<{ r: { ok: boolean } }>(`select public.order_staff_postpone($1, now() + interval '3 hours', null) as r`, [o.orderId]);
  assert.equal(r.r.ok, true);
  alerts = [];
  await runtime.handlers.tick();
  assert.equal(alerts.length, 0, "not yet");
  await db.query(`update public.orders set postponed_until = now() - interval '1 minute' where id = $1`, [o.orderId]);
  await Promise.all([runtime.handlers.tick(), runtime.handlers.tick(), runtime.handlers.tick()]);
  assert.equal(alerts.filter((a) => a.startsWith("حان موعد الطلب المؤجل #A")).length, 1);
  await runtime.handlers.tick();
  assert.equal(alerts.filter((a) => a.startsWith("حان موعد الطلب المؤجل")).length, 1, "never again");
});

test("usage video (106): before the summary (summary last), on request in the chat, not twice, French caption, the wait has a limit", async () => {
  await db.query(`update public.products set usage_video_url = 'https://cdn.test/use.mp4', usage_video_bytes = 4000000 where id = $1`, [productId]);
  try {
    // Off: no video, exactly as before.
    const off = await orderFrom(CUSTOMERS[0], "عرفات");
    assert.ok(!sent.some((s) => s.kind === "video"));
    assert.equal((await one<{ v: boolean }>(`select usage_video_sent as v from public.orders where id = $1`, [off.orderId])).v, false);

    await db.query(`update public.automation_settings set usage_video_enabled = true`);
    await runtime.handlers.tick();

    // On: the video with its caption, then the summary; the order is marked.
    sent = [];
    const o = await orderFrom(CUSTOMERS[1], "تفرغ زينة");
    const mine = sent.filter((s) => s.to === CUSTOMERS[1]);
    const vi = mine.findIndex((s) => s.kind === "video");
    const si = mine.findIndex((s) => s.kind === "interactive");
    assert.ok(vi >= 0 && si > vi, `video then summary: ${mine.map((s) => s.kind).join(",")}`);
    assert.equal(mine[vi].body, "https://cdn.test/use.mp4|طريقة الاستخدام");
    const row = await one<{ v: boolean; at: string | null }>(`select usage_video_sent as v, usage_video_sent_at as at from public.orders where id = $1`, [o.orderId]);
    assert.equal(row.v, true);
    assert.ok(row.at);

    // In the chat, on request: the tool is offered and sends the video; then the order does not send it again.
    sent = [];
    modelRequests = [];
    const m = await cleanNegotiationChat(CUSTOMERS[2], "عندكم فيديو؟");
    modelSteps = [[tool("send_product_video", { product_id: productId })], [text("هذا فيديو طريقة الاستخدام 👆")]];
    await runBot(m, bot);
    assert.ok(modelRequests[0]?.tools?.some((t) => t.name === "send_product_video"), "the tool while on");
    assert.equal(sent.filter((s) => s.to === CUSTOMERS[2] && s.kind === "video").length, 1);
    sent = [];
    const m2 = await nextTurn(CUSTOMERS[2], "عرفات");
    modelSteps = [[tool("create_order", { product_id: productId, quantity: 1, area: "عرفات", summary_confirmed: true })], [text("شكراً ✅")]];
    await runBot(m2, bot);
    assert.equal(sent.filter((s) => s.to === CUSTOMERS[2] && s.kind === "video").length, 0, "not sent twice");
    assert.ok(sent.some((s) => s.to === CUSTOMERS[2] && s.kind === "interactive"), "the summary");
    const o2 = await one<{ v: boolean }>(`select usage_video_sent as v from public.orders where wa_conversation_id = $1 and deleted_at is null order by created_at desc limit 1`, [m2.conversationId]);
    assert.equal(o2.v, true, "the order still counts as with video");

    // French chat: «Mode d'emploi». No status from WhatsApp: the summary still goes, after the limit.
    await db.query(`update public.orders set deleted_at = now() where deleted_at is null`);
    videoStatusComes = false;
    sent = [];
    const fr = await cleanNegotiationChat(CUSTOMER, "Cité Plage", "fr");
    modelSteps = [[tool("create_order", { product_id: productId, quantity: 1, area: "Tevragh Zeina", summary_confirmed: true })], [text("Merci ✅")]];
    const t0 = Date.now();
    await runBot(fr, bot);
    const frSent = sent.filter((s) => s.to === CUSTOMER);
    assert.equal(frSent[0]?.kind, "video");
    assert.equal(frSent[0]?.body, "https://cdn.test/use.mp4|Mode d'emploi");
    assert.ok(frSent.some((s) => s.kind === "interactive"), "the summary after the wait");
    assert.ok(Date.now() - t0 >= 380, "waited for the limit");
  } finally {
    videoStatusComes = true;
    await db.query(`update public.products set usage_video_url = null, usage_video_bytes = null where id = $1`, [productId]);
    await db.query(`update public.automation_settings set usage_video_enabled = false`);
    await runtime.handlers.tick();
  }
});

test("E2E — final simulation, every switch on (test mode, whitelisted numbers): the seven cases of the brief", async () => {
  await db.query(`update public.products set bot_last_price = 1100, usage_video_url = 'https://cdn.test/use.mp4', usage_video_bytes = 4000000 where id = $1`, [productId]);
  await db.query(`update public.automation_settings set bot_negotiation_enabled = true, customer_cancel_enabled = true, usage_video_enabled = true,
                    area_list_enabled = true, upsell_buttons_enabled = true, max_open_orders_per_agent = 5`);
  await runtime.handlers.tick();
  const latestOrder = async (conversationId: string) =>
    one<{ id: string; c: string; t: number; u: number; v: boolean; st: string; dc: number | null }>(
      `select id, short_code as c, total_price::float as t, unit_price::float as u, usage_video_sent as v, status as st, delivery_cost::float as dc
         from public.orders where wa_conversation_id = $1 and deleted_at is null order by created_at desc limit 1`,
      [conversationId],
    );
  const confirmTap = (conversationId: string, waId: string, orderId: string) =>
    runtime.handlers.button({ conversationId, waId, payload: encodePayload({ kind: "confirm", orderId, choice: "ok" }) });
  try {
    await bothAgentsStart();

    // 1. Arabic customer: «واعر» → asked where → «عرفات» → the discount with its reason → video → summary (last) → confirm.
    let m = await cleanNegotiationChat(CUSTOMER, "واعر");
    modelSteps = [[tool("check_price_offer", { product_id: productId })], [text("أين أنت؟ في نواكشوط أم في الداخل؟ حتى أعرف هل أستطيع أن أخفض لك السعر")]];
    await runBot(m, bot);
    assert.match(lastToolResult(), /ask_location/);
    sent = [];
    m = await nextTurn(CUSTOMER, "عرفات");
    modelSteps = [
      [tool("check_price_offer", { product_id: productId, area: "عرفات" })],
      [tool("create_order", { product_id: productId, quantity: 1, area: "عرفات", summary_confirmed: true })],
      [text("بما أنك في عرفات، سنخفض لك السعر إلى 1100 أوقية")],
    ];
    await runBot(m, bot);
    assert.match(JSON.stringify(modelRequests.at(-2)?.messages.at(-1)), /بما أنك في نواكشوط، سنخصم لك رسوم محطة النقل 100 أوقية، فيصبح السعر 1100 أوقية/);
    const ar = sent.filter((s) => s.to === CUSTOMER);
    const arVideo = ar.findIndex((s) => s.kind === "video");
    const arSummary = ar.findIndex((s) => s.kind === "interactive");
    assert.ok(arVideo >= 0 && arSummary > arVideo, `1: video then summary (${ar.map((s) => s.kind).join(",")})`);
    assert.equal(arSummary, ar.length - 1, "1: the summary is the last message");
    assert.match(ar[arSummary].body, /\*1100 أوقية\*/);
    const o1 = await latestOrder(m.conversationId);
    assert.equal(await confirmTap(m.conversationId, CUSTOMER, o1.id), "confirmed");
    assert.deepEqual([(await latestOrder(m.conversationId)).st, o1.u, o1.v], ["confirmed", 1100, true], "1: confirmed at 1100, with the video");

    // 2. French customer: every automatic message in French (video caption, summary, confirmation).
    sent = [];
    m = await cleanNegotiationChat(CUSTOMERS[1], "Bonjour, je prends", "fr");
    modelSteps = [[tool("create_order", { product_id: productId, quantity: 1, area: "Tevragh Zeina", summary_confirmed: true })], [text("Merci ✅")]];
    await runBot(m, bot);
    const o2 = await latestOrder(m.conversationId);
    assert.equal(await confirmTap(m.conversationId, CUSTOMERS[1], o2.id), "confirmed");
    const fr = sent.filter((s) => s.to === CUSTOMERS[1]);
    assert.ok(fr.length >= 3, `2: ${fr.map((s) => s.kind).join(",")}`);
    assert.equal(fr[0].body, "https://cdn.test/use.mp4|Mode d'emploi");
    for (const s of fr) assert.ok(!/[؀-ۿ]/.test(s.body), `2: French only — ${s.body}`);

    // 3. Interior customer: no discount, the customer pays the product only, the station fee is our cost.
    sent = [];
    m = await cleanNegotiationChat(CUSTOMERS[2], "غالي");
    modelSteps = [[tool("check_price_offer", { product_id: productId, area: "كيفة" })], [text("التوصيل إليك مجاني")]];
    await runBot(m, bot);
    assert.match(lastToolResult(), /interior_no_discount/);
    m = await nextTurn(CUSTOMERS[2], "كيفة");
    modelSteps = [[tool("create_order", { product_id: productId, quantity: 1, area: "كيفة", summary_confirmed: true })], [text("شكراً ✅")]];
    await runBot(m, bot);
    const o3 = await latestOrder(m.conversationId);
    assert.deepEqual([o3.t, o3.dc], [1200, 100], "3: product price only; station fee 100 as our cost");
    assert.match(sent.find((s) => s.to === CUSTOMERS[2] && s.kind === "interactive")?.body ?? "", /محطة النقل خلال ساعات/);
    // The customer taps «تعديل الطلب»: the chat waits for a person (an open problem in the report).
    await runtime.handlers.button({ conversationId: m.conversationId, waId: CUSTOMERS[2], payload: encodePayload({ kind: "confirm", orderId: o3.id, choice: "edit" }) });

    // 4. One agent, three interleaved orders: the amount goes to the order he replied to.
    sent = [];
    m = await cleanNegotiationChat(CUSTOMERS[0], "عرفات");
    modelSteps = [[tool("create_order", { product_id: productId, quantity: 1, area: "عرفات", summary_confirmed: true })], [text("شكراً ✅")]];
    await runBot(m, bot);
    const o4 = await latestOrder(m.conversationId);
    const conv4 = m.conversationId;
    assert.equal(await confirmTap(conv4, CUSTOMERS[0], o4.id), "confirmed");
    await runtime.handlers.tick();
    for (const id of [o1.id, o2.id, o4.id]) assert.equal(await agentSays(PHONE_A, "أقبل", encodePayload({ kind: "agent", orderId: id, action: "acc" })), "won");
    assert.equal(await agentSays(PHONE_A, "تم التسليم", encodePayload({ kind: "agent", orderId: o2.id, action: "dl" })), "ask_payment");
    sent = [];
    const w2 = await agentWamid(PHONE_A, o2.id);
    const am = await ingest(PHONE_A, "1300", { reply_to_wamid: w2 });
    assert.equal(await runtime.handlers.agentMessage({ conversationId: am.conversationId, messageId: am.messageId, waId: PHONE_A, payload: null }), "confirm_amount");
    const amount = lastButtons(PHONE_A);
    assert.match(amount.body, new RegExp(`^1300 أوقية لطلب #${o2.c}، `));
    assert.equal(await agentSays(PHONE_A, "تأكيد", amount.ids[0]), "ask_payment", "4: the typed amount, then how the customer paid (116)");
    const pay2 = lastButtons(PHONE_A);
    alerts = [];
    assert.equal(await agentSays(PHONE_A, pay2.titles[0], pay2.ids[0]), "delivered");
    assert.ok(alerts.some((a) => a.startsWith(`✅ تم تسليم #${o2.c}`) && a.includes("1300")), "4: the delivered push");
    assert.deepEqual((await q<{ t: number }>(`select total_price::float as t from public.orders where id = any($1) order by total_price`, [[o1.id, o4.id]])).map((r) => r.t), [1100, 1200], "4: the others untouched");

    // 5. Customer cancel after the agent accepted: two buttons, cancelled, the agent told.
    sent = [];
    alerts = [];
    m = await nextTurn(CUSTOMERS[0], "ألغوا طلبي من فضلكم");
    modelSteps = [[tool("request_order_cancellation", { reason: "غيّر رأيه" })], [text("حسناً 🌷")]];
    await runBot(m, bot);
    const cancelQ = lastButtons(CUSTOMERS[0]);
    assert.equal(await runtime.handlers.button({ conversationId: conv4, waId: CUSTOMERS[0], payload: cancelQ.ids[0] }), "cancelled");
    assert.ok(sent.some((s) => s.to === PHONE_A && s.body.startsWith(`❌ أُلغي الطلب #${o4.c}`)), "5: the agent is told");
    assert.ok(alerts.some((a) => a.includes("الزبون ألغى")), "5: the team is told");

    // 6. Staff postponement of order 1: the due push goes exactly once.
    const pp = await one<{ r: { ok: boolean } }>(`select public.order_staff_postpone($1, now() + interval '2 hours', null) as r`, [o1.id]);
    assert.equal(pp.r.ok, true);
    await db.query(`update public.orders set postponed_until = now() - interval '1 minute' where id = $1`, [o1.id]);
    alerts = [];
    await Promise.all([runtime.handlers.tick(), runtime.handlers.tick()]);
    await runtime.handlers.tick();
    assert.equal(alerts.filter((a) => a.startsWith(`حان موعد الطلب المؤجل #${o1.c}`)).length, 1, "6: once");

    // 7. The report: the day's summary, the open problems and the staff errors of this run; the owner's message with its link.
    const rep = (await one<{ r: Record<string, any> }>(`select public.automation_daily_report_v2(current_date) as r`)).r;
    assert.ok(rep.summary.orders >= 4 && rep.summary.delivered >= 1 && rep.summary.cancelled >= 1, JSON.stringify(rep.summary));
    assert.ok(rep.problems.needs_attention.some((c: { conversation_id: string }) => c.conversation_id), "7: the chat waiting for a person");
    assert.ok(rep.problems.overdue_postponed.some((o: { id: string }) => o.id === o1.id), "7: the overdue postponement");
    assert.ok(rep.staff.price_edits.some((p: { id: string; new_total: number; by: string }) => p.id === o2.id && Number(p.new_total) === 1300 && p.by === "Ali"), "7: the price edit, by whom");
    assert.ok(rep.cancellations.list.some((c: { id: string; note: string }) => c.id === o4.id && c.note === "ألغاه الزبون عبر واتساب"), "7: the cancel with its note");
    assert.ok(rep.agents.some((a: { name: string; delivered: number; accepted: number }) => a.name === "Ali" && a.delivered >= 1 && a.accepted >= 3), "7: per agent");
    const video = (await one<{ r: Array<{ with_video: number }> }>(`select public.automation_report_video(current_date) as r`)).r;
    assert.ok(video.length === 1 && video[0].with_video >= 3, "7: the video comparison");
    await db.query(`update public.automation_settings set daily_report_enabled = true, owner_report_phone = $1, daily_report_hour = 0, last_report_on = null`, [STRANGER]);
    sent = [];
    await runtime.handlers.tick();
    const owner = sent.find((s) => s.to === STRANGER && s.body.includes("ملخص اليوم"));
    assert.ok(owner, "7: the owner's message");
    assert.match(owner.body, /⚠️ مشاكل مفتوحة: \d+/);
    assert.match(owner.body, /أخطاء وتأخيرات الفريق: \d+/);
    assert.match(owner.body, /https:\/\/example\.test\/admin\/whatsapp\/report\?day=/);
  } finally {
    await db.query(`update public.products set bot_last_price = null, usage_video_url = null, usage_video_bytes = null where id = $1`, [productId]);
    await db.query(`update public.automation_settings set bot_negotiation_enabled = false, customer_cancel_enabled = false, usage_video_enabled = false,
                      area_list_enabled = false, upsell_buttons_enabled = false, daily_report_enabled = false, owner_report_phone = null, last_report_on = null`);
    await runtime.handlers.tick();
  }
});
