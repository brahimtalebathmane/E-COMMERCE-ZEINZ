/** 2026-12-24: WhatsApp refused every message for ~20 s; replies must still arrive, once. */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, insertProduct } from "./pglite/harness.mjs";
import { pgliteSupabase } from "./support/pglite-supabase.mts";
import { createBotStore, type BotDb } from "../supabase/functions/_shared/bot/store.ts";
import { ownWords, runBot, withoutStalePending, SEND_FAILED_REASON, type BotDeps } from "../supabase/functions/_shared/bot/engine.ts";
import { resendFailedReplies } from "../supabase/functions/_shared/bot/resend-failed.ts";
import { isTransientSendError, withSendRetry } from "../supabase/functions/_shared/provider/retry.ts";
import { detectLanguage } from "../supabase/functions/_shared/bot/prompt.ts";
import { transportListSpec } from "../supabase/functions/_shared/bot/transport.ts";
import { AUTOMATION_OFF, placeNameFor } from "../supabase/functions/_shared/automation/logic.ts";
import type { SendResult } from "../supabase/functions/_shared/provider/types.ts";

const WA = "22236000001";
const REFUSED: SendResult = { ok: false, errorCode: "131000", errorMessage: "(#131000) Something went wrong", retryable: false, windowClosed: false };
let db: Awaited<ReturnType<typeof freshDb>>;
let deps: BotDeps;
let down = false;
let clock = Date.now();
let seq = 0;
let sent: string[] = [];
let confirmed: string[] = [];
let pushes: string[] = [];
let modelCalls = 0;
let steps: unknown[][] = [];
let productId = "";
let createdOrder = "";
let orderConv = "";

before(async () => {
  db = await freshDb();
  productId = await insertProduct(db, { slug: "watch", iso: "MR", price: 1500 });
  await db.query(`update public.products set bot_enabled = true where id = $1`, [productId]);
  const send = async (_to: unknown, body: string): Promise<SendResult> => {
    if (down) return REFUSED;
    sent.push(body);
    return { ok: true, providerMessageId: `p-${++seq}`, wamid: `wamid.out-${seq}`, status: "accepted" };
  };
  deps = {
    store: createBotStore(pgliteSupabase(db).client as unknown as BotDb),
    model: {
      async create() {
        modelCalls += 1;
        const step = steps.shift();
        if (step) return { id: "m", type: "message", role: "assistant", model: "x", content: step, stop_reason: (step[0] as { type: string }).type === "tool_use" ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } as never;
        return { id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "السعر 1500 أوقية" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } as never;
      },
    },
    provider: { sendText: send, sendImage: async (to, url) => send(to, url) },
    app: { async createOrder() { createdOrder = await order(orderConv); return { ok: true, orderId: createdOrder, unitPrice: 1500, total: 1500, currency: "MRU" }; }, async leadSubmitted() { return { state: "sent" }; }, async notifyHandoff(i: { reason: string }) { pushes.push(i.reason); } } as never,
    sleep: async () => {},
    now: () => clock,
    newId: () => crypto.randomUUID(),
    log: () => {},
    automation: {
      settings: async () => ({ ...AUTOMATION_OFF, test_mode: false, whitelist_mode: false, confirm_buttons_enabled: true }),
      async confirmOrder(orderId) {
        if (down) return { ok: false, messageId: null, reason: "send_failed", error: REFUSED.ok ? "" : REFUSED.errorMessage };
        confirmed.push(orderId);
        await db.query(`update public.orders set confirm_state = 'awaiting' where id = $1`, [orderId]);
        return { ok: true, messageId: null };
      },
    },
  };
});
after(async () => { await db.close(); });
beforeEach(async () => {
  down = false; sent = []; confirmed = []; pushes = []; modelCalls = 0; steps = []; clock = Date.now();
  for (const t of ["wa_messages", "bot_runs", "orders", "wa_conversations"]) await db.query(`delete from public.${t}`);
  await db.query(`update public.bot_settings set enabled = true, whitelist_mode = false, debounce_seconds = 0`);
});

async function inbound(body: string, type = "text") {
  const at = new Date(clock - 1000).toISOString();
  const r = await db.query<{ r: { conversation_id: string; message_id: string } }>(`select public.wa_ingest_message($1::jsonb) as r`, [
    JSON.stringify({ kind: "inbound", wa_id: WA, wamid: `wamid.in-${++seq}`, type, text: body, sent_at: at }),
  ]);
  return { conversationId: r.rows[0].r.conversation_id, messageId: r.rows[0].r.message_id, sentAt: at };
}
async function order(conversationId: string, status = "pending") {
  const country = (await db.query<{ country_id: string }>(`select country_id from public.products where id = $1`, [productId])).rows[0]?.country_id;
  const r = await db.query<{ id: string }>(
    `insert into public.orders (product_id, customer_name, phone, total_price, status, currency, country_id, wa_conversation_id) values ($1,'x','+22236000001',1500,$2,'MRU',$3,$4) returning id`,
    [productId, status, country, conversationId]);
  return r.rows[0].id;
}
async function tick(afterMs: number) {
  clock = Date.now() + afterMs;
  const p: Promise<unknown>[] = [];
  const r = await resendFailedReplies(deps, (x) => p.push(x));
  await Promise.all(p);
  return r;
}

test("a short refusal is ridden out, for every kind of message; a real refusal is not repeated", async () => {
  let n = 0;
  const waits: number[] = [];
  let answer: SendResult = REFUSED;
  const p = withSendRetry(
    { sendText: async () => (++n >= 3 ? ({ ok: true, providerMessageId: "p", wamid: null, status: "accepted" } as SendResult) : answer), sendInteractive: async () => { n += 1; return answer; } } as never,
    { sleep: async (ms) => { waits.push(ms); }, now: () => 0 },
  ) as Record<string, (...a: unknown[]) => Promise<SendResult>>;
  assert.equal((await p.sendText()).ok, true);
  assert.deepEqual(waits, [2000, 6000]);
  n = 0;
  await p.sendInteractive();
  assert.equal(n, 3);
  await p.sendInteractive();
  assert.equal(n, 4, "cooldown: one try");
  answer = { ...REFUSED, errorCode: "131047" } as SendResult;
  n = 0;
  await p.sendInteractive();
  assert.equal(n, 1);
  assert.equal(isTransientSendError("131000: (#131000) Something went wrong"), true);
  assert.equal(isTransientSendError("131047: Re-engagement message"), false);
});

test("an order whose summary was refused gets it from the tick, once, with no model call", async () => {
  const m = await inbound("الأمانة للنقل");
  const id = await order(m.conversationId);
  down = true;
  assert.equal((await runBot(m, deps)).outcome, "failed");
  modelCalls = 0;
  assert.equal((await tick(5_000)).started, 0, "too early");
  await tick(40_000);
  assert.deepEqual(confirmed, [], "still down");
  down = false;
  assert.equal((await tick(70_000)).started, 1);
  assert.deepEqual(confirmed, [id]);
  assert.equal(modelCalls, 0);
  const c = (await db.query<{ needs_attention: boolean }>(`select needs_attention from public.wa_conversations`)).rows[0];
  assert.equal(c.needs_attention, false);
  assert.equal((await tick(600_000)).started, 0, "delivered: never again");
});

test("an order the team already handled gets nothing", async () => {
  const m = await inbound("الأمانة للنقل");
  const id = await order(m.conversationId);
  down = true;
  await runBot(m, deps);
  await db.query(`update public.orders set confirm_state = 'call_list' where id = $1`, [id]);
  down = false;
  await tick(60_000);
  assert.deepEqual([confirmed, sent], [[], []]);
  assert.equal((await tick(600_000)).started, 0);
});

test("a plain reply refused is written and sent again; overlapping ticks answer once; the team is told at the third failure", async () => {
  const m = await inbound("بكم؟");
  down = true;
  await runBot(m, deps);
  assert.equal((await db.query<{ r: string }>(`select attention_reason r from public.wa_conversations`)).rows[0].r, SEND_FAILED_REASON);
  await tick(40_000);
  assert.equal(pushes.length, 0);
  await tick(120_000);
  assert.equal(pushes.length, 1);
  await tick(180_000);
  assert.equal(pushes.length, 1);
  down = false;
  const p: Promise<unknown>[] = [];
  clock = Date.now() + 3_600_000;
  await resendFailedReplies(deps, (x) => p.push(x));
  await resendFailedReplies(deps, (x) => p.push(x));
  await Promise.all(p);
  assert.deepEqual(sent, ["السعر 1500 أوقية"]);
});

const FR_REPLY = "Merci, votre commande est confirmée\nLe livreur vous appelle à la gare et vous envoie le reçu de la compagnie";

test("a French customer taps an Arabic row: the reply stays French and is sent", async () => {
  const m = await inbound("سونف", "interactive");
  await db.query(`update public.wa_conversations set language = 'fr'`);
  steps = [[{ type: "text", text: FR_REPLY }]];
  assert.equal((await runBot(m, deps)).outcome, "replied");
  assert.deepEqual(sent, [FR_REPLY]);
  assert.equal(detectLanguage([ownWords({ type: "interactive", text: "سونف" })], "ar"), "ar");
  assert.equal(detectLanguage([ownWords({ type: "text", text: "سلام" })], "fr"), "ar", "typed Arabic still switches");
});

test("an unusable reply after an order: the summary goes, never the sorry text", async () => {
  const m = await inbound("عرفات");
  orderConv = m.conversationId;
  steps = [
    [{ type: "tool_use", id: "t1", name: "create_order", input: { product_id: productId, quantity: 1, area: "عرفات", address: "عرفات", phone: "36000001", customer_name: "x", summary_confirmed: true } }],
    [{ type: "text", text: "Thank you so much for your order" }],
    [{ type: "text", text: "Thank you so much for your order" }],
  ];
  const r = await runBot(m, deps);
  assert.equal(r.outcome, "replied");
  assert.deepEqual([confirmed, sent], [[createdOrder], []]);
});

test("the transport list and the summary use the French company names in a French chat", () => {
  const rows = (l: "ar" | "fr") => (transportListSpec([{ wilaya: "w", name_ar: "سونف", name_fr: "SONEF", sort_order: 1 }], l) as { rows: Array<{ title: string }> }).rows.map((r) => r.title);
  assert.deepEqual(rows("fr"), ["SONEF", "Autre compagnie"]);
  assert.deepEqual(rows("ar"), ["سونف", "شركة نقل مختلفة"]);
  for (const n of ["سونف", "الفلاح للنقل", "طيبة للنقل", "قرطبة للنقل", "الهجرة للنقل", "الأمانة للنقل", "التيسير للنقل", "بريمير كلاس", "ساليمة فوياج", "السلامة للنقل", "الموريتانية للنقل", "المسافر للنقل", "28 نوفمبر"]) {
    assert.doesNotMatch(placeNameFor(n, "fr"), /[\u0600-\u06FF]/, n);
  }
});

const handoff = (id: string) => [{ type: "tool_use", id, name: "handoff_to_human", input: { reason: "منتجان" } }];
const mode = async () => (await db.query<{ mode: string }>(`select mode from public.wa_conversations`)).rows[0].mode;

test("an ad tapped months ago is not read with today's: no 'two products' handoff", async () => {
  await db.query(`select public.wa_ingest_message($1::jsonb)`, [
    JSON.stringify({ kind: "history", direction: "in", wa_id: WA, wamid: `wamid.old-${++seq}`, type: "text", text: "جهاز قديم", sent_at: new Date(clock - 55 * 86_400_000).toISOString() }),
  ]);
  const m = await inbound("watch");
  const ctx = await deps.store.context(m.conversationId, 20);
  assert.equal(ctx!.messages.length, 2, "the old message is in the stored chat");
  assert.deepEqual(withoutStalePending(ctx!.messages).map((x) => x.text), ["watch"]);
  steps = [handoff("h1"), [{ type: "text", text: "السعر 1500 أوقية" }]];
  assert.equal((await runBot(m, deps)).outcome, "replied");
  assert.deepEqual([sent, await mode()], [["السعر 1500 أوقية"], "bot"]);
});

test("a real reason for the team still hands off", async () => {
  const m = await inbound("المنتج الذي وصلني لا يعمل");
  steps = [handoff("h2")];
  assert.equal((await runBot(m, deps)).outcome, "handoff");
  assert.equal(await mode(), "human");
});
