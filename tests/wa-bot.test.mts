/**
 * The WhatsApp bot end to end on a real Postgres (PGlite with every
 * migration): gate, debounce, lock, voice notes, tools (area → LeadSubmitted,
 * order, photo, handoff, opt-out), the model failing, a staff reply winning,
 * the test chat, cost, and the HTTP handler. The model, WhatsApp provider and
 * Next.js app are fakes that record what they were asked.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";

import { freshDb, insertProduct } from "./pglite/harness.mjs";
import { pgliteSupabase } from "./support/pglite-supabase.mts";
import { createBotStore, type BotDb } from "../supabase/functions/_shared/bot/store.ts";
import { clip, gate, isWhitelisted, pickUpsell, runBot, testBot, unanswered, upsellText, wellFormed, type BotDeps } from "../supabase/functions/_shared/bot/engine.ts";
import { callCostUsd } from "../supabase/functions/_shared/bot/cost.ts";
import { normalizeMauritanianPhone } from "../supabase/functions/_shared/bot/tools.ts";
import { sendConfirmedUpsell } from "../supabase/functions/_shared/bot/upsell.ts";
import { buildHistory, detectLanguage, isNight } from "../supabase/functions/_shared/bot/prompt.ts";
import { cleanReply, replyProblem } from "../supabase/functions/_shared/bot/reply-check.ts";
import { handleBotRequest, type BotHandlerDeps } from "../supabase/functions/_shared/bot/handler.ts";
import { retryCandidates, retryFallbacks } from "../supabase/functions/_shared/bot/retry-fallbacks.ts";
import { newCustomerMessages } from "../supabase/functions/_shared/webhook.ts";
import { roleFromAuthorization } from "../supabase/functions/_shared/wa-send-handler.ts";
import { createServiceAuth, presentedKey } from "../supabase/functions/_shared/service-auth.ts";
import type { AppClient, BotMessage, CreateOrderInput } from "../supabase/functions/_shared/bot/types.ts";
import type { Recipient, SendResult } from "../supabase/functions/_shared/provider/types.ts";

type Db = Awaited<ReturnType<typeof freshDb>>;
let db: Db;
let deps: BotDeps;

const WA = "22236000001";
let clock = Date.now();
let seq = 0;
let productId = "";

// ---------- fakes ----------
type ModelStep = Anthropic.ContentBlock[] | Error | ((params: Anthropic.MessageCreateParamsNonStreaming) => Anthropic.ContentBlock[]);
let modelSteps: ModelStep[] = [];
let modelRequests: Anthropic.MessageCreateParamsNonStreaming[] = [];

function message(content: Anthropic.ContentBlock[]): Anthropic.Message {
  const toolUse = content.some((b) => b.type === "tool_use");
  return {
    id: `msg_${++seq}`,
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content,
    stop_reason: toolUse ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 },
  } as unknown as Anthropic.Message;
}
const text = (t: string) => ({ type: "text", text: t, citations: null }) as unknown as Anthropic.ContentBlock;
const tool = (name: string, input: Record<string, unknown>) =>
  ({ type: "tool_use", id: `tu_${++seq}`, name, input }) as unknown as Anthropic.ContentBlock;

type Sent = { kind: "text" | "image"; to: Recipient; body: string };
let sent: Sent[] = [];
let sendFails = false;
function ok(): SendResult {
  seq += 1;
  return { ok: true, providerMessageId: `prov-${seq}`, wamid: `wamid.bot-${seq}`, status: "accepted" };
}

let orders: CreateOrderInput[] = [];
let leads: string[] = [];
let pushes: Array<{ conversationId: string; reason: string }> = [];
let alerts: Array<{ title: string; kind?: string | null }> = [];
const app: AppClient = {
  async alert(input) {
    alerts.push({ title: input.title, kind: input.kind });
  },
  async createOrder(input) {
    orders.push(input);
    return { ok: true, orderId: "aaaaaaaa-0000-0000-0000-000000000001", unitPrice: 1200, total: 1200 * input.quantity, currency: "MRU" };
  },
  async leadSubmitted(conversationId) {
    leads.push(conversationId);
    return { state: "sent" };
  },
  async notifyHandoff(input) {
    pushes.push({ conversationId: input.conversationId, reason: input.reason });
  },
};

let onSleep: (() => Promise<void>) | null = null;

before(async () => {
  db = await freshDb();
  productId = await insertProduct(db, { slug: "watch", iso: "MR", price: 1500 });
  await db.query(`update public.products set bot_enabled = true, discount_price = 1200, media_url = 'https://cdn.example/watch.jpg', bot_notes = 'ضمان سنة' where id = $1`, [productId]);
  const { client } = pgliteSupabase(db);
  deps = {
    store: createBotStore(client as unknown as BotDb),
    model: {
      async create(params) {
        modelRequests.push(structuredClone(params));
        const step = modelSteps.shift();
        if (!step) return message([text("حسناً")]);
        if (step instanceof Error) throw step;
        return message(typeof step === "function" ? step(params) : step);
      },
    },
    provider: {
      async sendText(to, body) {
        if (sendFails) return { ok: false, errorCode: "500", errorMessage: "boom", retryable: true, windowClosed: false };
        sent.push({ kind: "text", to, body });
        return ok();
      },
      async sendImage(to, url, caption) {
        sent.push({ kind: "image", to, body: `${url}|${caption}` });
        return ok();
      },
    },
    app,
    sleep: async (ms) => {
      clock += ms;
      const hook = onSleep;
      onSleep = null;
      if (hook) await hook();
    },
    now: () => clock,
    newId: () => crypto.randomUUID(),
    log: () => {},
  };
});

after(async () => {
  await db.close();
});

beforeEach(async () => {
  modelSteps = [];
  modelRequests = [];
  sent = [];
  sendFails = false;
  orders = [];
  leads = [];
  pushes = [];
  alerts = [];
  onSleep = null;
  // Daytime in Nouakchott (UTC+0), so the handoff text is the day one; same day as the database clock.
  const today = new Date();
  clock = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 12, 0);
  await db.query(`delete from public.wa_messages`);
  await db.query(`delete from public.bot_runs`);
  await db.query(`delete from public.wa_conversations`);
  await db.query(`update public.bot_settings set enabled = true, whitelist_mode = true, whitelist_numbers = $1, debounce_seconds = 8`, [[WA]]);
});

async function inbound(body: string, opts: { type?: string; at?: number; wa?: string; referral?: Record<string, unknown> } = {}) {
  const r = await db.query<{ r: { conversation_id: string; message_id: string } }>(`select public.wa_ingest_message($1::jsonb) as r`, [
    JSON.stringify({
      kind: "inbound",
      wa_id: opts.wa ?? WA,
      customer_name: "عائشة",
      wamid: `wamid.in-${++seq}`,
      type: opts.type ?? "text",
      text: body,
      sent_at: new Date(opts.at ?? clock - 1000).toISOString(),
      referral: opts.referral ?? null,
    }),
  ]);
  return { conversationId: r.rows[0].r.conversation_id, messageId: r.rows[0].r.message_id, sentAt: new Date(opts.at ?? clock - 1000).toISOString() };
}

async function conv(id: string) {
  return (await db.query<Record<string, unknown>>(`select * from public.wa_conversations where id = $1`, [id])).rows[0];
}

async function runs() {
  return (await db.query<Record<string, unknown>>(`select * from public.bot_runs order by created_at`)).rows;
}

// ---------- pure helpers ----------
test("phone normalization: local, +222, 00222; rejects foreign or short numbers", () => {
  assert.equal(normalizeMauritanianPhone("36 12 34 56"), "+22236123456");
  assert.equal(normalizeMauritanianPhone("+222 46123456"), "+22246123456");
  assert.equal(normalizeMauritanianPhone("0022222123456"), "+22222123456");
  assert.equal(normalizeMauritanianPhone("56123456"), null);
  assert.equal(normalizeMauritanianPhone("3612345"), null);
  assert.equal(normalizeMauritanianPhone("+966501234567"), null);
});

test("whitelist accepts E.164 digits, +, spaces and 8-digit local entries", () => {
  assert.equal(isWhitelisted(WA, ["+222 36 00 00 01"]), true);
  assert.equal(isWhitelisted(WA, ["36000001"]), true);
  assert.equal(isWhitelisted(WA, ["22236000002"]), false);
  assert.equal(isWhitelisted(null, [WA]), false);
});

test("cost: Haiku with cache read, long prompts, Sonnet", () => {
  const u = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 };
  assert.equal(callCostUsd("claude-haiku-5-5", u), 0.00017); // 1000×0.1 + 100×0.5 + 2000×0.01, per million
  assert.equal(callCostUsd("claude-haiku-5-5", { ...u, input_tokens: 150_000 }), 0.07535); // over 100K: 150000×0.5 + 100×2.5 + 2000×0.05
  assert.equal(callCostUsd("claude-sonnet-5-5", u), 0.0032);
});

test("language: Arabic script, Arabizi and English → ar; a French word → fr; emojis keep the previous one", () => {
  // Arabic script wins.
  assert.equal(detectLanguage(["السلام عليكم prix"], "fr"), "ar");
  // French: one clear word is enough.
  assert.equal(detectLanguage(["Bonjour, le prix ?"], null), "fr");
  assert.equal(detectLanguage(["Bonjour, c'est combien ?"], null), "fr");
  assert.equal(detectLanguage(["merci"], "ar"), "fr");
  assert.equal(detectLanguage(["Nouadhibou svp"], null), "fr");
  // Arabizi: known words or a digit used as a letter.
  assert.equal(detectLanguage(["slm bkm"], null), "ar");
  assert.equal(detectLanguage(["salam"], "fr"), "ar");
  assert.equal(detectLanguage(["3andkom"], null), "ar");
  assert.equal(detectLanguage(["wa9t"], null), "ar");
  assert.equal(detectLanguage(["chhal"], null), "ar");
  // English alone → Arabic.
  assert.equal(detectLanguage(["I'm interested"], null), "ar");
  assert.equal(detectLanguage(["ok"], null), "ar");
  assert.equal(detectLanguage(["hello, price?"], null), "ar");
  assert.equal(detectLanguage(["thanks"], "ar"), "ar");
  // Nothing readable: the previous language, else Arabic.
  assert.equal(detectLanguage(["👍"], "fr"), "fr");
  assert.equal(detectLanguage(["👍"], null), "ar");
  assert.equal(detectLanguage(["36123456"], null), "ar");
  // Unknown Latin words: previous language, else Arabic.
  assert.equal(detectLanguage(["Nouadhibou"], null), "ar");
  assert.equal(detectLanguage(["Nouadhibou"], "fr"), "fr");
});

test("reply check: WhatsApp bold, blank lines; English runs, banned phrases and the profile name are caught", () => {
  assert.equal(cleanReply("**متجر زينة**\n\n\n\nالسعر  \n*1200*"), "*متجر زينة*\n\nالسعر\n*1200*");
  const products = [{ name_ar: "ساعة X8 Pro", name_fr: "Montre X8 Pro" }];
  const opts = { language: "ar" as const, customerName: "Aicha Star", products };
  assert.equal(replyProblem("سعر *ساعة X8 Pro* هو 1200", opts), null);
  assert.match(String(replyProblem("Thank you so much for your order", opts)), /English/);
  assert.match(String(replyProblem("Thanks for reaching out!", { ...opts, language: "fr" })), /Thanks for reaching out/);
  assert.match(String(replyProblem("يصلك خلال 24 ساعة", opts)), /24 ساعة/);
  assert.match(String(replyProblem("يمكنك المعاينة… لا: معاينة المنتج", opts)), /معاينة/);
  assert.match(String(replyProblem("أهلاً Aicha Star", opts)), /profile name/);
  // French chats may use Latin words, of course.
  assert.equal(replyProblem("Merci pour votre commande", { ...opts, language: "fr" }), null);
});

test("night: 22:00–07:59 in Nouakchott (UTC+0)", () => {
  const at = (h: number, m = 0) => Date.UTC(2026, 10, 28, h, m);
  assert.deepEqual([at(21, 59), at(22), at(3), at(7, 59), at(8)].map(isNight), [false, true, true, true, false]);
});

test("history: staff and automatic messages labelled, sides merged, starts with the customer", () => {
  const m = (direction: "in" | "out", sender: BotMessage["sender"], t: string, type = "text"): BotMessage => ({
    id: String(++seq), direction, sender, type, text: t, media_path: null, media_mime: null, media_status: null, sent_at: "2026-11-27T10:00:00Z", is_history: false,
  });
  const h = buildHistory([m("out", "system", "طلبك وصل"), m("in", "customer", "سلام"), m("in", "customer", "", "audio"), m("out", "staff", "مرحبا"), m("out", "bot", "كيف أساعدك؟"), m("in", "customer", "بكم؟")]);
  assert.deepEqual(h, [
    { role: "user", content: "سلام\n[رسالة صوتية]" },
    { role: "assistant", content: "[موظف] مرحبا\nكيف أساعدك؟" },
    { role: "user", content: "بكم؟" },
  ]);
  assert.equal(unanswered([m("in", "customer", "a"), m("out", "bot", "b"), m("in", "customer", "c")]).length, 1);
});

test("gate: kill switch, opt-out, whitelist, human takeover and its expiry", () => {
  const s = { enabled: true, whitelist_mode: true, whitelist_numbers: [WA] } as never;
  const c = { id: "c", wa_id: WA, wa_user_id: null, language: null, mode: "bot", human_until: null, opted_out: false, bot_last_input_at: null } as const;
  assert.deepEqual(gate({ ...(s as object), enabled: false } as never, c, clock), { ok: false, reason: "disabled" });
  assert.deepEqual(gate(s, { ...c, opted_out: true }, clock), { ok: false, reason: "opted_out" });
  assert.deepEqual(gate(s, { ...c, wa_id: "22236999999" }, clock), { ok: false, reason: "not_whitelisted" });
  assert.deepEqual(gate(s, { ...c, mode: "human", human_until: null }, clock), { ok: false, reason: "human_mode" });
  assert.deepEqual(gate(s, { ...c, mode: "human", human_until: new Date(clock + 60_000).toISOString() }, clock), { ok: false, reason: "human_mode" });
  assert.deepEqual(gate(s, { ...c, mode: "human", human_until: new Date(clock - 60_000).toISOString() }, clock), { ok: true, reactivate: true });
  assert.deepEqual(gate({ ...(s as object), whitelist_mode: false } as never, { ...c, wa_id: "22236999999" }, clock), { ok: true, reactivate: false });
});

// ---------- runs on the database ----------
test("a whitelisted customer gets a reply: sent, stored as bot with the run id, cost and tokens recorded", async () => {
  const m = await inbound("السلام عليكم، بكم الساعة؟");
  modelSteps = [[text("وعليكم السلام، سعر الساعة 1200 أوقية والتوصيل مجاني.")]];
  const r = await runBot(m, deps);
  assert.equal(r.outcome, "replied");
  assert.deepEqual(sent.map((s) => s.body), ["وعليكم السلام، سعر الساعة 1200 أوقية والتوصيل مجاني."]);
  const out = (await db.query<Record<string, unknown>>(`select sender, type, text, bot_run_id from public.wa_messages where direction = 'out'`)).rows;
  assert.equal(out.length, 1);
  assert.equal(out[0].sender, "bot");
  const [run] = await runs();
  assert.equal(out[0].bot_run_id, run.id);
  assert.deepEqual([run.outcome, run.model, run.effort, run.model_calls, run.input_tokens, run.cache_read_tokens, String(run.cost_usd)], ["replied", "claude-haiku-5-5", "low", 1, 1000, 2000, "0.000170"]);
  const c = await conv(m.conversationId);
  assert.equal(new Date(c.bot_last_input_at as string).toISOString(), m.sentAt);
  assert.equal(c.language, "ar");

  // The request: effort low, cached system prefix, facts as a system message after the customer turn.
  const req = modelRequests[0];
  assert.deepEqual(req.output_config, { effort: "low" });
  const sys = req.system as Anthropic.TextBlockParam[];
  assert.deepEqual(sys[1].cache_control, { type: "ephemeral" });
  assert.match(sys[1].text, /ضمان سنة/);
  assert.match(sys[1].text, /price: 1200 MRU \(before the discount: 1500 MRU\)/);
  assert.match(sys[1].text, /التوصيل مجاني/);
  const last = req.messages[req.messages.length - 1];
  assert.equal(last.role, "system");
  assert.match(String(last.content), /\+22236000001 \(local 36000001\)/);
  assert.equal(req.messages[req.messages.length - 2].role, "user");
});

test("not on the whitelist, kill switch off, opted out: no model call, nothing sent", async () => {
  const other = await inbound("salut", { wa: "22236999999" });
  assert.deepEqual(await runBot(other, deps), { outcome: "skipped", reason: "not_whitelisted" });
  await db.query(`update public.bot_settings set enabled = false`);
  const m = await inbound("سلام");
  assert.deepEqual(await runBot(m, deps), { outcome: "skipped", reason: "disabled" });
  await db.query(`update public.bot_settings set enabled = true`);
  await db.query(`update public.wa_conversations set opted_out = true where id = $1`, [m.conversationId]);
  assert.deepEqual(await runBot(m, deps), { outcome: "skipped", reason: "opted_out" });
  assert.equal(modelRequests.length, 0);
  assert.equal(sent.length, 0);
});

test("debounce: a newer customer message takes over; its run answers both", async () => {
  const first = await inbound("سلام", { at: clock - 2000 });
  let second: Awaited<ReturnType<typeof inbound>> | null = null;
  onSleep = async () => {
    second = await inbound("بكم الساعة؟", { at: clock - 500 });
  };
  assert.deepEqual(await runBot(first, deps), { outcome: "skipped", reason: "superseded" });
  modelSteps = [[text("1200 أوقية")]];
  assert.equal((await runBot(second!, deps)).outcome, "replied");
  const userTurn = modelRequests[0].messages[0];
  // The last stored turn carries the history cache breakpoint (091).
  assert.deepEqual(userTurn.content, [{ type: "text", text: "سلام\nبكم الساعة؟", cache_control: { type: "ephemeral" } }]);
});

test("lock: a run waits for the running one, then exits when its message was already answered", async () => {
  const m = await inbound("سلام");
  await db.query(`update public.wa_conversations set bot_lock_token = gen_random_uuid(), bot_lock_until = now() + interval '1 hour' where id = $1`, [m.conversationId]);
  let polls = 0;
  const realSleep = deps.sleep;
  deps.sleep = async (ms) => {
    clock += ms;
    polls += 1;
    if (polls === 3) {
      // The other run answered and released the lock.
      await db.query(`update public.wa_conversations set bot_lock_token = null, bot_lock_until = null, bot_last_input_at = $2 where id = $1`, [m.conversationId, m.sentAt]);
    }
  };
  try {
    assert.deepEqual(await runBot({ ...m, sentAt: null }, deps), { outcome: "skipped", reason: "already_handled" });
  } finally {
    deps.sleep = realSleep;
  }
  assert.equal(modelRequests.length, 0);
});

test("voice note as the first message: the model answers (photo + first reply), chat flagged", async () => {
  const m = await inbound("", { type: "audio" });
  modelSteps = [[tool("send_product_image", { product_id: productId })], [text("مرحباً بك في متجر زينة\nلا يمكننا سماع الرسائل الصوتية، اكتب لنا من فضلك")]];
  const r = await runBot(m, deps);
  assert.equal(r.outcome, "replied");
  assert.equal(modelRequests.length, 2);
  assert.deepEqual(sent.map((s) => s.kind), ["image"]);
  const c = await conv(m.conversationId);
  assert.deepEqual([c.needs_attention, c.attention_reason, c.mode], [true, "رسالة صوتية من العميل", "bot"]);
});

test("voice note after we already answered: standard text, flagged for the team, no model call", async () => {
  const first = await inbound("سلام", { at: clock - 5000 });
  modelSteps = [[text("أهلاً")]];
  await runBot(first, deps);
  sent = [];
  modelRequests = [];
  clock += 5000;
  const m = await inbound("", { type: "audio" });
  const r = await runBot(m, deps);
  assert.equal(r.outcome, "voice_note");
  assert.match(sent[0].body, /الرسائل الصوتية/);
  const c = await conv(m.conversationId);
  assert.deepEqual([c.needs_attention, c.attention_reason, c.mode], [true, "رسالة صوتية من العميل", "bot"]);
  assert.equal(modelRequests.length, 0);
  assert.equal((await runs()).at(-1)?.outcome, "voice_note");
});

test("tools: area → LeadSubmitted once; order refused before the yes, then created with the normalized phone", async () => {
  const m = await inbound("أريد الساعة، أنا في تفرغ زينة", { referral: { ctwa_clid: "clid-1", source_id: "ad-1" } });
  modelSteps = [
    [tool("record_area", { area: "تفرغ زينة" })],
    [tool("create_order", { product_id: productId, quantity: 2, customer_name: "عائشة", area: "تفرغ زينة", address: "قرب المسجد", phone: "36 00 00 01", summary_confirmed: false })],
    (params) => {
      const results = params.messages[params.messages.length - 1].content as Anthropic.ToolResultBlockParam[];
      assert.equal(results[0].is_error, true);
      return [tool("create_order", { product_id: productId, quantity: 2, customer_name: "عائشة", area: "تفرغ زينة", address: "قرب المسجد", phone: "36 00 00 01", summary_confirmed: true })];
    },
    [text("تم تسجيل طلبك، سيتصل بك فريقنا للتأكيد.")],
  ];
  const r = await runBot(m, deps);
  assert.equal(r.outcome, "replied");
  assert.deepEqual(leads, [m.conversationId]);
  assert.deepEqual(orders, [{ conversationId: m.conversationId, productId, quantity: 2, customerName: "عائشة", area: "تفرغ زينة", address: "قرب المسجد", phone: "+22236000001" }]);
  assert.equal((await conv(m.conversationId)).area, "تفرغ زينة");
  const [run] = await runs();
  assert.deepEqual((run.tool_calls as Array<{ name: string; ok: boolean }>).map((t) => [t.name, t.ok]), [["record_area", true], ["create_order", false], ["create_order", true]]);
  assert.equal(run.model_calls, 4);
  // Thinking/tool blocks went back unchanged: the second request carries the first answer.
  assert.equal(modelRequests[1].messages.at(-2)?.role, "assistant");
});

test("photo + short reply: one image whose caption is the reply; the chat remembers the product", async () => {
  const m = await inbound("أرني صورة الساعة");
  modelSteps = [[tool("send_product_image", { product_id: productId })], [text("هذه هي **الساعة** 👆")]];
  await runBot(m, deps);
  assert.deepEqual(sent.map((s) => s.kind), ["image"]);
  assert.equal(sent[0].body, "https://cdn.example/watch.jpg|هذه هي *الساعة* 👆");
  const out = (await db.query<Record<string, unknown>>(`select type, text, raw from public.wa_messages where sender = 'bot' and bot_run_id is not null`)).rows;
  assert.deepEqual(out.map((o) => [o.type, o.text, (o.raw as Record<string, unknown>).product_id]), [["image", "هذه هي *الساعة* 👆", productId]]);
  assert.equal((await conv(m.conversationId)).product_id, productId);
  // The next run sees the photo in its facts by product name.
  clock += 5000;
  const next = await inbound("بكم؟");
  modelSteps = [[text("1200")]];
  await runBot(next, deps);
  const facts = String(modelRequests.at(-1)?.messages.at(-1)?.content);
  assert.match(facts, /Messages we already sent in this conversation \(bot or team\): 1/);
  assert.match(facts, /Product photos already sent: watch/);
  assert.match(facts, /Orders already created in this conversation: none/);
  assert.doesNotMatch(facts, /عائشة/);
});

test("photo + long reply: the photo with the product name, then the text", async () => {
  const m = await inbound("أرني صورة الساعة");
  const long = "تفاصيل ".repeat(200).trim();
  modelSteps = [[tool("send_product_image", { product_id: productId })], [text(long)]];
  await runBot(m, deps);
  assert.deepEqual(sent.map((s) => s.kind), ["image", "text"]);
  assert.equal(sent[0].body, "https://cdn.example/watch.jpg|watch");
});

test("first reply without a photo: the engine adds the product's photo (auto_product_image)", async () => {
  const m = await inbound("مرحبا");
  modelSteps = [[text("مرحباً بك في متجر زينة 🌸\n*watch* بسعر 1200\n*لتأكيد طلبك، أرسل اسم مقاطعتك*")]];
  await runBot(m, deps);
  assert.deepEqual(sent.map((s) => s.kind), ["image"]);
  const [run] = await runs();
  assert.deepEqual((run.tool_calls as Array<{ name: string }>).map((t) => t.name), ["auto_product_image"]);
  // Not on later replies.
  sent = [];
  clock += 5000;
  const next = await inbound("مرحبا مرة أخرى");
  modelSteps = [[text("متجر زينة في خدمتك، watch بسعر 1200")]];
  await runBot(next, deps);
  assert.deepEqual(sent.map((s) => s.kind), ["text"]);
});

test("v6 order: the area is the confirmation; name from the profile, address = area + note, phone from WhatsApp", async () => {
  const m = await inbound("دار النعيم");
  modelSteps = [
    [tool("record_area", { area: "دار النعيم" }), tool("create_order", { product_id: productId, quantity: 1, area: "دار النعيم", note: "بعد العصر", summary_confirmed: true })],
    [text("تم تأكيد طلبك ✅")],
  ];
  assert.equal((await runBot(m, deps)).outcome, "replied");
  assert.deepEqual(orders, [{ conversationId: m.conversationId, productId, quantity: 1, customerName: "عائشة", area: "دار النعيم", address: "دار النعيم — بعد العصر", phone: "+22236000001" }]);
  assert.equal((await conv(m.conversationId)).product_id, productId);
});

test("v6 order: not confirmed yet → refused with the rules hint", async () => {
  const m = await inbound("بكم؟");
  modelSteps = [
    [tool("create_order", { product_id: productId, quantity: 1, area: "عرفات", summary_confirmed: false })],
    (params) => {
      const results = params.messages.at(-1)?.content as Anthropic.ToolResultBlockParam[];
      assert.equal(results[0].content, "Not created: the customer has not confirmed yet. Follow the shop rules.");
      return [text("1200")];
    },
  ];
  await runBot(m, deps);
  assert.deepEqual(orders, []);
});

test("v6 order: a foreign WhatsApp number and no phone given → ask for a Mauritanian number", async () => {
  await db.query(`update public.bot_settings set whitelist_mode = false`);
  const m = await inbound("تفرغ زينة", { wa: "966501234567" });
  modelSteps = [
    [tool("create_order", { product_id: productId, quantity: 1, area: "تفرغ زينة", summary_confirmed: true })],
    (params) => {
      const results = params.messages.at(-1)?.content as Anthropic.ToolResultBlockParam[];
      assert.equal(results[0].content, "No valid Mauritanian phone: ask the customer for their phone number (8 digits).");
      return [text("أرسل لنا رقم هاتفك من فضلك")];
    },
  ];
  await runBot(m, deps);
  assert.deepEqual(orders, []);
  clock += 5000;
  const next = await inbound("36 11 22 33", { wa: "966501234567" });
  modelSteps = [[tool("create_order", { product_id: productId, quantity: 1, area: "تفرغ زينة", phone: "36 11 22 33", summary_confirmed: true })], [text("تم ✅")]];
  await runBot(next, deps);
  assert.equal(orders[0]?.phone, "+22236112233");
});

test("v6 order: a second area message after the order creates nothing (48 h, same product)", async () => {
  const m = await inbound("تفرغ زينة");
  const country = (await db.query<{ country_id: string }>(`select country_id from public.products where id = $1`, [productId])).rows[0].country_id;
  await db.query(
    `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, quantity, status, source, manual_sale_channel, wa_conversation_id, delivery_area, delivery_address, created_at)
     values ($1, $2, 'MRU', 'عميل واتساب', '+22236000001', 1200, 1, 'pending', 'manual', 'whatsapp', $3, 'عرفات', 'عرفات', $4)`,
    [productId, country, m.conversationId, new Date(clock - 3 * 60 * 60 * 1000).toISOString()],
  );
  modelSteps = [
    [tool("create_order", { product_id: productId, quantity: 1, area: "تفرغ زينة", summary_confirmed: true })],
    (params) => {
      const results = params.messages.at(-1)?.content as Anthropic.ToolResultBlockParam[];
      assert.match(String(results[0].content), /^Already ordered in this conversation/);
      const facts = String(params.messages.find((x, i) => x.role === "system" && i > 0)?.content);
      assert.match(facts, /Orders already created in this conversation: watch × 1/);
      return [text("طلبك مسجل ✅")];
    },
  ];
  await runBot(m, deps);
  assert.deepEqual(orders, []);
});

test("v6 order: the app answers duplicate → treated as already ordered", async () => {
  const m = await inbound("تفرغ زينة");
  const real = app.createOrder;
  app.createOrder = async (input) => {
    orders.push(input);
    return { ok: true, orderId: "aaaaaaaa-0000-0000-0000-000000000009", unitPrice: 1200, total: 1200, currency: "MRU", duplicate: true };
  };
  try {
    modelSteps = [
      [tool("create_order", { product_id: productId, quantity: 1, area: "تفرغ زينة", summary_confirmed: true })],
      (params) => {
        const results = params.messages.at(-1)?.content as Anthropic.ToolResultBlockParam[];
        assert.match(String(results[0].content), /^Already ordered/);
        return [text("طلبك مسجل ✅")];
      },
    ];
    await runBot(m, deps);
  } finally {
    app.createOrder = real;
  }
});

/** A message the bot already sent in this chat (so the next run is not the first contact). */
async function botSent(body: string) {
  await db.query(`select public.wa_ingest_message($1::jsonb)`, [
    JSON.stringify({
      kind: "outbound",
      sender: "bot",
      wa_id: WA,
      wamid: `wamid.out-${++seq}`,
      provider_message_id: `p-out-${seq}`,
      type: "text",
      text: body,
      status: "accepted",
      sent_at: new Date(clock - 3000).toISOString(),
    }),
  ]);
}

test("no_reply: nothing sent, no fallback, run recorded as no_reply", async () => {
  // Allowed (bot audit 095 rules): not the first reply, and an emoji-only reaction.
  await botSent("طلبك مسجل ✅");
  const m = await inbound("👍");
  modelSteps = [[tool("no_reply", { reason: "شكر ثانٍ بعد التأكيد" })]];
  const r = await runBot(m, deps);
  assert.deepEqual([r.outcome, r.reason], ["no_reply", "شكر ثانٍ بعد التأكيد"]);
  assert.equal(sent.length, 0);
  assert.equal(modelRequests.length, 1);
  const c = await conv(m.conversationId);
  assert.equal(c.needs_attention, false);
  assert.equal(new Date(c.bot_last_input_at as string).toISOString(), m.sentAt);
  const [run] = await runs();
  assert.deepEqual([run.outcome, run.skip_reason], ["no_reply", "شكر ثانٍ بعد التأكيد"]);
  // An empty reply without the tool is still a failure.
  clock += 5000;
  const next = await inbound("؟");
  modelSteps = [[text("")], [text("")], [text("")]];
  assert.equal((await runBot(next, deps)).outcome, "fallback");
});

test("empty reply: asked again (twice at most), the customer never sees the fallback text", async () => {
  const m = await inbound("السلام عليكم");
  modelSteps = [
    [],
    (params) => {
      const last = params.messages.at(-1);
      // The empty turn is not sent back; the reminder is inside the last message.
      assert.notEqual(last?.role, "assistant");
      assert.match(JSON.stringify(last?.content), /Your last turn had no text/);
      return [];
    },
    (params) => {
      assert.equal(JSON.stringify(params.messages).split("Your last turn had no text").length, 2);
      return [text("وعليكم السلام، مرحباً بك")];
    },
  ];
  assert.equal((await runBot(m, deps)).outcome, "replied");
  assert.deepEqual(sent.map((s) => s.body), ["وعليكم السلام، مرحباً بك"]);
  assert.equal((await conv(m.conversationId)).needs_attention, false);
  const [run] = await runs();
  assert.equal(run.model_calls, 3);
  assert.deepEqual((run.tool_calls as Array<{ name: string }>).map((t) => t.name), ["empty_reply", "empty_reply"]);
});

test("empty reply after a tool: asked again with the tool results, the tool does not run twice", async () => {
  const m = await inbound("ألغيت الطلب، كنت أسأل فقط");
  modelSteps = [
    [tool("notify_team", { reason: "العميل ألغى الطلب" })],
    [],
    (params) => {
      const content = params.messages.at(-1)?.content as Anthropic.ContentBlockParam[];
      assert.deepEqual(content.map((b) => b.type), ["tool_result", "text"]);
      return [text("لا مشكلة")];
    },
  ];
  assert.equal((await runBot(m, deps)).outcome, "replied");
  assert.deepEqual(sent.map((s) => s.body), ["لا مشكلة"]);
  const [run] = await runs();
  assert.deepEqual((run.tool_calls as Array<{ name: string }>).map((t) => t.name), ["notify_team", "empty_reply"]);
});

test("no_reply is refused on the first reply: the model is told and answers", async () => {
  const m = await inbound("شكرا");
  modelSteps = [
    [tool("no_reply", { reason: "شكر" })],
    (params) => {
      const results = params.messages.at(-1)?.content as Anthropic.ToolResultBlockParam[];
      assert.match(String(results[0].content), /^Refused: this is the first reply/);
      return [text("مرحباً بك في متجرنا")];
    },
  ];
  assert.equal((await runBot(m, deps)).outcome, "replied");
  assert.deepEqual(sent.map((s) => s.body), ["مرحباً بك في متجرنا"]);
});

test("notify_team: flagged and pushed as a notice; the bot keeps the chat and replies", async () => {
  const m = await inbound("ألغيت الطلب، كنت أسأل فقط");
  const notices: unknown[] = [];
  const real = app.notifyHandoff;
  app.notifyHandoff = async (input) => {
    notices.push(input);
  };
  try {
    modelSteps = [[tool("notify_team", { reason: "العميل ألغى الطلب" })], [text("لا مشكلة، أبلغنا فريقنا")]];
    assert.equal((await runBot(m, deps)).outcome, "replied");
  } finally {
    app.notifyHandoff = real;
  }
  assert.deepEqual(sent.map((s) => s.body), ["لا مشكلة، أبلغنا فريقنا"]);
  const c = await conv(m.conversationId);
  assert.deepEqual([c.mode, c.needs_attention, c.attention_reason], ["bot", true, "البوت: العميل ألغى الطلب"]);
  assert.deepEqual(notices, [{ conversationId: m.conversationId, customerName: "عائشة", reason: "العميل ألغى الطلب", kind: "notice" }]);
});

test("reply check: English in an Arabic chat → asked again once; twice → fallback, flagged", async () => {
  const m = await inbound("بكم الساعة؟");
  modelSteps = [
    [text("**Thank you very much** السعر 1200")],
    (params) => {
      const last = params.messages.at(-1);
      // A user turn since the bot audit (a system turn after the assistant is an API 400).
      assert.equal(last?.role, "user");
      assert.match(String(last?.content), /NOT sent: it contains English/);
      return [text("السعر *1200* أوقية")];
    },
  ];
  assert.equal((await runBot(m, deps)).outcome, "replied");
  assert.deepEqual(sent.map((s) => s.body), ["السعر *1200* أوقية"]);
  const [run] = await runs();
  assert.equal(run.model_calls, 2);
  assert.deepEqual((run.tool_calls as Array<{ name: string }>).map((t) => t.name), ["reply_check"]);

  sent = [];
  clock += 5000;
  const next = await inbound("والتوصيل؟");
  modelSteps = [[text("يصلك خلال 24 ساعة")], [text("يصلك خلال 24 ساعة إن شاء الله")]];
  assert.equal((await runBot(next, deps)).outcome, "fallback");
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0].body, /24 ساعة/);
  assert.equal((await conv(next.conversationId)).needs_attention, true);
});

test("handoff at night: the night text says when the team answers", async () => {
  const day = new Date(clock);
  clock = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 23, 0);
  const m = await inbound("أريد التحدث مع شخص");
  modelSteps = [[tool("handoff_to_human", { reason: "طلب موظف" })]];
  assert.equal((await runBot(m, deps)).outcome, "handoff");
  assert.deepEqual(sent.map((s) => s.body), ["شكراً لك، سيرد عليك فريقنا هنا من الساعة 08:00 صباحاً"]);
});

test("handoff: standard message, human mode with no end, flagged, push; no further model call", async () => {
  const m = await inbound("المنتج وصلني مكسور!");
  modelSteps = [[text("آسف جداً"), tool("handoff_to_human", { reason: "شكوى: منتج مكسور" })]];
  const r = await runBot(m, deps);
  assert.equal(r.outcome, "handoff");
  assert.equal(modelRequests.length, 1);
  assert.deepEqual(sent.map((s) => s.body), ["شكراً لك، سيرد عليك أحد أفراد فريقنا هنا خلال دقائق"]);
  const c = await conv(m.conversationId);
  assert.deepEqual([c.mode, c.human_until, c.needs_attention, c.attention_reason], ["human", null, true, "البوت: شكوى: منتج مكسور"]);
  assert.deepEqual(pushes, [{ conversationId: m.conversationId, reason: "شكوى: منتج مكسور" }]);
  // The next customer message is left to the team.
  clock += 5000;
  const next = await inbound("متى؟");
  assert.deepEqual(await runBot(next, deps), { outcome: "skipped", reason: "human_mode" });
});

test("model down twice: fallback text, flagged; one retry happened", async () => {
  const m = await inbound("Bonjour");
  modelSteps = [new Error("overloaded"), new Error("overloaded")];
  const r = await runBot(m, deps);
  assert.equal(r.outcome, "fallback");
  assert.match(sent[0].body, /^Désolé/);
  const c = await conv(m.conversationId);
  assert.deepEqual([c.needs_attention, c.language], [true, "fr"]);
  assert.equal((await runs())[0].error, "overloaded");
});

test("a staff reply during the run wins: the bot's answer is discarded", async () => {
  const m = await inbound("سلام");
  modelSteps = [
    () => {
      return [text("أهلاً")];
    },
  ];
  const realCreate = deps.model.create;
  deps.model.create = async (params) => {
    await db.query(`select public.wa_ingest_message($1::jsonb)`, [
      JSON.stringify({ kind: "echo", wa_id: WA, wamid: `wamid.staff-${++seq}`, type: "text", text: "مرحبا، معك سارة", sent_at: new Date(clock + 1000).toISOString() }),
    ]);
    return realCreate(params);
  };
  try {
    const r = await runBot(m, deps);
    assert.deepEqual([r.outcome, r.reason], ["discarded", "staff_replied"]);
  } finally {
    deps.model.create = realCreate;
  }
  assert.equal(sent.length, 0);
  assert.equal((await runs())[0].outcome, "discarded");
});

test("an expired staff takeover hands the chat back to the bot", async () => {
  const m = await inbound("هل ما زال العرض؟");
  await db.query(`update public.wa_conversations set mode = 'human', human_until = $2 where id = $1`, [m.conversationId, new Date(clock - 60_000).toISOString()]);
  modelSteps = [[text("نعم")]];
  assert.equal((await runBot(m, deps)).outcome, "replied");
  assert.deepEqual([(await conv(m.conversationId)).mode], ["bot"]);
});

test("WhatsApp refuses the reply: run failed, chat flagged, input not lost from the ledger", async () => {
  const m = await inbound("سلام");
  sendFails = true;
  const r = await runBot(m, deps);
  assert.equal(r.outcome, "failed");
  assert.equal((await conv(m.conversationId)).needs_attention, true);
});

test("old message (late webhook retry): left to the team", async () => {
  const m = await inbound("سلام", { at: clock - 31 * 60 * 1000 });
  assert.deepEqual(await runBot(m, deps), { outcome: "skipped", reason: "too_old" });
});

test("test chat: same prompt and tools, no order/Meta/push, recorded as a dry run", async () => {
  modelSteps = [
    [tool("create_order", { product_id: productId, quantity: 1, customer_name: "أحمد", area: "عرفات", address: "السوق", phone: "46000000", summary_confirmed: true })],
    [text("تم تسجيل طلبك (تجربة).")],
  ];
  const r = await testBot({ turns: [{ role: "customer", text: "أريد الساعة" }] }, deps);
  assert.equal(r.reply, "تم تسجيل طلبك (تجربة).");
  assert.deepEqual(r.order, { total: 1200 });
  assert.deepEqual(orders, []);
  assert.equal(sent.length, 0);
  const [run] = await runs();
  assert.deepEqual([run.dry_run, run.outcome, run.conversation_id], [true, "dry_run", null]);
  assert.match(String(modelRequests[0].messages.at(-1)?.content), /test conversation/);
  const bad = await testBot({ turns: [{ role: "bot", text: "مرحبا" }] }, deps);
  assert.match(String(bad.error), /last message/);
});

// ---------- HTTP and webhook glue ----------
function jwt(role: string) {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `Bearer ${b64({ alg: "HS256" })}.${b64({ role })}.sig`;
}

test("handler: service role only; run answers 202 and runs in the background; input validated", async () => {
  const background: Array<Promise<unknown>> = [];
  const h: BotHandlerDeps = {
    authorize: async (headers) => roleFromAuthorization(headers.get("Authorization")) === "service_role",
    bot: deps,
    missing: [],
    waitUntil: (p) => background.push(p),
    pingApp: async () => ({ ok: true, status: 200 }),
    log: () => {},
  };
  const post = (body: unknown, auth = jwt("service_role")) =>
    handleBotRequest(new Request("http://x/wa-bot", { method: "POST", headers: { Authorization: auth }, body: JSON.stringify(body) }), h);
  assert.equal((await post({ action: "run" }, jwt("anon"))).status, 403);
  assert.equal((await post({ action: "run", conversation_id: "nope" })).status, 400);
  const m = await inbound("سلام");
  modelSteps = [[text("أهلاً")]];
  const res = await post({ action: "run", conversation_id: m.conversationId, message_id: m.messageId, sent_at: m.sentAt });
  assert.equal(res.status, 202);
  await Promise.all(background);
  assert.deepEqual(sent.map((s) => s.body), ["أهلاً"]);
  assert.equal((await post({ action: "test", turns: [] })).status, 400);
  const ping = await post({ action: "ping_app" });
  assert.deepEqual(await ping.json(), { app: { ok: true, status: 200 }, missingSecrets: [] });
  const unconfigured = await handleBotRequest(
    new Request("http://x/wa-bot", { method: "POST", headers: { Authorization: jwt("service_role") }, body: JSON.stringify({ action: "run", conversation_id: m.conversationId }) }),
    { ...h, bot: null, missing: ["ANTHROPIC_API_KEY"] },
  );
  assert.equal(unconfigured.status, 503);
});

test("service auth: own key at once; another key only if Supabase runs a service-only function with it; cached", async () => {
  const asked: Array<{ url: string; headers: Record<string, string> }> = [];
  let accept = true;
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(url), headers: init?.headers as Record<string, string> });
    return new Response("null", { status: accept ? 200 : 401 });
  }) as typeof fetch;
  let now = 1_000;
  const auth = createServiceAuth({ ownKey: "own-secret", supabaseUrl: "https://p.supabase.co/", fetch: fakeFetch, now: () => now });
  const hdr = (v: Record<string, string>) => new Headers(v);

  assert.equal(await auth(hdr({ Authorization: "Bearer own-secret" })), true);
  assert.equal(asked.length, 0, "own key needs no round trip");
  assert.equal(presentedKey(hdr({ apikey: "sb_secret_x" })), "sb_secret_x");

  assert.equal(await auth(hdr({ Authorization: "Bearer aaa.bbb.ccc" })), true);
  assert.equal(asked[0].url, "https://p.supabase.co/rest/v1/rpc/wa_bot_latest");
  assert.deepEqual([asked[0].headers.apikey, asked[0].headers.Authorization], ["aaa.bbb.ccc", "Bearer aaa.bbb.ccc"]);
  assert.equal(await auth(hdr({ Authorization: "Bearer aaa.bbb.ccc" })), true);
  assert.equal(asked.length, 1, "accepted key cached");
  now += 11 * 60 * 1000;
  accept = false;
  assert.equal(await auth(hdr({ Authorization: "Bearer aaa.bbb.ccc" })), false, "cache expired, Supabase now refuses");

  assert.equal(await auth(hdr({ apikey: "sb_secret_other" })), false);
  assert.equal(asked.at(-1)?.headers.Authorization, undefined, "a non-JWT key goes only as apikey");
  assert.equal(await auth(hdr({})), false);
});

test("webhook hands only new live customer messages to the bot", () => {
  const base = { kind: "message" as const, conversationId: "c", messageId: "m", sentAt: "2026-11-27T10:00:00Z" };
  assert.deepEqual(
    newCustomerMessages([
      { ...base, inserted: true, messageKind: "inbound" },
      { ...base, messageId: "dup", inserted: false, messageKind: "inbound" },
      { ...base, messageId: "echo", inserted: true, messageKind: "echo" },
      { ...base, messageId: "old", inserted: true, messageKind: "history" },
      { kind: "status", changed: 1 },
    ]),
    [{ conversationId: "c", messageId: "m", sentAt: "2026-11-27T10:00:00Z", waId: null, typingSent: false, buttonPayload: null }],
  );
});

// ---------- 091: typing, upsell, request hygiene ----------

test("request hygiene: lone surrogates are replaced, emojis are never cut in half", () => {
  const cut = "💰".slice(0, 1);
  assert.equal(wellFormed({ a: [`x${cut}`], b: "ok 💰" }).a[0], "x\uFFFD");
  assert.equal(wellFormed("ok 💰"), "ok 💰");
  assert.equal(clip("ab💰cd", 3), "ab💰");
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(wellFormed(cut))));
});

test("typing: shown before the debounce when the bot will answer; never for a gated chat", async () => {
  const typed: Array<{ wamid: string; at: number }> = [];
  const local: BotDeps = { ...deps, provider: { ...deps.provider, typing: async (wamid) => (typed.push({ wamid, at: clock }), true) } };
  const m = await inbound("بكم الساعة؟");
  const startedAt = clock;
  assert.equal((await runBot(m, local)).outcome, "replied");
  assert.equal(typed.length >= 1, true);
  assert.equal(typed[0].at, startedAt, "before the 8 s debounce");
  assert.match(typed[0].wamid, /^wamid\.in-/);

  typed.length = 0;
  await db.query(`update public.bot_settings set enabled = false`);
  const g = await inbound("مرحبا", { wa: "22236000999" });
  assert.equal((await runBot(g, local)).outcome, "skipped");
  assert.deepEqual(typed, []);
});

test("upsell choice: most specific, then latest; the ordered product only for a 1-piece order (117); never one the bot cannot sell", () => {
  const p = (id: string) => ({ id, name_ar: id, name_fr: null, price: 100, old_price: null, currency: "MRU", description: null, bot_notes: null, image_url: null, sort: 0 });
  const o = (id: string, offer: string, triggers: string[], at: string) => ({ id, image_url: null, message: "m", offer_product_id: offer, special_price: null, trigger_product_ids: triggers, updated_at: at });
  const products = [p("A"), p("B"), p("C")];
  const offers = [o("wide", "B", ["A", "C"], "2026-11-28T10:00:00Z"), o("narrow", "C", ["A"], "2026-11-01T10:00:00Z"), o("self", "A", ["A"], "2026-11-28T11:00:00Z"), o("gone", "Z", ["A"], "2026-11-28T12:00:00Z")];
  // 117: a same-product offer is allowed on a 1-piece order, and «self» is the latest of the most specific.
  assert.equal(pickUpsell(offers, "A", products)?.id, "self");
  // Two pieces or more: no same-product offer, so the next most specific one.
  assert.equal(pickUpsell(offers, "A", products, 2)?.id, "narrow");
  assert.equal(pickUpsell([offers[2], offers[3]], "A", products, 2), null, "only the same product and an unsellable one");
  assert.equal(pickUpsell([offers[0], o("wide2", "C", ["A", "B"], "2026-11-28T11:00:00Z")], "A", products)?.id, "wide2");
  assert.equal(pickUpsell(offers, "B", products), null);
  assert.match(upsellText("أضف حزاماً", 400, 500, "ar"), /أضف حزاماً\n\n💰 \*400 أوقية\* بدل 500 أوقية\n🚚 التوصيل مجاني مع طلبك/);
});

async function upsellSetup() {
  const extra = await insertProduct(db, { slug: `strap-${++seq}`, iso: "MR", price: 500 });
  await db.query(`update public.products set bot_enabled = true, media_url = 'https://cdn.example/strap.jpg' where id = $1`, [extra]);
  const offer = (await db.query<{ id: string }>(
    `insert into public.wa_upsell_offers (name, message, offer_product_id, special_price, trigger_product_ids) values ('حزام', 'أضف حزاماً للساعة', $1, 400, array[$2]::uuid[]) returning id`,
    [extra, productId],
  )).rows[0].id;
  const { client } = pgliteSupabase(db);
  const country = (await db.query<{ c: string }>(`select country_id as c from public.products where id = $1`, [productId])).rows[0].c;
  const local: BotDeps = {
    ...deps,
    store: createBotStore(client as unknown as BotDb, () => clock),
    app: {
      ...app,
      async createOrder(input) {
        orders.push(input);
        const id = (await db.query<{ id: string }>(
          `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, unit_price, quantity, status, source, manual_sale_channel, wa_conversation_id)
           values ($1, $2, 'MRU', $3, $4, 1200, 1200, 1, 'pending', 'manual', 'whatsapp', $5) returning id`,
          [input.productId, country, input.customerName, input.phone, input.conversationId],
        )).rows[0].id;
        return { ok: true, orderId: id, unitPrice: 1200, total: 1200, currency: "MRU" };
      },
    },
  };
  const cleanup = async () => {
    await db.query(`delete from public.wa_upsell_offers`);
    await db.query(`delete from public.orders where wa_conversation_id is not null`);
  };
  return { extra, offer, local, cleanup };
}

test("upsell: after the confirmed order one offer (photo, then text with price and free delivery); yes adds it to the same order", async () => {
  const { extra, offer, local, cleanup } = await upsellSetup();
  try {
    const m = await inbound("تفرغ زينة");
    modelSteps = [[tool("create_order", { product_id: productId, quantity: 1, area: "تفرغ زينة", summary_confirmed: true })], [text("تم تأكيد طلبك ✅")]];
    assert.equal((await runBot(m, local)).outcome, "replied");
    // 097: never during the chat — only once the team confirms the order.
    assert.deepEqual(sent.map((s) => s.kind), ["text"]);
    const orderId = (await db.query<{ id: string }>(`select id from public.orders where wa_conversation_id = $1`, [m.conversationId])).rows[0].id;
    await db.query(`update public.orders set status = 'confirmed' where id = $1`, [orderId]);
    sent = [];
    const { client } = pgliteSupabase(db);
    assert.equal((await sendConfirmedUpsell(orderId, client as unknown as BotDb, local)).outcome, "sent");
    assert.deepEqual(sent.map((s) => s.kind), ["image", "text"]);
    assert.equal(sent[0].body, "https://cdn.example/strap.jpg|undefined");
    assert.match(sent[1].body, /أضف حزاماً للساعة[\s\S]*400 أوقية[\s\S]*التوصيل مجاني[\s\S]*اكتب "نعم"/);
    const ev = (await db.query<{ id: string; status: string; offer_id: string }>(`select id, status, offer_id from public.wa_upsell_events`)).rows;
    assert.deepEqual(ev.map((e) => [e.status, e.offer_id]), [["sent", offer]]);

    sent = [];
    clock += 60_000;
    const yes = await inbound("نعم");
    let facts = "";
    modelSteps = [
      (params) => {
        facts = JSON.stringify(params.messages[params.messages.length - 1]);
        return [tool("accept_upsell", {})];
      },
      [text("تمت إضافته إلى طلبك، المجموع 1600 أوقية")],
    ];
    assert.equal((await runBot(yes, local)).outcome, "replied");
    assert.match(facts, /Add-on offer sent after the team confirmed the order/);
    const order = (await db.query<{ total_price: string; upsell_items: Array<{ product_id: string }> }>(`select total_price, upsell_items from public.orders where wa_conversation_id = $1`, [m.conversationId])).rows;
    assert.deepEqual(order.map((o) => [Number(o.total_price), o.upsell_items.map((i) => i.product_id)]), [[1600, [extra]]]);
    assert.equal((await db.query<{ s: string }>(`select status as s from public.wa_upsell_events`)).rows[0].s, "accepted");
    assert.deepEqual(sent.map((s) => s.kind), ["text"], "no second offer");
  } finally {
    await cleanup();
  }
});

test("upsell: never to a customer who stopped promotions", async () => {
  const { local, cleanup } = await upsellSetup();
  try {
    const m = await inbound("عرفات");
    await db.query(`update public.wa_conversations set marketing_opt_out = true where id = $1`, [m.conversationId]);
    modelSteps = [[tool("create_order", { product_id: productId, quantity: 1, area: "عرفات", summary_confirmed: true })], [text("تم تأكيد طلبك ✅")]];
    assert.equal((await runBot(m, local)).outcome, "replied");
    assert.deepEqual(sent.map((s) => s.kind), ["text"]);
    assert.equal((await db.query(`select 1 from public.wa_upsell_events`)).rows.length, 0);
  } finally {
    await cleanup();
  }
});

test("typing: when the webhook already showed it, the run does not send it again at start", async () => {
  const typed: number[] = [];
  const local: BotDeps = { ...deps, provider: { ...deps.provider, typing: async () => (typed.push(clock), true) } };
  const m = await inbound("بكم؟");
  assert.equal((await runBot({ ...m, typingSent: true }, local)).outcome, "replied");
  assert.deepEqual(typed, []);
});

// ---------- 107: Meta's 131060 "unavailable" placeholder ----------

const UNAVAILABLE_RAW = { type: "unsupported", errors: [{ code: "131060", title: "This message is unavailable." }] };

async function ingestRaw(event: Record<string, unknown>) {
  const r = await db.query<{ r: { conversation_id: string; message_id: string; inserted: boolean; upgraded: boolean } }>(
    `select public.wa_ingest_message($1::jsonb) as r`,
    [JSON.stringify({ kind: "inbound", wa_id: WA, customer_name: "عائشة", ...event })],
  );
  return r.rows[0].r;
}

test("131060: the real version arrives during the 60 s wait → this run does nothing; the upgrade's run answers", async () => {
  const at = new Date(clock - 1000).toISOString();
  const wamid = `wamid.unavail-${++seq}`;
  const first = await ingestRaw({ wamid, type: "unsupported", text: null, sent_at: at, raw: UNAVAILABLE_RAW });
  const waits: number[] = [];
  const realSleep = deps.sleep;
  let upgraded: Awaited<ReturnType<typeof ingestRaw>> | null = null;
  deps.sleep = async (ms) => {
    waits.push(ms);
    clock += ms;
    if (!upgraded) {
      upgraded = await ingestRaw({
        wamid, type: "text", text: "مصباح شمسي بحساس حركة", sent_at: at,
        referral: { ctwa_clid: `clid-${seq}`, source_id: "ad-1", source_type: "ad" },
      });
    }
  };
  try {
    const r = await runBot({ conversationId: first.conversation_id, messageId: first.message_id, sentAt: at, unavailable: true }, deps);
    assert.deepEqual(r, { outcome: "skipped", reason: "unavailable_upgraded" });
    assert.equal(waits[0], 60_000);
    assert.equal(sent.length, 0);
    assert.equal(modelRequests.length, 0);
    assert.equal(upgraded!.upgraded, true);
    // The upgrade's own run (triggered by the webhook) answers the real text normally.
    modelSteps = [[text("سعر المصباح 1200 أوقية")]];
    const r2 = await runBot({ conversationId: first.conversation_id, messageId: first.message_id, sentAt: at }, deps);
    assert.equal(r2.outcome, "replied");
    assert.deepEqual(sent.map((s) => s.body), ["سعر المصباح 1200 أوقية"]);
  } finally {
    deps.sleep = realSleep;
  }
});

test("131060: still unsupported after 60 s, product unknown → asks which product with the list, team flagged, never «لم تصلنا رسالتك», no model call", async () => {
  const at = new Date(clock - 1000).toISOString();
  const m = await ingestRaw({ wamid: `wamid.unavail-${++seq}`, type: "unsupported", text: null, sent_at: at, raw: UNAVAILABLE_RAW });
  const r = await runBot({ conversationId: m.conversation_id, messageId: m.message_id, sentAt: at, unavailable: true }, deps);
  assert.equal(r.outcome, "replied");
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /أي منتج يهمك؟/);
  assert.match(sent[0].body, /• .+: \d+ أوقية/);
  const flagged = await db.query<{ needs_attention: boolean }>(`select needs_attention from public.wa_conversations where id = $1`, [m.conversation_id]);
  assert.equal(flagged.rows[0].needs_attention, true);
  assert.equal(modelRequests.length, 0);
  assert.ok(!sent.some((s) => s.body.includes("لم تصلنا")));
  const [run] = await runs();
  assert.equal(run.outcome, "replied");
});

test("131060: a newer customer message during the wait takes the turn", async () => {
  const at = new Date(clock - 1000).toISOString();
  const m = await ingestRaw({ wamid: `wamid.unavail-${++seq}`, type: "unsupported", text: null, sent_at: at, raw: UNAVAILABLE_RAW });
  onSleep = async () => {
    await inbound("بكم؟", { at: clock - 500 });
  };
  const r = await runBot({ conversationId: m.conversation_id, messageId: m.message_id, sentAt: at, unavailable: true }, deps);
  assert.deepEqual(r, { outcome: "skipped", reason: "superseded" });
  assert.equal(sent.length, 0);
});

test("history shows an unsupported message neutrally (no «لم تصلنا»)", () => {
  const h = buildHistory([
    { id: "1", direction: "in", sender: "customer", type: "unsupported", text: null, media_path: null, media_mime: null, media_status: null, sent_at: "2026-12-04T00:00:00Z", is_history: false },
  ] as BotMessage[]);
  assert.ok(!JSON.stringify(h).includes("لم تصلنا"));
});

test("webhook: an upgraded placeholder starts the bot; a 131060 placeholder is flagged unavailable", () => {
  const base = { kind: "message" as const, conversationId: "c", messageId: "m", sentAt: "2026-12-04T00:05:48Z" };
  assert.deepEqual(
    newCustomerMessages([
      { ...base, messageId: "new-unavail", inserted: true, unavailable: true, messageKind: "inbound" },
      { ...base, messageId: "upgraded", inserted: false, upgraded: true, messageKind: "inbound" },
      { ...base, messageId: "dup", inserted: false, upgraded: false, messageKind: "inbound" },
    ]),
    [
      { conversationId: "c", messageId: "new-unavail", sentAt: base.sentAt, waId: null, typingSent: false, buttonPayload: null, unavailable: true },
      { conversationId: "c", messageId: "upgraded", sentAt: base.sentAt, waId: null, typingSent: false, buttonPayload: null },
    ],
  );
});

test("handler: unavailable is passed to the run", async () => {
  let gotUnavailable: boolean | undefined;
  const waits: Promise<unknown>[] = [];
  const realSleep = deps.sleep;
  deps.sleep = async (ms) => {
    if (ms === 60_000) gotUnavailable = true;
    clock += ms;
  };
  try {
    const at = new Date(clock - 1000).toISOString();
    const m = await ingestRaw({ wamid: `wamid.unavail-${++seq}`, type: "unsupported", text: null, sent_at: at, raw: UNAVAILABLE_RAW });
    const res = await handleBotRequest(
      new Request("http://x", {
        method: "POST",
        body: JSON.stringify({ action: "run", conversation_id: m.conversation_id, message_id: m.message_id, sent_at: at, unavailable: true }),
      }),
      { authorize: async () => true, bot: deps, missing: [], waitUntil: (p) => waits.push(p), pingApp: async () => ({ ok: true, status: 200 }), log: () => {} },
    );
    assert.equal(res.status, 202);
    await Promise.all(waits);
    assert.equal(gotUnavailable, true);
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /أي منتج يهمك؟/);
  } finally {
    deps.sleep = realSleep;
  }
});

// ---------- retry_fallbacks ----------
const CREDIT = '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}';

async function fellBack(body: string, wa = WA) {
  const m = await inbound(body, { wa });
  modelSteps = [new Error(CREDIT), new Error(CREDIT)];
  assert.equal((await runBot(m, deps)).outcome, "fallback");
  return m;
}

const retryInput = (conversationId: string) => ({ conversationId, messageId: null, sentAt: null, retryFallback: true });

test("retry: the customer's messages before the fallback text are answered; needs_attention cleared", async () => {
  const m = await fellBack("بكم الساعة؟");
  assert.equal(sent.length, 1, "the fallback text went out");
  const fallbackText = sent[0].body;
  assert.equal((await conv(m.conversationId)).needs_attention, true);
  assert.deepEqual((await retryCandidates(deps)).map((c) => c.conversationId), [m.conversationId]);

  sent = [];
  modelSteps = [[text("سعر الساعة 1200 أوقية.")]];
  const r = await runBot(retryInput(m.conversationId), deps);
  assert.equal(r.outcome, "replied");
  assert.ok(sent.some((s) => s.body.includes("سعر الساعة 1200 أوقية.")));
  // The model saw the customer's question as the open turn, not the fallback text.
  const history = JSON.stringify(modelRequests[modelRequests.length - 1].messages);
  assert.ok(!history.includes(fallbackText.slice(0, 20)), "fallback text left out of the history");
  assert.match(history, /بكم الساعة/);
  const c = await conv(m.conversationId);
  assert.deepEqual([c.needs_attention, c.attention_reason], [false, null]);
  assert.deepEqual(await retryCandidates(deps), [], "answered: no longer a candidate");

  // Without retryFallback the same chat has nothing left to answer.
  assert.equal((await runBot({ conversationId: m.conversationId, messageId: null, sentAt: null }, deps)).outcome, "skipped");
});

test("retry: the model fails again → nothing sent (no second apology), still a candidate", async () => {
  const m = await fellBack("Bonjour");
  sent = [];
  modelSteps = [new Error("overloaded"), new Error("overloaded")];
  const r = await runBot(retryInput(m.conversationId), deps);
  assert.deepEqual([r.outcome, r.reason], ["fallback", "retry_failed"]);
  assert.equal(sent.length, 0);
  assert.equal((await conv(m.conversationId)).needs_attention, true);
  assert.equal((await retryCandidates(deps)).length, 1);
});

test("retry candidates: not after a staff message, not opted out, not in human mode, not when the last run replied", async () => {
  await db.query(`update public.bot_settings set whitelist_mode = false`);
  const staff = await fellBack("سلام", "22236000011");
  await db.query(`select public.wa_ingest_message($1::jsonb)`, [
    JSON.stringify({ kind: "echo", wa_id: "22236000011", wamid: `wamid.staff-${++seq}`, type: "text", text: "معك سارة", sent_at: new Date(Date.now() + 60_000).toISOString() }),
  ]);
  await db.query(`update public.wa_conversations set mode = 'bot', human_until = null where id = $1`, [staff.conversationId]);
  const optedOut = await fellBack("سلام", "22236000012");
  await db.query(`update public.wa_conversations set opted_out = true where id = $1`, [optedOut.conversationId]);
  const human = await fellBack("سلام", "22236000013");
  await db.query(`update public.wa_conversations set mode = 'human' where id = $1`, [human.conversationId]);
  await fellBack("سلام", "22236000014");
  clock += 2000;
  const later = await inbound("هل أنتم هنا؟", { wa: "22236000014" });
  modelSteps = [[text("نعم")]];
  assert.equal((await runBot(later, deps)).outcome, "replied");
  const keep = await fellBack("سلام", "22236000015");
  assert.deepEqual((await retryCandidates(deps)).map((c) => c.conversationId), [keep.conversationId]);
});

test("model down: one push after two failures in a row (credit balance), none for the third; 401 too; not for overload", async () => {
  await db.query(`update public.bot_settings set whitelist_mode = false`);
  await fellBack("a", "22236000021");
  assert.equal(alerts.length, 0, "one failure is not an outage");
  await fellBack("b", "22236000022");
  assert.deepEqual(alerts.map((a) => a.kind), ["bot_model_down"]);
  assert.match(alerts[0].title, /رصيد/);
  await fellBack("c", "22236000023");
  assert.equal(alerts.length, 1, "one push per outage");

  const twice = async (error: string, was: string[]) => {
    await db.query(`delete from public.bot_runs`);
    alerts = [];
    for (const wa of was) {
      const m = await inbound("x", { wa });
      modelSteps = [new Error(error), new Error(error)];
      await runBot(m, deps);
    }
  };
  await twice("401 invalid x-api-key", ["22236000024", "22236000025"]);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].title, /401/);
  await twice("overloaded", ["22236000026", "22236000027"]);
  assert.equal(alerts.length, 0, "a passing overload is not an outage");
});

test("handler retry_fallbacks: count_only counts; a run answers each chat 3 s apart; skips never stop the batch", async () => {
  await db.query(`update public.bot_settings set whitelist_mode = false`);
  const a1 = await fellBack("سلام", "22236000031");
  const a2 = await fellBack("سلام", "22236000032");
  const background: Array<Promise<unknown>> = [];
  const h: BotHandlerDeps = {
    authorize: async () => true,
    bot: deps,
    missing: [],
    waitUntil: (p) => background.push(p),
    pingApp: async () => ({ ok: true, status: 200 }),
    log: () => {},
  };
  const post = (body: unknown) => handleBotRequest(new Request("http://x/wa-bot", { method: "POST", body: JSON.stringify(body) }), h);
  const counted = await post({ action: "retry_fallbacks", count_only: true });
  assert.deepEqual([counted.status, await counted.json()], [200, { ok: true, count: 2, total: 2 }]);
  assert.equal(background.length, 0);

  modelSteps = [[text("أهلاً بك")], [text("أهلاً بك")]];
  const started = clock;
  const res = await post({ action: "retry_fallbacks" });
  assert.deepEqual([res.status, await res.json()], [202, { accepted: true, count: 2, total: 2 }]);
  await Promise.all(background);
  assert.ok(clock - started >= 3000, "3 s between chats");
  for (const m of [a1, a2]) assert.equal((await conv(m.conversationId)).needs_attention, false);
  assert.equal(((await (await post({ action: "retry_fallbacks", count_only: true })).json()) as { count: number }).count, 0);

  let reads = 0;
  const fake: typeof deps = { ...deps, store: { ...deps.store, latest: async () => (reads++, null) } };
  const summary = await retryFallbacks(fake, Array.from({ length: 5 }, () => ({ conversationId: crypto.randomUUID() })), { gapMs: 0 });
  assert.deepEqual([summary.started, summary.stoppedEarly, reads], [5, false, 5]);
});

test("retry_fallbacks stops after two runs that fall back again (the model is still down)", async () => {
  await db.query(`update public.bot_settings set whitelist_mode = false`);
  const chats = [];
  for (const wa of ["22236000041", "22236000042", "22236000043", "22236000044"]) chats.push(await fellBack("سلام", wa));
  sent = [];
  modelSteps = Array.from({ length: 8 }, () => new Error("overloaded"));
  // The 3 s gap waits for real (so each run ends before the next starts); the other waits are instant.
  const slow: typeof deps = { ...deps, sleep: (ms) => (ms === 3000 ? new Promise((r) => setTimeout(r, 400)) : deps.sleep(ms)) };
  const summary = await retryFallbacks(slow, await retryCandidates(deps));
  assert.deepEqual([summary.candidates, summary.started, summary.stoppedEarly], [4, 2, true]);
  assert.equal(sent.length, 0, "no second apology");
  assert.equal((await retryCandidates(deps)).length, 4, "all still waiting for the next press");
});
