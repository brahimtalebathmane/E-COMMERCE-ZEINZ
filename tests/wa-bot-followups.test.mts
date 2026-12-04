/**
 * Automatic follow-ups (089 + _shared/bot/followups.ts): the stage and timing
 * rules (pure), then the whole tick on PGlite with every migration — the
 * candidates query, the at-most-once mark, the switch, and what is recorded.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { freshDb, insertProduct } from "./pglite/harness.mjs";
import { pgliteSupabase } from "./support/pglite-supabase.mts";
import { createBotStore, type BotDb } from "../supabase/functions/_shared/bot/store.ts";
import { planFollowup, runFollowups, type FollowupCandidate, type FollowupDeps } from "../supabase/functions/_shared/bot/followups.ts";
import type { BotSettings } from "../supabase/functions/_shared/bot/types.ts";

const H = 60 * 60 * 1000;
const day = (h: number, m = 0) => Date.UTC(2026, 10, 28, h, m);
const iso = (ms: number) => new Date(ms).toISOString();

const settings = {
  enabled: true,
  followups_enabled: true,
  whitelist_mode: false,
  whitelist_numbers: [],
  handoff_message_ar: "شكراً لك، سيتواصل معك أحد أعضاء فريقنا في أقرب وقت.",
  handoff_message_fr: "Merci, un membre de notre équipe vous répond bientôt.",
  handoff_message_night_ar: "سيرد عليك فريقنا هنا من الساعة 08:00",
  handoff_message_night_fr: "Notre équipe vous répond ici dès 08:00",
} as unknown as BotSettings;

const FIRST_REPLY = "مرحباً بك في متجر زينة 🌸\n*ساعة ذكية* بسعر 1200\n*لتأكيد طلبك، أرسل اسم مقاطعتك*";

function cand(over: Partial<FollowupCandidate> = {}): FollowupCandidate {
  return {
    id: "c1", wa_id: "22236000001", wa_user_id: null, language: "ar", mode: "bot", human_until: null, opted_out: false, area: null,
    bot_last_input_at: null, product_id: "p1", followup_stage: null, followup_count: 0, last_followup_at: null,
    last_customer_message_at: iso(day(10)), last_text: FIRST_REPLY, last_type: "image", last_sender: "bot", last_sent_at: iso(day(10, 1)),
    last_image_caption: null, ...over,
  };
}
const templates = new Map([["نشوف", "خذ وقتك، نحن هنا متى أردت"], ["لا", "لا مشكلة، شكراً على وقتك"]]);
const ctx = { settings, templates, productName: "الساعة الذكية" };

test("stage A: +1 h [تذكير 1] with the product name, +20 h [تذكير أخير], then nothing", () => {
  assert.deepEqual(planFollowup(cand(), day(10, 30), ctx), { send: false, reason: "not_yet" });
  const p1 = planFollowup(cand(), day(11, 2), ctx);
  assert.equal(p1.send && p1.label, "تذكير 1");
  assert.equal(p1.send && p1.text, "ما زال بإمكانك طلب *الساعة الذكية*\n🚚 توصيل مجاني ودفع عند الاستلام\n*لتأكيد طلبك، أرسل اسم مقاطعتك*");
  const after1 = cand({ followup_stage: "A", followup_count: 1, last_followup_at: iso(day(11, 2)), last_customer_message_at: iso(day(0, 30)), last_sent_at: iso(day(0, 31)) });
  // Customer came at 00:30: the second one is due 20 h after our reply, inside the 23 h window.
  const p2 = planFollowup(after1, day(20, 40), ctx);
  assert.equal(p2.send && p2.label, "تذكير أخير");
  assert.equal(p2.send && p2.count, 1);
  assert.deepEqual(planFollowup({ ...after1, followup_count: 2 }, day(21), ctx), { send: false, reason: "done" });
});

test("stage A: customer came at night → [تذكير الصباح] from 08:00, nothing before", () => {
  const night = cand({ last_customer_message_at: iso(day(2)), last_sent_at: iso(day(2, 1)) });
  assert.deepEqual(planFollowup(night, day(7, 50), ctx), { send: false, reason: "night" });
  const p = planFollowup(night, day(8, 0), ctx);
  assert.equal(p.send && p.label, "تذكير الصباح");
  assert.equal(p.send && p.text, "صباح النور، التوصيل اليوم مجاني\n*لتأكيد طلبك، أرسل اسم مقاطعتك*");
});

test("stage A needs no area yet; B on 'هل نؤكد طلبك؟' after 30 min; C on [نشوف] after 20 h only once", () => {
  assert.deepEqual(planFollowup(cand({ area: "عرفات" }), day(12), ctx), { send: false, reason: "no_stage" });
  const b = cand({ last_text: "تفرغ زينة ✅\n*هل نؤكد طلبك؟*" });
  assert.deepEqual(planFollowup(b, day(10, 20), ctx), { send: false, reason: "not_yet" });
  const pb = planFollowup(b, day(10, 32), ctx);
  assert.equal(pb.send && pb.text, '*هل نؤكد طلبك؟*\nاكتب "نعم" فقط');
  const c = cand({ last_text: "خذ وقتك، نحن هنا متى أردت", last_customer_message_at: iso(day(0, 10)), last_sent_at: iso(day(0, 11)) });
  assert.equal(planFollowup(c, day(19), ctx).send, false);
  const pc = planFollowup(c, day(20, 15), ctx);
  assert.equal(pc.send && pc.label, "تذكير أخير");
  assert.deepEqual(planFollowup({ ...c, followup_stage: "C", followup_count: 1, last_followup_at: iso(day(20, 15)) }, day(21), ctx), { send: false, reason: "done" });
});

test("never: at night, after [لا] or a handoff text, outside the 23 h window, or without a product name", () => {
  assert.deepEqual(planFollowup(cand(), day(22, 30), ctx), { send: false, reason: "night" });
  assert.deepEqual(planFollowup(cand({ last_text: "لا مشكلة، *شكراً* على وقتك" }), day(12), ctx), { send: false, reason: "closed" });
  assert.deepEqual(planFollowup(cand({ last_text: settings.handoff_message_night_ar }), day(12), ctx), { send: false, reason: "closed" });
  assert.deepEqual(planFollowup(cand({ last_customer_message_at: iso(day(10) - 24 * H), last_sent_at: iso(day(10) - 24 * H + 60_000) }), day(12), ctx), {
    send: false,
    reason: "window_closed",
  });
  assert.deepEqual(planFollowup(cand(), day(12), { ...ctx, productName: null }), { send: false, reason: "no_product" });
});

test("a customer reply resets the count; French texts; a rules [label] overrides the default", () => {
  // One reminder was sent, then the customer wrote and we answered with the first reply again.
  const reset = cand({ followup_stage: "A", followup_count: 2, last_followup_at: iso(day(9)), last_customer_message_at: iso(day(10)), last_sent_at: iso(day(10, 1)) });
  const p = planFollowup(reset, day(11, 5), ctx);
  assert.equal(p.send && p.count, 0);
  const fr = planFollowup(cand({ language: "fr", last_text: "… *Pour confirmer, envoyez votre quartier*" }), day(11, 5), ctx);
  assert.equal(fr.send && fr.text, "Vous pouvez toujours commander *الساعة الذكية*\n🚚 Livraison gratuite, paiement à la livraison\n*Pour confirmer, envoyez votre quartier*");
  const custom = planFollowup(cand(), day(11, 5), { ...ctx, templates: new Map([...templates, ["تذكير 1", "هل ما زلت مهتماً بـ *{المنتج}*؟"]]) });
  assert.equal(custom.send && custom.text, "هل ما زلت مهتماً بـ *الساعة الذكية*؟");
});

// ---------- the tick on the database ----------
type Db = Awaited<ReturnType<typeof freshDb>>;
let db: Db;
let deps: FollowupDeps;
let sent: Array<{ phone: string | null; body: string }> = [];
let seq = 0;
let productId = "";

before(async () => {
  db = await freshDb();
  productId = await insertProduct(db, { slug: "watch", iso: "MR", price: 1500 });
  await db.query(`update public.products set bot_enabled = true, media_url = 'https://cdn.example/watch.jpg' where id = $1`, [productId]);
  const { client } = pgliteSupabase(db);
  deps = {
    store: createBotStore(client as unknown as BotDb),
    provider: {
      async sendText(to, body) {
        sent.push({ phone: to.phone, body });
        seq += 1;
        return { ok: true, providerMessageId: `prov-${seq}`, wamid: `wamid.f-${seq}`, status: "accepted" };
      },
    },
    // Real time, but the clock is checked against Nouakchott daytime: tests pin it to noon today.
    now: () => noon,
    newId: () => crypto.randomUUID(),
    log: () => {},
  };
});

after(async () => {
  await db.close();
});

const today = new Date();
const noon = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 12, 0);

beforeEach(async () => {
  sent = [];
  await db.query(`delete from public.orders`);
  await db.query(`delete from public.wa_messages`);
  await db.query(`delete from public.wa_conversations`);
  await db.query(`update public.bot_settings set enabled = true, followups_enabled = true, whitelist_mode = false`);
});

async function ingest(event: Record<string, unknown>) {
  const r = await db.query<{ r: { conversation_id: string } }>(`select public.wa_ingest_message($1::jsonb) as r`, [JSON.stringify(event)]);
  return r.rows[0].r.conversation_id;
}

/** A customer message at `customerAt`, our first reply (photo + caption) a minute later. */
async function chat(wa: string, customerAt: number, reply = FIRST_REPLY) {
  const id = await ingest({ kind: "inbound", wa_id: wa, customer_name: "x", wamid: `wamid.in-${++seq}`, type: "text", text: "مرحبا", sent_at: iso(customerAt) });
  await ingest({
    kind: "outbound", sender: "bot", wa_id: wa, wamid: `wamid.out-${++seq}`, provider_message_id: `p-${seq}`, type: "image", text: reply,
    status: "accepted", sent_at: iso(customerAt + 60_000), raw: { purpose: "bot", product_id: productId },
  });
  await db.query(`update public.wa_conversations set product_id = $2 where id = $1`, [id, productId]);
  return id;
}

test("tick: due chats get one reminder, recorded as a bot follow-up; a second tick sends nothing", async () => {
  const due = await chat("22236000011", noon - 2 * H);
  await chat("22236000012", noon - 20 * 60 * 1000); // too early
  const ordered = await chat("22236000013", noon - 2 * H);
  const country = (await db.query<{ country_id: string }>(`select country_id from public.products where id = $1`, [productId])).rows[0].country_id;
  await db.query(
    `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, quantity, status, source, manual_sale_channel, wa_conversation_id, delivery_area, delivery_address)
     values ($1, $2, 'MRU', 'x', '+22236000013', 1500, 1, 'pending', 'manual', 'whatsapp', $3, 'عرفات', 'عرفات')`,
    [productId, country, ordered],
  );

  const r = await runFollowups(deps);
  assert.equal(r.candidates, 2); // the chat with an order is not a candidate
  assert.equal(r.sent, 1);
  assert.deepEqual(sent.map((s) => s.phone), ["22236000011"]);
  assert.match(sent[0].body, /^ما زال بإمكانك طلب \*watch\*/);
  const msg = (await db.query<Record<string, unknown>>(`select sender, type, raw from public.wa_messages where conversation_id = $1 and direction = 'out' order by sent_at desc limit 1`, [due])).rows[0];
  assert.equal(msg.sender, "bot");
  assert.deepEqual([(msg.raw as Record<string, unknown>).purpose, (msg.raw as Record<string, unknown>).stage], ["followup", "A"]);
  const c = (await db.query<Record<string, unknown>>(`select followup_stage, followup_count, last_followup_at from public.wa_conversations where id = $1`, [due])).rows[0];
  assert.deepEqual([c.followup_stage, c.followup_count, !!c.last_followup_at], ["A", 1, true]);

  sent = [];
  const again = await runFollowups(deps);
  assert.equal(again.sent, 0);
  assert.equal(sent.length, 0);
});

test("tick: switch off, kill switch off, human mode, opted out → nothing", async () => {
  const id = await chat("22236000021", noon - 2 * H);
  await db.query(`update public.bot_settings set followups_enabled = false`);
  assert.equal((await runFollowups(deps)).state, "disabled");
  await db.query(`update public.bot_settings set followups_enabled = true, enabled = false`);
  assert.equal((await runFollowups(deps)).state, "disabled");
  await db.query(`update public.bot_settings set enabled = true`);
  await db.query(`update public.wa_conversations set mode = 'human' where id = $1`, [id]);
  assert.equal((await runFollowups(deps)).candidates, 0);
  await db.query(`update public.wa_conversations set mode = 'bot', opted_out = true where id = $1`, [id]);
  assert.equal((await runFollowups(deps)).candidates, 0);
  assert.equal(sent.length, 0);
});

test("mark is at most once: a stale expected value is refused", async () => {
  const id = await chat("22236000031", noon - 2 * H);
  const store = deps.store;
  assert.equal(await store.followupMark(id, "A", 1, null, new Date(noon).toISOString()), true);
  assert.equal(await store.followupMark(id, "A", 1, null, new Date(noon).toISOString()), false);
});
