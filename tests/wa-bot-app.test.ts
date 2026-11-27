/**
 * The Next.js side of the WhatsApp bot: orders it creates (free delivery,
 * pending, conversation fields, click id), LeadSubmitted per conversation
 * (once per click, shared ledger with orders), retries, input validation and
 * the internal endpoint's key check. Meta's transport is mocked.
 */
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import {
  retryLeadSubmittedBacklog,
  sendLeadSubmittedForConversation,
  sendLeadSubmittedForOrder,
} from "../src/lib/meta/lead-submitted.ts";
import { createBotOrder, parseBotOrderInput } from "../src/lib/whatsapp/bot-orders.ts";
import { isServiceBearer, isServiceCaller } from "../src/lib/auth/service-bearer.ts";
import { parseWhitelist, validateBotProduct, validateBotRule, validateBotSettings } from "../src/lib/whatsapp/bot-admin.ts";
import { FakeDb } from "./support/fake-supabase.ts";

const CONV = "11111111-1111-4111-8111-111111111111";
const PRODUCT = "22222222-2222-4222-8222-222222222222";
const HOUR = 60 * 60 * 1000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

let metaEvents: Array<Record<string, unknown>> = [];
let metaStatus = 200;
const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };

beforeEach(() => {
  metaEvents = [];
  metaStatus = 200;
  process.env.META_WHATSAPP_DATASET_ID = "2222222222";
  process.env.META_WHATSAPP_BUSINESS_ACCOUNT_ID = "3333333333";
  process.env.META_WHATSAPP_CAPI_ACCESS_TOKEN = "whatsapp-token";
  process.env.NEXT_PUBLIC_SITE_URL = "https://shop.example.com";
  delete process.env.META_WHATSAPP_LEAD_SUBMITTED;
  delete process.env.ONESIGNAL_REST_API_KEY;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.hostname !== "graph.facebook.com") return new Response("{}", { status: 404 });
    const body = JSON.parse(String(init?.body)) as { data: Record<string, unknown>[] };
    metaEvents.push(body.data[0]);
    return new Response(JSON.stringify(metaStatus === 200 ? { events_received: 1 } : { error: { message: "bad", code: 100 } }), { status: metaStatus });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  process.env = { ...savedEnv };
});

function setup(conv: Record<string, unknown> = {}, product: Record<string, unknown> = {}) {
  const db = new FakeDb();
  db.seed("countries", [{ id: "country-mr", iso_code: "MR", name_ar: "موريتانيا", has_local_operations: true }]);
  db.seed("wa_conversations", [
    { id: CONV, wa_id: "22236000001", customer_name: "عائشة", ctwa_clid: "clid-1", ad_referral_at: iso(2 * HOUR), ad_source: { source_id: "ad-9" }, lead_submitted_sent: false, ...conv },
  ]);
  // wa_ingest_message records the click in the ledger when the ad message arrives.
  db.seed("whatsapp_ad_clicks", [{ phone: "22236000001", ctwa_clid: "clid-1", clicked_at: iso(2 * HOUR) }]);
  db.seed("products", [
    {
      id: PRODUCT, name_ar: "ساعة", price: 1500, discount_price: 1200, cost_price: 500, currency: "MRU", country_id: "country-mr",
      fulfillment_type: "owned", bot_enabled: true, deleted_at: null, affiliate_commission_type: null, affiliate_fixed_commission: null,
      affiliate_sell_price: null, countries: { has_local_operations: true, name_ar: "موريتانيا" }, ...product,
    },
  ]);
  return { db, supabase: db.client() };
}

const order = { conversationId: CONV, productId: PRODUCT, quantity: 2, customerName: "عائشة", area: "تفرغ زينة", address: "قرب المسجد", phone: "+22236000001" };

test("conversation LeadSubmitted: sent once at area time, conversation marked; the later order does not resend", async () => {
  const { db, supabase } = setup();
  const first = await sendLeadSubmittedForConversation(supabase, CONV);
  assert.equal(first.state, "sent");
  assert.equal(metaEvents.length, 1);
  assert.equal(metaEvents[0].event_name, "LeadSubmitted");
  assert.equal(metaEvents[0].event_id, `leadsubmitted_wa_${CONV}`);
  assert.equal((metaEvents[0].user_data as Record<string, unknown>).ctwa_clid, "clid-1");
  assert.equal(db.find("wa_conversations", CONV)!.lead_submitted_sent, true);
  const [ledger] = db.rows("meta_lead_submitted");
  assert.deepEqual([ledger.state, ledger.order_id, ledger.wa_conversation_id], ["sent", null, CONV]);

  const again = await sendLeadSubmittedForConversation(supabase, CONV);
  assert.deepEqual(again, { state: "skipped", reason: "already_sent" });

  const created = await createBotOrder(supabase, order);
  assert.equal(created.ok, true);
  assert.equal(metaEvents.length, 1, "the order finds the click already sent");
});

test("conversation LeadSubmitted: no click, or a click older than 7 days, sends nothing", async () => {
  assert.deepEqual(await sendLeadSubmittedForConversation(setup({ ctwa_clid: null }).supabase, CONV), { state: "skipped", reason: "no_click_id" });
  assert.deepEqual(await sendLeadSubmittedForConversation(setup({ ad_referral_at: iso(8 * 24 * HOUR) }).supabase, CONV), {
    state: "skipped",
    reason: "click_not_attributable",
  });
  assert.equal(metaEvents.length, 0);
});

test("a failed conversation LeadSubmitted is retried from the backlog", async () => {
  const { db, supabase } = setup();
  metaStatus = 400;
  assert.equal((await sendLeadSubmittedForConversation(supabase, CONV)).state, "failed");
  db.rows("meta_lead_submitted")[0].claimed_at = iso(HOUR);
  metaStatus = 200;
  const outcome = await retryLeadSubmittedBacklog(supabase);
  assert.deepEqual(outcome, { attempted: 1, sent: 1, failed: 0, skipped: 0 });
  assert.equal(metaEvents.at(-1)?.event_id, `leadsubmitted_wa_${CONV}`);
});

test("bot order: pending WhatsApp sale, total = discount price × quantity (free delivery), conversation fields and click", async () => {
  const { db, supabase } = setup();
  const r = await createBotOrder(supabase, order);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual([r.unitPrice, r.total, r.currency], [1200, 2400, "MRU"]);
  const row = db.find("orders", r.orderId)!;
  assert.deepEqual(
    [row.status, row.source, row.manual_sale_channel, row.total_price, row.quantity, row.wa_conversation_id, row.delivery_area, row.delivery_address, row.phone, row.meta_ctwa_clid, row.meta_ad_source_id],
    ["pending", "manual", "whatsapp", 2400, 2, CONV, "تفرغ زينة", "قرب المسجد", "+22236000001", "clid-1", "ad-9"],
  );
  // LeadSubmitted for the order (area step had not sent it).
  assert.equal(metaEvents.length, 1);
  assert.equal(metaEvents[0].event_id, `leadsubmitted_${r.orderId}`);

  const retry = await createBotOrder(supabase, order);
  assert.deepEqual(retry.ok && [retry.orderId, retry.duplicate], [r.orderId, true]);
  assert.equal(db.rows("orders").length, 1);
});

test("bot order: refused for a product the bot may not sell", async () => {
  for (const p of [{ bot_enabled: false }, { fulfillment_type: "affiliate" }, { deleted_at: iso(HOUR) }, { countries: { has_local_operations: false, name_ar: "السعودية" } }]) {
    const r = await createBotOrder(setup({}, p).supabase, order);
    assert.deepEqual(r, { ok: false, error: "product not available" });
  }
});

test("bot order input: ids, quantity 1–20, name, area, address, Mauritanian phone", () => {
  const raw = { ...order, phone: "36 00 00 01" };
  const ok = parseBotOrderInput(raw);
  assert.equal(typeof ok === "object" && ok.phone, "+22236000001");
  assert.equal(parseBotOrderInput({ ...raw, quantity: 21 }), "invalid quantity");
  assert.equal(parseBotOrderInput({ ...raw, quantity: 1.5 }), "invalid quantity");
  assert.equal(parseBotOrderInput({ ...raw, phone: "56000000" }), "invalid phone");
  assert.equal(parseBotOrderInput({ ...raw, productId: "x" }), "conversationId and productId must be ids");
  assert.equal(parseBotOrderInput({ ...raw, address: "  " }), "address required");
});

test("LeadSubmitted for an order whose click a conversation already sent: skipped", async () => {
  const { db, supabase } = setup();
  await sendLeadSubmittedForConversation(supabase, CONV);
  db.seed("orders", [{ id: "o-2", status: "pending", customer_name: "x", phone: "+22236000001", source: "manual", manual_sale_channel: "whatsapp", manual_sale_group_id: null, meta_ctwa_clid: "clid-1", country_id: "country-mr", created_at: iso(1000), deleted_at: null }]);
  assert.deepEqual(await sendLeadSubmittedForOrder(supabase, "o-2"), { state: "skipped", reason: "already_sent" });
});

test("admin validation: whitelist parsing, settings ranges, rules, bot product fields", () => {
  assert.deepEqual(parseWhitelist("+222 36 12 34 56\n36123456, 0022246000000\n\nabc"), { numbers: ["22236123456", "22246000000"], invalid: ["abc"] });
  const base = {
    enabled: true, whitelistMode: true, whitelist: "36123456", model: "claude-haiku-5-5", effort: "low",
    humanTakeoverHours: 12, debounceSeconds: 8, maxHistoryMessages: 20,
    handoffAr: "a", handoffFr: "b", fallbackAr: "c", fallbackFr: "d", voiceAr: "e", voiceFr: "f",
  };
  const ok = validateBotSettings(base);
  assert.equal(typeof ok === "object" && ok.whitelist_numbers.join(), "22236123456");
  assert.equal(typeof validateBotSettings({ ...base, model: "gpt" }), "string");
  assert.equal(typeof validateBotSettings({ ...base, debounceSeconds: 61 }), "string");
  assert.equal(typeof validateBotSettings({ ...base, handoffAr: " " }), "string");
  assert.equal(typeof validateBotSettings({ ...base, whitelist: "12" }), "string");
  assert.deepEqual(validateBotRule({ title: " T ", content: " C ", category: "", sortOrder: 5, isActive: false }), { title: "T", content: "C", category: null, sort_order: 5, is_active: false });
  assert.equal(typeof validateBotRule({ title: "", content: "C", category: "", sortOrder: 0, isActive: true }), "string");
  assert.deepEqual(validateBotProduct({ botEnabled: true, botNotes: " n ", botImageUrl: "", botSortOrder: 2 }), { bot_enabled: true, bot_notes: "n", bot_image_url: null, bot_sort_order: 2 });
  assert.equal(validateBotProduct({ botEnabled: true, botNotes: "", botImageUrl: "http://x.com/a.jpg", botSortOrder: 0 }), "رابط الصورة يجب أن يبدأ بـ https://");
});

test("internal endpoint: our key, or a key Supabase accepts as service role (the Edge runtime's own)", async () => {
  const calls: string[] = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(`${String(url)} ${(init?.headers as Record<string, string>).apikey}`);
    return new Response("null", { status: (init?.headers as Record<string, string>).apikey === "edge-key" ? 200 : 403 });
  }) as typeof fetch;
  assert.equal(await isServiceCaller("Bearer our-key", "our-key", "https://p.supabase.co", fakeFetch), true);
  assert.equal(calls.length, 0);
  assert.equal(await isServiceCaller("Bearer edge-key", "our-key", "https://p.supabase.co", fakeFetch), true);
  assert.deepEqual(calls, ["https://p.supabase.co/rest/v1/rpc/wa_bot_latest edge-key"]);
  assert.equal(await isServiceCaller("Bearer anon-key", "our-key", "https://p.supabase.co", fakeFetch), false);
  assert.equal(await isServiceCaller(null, "our-key", "https://p.supabase.co", fakeFetch), false);
});

test("internal endpoint key: exact Bearer match only", () => {
  assert.equal(isServiceBearer("Bearer secret-key", "secret-key"), true);
  assert.equal(isServiceBearer("Bearer secret-kez", "secret-key"), false);
  assert.equal(isServiceBearer("secret-key", "secret-key"), false);
  assert.equal(isServiceBearer("Bearer secret-key", ""), false);
  assert.equal(isServiceBearer(null, "secret-key"), false);
});
