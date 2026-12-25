/**
 * 108 — «إعادة الإرسال للمندوبين» and the automatic re-offer on «بدء العمل»,
 * on PGlite built from the real migrations, with the real runtime and agents
 * handler (only WhatsApp is a fake). Test mode with whitelisted agent numbers.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { ensureOwner, freshDb, insertProduct, OWNER_ID } from "./pglite/harness.mjs";
import { pgliteSupabase } from "./support/pglite-supabase.mts";
import { createBotStore, type BotDb } from "../supabase/functions/_shared/bot/store.ts";
import type { AppClient } from "../supabase/functions/_shared/bot/types.ts";
import type { InteractiveMessage, Recipient, SendResult } from "../supabase/functions/_shared/provider/types.ts";
import { createAutomationRuntime, type AutomationRuntime } from "../supabase/functions/_shared/automation/runtime.ts";
import { createAutomationStore, type AutomationDb } from "../supabase/functions/_shared/automation/store.ts";
import { extendAutomation } from "../supabase/functions/_shared/automation/extend.ts";
import { canResendToAgents, encodePayload } from "../supabase/functions/_shared/automation/logic.ts";

type Db = Awaited<ReturnType<typeof freshDb>>;
let db: Db;
let productId = "";
let country = "";
let agentA = "";
let agentB = "";
let agentC = "";
const STAFF = "7f000000-0000-4000-8000-000000000001";
const PHONE_A = "22236000201";
const PHONE_B = "22236000202";
const PHONE_C = "22236000203";
let seq = 0;

type Sent = { to: string; body: string; interactive?: InteractiveMessage };
let sent: Sent[] = [];
let runtime: AutomationRuntime;

const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await q<T>(sql, params))[0];
const to = (r: Recipient) => r.phone ?? r.userId ?? "";
const ok = (): SendResult => ({ ok: true, providerMessageId: `p-${++seq}`, wamid: `wamid.out-${seq}`, status: "accepted" });

const provider = {
  name: "fake",
  async sendText(r: Recipient, body: string) {
    sent.push({ to: to(r), body });
    return ok();
  },
  async sendInteractive(r: Recipient, m: InteractiveMessage) {
    sent.push({ to: to(r), body: m.body, interactive: m });
    return ok();
  },
};

const app: AppClient = {
  async createOrder() {
    return { ok: false, error: "unused" };
  },
  async leadSubmitted() {
    return { state: "sent" };
  },
  async notifyHandoff() {},
  async orderAction() {
    return { ok: false, error: "unused" };
  },
  async alert() {},
};

async function ingest(wa: string, body: string, payload: string | null) {
  const { r } = await one<{ r: { conversation_id: string; message_id: string } }>(`select public.wa_ingest_message($1::jsonb) as r`, [
    JSON.stringify({
      kind: "inbound",
      wa_id: wa,
      wamid: `wamid.in-${++seq}`,
      type: payload ? "interactive" : "text",
      text: body,
      sent_at: new Date(Date.now() - 1000).toISOString(),
      ...(payload ? { button_payload: payload } : {}),
    }),
  ]);
  return { conversationId: r.conversation_id, messageId: r.message_id };
}

const agentSays = async (phone: string, body: string, payload: string | null = null) => {
  const m = await ingest(phone, body, payload);
  return runtime.handlers.agentMessage({ conversationId: m.conversationId, messageId: m.messageId, waId: phone, payload });
};
const tapAccept = (phone: string, orderId: string) => agentSays(phone, "أقبل الطلب", encodePayload({ kind: "agent", orderId, action: "acc" }));
const resend = (orderId: string, expectedAgentId: string | null = null) =>
  runtime.handlers.resend!({ orderId, userId: STAFF, expectedAgentId }) as Promise<Record<string, unknown>>;

/** Fresh settings in the runtime (the minute tick drops its 20 s cache). */
async function settings(sql: string) {
  await db.query(`update public.automation_settings set ${sql}`);
  await runtime.handlers.tick();
}

let orderSeq = 0;
/** A confirmed order already on offer to nobody (delivery_state offered, no agent). */
async function offeredOrder(createdMinutesAgo = 0): Promise<string> {
  const { id } = await one<{ id: string }>(
    `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, unit_price, quantity, status, delivery_area, created_at)
     values ($1, $2, 'MRU', $3, $4, 1200, 1200, 1, 'pending', 'تفرغ زينة', now() - make_interval(mins => $5)) returning id`,
    [productId, country, `Client ${++orderSeq}`, `3600${String(orderSeq).padStart(4, "0")}`, createdMinutesAgo],
  );
  await db.query(`select public.change_order_status($1, 'pending', 'confirmed')`, [id]);
  assert.equal((await one<{ r: boolean }>(`select public.automation_mark_offered($1) as r`, [id])).r, true);
  return id;
}

/** Buttons messages (offers) sent to a number, newest last. */
const offersTo = (phone: string) =>
  sent.filter((s) => s.to === phone && s.interactive?.type === "buttons" && s.interactive.buttons.some((b) => b.title === "أقبل الطلب"));
const textsTo = (phone: string) => sent.filter((s) => s.to === phone).map((s) => s.body);
const orderRow = (id: string) =>
  one<{ delivery_agent_id: string | null; delivery_state: string | null; offered_at: string; reoffered_at: string | null; dispatch_alerted_at: string | null }>(
    `select delivery_agent_id, delivery_state, offered_at, reoffered_at, dispatch_alerted_at from public.orders where id = $1`,
    [id],
  );
const history = (id: string) =>
  q<{ new_status: string; changed_by: string | null; detail: Record<string, unknown> }>(
    `select new_status, changed_by, detail from public.order_status_history where order_id = $1 and detail is not null order by created_at`,
    [id],
  );

before(async () => {
  db = await freshDb();
  await ensureOwner(db);
  productId = await insertProduct(db, { slug: "resend-watch", iso: "MR", price: 1500 });
  country = (await one<{ c: string }>(`select country_id as c from public.products where id = $1`, [productId])).c;
  await db.query(`insert into auth.users (id, email) values ($1, 'staff@example.test')`, [STAFF]);
  await db.query(`select public.treasury_go_live($1, current_date, '[{"name":"Bankily","type":"mobile_wallet"}]'::jsonb, 'Default', null, '[]'::jsonb, p_user => '${OWNER_ID}')`, [country]);
  const agent = async (name: string, phone: string) =>
    (await one<{ id: string }>(
      `insert into public.treasury_parties (country_id, name, type, whatsapp_phone, default_delivery_fee, dispatch_enabled) values ($1, $2, 'delivery_agent', $3, 150, true) returning id`,
      [country, name, phone],
    )).id;
  agentA = await agent("Ali", PHONE_A);
  agentB = await agent("Sidi", PHONE_B);
  agentC = await agent("Moussa", PHONE_C);

  const { client } = pgliteSupabase(db);
  runtime = createAutomationRuntime({
    store: createAutomationStore(client as unknown as AutomationDb),
    db: client as unknown as AutomationDb,
    botStore: createBotStore(client as unknown as BotDb),
    provider: provider as never,
    app,
    now: () => Date.now(),
    log: () => {},
    extend: extendAutomation,
  });
});

after(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.query(`update public.bot_settings set whitelist_mode = true, whitelist_numbers = $1`, [[PHONE_A, PHONE_B, PHONE_C]]);
  await db.query(`update public.orders set deleted_at = now() where deleted_at is null`);
  await db.query(`update public.treasury_parties set is_available = false, dispatch_enabled = true where type = 'delivery_agent'`);
  // auto re-offer off while agents start, so «بدء» sends nothing but the reply.
  await settings(`test_mode = true, agents_dispatch_enabled = true, agents_dispatch_enabled_at = now() - interval '1 hour',
                  dispatch_timeout_minutes = 10, max_open_orders_per_agent = 5, auto_reoffer_on_available = false`);
  sent = [];
});

async function start(...phones: string[]) {
  for (const p of phones) assert.equal(await agentSays(p, "بدء"), "available");
}

test("button shown only for confirmed orders not delivered or cancelled", () => {
  assert.equal(canResendToAgents("confirmed", null), true);
  assert.equal(canResendToAgents("confirmed", "offered"), true);
  assert.equal(canResendToAgents("confirmed", "accepted"), true);
  assert.equal(canResendToAgents("confirmed", "postponed"), true);
  assert.equal(canResendToAgents("confirmed", "no_answer"), true);
  assert.equal(canResendToAgents("confirmed", "delivered"), false);
  assert.equal(canResendToAgents("confirmed", "cancelled"), false);
  assert.equal(canResendToAgents("shipped", "delivered"), false);
  assert.equal(canResendToAgents("cancelled", null), false);
  assert.equal(canResendToAgents("pending", null), false);
});

test("resend refused for delivered or cancelled orders (server side too)", async () => {
  await start(PHONE_A);
  const shipped = await offeredOrder();
  await db.query(`update public.orders set delivery_state = 'delivered' where id = $1`, [shipped]);
  assert.deepEqual(await resend(shipped), { ok: false, error: "not_open" });
  const cancelled = await offeredOrder();
  await db.query(`select public.change_order_status($1, 'confirmed', 'cancelled')`, [cancelled]);
  assert.deepEqual(await resend(cancelled), { ok: false, error: "not_open" });
  assert.equal(offersTo(PHONE_A).length, 0);
});

test("resend of an unassigned order: offered to every available agent, timeout restarts, logged", async () => {
  await start(PHONE_A, PHONE_B);
  const id = await offeredOrder();
  // The first offer timed out and the team was alerted; an agent had rejected it.
  await db.query(`update public.orders set offered_at = now() - interval '30 minutes', dispatch_alerted_at = now() where id = $1`, [id]);
  await db.query(`select public.automation_record_offer($1, $2, 'wamid.old', null)`, [id, agentB]);
  await db.query(`select public.automation_reject_offer($1, $2)`, [id, agentB]);
  sent = [];

  const r = await resend(id);
  assert.equal(r.ok, true);
  assert.equal(r.sent, 2, "agents who rejected before are included");
  assert.equal(r.previousAgent, null);
  assert.equal(offersTo(PHONE_A).length, 1);
  assert.equal(offersTo(PHONE_B).length, 1);
  assert.equal(offersTo(PHONE_C).length, 0, "not available");

  const row = await orderRow(id);
  assert.equal(row.delivery_state, "offered");
  assert.equal(row.delivery_agent_id, null);
  assert.equal(row.dispatch_alerted_at, null, "the «nobody accepted» alert can fire again");
  assert.ok(Date.now() - Date.parse(row.offered_at) < 10_000, "offered_at = now()");
  const h = await history(id);
  assert.equal(h.length, 1);
  assert.equal(h[0].new_status, "re-offered");
  assert.equal(h[0].changed_by, STAFF);
  assert.equal(h[0].detail.agents, 2);
  assert.equal(h[0].detail.previous_agent_id, null);
  const offer = await one<{ response: string | null }>(`select response from public.order_dispatch_offers where order_id = $1 and agent_id = $2`, [id, agentB]);
  assert.equal(offer.response, null, "B's earlier rejection is cleared by the new offer");
  assert.equal(await tapAccept(PHONE_B, id), "won");
});

test("resend withdraws the order from its agent: he is told, his later taps are refused, the others may take it", async () => {
  await start(PHONE_A, PHONE_B, PHONE_C);
  const id = await offeredOrder();
  await db.query(`update public.orders set customer_name = 'Fatima', delivery_area = 'عرفات' where id = $1`, [id]);
  assert.equal(await tapAccept(PHONE_A, id), "won");
  const code = (await one<{ c: string }>(`select short_code as c from public.orders where id = $1`, [id])).c;
  sent = [];

  // The staff member saw no agent: the order changed under them → nothing done.
  assert.deepEqual(await resend(id, null), { ok: false, error: "changed" });
  assert.equal((await orderRow(id)).delivery_agent_id, agentA);

  const r = await resend(id, agentA);
  assert.equal(r.ok, true);
  assert.equal(r.sent, 2);
  assert.equal(r.previousAgent, "Ali");
  assert.equal(r.previousNotified, true);
  const product = (await one<{ n: string }>(`select name_ar as n from public.products where id = $1`, [productId])).n;
  assert.deepEqual(textsTo(PHONE_A), [`سُحب الطلب #${code}: ${product}، Fatima، عرفات`]);
  assert.equal(offersTo(PHONE_A).length, 0, "never offered to the agent it was withdrawn from");
  assert.equal(offersTo(PHONE_B).length, 1);
  assert.equal(offersTo(PHONE_C).length, 1);
  const row = await orderRow(id);
  assert.deepEqual([row.delivery_agent_id, row.delivery_state], [null, "offered"]);
  const h = await history(id);
  assert.equal(h.at(-1)?.new_status, "re-offered");
  assert.equal(h.at(-1)?.detail.previous_agent_id, agentA);
  assert.equal(h.at(-1)?.detail.previous_agent, "Ali");

  // His old buttons: accept on the old offer, and the status list.
  sent = [];
  assert.equal(await tapAccept(PHONE_A, id), "withdrawn");
  assert.equal(await agentSays(PHONE_A, "تم التسليم", encodePayload({ kind: "agent", orderId: id, action: "dl" })), "withdrawn");
  assert.equal(await agentSays(PHONE_A, "أرفض", encodePayload({ kind: "agent", orderId: id, action: "rej" })), "withdrawn");
  assert.deepEqual(textsTo(PHONE_A), Array(3).fill("هذا الطلب لم يعد مسنداً إليك"));
  assert.equal((await orderRow(id)).delivery_agent_id, null, "his taps changed nothing");

  assert.equal(await tapAccept(PHONE_B, id), "won");
  assert.equal(await agentSays(PHONE_A, "تم التسليم", encodePayload({ kind: "agent", orderId: id, action: "dl" })), "withdrawn");
});

test("two simultaneous accepts after a resend: exactly one wins", async () => {
  await start(PHONE_A, PHONE_B, PHONE_C);
  const id = await offeredOrder();
  assert.equal(await tapAccept(PHONE_C, id), "won");
  assert.equal((await resend(id, agentC)).ok, true);
  const results = await Promise.all([tapAccept(PHONE_A, id), tapAccept(PHONE_B, id)]);
  assert.deepEqual([...results].sort(), ["taken", "won"]);
  const winner = results[0] === "won" ? agentA : agentB;
  const row = await orderRow(id);
  assert.equal(row.delivery_agent_id, winner);
  assert.equal(row.delivery_state, "accepted");
  // C's earlier acceptance stays as history, marked withdrawn.
  const accepted = await q<{ agent_id: string }>(
    `select agent_id from public.order_dispatch_offers where order_id = $1 and response = 'accepted' and withdrawn_at is null`,
    [id],
  );
  assert.deepEqual(accepted.map((x) => x.agent_id), [winner]);
});

test("rate limit: the same order cannot be resent within 60 seconds", async () => {
  await start(PHONE_A, PHONE_B);
  const id = await offeredOrder();
  assert.equal((await resend(id)).ok, true);
  sent = [];
  const again = await resend(id);
  assert.equal(again.ok, false);
  assert.equal(again.error, "rate_limited");
  assert.ok(Number(again.retryIn) > 0 && Number(again.retryIn) <= 60);
  assert.equal(sent.length, 0, "nothing sent");
  // Two staff members at once: one resend only.
  await db.query(`update public.orders set reoffered_at = now() - interval '61 seconds' where id = $1`, [id]);
  const both = await Promise.all([resend(id), resend(id)]);
  assert.deepEqual(both.map((b) => b.ok).sort(), [false, true]);
  assert.equal((await history(id)).filter((h) => h.new_status === "re-offered").length, 2);
});

test("resend with no reachable agent changes nothing", async () => {
  await start(PHONE_A);
  const id = await offeredOrder();
  assert.equal(await tapAccept(PHONE_A, id), "won");
  // A holds it, nobody else is available.
  assert.deepEqual(await resend(id, agentA), { ok: false, error: "no_agent" });
  assert.equal((await orderRow(id)).delivery_agent_id, agentA);
  // Test mode: a non-whitelisted agent does not count.
  await db.query(`update public.bot_settings set whitelist_numbers = $1`, [[PHONE_A]]);
  await start(PHONE_B);
  await runtime.handlers.tick();
  assert.deepEqual(await resend(id, agentA), { ok: false, error: "no_agent" });
});

test("auto re-offer on «بدء العمل»: oldest first, up to the open-order limit", async () => {
  await settings(`auto_reoffer_on_available = true, max_open_orders_per_agent = 2`);
  await start(PHONE_B);
  const held = await offeredOrder(60);
  assert.equal(await tapAccept(PHONE_B, held), "won");
  await agentSays(PHONE_B, "إنهاء");
  await db.query(`update public.orders set delivery_agent_id = $2, delivery_state = 'accepted' where id = $1`, [held, agentA]);
  const older = await offeredOrder(30);
  const newer = await offeredOrder(10);
  sent = [];

  assert.equal(await agentSays(PHONE_A, "بدء"), "available");
  const offers = offersTo(PHONE_A);
  assert.equal(offers.length, 1, "one open order + limit 2 → one offer");
  assert.ok(offers[0].interactive?.type === "buttons" && offers[0].interactive.buttons[0].id.includes(older), "the oldest");
  const h = await history(older);
  assert.equal(h.at(-1)?.new_status, "auto re-offered on availability");
  assert.equal(h.at(-1)?.detail.agent_id, agentA);
  assert.equal((await history(newer)).length, 0);

  // At the limit: nothing.
  await db.query(`update public.orders set delivery_agent_id = $2, delivery_state = 'accepted' where id = $1`, [older, agentA]);
  sent = [];
  assert.equal(await agentSays(PHONE_A, "بدء"), "available");
  assert.equal(offersTo(PHONE_A).length, 0);
});

test("auto re-offer skips assigned orders and orders withdrawn from him in the last hour", async () => {
  await settings(`auto_reoffer_on_available = true, max_open_orders_per_agent = null`);
  await start(PHONE_A, PHONE_B);
  const withdrawn = await offeredOrder(50);
  assert.equal(await tapAccept(PHONE_A, withdrawn), "won");
  assert.equal((await resend(withdrawn, agentA)).ok, true);
  const assigned = await offeredOrder(40);
  assert.equal(await tapAccept(PHONE_B, assigned), "won");
  const free1 = await offeredOrder(30);
  const free2 = await offeredOrder(20);
  sent = [];

  assert.equal(await agentSays(PHONE_A, "بدء"), "available");
  const ids = offersTo(PHONE_A).map((o) => (o.interactive?.type === "buttons" ? o.interactive.buttons[0].id : ""));
  assert.equal(ids.length, 2);
  assert.ok(ids[0].includes(free1) && ids[1].includes(free2), "oldest first, only the free ones");

  // An hour later he may get it again; the new offer lifts the withdrawal.
  await db.query(`update public.order_dispatch_offers set withdrawn_at = now() - interval '61 minutes' where order_id = $1 and agent_id = $2`, [withdrawn, agentA]);
  sent = [];
  assert.equal(await agentSays(PHONE_A, "بدء"), "available");
  assert.ok(offersTo(PHONE_A).some((o) => o.interactive?.type === "buttons" && o.interactive.buttons[0].id.includes(withdrawn)));
  assert.equal(await tapAccept(PHONE_A, withdrawn), "won");
});

test("auto re-offer does nothing when the flag is false", async () => {
  await start(PHONE_B);
  await offeredOrder(30);
  await offeredOrder(20);
  sent = [];
  assert.equal(await agentSays(PHONE_A, "بدء"), "available");
  assert.equal(offersTo(PHONE_A).length, 0);
  assert.equal(sent.filter((s) => s.to === PHONE_A).length, 1, "only the «أنت الآن متاح» reply");
});
