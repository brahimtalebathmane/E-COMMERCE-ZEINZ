/**
 * wa-send end to end on a real Postgres (PGlite with every migration):
 * auth, validation, the 24h-window decision, recording of outbound messages,
 * opt-outs, and the campaign sender (cap, auto-pause, release). The provider
 * is a fake that records what would have been sent.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { freshDb } from "./pglite/harness.mjs";
import { pgliteSupabase } from "./support/pglite-supabase.mts";
import { createCampaignStore, createOutboundStore } from "../supabase/functions/_shared/supabase-stores.ts";
import { handleWaSendRequest, roleFromAuthorization, type WaSendDeps } from "../supabase/functions/_shared/wa-send-handler.ts";
import { NAME_FALLBACK, runCampaignTick, STOP_PROMO_PAYLOAD } from "../supabase/functions/_shared/campaigns.ts";
import type { Recipient, SendResult, TemplateMessage, WhatsAppProvider } from "../supabase/functions/_shared/provider/types.ts";

type Db = Awaited<ReturnType<typeof freshDb>>;
let db: Db;
let supa: ReturnType<typeof pgliteSupabase>;

type Call = { kind: "text" | "template"; to: Recipient; text?: string; template?: TemplateMessage; ref?: string };
let calls: Call[] = [];
let nextResults: SendResult[] = [];
let seq = 0;

function ok(): SendResult {
  seq += 1;
  return { ok: true, providerMessageId: `prov-${seq}`, wamid: `wamid.out-${seq}`, status: "accepted" };
}

const provider: WhatsAppProvider = {
  name: "fake",
  verifySignature: async () => false,
  readEnvelope: () => null,
  parseWebhook: () => [],
  async sendText(to, text, opts) {
    calls.push({ kind: "text", to, text, ref: opts?.externalId });
    return nextResults.shift() ?? ok();
  },
  async sendImage() {
    throw new Error("not used");
  },
  async sendTemplate(to, template, opts) {
    calls.push({ kind: "template", to, template, ref: opts?.externalId });
    return nextResults.shift() ?? ok();
  },
  async downloadMedia() {
    throw new Error("not used");
  },
  async listTemplates(statuses) {
    return [{ name: "zeinz_order_received", language: "ar", category: "UTILITY", status: statuses?.[0] ?? "APPROVED", headerFormat: null, body: "مرحبا {{1}}", footer: null, buttons: [], bodyParamCount: 1 }];
  },
  async getNumberStatus() {
    return { phoneNumber: "+22233713957", status: "CONNECTED", qualityRating: "GREEN", messagingLimit: "TIER_1K", verifiedName: "زينة" };
  },
  async createTemplate(def) {
    created.push(def);
    return { ok: true, status: "PENDING", reason: null };
  },
};
const created: unknown[] = [];

function jwt(payload: Record<string, unknown>) {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}.signature`;
}
const SERVICE = `Bearer ${jwt({ role: "service_role", iss: "supabase" })}`;

function deps(): WaSendDeps {
  const outboundStore = createOutboundStore(supa.client);
  return {
    provider,
    outbound: { store: outboundStore, now: () => Date.now() },
    campaignTick: () =>
      runCampaignTick({ store: createCampaignStore(supa.client), outbound: { provider, store: outboundStore }, dailyCap: 250 }),
    log: () => {},
  };
}

async function call(body: unknown, auth: string | null = SERVICE) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (auth) headers.Authorization = auth;
  const res = await handleWaSendRequest(new Request("https://x/functions/v1/wa-send", { method: "POST", headers, body: JSON.stringify(body) }), deps());
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

const ORDER_TEMPLATE = { name: "zeinz_order_received", language: "ar", bodyParams: ["عائشة", "ساعة ذكية × 1", "1500"] };

async function one<T>(sql: string, params: unknown[] = []): Promise<T> {
  return (await db.query<T>(sql, params)).rows[0];
}

before(async () => {
  db = await freshDb();
  supa = pgliteSupabase(db);
});
after(async () => {
  await db.close();
});
beforeEach(() => {
  calls = [];
  nextResults = [];
});

test("auth: no token 401, anon/user tokens 403, service role accepted", async () => {
  assert.equal((await call({ action: "status" }, null)).status, 401);
  assert.equal((await call({ action: "status" }, `Bearer ${jwt({ role: "anon" })}`)).status, 403);
  assert.equal((await call({ action: "status" }, `Bearer ${jwt({ role: "authenticated", sub: "u" })}`)).status, 403);
  const res = await call({ action: "status" });
  assert.equal(res.status, 200);
  assert.equal(res.json.number.messagingLimit, "TIER_1K");
  assert.equal(roleFromAuthorization("Bearer not-a-jwt"), null);
});

test("validation errors are 400 and send nothing", async () => {
  assert.equal((await call({ action: "send", purpose: "spam", to: { phone: "22236000000" }, text: "x" })).status, 400);
  assert.equal((await call({ action: "send", purpose: "order_confirmation", to: {}, text: "x" })).status, 400);
  assert.equal((await call({ action: "send", purpose: "order_confirmation", to: { phone: "22236000000" } })).status, 400);
  assert.equal((await call({ action: "send", purpose: "order_confirmation", to: { phone: "22236000000" }, template: { name: "Bad Name", language: "ar" } })).status, 400);
  assert.equal((await call({ action: "nope" })).status, 400);
  assert.equal(calls.length, 0);
});

test("no conversation (window closed): the template is sent and recorded as a system message", async () => {
  const res = await call({ action: "send", purpose: "order_confirmation", to: { phone: "+222 36 00 00 01" }, text: "free text", template: ORDER_TEMPLATE, ref: "order-1" });
  assert.equal(res.status, 200);
  assert.equal(res.json.result.ok, true);
  assert.equal(res.json.result.channel, "template");
  assert.equal(calls[0].kind, "template");
  assert.equal(calls[0].ref, "order-1");
  assert.deepEqual(calls[0].to, { phone: "22236000001", userId: null });
  const m = await one<{ sender: string; type: string; text: string; status: string }>(
    `select sender, type, text, status from public.wa_messages where wamid = $1`, [res.json.result.wamid]);
  assert.deepEqual(m, { sender: "system", type: "template", text: "[zeinz_order_received] عائشة · ساعة ذكية × 1 · 1500", status: "accepted" });
});

test("window open: the free text is sent", async () => {
  await db.query(`select public.wa_ingest_message($1::jsonb)`, [JSON.stringify({ kind: "inbound", wa_id: "22236000002", wamid: "wamid.in-2", type: "text", text: "salut", sent_at: new Date().toISOString() })]);
  const res = await call({ action: "send", purpose: "order_confirmation", to: { phone: "22236000002" }, text: "مرحبا عائشة\nشكرا", template: ORDER_TEMPLATE });
  assert.equal(res.json.result.channel, "text");
  assert.equal(res.json.result.windowOpen, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, "مرحبا عائشة\nشكرا");
});

test("window closed at WhatsApp's end (131047): falls back to the template once", async () => {
  nextResults = [{ ok: false, errorCode: "131047", errorMessage: "Re-engagement message", retryable: false, windowClosed: true }];
  const res = await call({ action: "send", purpose: "order_confirmation", to: { phone: "22236000002" }, text: "hi", template: ORDER_TEMPLATE });
  assert.equal(res.json.result.ok, true);
  assert.equal(res.json.result.channel, "template");
  assert.deepEqual(calls.map((c) => c.kind), ["text", "template"]);
});

test("a provider failure is reported and nothing is recorded", async () => {
  nextResults = [{ ok: false, errorCode: "132001", errorMessage: "template does not exist", retryable: false, windowClosed: false }];
  const before = await one<{ n: number }>(`select count(*)::int as n from public.wa_messages`);
  const res = await call({ action: "send", purpose: "order_confirmation", to: { phone: "22236000003" }, template: ORDER_TEMPLATE });
  assert.equal(res.json.result.ok, false);
  assert.equal(res.json.result.errorCode, "132001");
  const after = await one<{ n: number }>(`select count(*)::int as n from public.wa_messages`);
  assert.equal(after.n, before.n);
});

test("campaigns skip opted-out customers; order confirmations do not", async () => {
  await db.query(`select public.wa_ingest_message($1::jsonb)`, [JSON.stringify({ kind: "inbound", wa_id: "22236000004", wamid: "wamid.stop", type: "button", text: "إيقاف العروض", button_payload: STOP_PROMO_PAYLOAD, sent_at: new Date().toISOString() })]);
  const promo = await call({ action: "send", purpose: "campaign", to: { phone: "22236000004" }, template: ORDER_TEMPLATE });
  assert.deepEqual(promo.json.result, { ok: false, skipped: "opted_out", windowOpen: true });
  const order = await call({ action: "send", purpose: "order_confirmation", to: { phone: "22236000004" }, template: ORDER_TEMPLATE });
  assert.equal(order.json.result.ok, true);
  assert.equal(calls.length, 1);
});

test("template_create validates the definition and submits it", async () => {
  const good = {
    name: "zeinz_new_product", language: "ar", category: "MARKETING",
    headerImageExampleUrl: "https://x.supabase.co/storage/v1/object/public/public-assets/p.jpg",
    body: "مرحبا {{1}}، وصلنا {{2}} بسعر {{3}} أوقية.", bodyExamples: ["عائشة", "ساعة", "1500"],
    footer: "للتوقف اضغط الزر أدناه", quickReplies: ["إيقاف العروض"],
  };
  const res = await call({ action: "template_create", template: good });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.result, { ok: true, status: "PENDING", reason: null });
  assert.equal(created.length, 1);
  const bad = [
    { ...good, name: "Bad-Name" },
    { ...good, category: "AUTHENTICATION" },
    { ...good, body: "مرحبا {{1}} و {{3}}" },
    { ...good, bodyExamples: ["عائشة"] },
    { ...good, headerImageExampleUrl: "https://x/p.webp" },
    { ...good, footer: "x".repeat(61) },
    { ...good, quickReplies: ["x".repeat(26)] },
  ];
  for (const template of bad) assert.equal((await call({ action: "template_create", template })).status, 400);
  assert.equal(created.length, 1);
});

test("config reports missing secret names only", async () => {
  const res = await handleWaSendRequest(
    new Request("https://x/", { method: "POST", headers: { Authorization: SERVICE }, body: JSON.stringify({ action: "config" }) }),
    { ...deps(), missingSecrets: () => ["ANTHROPIC_API_KEY"] },
  );
  assert.deepEqual(await res.json(), { missingSecrets: ["ANTHROPIC_API_KEY"] });
});

test("templates action lists approved templates", async () => {
  const res = await call({ action: "templates" });
  assert.equal(res.status, 200);
  assert.equal(res.json.templates[0].name, "zeinz_order_received");
});

async function makeCampaign(phones: Array<[string, string | null]>, opts: { stopIndex?: number | null; createdAt?: string } = {}) {
  const c = await one<{ id: string }>(
    `insert into public.marketing_campaigns (message_text, audience_type, status, channel, template_name, template_language, template_params, header_image_url, stop_button_index, created_at, country_id)
     values ('preview', 'manual', 'sending', 'template', 'zeinz_new_product', 'ar', $1::jsonb, 'https://cdn.example/p.jpg', $2, $3, (select id from public.countries where iso_code = 'MR')) returning id`,
    [JSON.stringify([{ kind: "customer_name" }, { kind: "text", value: "ساعة ذكية" }, { kind: "text", value: "1500" }]), opts.stopIndex ?? 0, opts.createdAt ?? new Date().toISOString()],
  );
  for (const [phone, name] of phones) {
    await db.query(`insert into public.marketing_campaign_recipients (campaign_id, phone, customer_name) values ($1, $2, $3)`, [c.id, phone, name]);
  }
  return c.id;
}

test("campaign tick: sends the template with image, params and stop button; skips opt-outs; completes", async () => {
  const id = await makeCampaign([["+22237000001", "Mariem"], ["+22237000002", null], ["+22236000004", "Opted Out"]]);
  const res = await call({ action: "campaign_tick" });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.tick, { claimed: 3, sent: 2, failed: 0, skipped: 1, released: 0, paused: [] });
  const byPhone = (p: string) => calls.find((c) => c.kind === "template" && c.to.phone === p);
  assert.deepEqual(byPhone("22237000001")?.template, {
    name: "zeinz_new_product",
    language: "ar",
    bodyParams: ["Mariem", "ساعة ذكية", "1500"],
    headerImageUrl: "https://cdn.example/p.jpg",
    quickReplyPayloads: [STOP_PROMO_PAYLOAD],
  });
  assert.equal(byPhone("22237000002")?.template?.bodyParams[0], NAME_FALLBACK);
  assert.equal(byPhone("22236000004"), undefined);
  const c = await one<{ status: string; sent_count: number; failed_count: number }>(`select status, sent_count, failed_count from public.marketing_campaigns where id = $1`, [id]);
  assert.deepEqual(c, { status: "completed", sent_count: 2, failed_count: 0 });
  const recips = (await db.query<{ status: string; has_wamid: boolean }>(`select status, wamid is not null as has_wamid from public.marketing_campaign_recipients where campaign_id = $1 order by phone`, [id])).rows;
  assert.deepEqual(recips.map((r) => r.status), ["skipped", "sent", "sent"]);
  const outbound = await one<{ n: number }>(`select count(*)::int as n from public.wa_messages m join public.marketing_campaign_recipients r on r.wamid = m.wamid where r.campaign_id = $1 and m.sender = 'system'`, [id]);
  assert.equal(outbound.n, 2);
});

test("campaign tick: three failures in a row pause the campaign and release the rest", async () => {
  const fail: SendResult = { ok: false, errorCode: "132001", errorMessage: "template paused", retryable: false, windowClosed: false };
  nextResults = [fail, fail, fail, fail, fail];
  const id = await makeCampaign([["+22238000001", "A"], ["+22238000002", "B"], ["+22238000003", "C"], ["+22238000004", "D"], ["+22238000005", "E"]]);
  const res = await call({ action: "campaign_tick" });
  assert.equal(res.json.tick.failed, 3);
  assert.equal(res.json.tick.released, 2);
  assert.deepEqual(res.json.tick.paused, [id]);
  assert.equal(calls.length, 3);
  const statuses = (await db.query<{ status: string; n: number }>(`select status, count(*)::int as n from public.marketing_campaign_recipients where campaign_id = $1 group by 1 order by 1`, [id])).rows;
  assert.deepEqual(statuses, [{ status: "failed", n: 3 }, { status: "pending", n: 2 }]);
  const c = await one<{ status: string }>(`select status from public.marketing_campaigns where id = $1`, [id]);
  assert.equal(c.status, "failed");
});

test("campaign tick: the daily cap stops sending for the day", async () => {
  const id = await makeCampaign([["+22239000001", "A"], ["+22239000002", "B"]]);
  const sentToday = await one<{ n: number }>(`select count(*)::int as n from public.marketing_campaign_recipients where status = 'sent' and sent_at >= date_trunc('day', now())`);
  const tick = await runCampaignTick({
    store: createCampaignStore(supa.client),
    outbound: { provider, store: createOutboundStore(supa.client) },
    dailyCap: sentToday.n + 1,
  });
  assert.equal(tick.claimed, 1);
  const pending = await one<{ n: number }>(`select count(*)::int as n from public.marketing_campaign_recipients where campaign_id = $1 and status = 'pending'`, [id]);
  assert.equal(pending.n, 1);
});
