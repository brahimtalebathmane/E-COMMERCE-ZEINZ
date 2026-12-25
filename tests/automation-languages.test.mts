/**
 * 109 — orders go to delivery agents who speak the customer's language, on
 * PGlite built from the real migrations, with the real runtime and agents
 * handler (only WhatsApp and the team push are fakes). Test mode with
 * whitelisted agent numbers.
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
import {
  agentLanguages,
  agentSpeaks,
  encodePayload,
  noLanguageAgentText,
  orderLanguage,
} from "../supabase/functions/_shared/automation/logic.ts";
import { validateAgentEdit } from "../src/lib/automation/agents.ts";

type Db = Awaited<ReturnType<typeof freshDb>>;
let db: Db;
let productId = "";
let country = "";
let agentAr = "";
let agentFr = "";
let agentBoth = "";
const STAFF = "7f000000-0000-4000-8000-000000000002";
const PHONE_AR = "22236000301";
const PHONE_FR = "22236000302";
const PHONE_BOTH = "22236000303";
const ALL = [PHONE_AR, PHONE_FR, PHONE_BOTH];
let seq = 0;

type Sent = { to: string; body: string; interactive?: InteractiveMessage };
let sent: Sent[] = [];
let alerts: Array<{ body: string; kind?: string }> = [];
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
  async alert(i) {
    alerts.push({ body: i.body, kind: i.kind });
  },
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
const resend = (orderId: string, expectedAgentId: string | null = null, ignoreLanguage = false) =>
  runtime.handlers.resend!({ orderId, userId: STAFF, expectedAgentId, ignoreLanguage }) as Promise<Record<string, unknown>>;

async function settings(sql: string) {
  await db.query(`update public.automation_settings set ${sql}`);
  await runtime.handlers.tick();
}

let orderSeq = 0;
/** A customer chat (language set) → its conversation id. */
async function chat(language: "ar" | "fr" | null): Promise<string> {
  const phone = `2223700${String(++orderSeq).padStart(4, "0")}`;
  const { conversationId } = await ingest(phone, language === "fr" ? "Bonjour" : "السلام عليكم", null);
  await db.query(`update public.wa_conversations set language = $2 where id = $1`, [conversationId, language]);
  return conversationId;
}

/** A pending order, optionally from a WhatsApp chat (customer_language comes from the insert trigger). */
async function newOrder(conversationId: string | null, createdMinutesAgo = 0): Promise<string> {
  const { id } = await one<{ id: string }>(
    `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, unit_price, quantity, status, delivery_area, wa_conversation_id, created_at)
     values ($1, $2, 'MRU', $3, $4, 1200, 1200, 1, 'pending', 'تفرغ زينة', $5, now() - make_interval(mins => $6)) returning id`,
    [productId, country, `Client ${++orderSeq}`, `3700${String(orderSeq).padStart(4, "0")}`, conversationId, createdMinutesAgo],
  );
  return id;
}

/** Confirmed now: the next tick offers it (automation_dispatch_due). */
async function confirmedOrder(language: "ar" | "fr"): Promise<string> {
  const id = await newOrder(await chat(language));
  await db.query(`select public.change_order_status($1, 'pending', 'confirmed')`, [id]);
  return id;
}

/** Confirmed and already on offer to nobody (what the auto re-offer and the resend pick up). */
async function offeredOrder(language: "ar" | "fr", createdMinutesAgo = 0): Promise<string> {
  const id = await newOrder(await chat(language), createdMinutesAgo);
  await db.query(`select public.change_order_status($1, 'pending', 'confirmed')`, [id]);
  assert.equal((await one<{ r: boolean }>(`select public.automation_mark_offered($1) as r`, [id])).r, true);
  return id;
}

const offerIds = (phone: string) =>
  sent
    .filter((s) => s.to === phone && s.interactive?.type === "buttons" && s.interactive.buttons.some((b) => b.title === "أقبل الطلب"))
    .map((s) => (s.interactive?.type === "buttons" ? s.interactive.buttons[0].id : ""));
const offeredTo = (orderId: string) => ALL.filter((p) => offerIds(p).some((id) => id.includes(orderId)));
const lang = async (id: string) => (await one<{ l: string | null }>(`select customer_language as l from public.orders where id = $1`, [id])).l;
const history = (id: string) =>
  q<{ old_status: string; new_status: string; changed_by: string | null; detail: Record<string, unknown> | null }>(
    `select old_status, new_status, changed_by, detail from public.order_status_history where order_id = $1 and detail is not null order by created_at`,
    [id],
  );

before(async () => {
  db = await freshDb();
  await ensureOwner(db);
  productId = await insertProduct(db, { slug: "lang-watch", iso: "MR", price: 1500 });
  country = (await one<{ c: string }>(`select country_id as c from public.products where id = $1`, [productId])).c;
  await db.query(`insert into auth.users (id, email) values ($1, 'staff-lang@example.test')`, [STAFF]);
  await db.query(`select public.treasury_go_live($1, current_date, '[{"name":"Bankily","type":"mobile_wallet"}]'::jsonb, 'Default', null, '[]'::jsonb, p_user => '${OWNER_ID}')`, [country]);
  const agent = async (name: string, phone: string, languages: string[] | null) =>
    (await one<{ id: string }>(
      languages
        ? `insert into public.treasury_parties (country_id, name, type, whatsapp_phone, default_delivery_fee, dispatch_enabled, delivery_languages) values ($1, $2, 'delivery_agent', $3, 150, true, $4) returning id`
        : `insert into public.treasury_parties (country_id, name, type, whatsapp_phone, default_delivery_fee, dispatch_enabled) values ($1, $2, 'delivery_agent', $3, 150, true) returning id`,
      languages ? [country, name, phone, languages] : [country, name, phone],
    )).id;
  agentAr = await agent("Ali", PHONE_AR, null); // column default: Arabic only
  agentFr = await agent("Jean", PHONE_FR, ["fr"]);
  agentBoth = await agent("Moussa", PHONE_BOTH, ["ar", "fr"]);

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
  await db.query(`update public.bot_settings set whitelist_mode = true, whitelist_numbers = $1`, [ALL]);
  await db.query(`update public.orders set deleted_at = now() where deleted_at is null`);
  await db.query(`update public.treasury_parties set is_available = false, dispatch_enabled = true where type = 'delivery_agent'`);
  await settings(`test_mode = true, agents_dispatch_enabled = true, agents_dispatch_enabled_at = now() - interval '1 hour',
                  dispatch_timeout_minutes = 10, max_open_orders_per_agent = 5, auto_reoffer_on_available = false`);
  sent = [];
  alerts = [];
});

async function start(...phones: string[]) {
  for (const p of phones) assert.equal(await agentSays(p, "بدء"), "available");
}

test("languages: pure helpers and the agents page validation", () => {
  assert.equal(orderLanguage({ customer_language: "fr" }), "fr");
  assert.equal(orderLanguage({ customer_language: null }), "ar");
  assert.equal(orderLanguage({}), "ar");
  assert.deepEqual(agentLanguages({ delivery_languages: ["fr", "ar"] }), ["ar", "fr"]);
  assert.deepEqual(agentLanguages({}), ["ar"]);
  assert.equal(agentSpeaks({ delivery_languages: ["fr"] }, "ar"), false);
  assert.equal(noLanguageAgentText("fr", "#A17"), "طلب بالفرنسية ولا يوجد مندوب متاح يتحدث الفرنسية #A17");
  const base = { whatsappPhone: "36000301", defaultDeliveryFee: "150", dispatchEnabled: true };
  assert.equal(validateAgentEdit({ ...base, languages: [] }), "اختر لغة واحدة على الأقل للمندوب.");
  assert.equal(validateAgentEdit({ ...base, languages: ["en"] }), "لغة غير صالحة.");
  assert.deepEqual(validateAgentEdit({ ...base, languages: ["fr", "ar"] }), {
    whatsapp_phone: "22236000301",
    default_delivery_fee: 150,
    dispatch_enabled: true,
    delivery_languages: ["ar", "fr"],
  });
});

test("the database refuses an agent with no language or an unknown one", async () => {
  await assert.rejects(db.query(`update public.treasury_parties set delivery_languages = '{}' where id = $1`, [agentAr]));
  await assert.rejects(db.query(`update public.treasury_parties set delivery_languages = '{en}' where id = $1`, [agentAr]));
  await assert.rejects(db.query(`update public.orders set customer_language = 'en' where id = $1`, [await newOrder(null)]));
});

test("customer_language: from the conversation on creation, 'ar' otherwise; staff edits are logged", async () => {
  assert.equal(await lang(await newOrder(await chat("fr"))), "fr");
  assert.equal(await lang(await newOrder(await chat("ar"))), "ar");
  assert.equal(await lang(await newOrder(await chat(null))), "ar", "chat with no language yet");
  assert.equal(await lang(await newOrder(null)), "ar", "no conversation");
  const explicit = (await one<{ id: string }>(
    `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, unit_price, quantity, status, customer_language)
     values ($1, $2, 'MRU', 'X', '37009999', 1200, 1200, 1, 'pending', 'fr') returning id`,
    [productId, country],
  )).id;
  assert.equal(await lang(explicit), "fr", "an explicit value is kept");

  const id = await newOrder(await chat("ar"));
  const set = (l: string) => one<{ r: Record<string, unknown> }>(`select public.order_set_customer_language($1, $2, $3) as r`, [id, l, STAFF]).then((x) => x.r);
  assert.deepEqual(await set("fr"), { ok: true, changed: true, language: "fr", from: "ar" });
  assert.equal(await lang(id), "fr");
  assert.equal((await set("fr")).changed, false, "same language: no change, no row");
  assert.equal((await set("en")).error, "invalid_language");
  const h = await history(id);
  assert.equal(h.length, 1);
  assert.equal(h[0].new_status, "customer language changed");
  assert.equal(h[0].old_status, "pending", "status unchanged");
  assert.equal(h[0].changed_by, STAFF);
  assert.deepEqual(h[0].detail, { from: "ar", to: "fr" });
});

test("French order: offered only to the agents who speak French", async () => {
  await start(PHONE_AR, PHONE_FR, PHONE_BOTH);
  const id = await confirmedOrder("fr");
  sent = [];
  await runtime.handlers.tick();
  assert.deepEqual(offeredTo(id).sort(), [PHONE_FR, PHONE_BOTH].sort());
  assert.equal(alerts.length, 0);
});

test("Arabic order: offered only to the agents who speak Arabic", async () => {
  await start(PHONE_AR, PHONE_FR, PHONE_BOTH);
  const id = await confirmedOrder("ar");
  sent = [];
  await runtime.handlers.tick();
  assert.deepEqual(offeredTo(id).sort(), [PHONE_AR, PHONE_BOTH].sort());
});

test("an agent with both languages receives both kinds of orders", async () => {
  await start(PHONE_BOTH);
  const fr = await confirmedOrder("fr");
  const ar = await confirmedOrder("ar");
  sent = [];
  await runtime.handlers.tick();
  assert.deepEqual(offeredTo(fr), [PHONE_BOTH]);
  assert.deepEqual(offeredTo(ar), [PHONE_BOTH]);
  assert.equal(await tapAccept(PHONE_BOTH, fr), "won");
});

test("French order with no French-speaking agent available: nobody is offered, the team is alerted", async () => {
  await start(PHONE_AR);
  const id = await confirmedOrder("fr");
  const code = (await one<{ c: string }>(`select short_code as c from public.orders where id = $1`, [id])).c;
  sent = [];
  await runtime.handlers.tick();
  assert.deepEqual(offeredTo(id), [], "the Arabic-only agent gets nothing");
  assert.equal(sent.length, 0);
  assert.deepEqual(alerts, [{ body: `طلب بالفرنسية ولا يوجد مندوب متاح يتحدث الفرنسية #${code}`, kind: "dispatch" }]);
  const row = await one<{ s: string; a: string | null; al: string | null }>(
    `select delivery_state as s, delivery_agent_id as a, dispatch_alerted_at as al from public.orders where id = $1`,
    [id],
  );
  assert.equal(row.s, "offered");
  assert.equal(row.a, null);
  assert.ok(row.al, "alerted once: the «nobody accepted» timeout will not alert again");
  // The next ticks do not alert again.
  await runtime.handlers.tick();
  assert.equal(alerts.length, 1);
});

test("resend: only agents who speak the order's language; none → refused with the count of the others", async () => {
  await start(PHONE_AR, PHONE_FR);
  const fr = await offeredOrder("fr");
  sent = [];
  const r = await resend(fr);
  assert.equal(r.ok, true);
  assert.equal(r.sent, 1);
  assert.equal(r.language, "fr");
  assert.equal(r.languageOverride, false);
  assert.deepEqual(offeredTo(fr), [PHONE_FR]);
  assert.equal((await history(fr)).at(-1)?.new_status, "re-offered");

  // The only French agent holds it: the others don't speak French.
  assert.equal(await tapAccept(PHONE_FR, fr), "won");
  await db.query(`update public.orders set reoffered_at = null where id = $1`, [fr]);
  sent = [];
  assert.deepEqual(await resend(fr, agentFr), { ok: false, error: "no_language_agent", language: "fr", others: 1 });
  assert.equal(sent.length, 0, "nothing sent, nothing withdrawn");
  assert.equal((await one<{ a: string }>(`select delivery_agent_id as a from public.orders where id = $1`, [fr])).a, agentFr);
});

test("the manual language override sends to all available agents and is logged", async () => {
  await start(PHONE_AR);
  await db.query(`update public.treasury_parties set delivery_languages = '{ar}' where id = $1`, [agentBoth]);
  await start(PHONE_BOTH);
  const fr = await offeredOrder("fr");
  sent = [];
  assert.equal((await resend(fr)).error, "no_language_agent");

  const r = await resend(fr, null, true);
  assert.equal(r.ok, true);
  assert.equal(r.sent, 2);
  assert.equal(r.languageOverride, true);
  assert.deepEqual(offeredTo(fr).sort(), [PHONE_AR, PHONE_BOTH].sort());
  const h = await history(fr);
  assert.equal(h.length, 1);
  assert.equal(h[0].new_status, "language override");
  assert.equal(h[0].changed_by, STAFF);
  assert.equal(h[0].detail?.language, "fr");
  assert.equal(h[0].detail?.agents, 2);

  // The override is ignored while an agent who speaks the language is available.
  await db.query(`update public.treasury_parties set delivery_languages = '{ar,fr}' where id = $1`, [agentBoth]);
  await db.query(`update public.orders set reoffered_at = null where id = $1`, [fr]);
  sent = [];
  const again = await resend(fr, null, true);
  assert.equal(again.languageOverride, false);
  assert.deepEqual(offeredTo(fr), [PHONE_BOTH]);
  assert.equal((await history(fr)).at(-1)?.new_status, "re-offered");
});

test("auto re-offer on «بدء العمل» only offers the agent orders in a language he speaks", async () => {
  await settings(`auto_reoffer_on_available = true, max_open_orders_per_agent = 2`);
  const fr1 = await offeredOrder("fr", 50);
  const ar1 = await offeredOrder("ar", 40);
  const fr2 = await offeredOrder("fr", 30);
  const ar2 = await offeredOrder("ar", 20);
  sent = [];

  assert.equal(await agentSays(PHONE_FR, "بدء"), "available");
  assert.deepEqual(offerIds(PHONE_FR).map((x) => [fr1, fr2].find((id) => x.includes(id))), [fr1, fr2], "his limit counts only French orders");

  assert.equal(await agentSays(PHONE_AR, "بدء"), "available");
  assert.deepEqual(offerIds(PHONE_AR).map((x) => [ar1, ar2].find((id) => x.includes(id))), [ar1, ar2]);

  await settings(`max_open_orders_per_agent = null`);
  sent = [];
  assert.equal(await agentSays(PHONE_BOTH, "بدء"), "available");
  assert.equal(offerIds(PHONE_BOTH).length, 4, "both languages: every order");
  assert.equal((await history(fr1)).at(-1)?.new_status, "auto re-offered on availability");
});
