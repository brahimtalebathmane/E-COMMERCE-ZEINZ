/**
 * The whole webhook cycle against a real Postgres (PGlite rebuilt from every
 * migration, so wa_ingest_message() and the 085 tables are the real ones).
 * Only the YCloud HTTP calls (media download) and Supabase Storage are faked.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import { freshDb } from "./pglite/harness.mjs";
import { createYCloudProvider, signYCloudPayload } from "../supabase/functions/_shared/provider/ycloud.ts";
import { createProviderFromEnv, ProviderConfigError } from "../supabase/functions/_shared/provider/index.ts";
import { createEventStore, createHistoryStore, createInboxStore } from "../supabase/functions/_shared/supabase-stores.ts";
import { createWebhookGuard, handleWebhookRequest, type WebhookDeps } from "../supabase/functions/_shared/webhook.ts";
import { drainHistoryOnce } from "../supabase/functions/_shared/history-drain.ts";
import { pgliteSupabase } from "./support/pglite-supabase.mts";

type Db = Awaited<ReturnType<typeof freshDb>>;
let db: Db;
let supa: ReturnType<typeof pgliteSupabase>;

const SECRET = "whsec_webhook_test";
let mediaResponses: Array<Response | Error> = [];
let failNextIngest = false;
let failNextEventInsert = false;
const uploads = { get: (key: string) => supa.uploads.get(key) };

const fakeFetch = (async () => {
  const next = mediaResponses.shift();
  if (!next) throw new Error("no media response queued");
  if (next instanceof Error) throw next;
  return next;
}) as typeof fetch;

const provider = createYCloudProvider({ apiKey: "k", webhookSecret: SECRET, fromPhone: "+22233713957", fetch: fakeFetch });

function deps(overrides: Partial<WebhookDeps> = {}) {
  const pending: Promise<unknown>[] = [];
  const d: WebhookDeps = {
    provider,
    events: createEventStore(supa.client),
    inbox: { store: createInboxStore(supa.client), takeoverHours: 12 },
    waitUntil: (p) => pending.push(p),
    log: () => {},
    ...overrides,
  };
  return { d, settle: () => Promise.all(pending) };
}

async function post(body: string, d: WebhookDeps, opts: { secret?: string; t?: number } = {}) {
  const t = String(opts.t ?? Math.floor(Date.now() / 1000));
  const s = await signYCloudPayload(opts.secret ?? SECRET, t, new TextEncoder().encode(body));
  return handleWebhookRequest(
    new Request("https://x.supabase.co/functions/v1/ycloud-webhook", {
      method: "POST",
      headers: { "YCloud-Signature": `t=${t},s=${s}`, "Content-Type": "application/json" },
      body,
    }),
    d,
  );
}

function inbound(eventId: string, wamid: string, message: Record<string, unknown>, phone = "22236000000") {
  return JSON.stringify({
    id: eventId,
    type: "whatsapp.inbound_message.received",
    apiVersion: "v2",
    createTime: new Date().toISOString(),
    whatsappInboundMessage: {
      id: `y-${wamid}`,
      wamid,
      from: `+${phone}`,
      customerProfile: { name: "Aicha" },
      to: "+22233713957",
      sendTime: new Date().toISOString(),
      ...message,
    },
  });
}

async function one<T>(sql: string, params: unknown[] = []): Promise<T> {
  return (await db.query<T>(sql, params)).rows[0];
}

before(async () => {
  db = await freshDb();
  supa = pgliteSupabase(db, {
    beforeRpc: (fn) => {
      if (fn === "wa_ingest_message" && failNextIngest) {
        failNextIngest = false;
        throw new Error("database unavailable");
      }
    },
    beforeInsert: (table) => {
      if (table === "wa_webhook_events" && failNextEventInsert) {
        failNextEventInsert = false;
        throw new Error("connection refused");
      }
    },
  });
});

after(async () => {
  await db.close();
});

test("an ad message is stored, attributed and fed to whatsapp_contacts / whatsapp_ad_clicks", async () => {
  const { d, settle } = deps();
  const body = inbound("evt_1", "wamid.1", {
    type: "text",
    text: { body: "بكم هذا؟" },
    referral: { ctwa_clid: "clid-A", source_id: "ad-1", source_type: "ad", source_url: "https://fb.me/a" },
  });
  const res = await post(body, d);
  assert.equal(res.status, 200);
  await settle();
  const conv = await one<{ ctwa_clid: string; mode: string; customer_name: string }>(
    `select ctwa_clid, mode, customer_name from public.wa_conversations where wa_id = '22236000000'`,
  );
  assert.deepEqual(conv, { ctwa_clid: "clid-A", mode: "bot", customer_name: "Aicha" });
  const contact = await one<{ inbound_count: number; last_ctwa_clid: string }>(
    `select inbound_count, last_ctwa_clid from public.whatsapp_contacts where phone = '22236000000'`,
  );
  assert.deepEqual(contact, { inbound_count: 1, last_ctwa_clid: "clid-A" });
  const click = await one<{ n: number }>(`select count(*)::int as n from public.whatsapp_ad_clicks where ctwa_clid = 'clid-A'`);
  assert.equal(click.n, 1);
  const ev = await one<{ done: boolean; error: string | null }>(
    `select processed_at is not null as done, error from public.wa_webhook_events where event_id = 'evt_1'`,
  );
  assert.deepEqual(ev, { done: true, error: null });
});

test("a duplicate delivery returns 200 and changes nothing", async () => {
  const { d, settle } = deps();
  const body = inbound("evt_1", "wamid.1", { type: "text", text: { body: "بكم هذا؟" }, referral: { ctwa_clid: "clid-A" } });
  const res = await post(body, d);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, duplicate: true });
  await settle();
  const counts = await one<{ m: number; c: number }>(
    `select (select count(*)::int from public.wa_messages where wamid = 'wamid.1') as m,
            (select inbound_count from public.whatsapp_contacts where phone = '22236000000') as c`,
  );
  assert.deepEqual(counts, { m: 1, c: 1 });
});

test("the same message under a new event id is still stored once", async () => {
  const { d, settle } = deps();
  const res = await post(inbound("evt_1b", "wamid.1", { type: "text", text: { body: "بكم هذا؟" } }), d);
  assert.equal(res.status, 200);
  await settle();
  const m = await one<{ n: number }>(`select count(*)::int as n from public.wa_messages where wamid = 'wamid.1'`);
  assert.equal(m.n, 1);
});

test("an invalid signature is rejected with 401 and nothing is stored", async () => {
  const { d, settle } = deps();
  const res = await post(inbound("evt_bad", "wamid.bad", { type: "text", text: { body: "x" } }), d, { secret: "wrong" });
  assert.equal(res.status, 401);
  await settle();
  const n = await one<{ n: number }>(`select count(*)::int as n from public.wa_webhook_events where event_id = 'evt_bad'`);
  assert.equal(n.n, 0);
});

test("a replayed old request is rejected", async () => {
  const { d } = deps();
  const res = await post(inbound("evt_old", "wamid.old", { type: "text", text: { body: "x" } }), d, {
    t: Math.floor(Date.now() / 1000) - 3600,
  });
  assert.equal(res.status, 401);
});

test("with no secrets set, signed and unsigned requests get 401 (YCloud retries non-2xx); nothing is stored", async () => {
  const unconfigured = createProviderFromEnv(() => undefined);
  const { d } = deps({ provider: unconfigured });
  const body = inbound("evt_nosecret", "wamid.nosecret", { type: "text", text: { body: "x" } });
  assert.equal((await post(body, d)).status, 401);
  const unsigned = await handleWebhookRequest(new Request("https://x/", { method: "POST", body }), d);
  assert.equal(unsigned.status, 401);
  const n = await one<{ n: number }>(`select count(*)::int as n from public.wa_webhook_events where event_id = 'evt_nosecret'`);
  assert.equal(n.n, 0);
});

test("an unsigned request is rejected with 401 when configured too", async () => {
  const { d } = deps();
  const res = await handleWebhookRequest(
    new Request("https://x/", { method: "POST", body: inbound("evt_unsigned", "wamid.unsigned", { type: "text", text: { body: "x" } }) }),
    d,
  );
  assert.equal(res.status, 401);
});

test("an unusable configuration (unknown provider) answers 503; GET answers 405", async () => {
  assert.throws(() => createProviderFromEnv((n) => (n === "WA_PROVIDER" ? "other" : undefined)), ProviderConfigError);
  const { d } = deps({ provider: null });
  assert.equal((await post("{}", d)).status, 503);
  const { d: d2 } = deps();
  assert.equal((await handleWebhookRequest(new Request("https://x/", { method: "GET" }), d2)).status, 405);
});

test("a storage outage before the 200 answers 503 so the event is redelivered", async () => {
  failNextEventInsert = true;
  const { d } = deps();
  const res = await post(inbound("evt_down", "wamid.down", { type: "text", text: { body: "x" } }), d);
  assert.equal(res.status, 503);
});

test("after 3 storage failures the breaker answers 503 without touching the database, then closes", async () => {
  let clock = 1_000_000;
  const guard = createWebhookGuard();
  let inserts = 0;
  const events = createEventStore(supa.client);
  const failing = { ...events, insert: async () => { inserts += 1; throw new Error("timeout"); } };
  const { d } = deps({ guard, events: failing, now: () => clock });
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await post(inbound(`evt_b${i}`, `wamid.b${i}`, { type: "text", text: { body: "x" } }), d, { t: Math.floor(clock / 1000) })).status, 503);
  }
  assert.equal((await post(inbound("evt_b3", "wamid.b3", { type: "text", text: { body: "x" } }), d, { t: Math.floor(clock / 1000) })).status, 503);
  assert.equal(inserts, 3, "the 4th request never reached the database");
  clock += 21_000;
  const { d: d2 } = deps({ guard, now: () => clock });
  assert.equal((await post(inbound("evt_b4", "wamid.b4", { type: "text", text: { body: "x" } }), d2, { t: Math.floor(clock / 1000) })).status, 200);
});

test("an image is copied to the private bucket", async () => {
  mediaResponses = [new Response(new Uint8Array([9, 9, 9]), { headers: { "Content-Type": "image/jpeg" } })];
  const { d, settle } = deps();
  await post(inbound("evt_img", "wamid.img", {
    type: "image",
    image: { link: "https://api.ycloud.com/v2/whatsapp/media/download/1?sig=a", id: "1", mime_type: "image/jpeg", caption: "هذا" },
  }), d);
  await settle();
  const m = await one<{ id: string; conversation_id: string; media_status: string; media_path: string; text: string }>(
    `select id, conversation_id, media_status, media_path, text from public.wa_messages where wamid = 'wamid.img'`,
  );
  assert.equal(m.media_status, "stored");
  assert.equal(m.media_path, `${m.conversation_id}/${m.id}.jpg`);
  assert.equal(m.text, "هذا");
  assert.deepEqual(Array.from(uploads.get(`wa-media/${m.media_path}`)?.bytes ?? []), [9, 9, 9]);
});

test("a media download failure keeps the message and marks the media failed", async () => {
  mediaResponses = [new Response("gone", { status: 404 })];
  const { d, settle } = deps();
  await post(inbound("evt_voice", "wamid.voice", {
    type: "audio",
    audio: { link: "https://api.ycloud.com/v2/whatsapp/media/download/2?sig=b", id: "2", mime_type: "audio/ogg" },
  }), d);
  await settle();
  const m = await one<{ media_status: string; error: string; type: string }>(
    `select media_status, error, type from public.wa_messages where wamid = 'wamid.voice'`,
  );
  assert.equal(m.type, "audio");
  assert.equal(m.media_status, "failed");
  assert.match(m.error, /HTTP 404/);
  const ev = await one<{ done: boolean }>(`select processed_at is not null as done from public.wa_webhook_events where event_id = 'evt_voice'`);
  assert.equal(ev.done, true);
});

test("a staff echo is stored as staff and stops the bot for 12 hours", async () => {
  const { d, settle } = deps();
  await post(JSON.stringify({
    id: "evt_echo",
    type: "whatsapp.smb.message.echoes",
    createTime: new Date().toISOString(),
    whatsappMessage: {
      id: "e1", wamid: "wamid.echo", from: "+22233713957", to: "+22236000000",
      type: "text", text: { body: "مرحبا" }, sendTime: new Date().toISOString(),
    },
  }), d);
  await settle();
  const c = await one<{ mode: string; hours: number }>(
    `select mode, round(extract(epoch from human_until - now()) / 3600)::int as hours from public.wa_conversations where wa_id = '22236000000'`,
  );
  assert.deepEqual(c, { mode: "human", hours: 12 });
  const m = await one<{ sender: string; direction: string }>(`select sender, direction from public.wa_messages where wamid = 'wamid.echo'`);
  assert.deepEqual(m, { sender: "staff", direction: "out" });
});

test("history is queued by the request (one insert) and imported by the drainer, without media, window or takeover", async () => {
  const drain = () => drainHistoryOnce({ store: createHistoryStore(supa.client), provider, log: () => {}, minIntervalMs: 0 });
  const { d, settle } = deps({ drainBulk: drain });
  const res = await post(JSON.stringify({
    id: "evt_hist", type: "whatsapp.smb.history", phase: 1, progress: 50,
    whatsappInboundMessage: {
      id: "h1", wamid: "wamid.hist", from: "22244000009", type: "image",
      image: { link: "https://api.ycloud.com/v2/whatsapp/media/download/3?sig=c", mime_type: "image/jpeg" },
      sendTime: "2026-09-01T10:00:00.000Z",
    },
  }), d);
  assert.deepEqual(await res.json(), { ok: true, queued: true });
  await settle();
  const ev = await one<{ done: boolean }>(`select processed_at is not null as done from public.wa_webhook_events where event_id = 'evt_hist'`);
  assert.equal(ev.done, true);
  const c = await one<{ mode: string; lcm: string | null }>(
    `select mode, last_customer_message_at as lcm from public.wa_conversations where wa_id = '22244000009'`,
  );
  assert.deepEqual(c, { mode: "bot", lcm: null });
  const m = await one<{ media_status: string; is_history: boolean }>(`select media_status, is_history from public.wa_messages where wamid = 'wamid.hist'`);
  assert.deepEqual(m, { media_status: "skipped", is_history: true });
  const contacts = await one<{ n: number }>(`select count(*)::int as n from public.whatsapp_contacts where phone = '22244000009'`);
  assert.equal(contacts.n, 0);
});

test("a processing failure leaves the event for a retry, and a later webhook retries it", async () => {
  failNextIngest = true;
  const { d, settle } = deps();
  await post(inbound("evt_retry", "wamid.retry", { type: "text", text: { body: "retry me" } }, "22236000077"), d);
  await settle();
  const failed = await one<{ done: boolean; error: string }>(
    `select processed_at is not null as done, error from public.wa_webhook_events where event_id = 'evt_retry'`,
  );
  assert.equal(failed.done, false);
  assert.match(failed.error, /database unavailable/);

  // The claim ages past the 2-minute lease; the next webhook sweeps it.
  await db.query(`update public.wa_webhook_events set claimed_at = now() - interval '3 minutes' where event_id = 'evt_retry'`);
  const { d: d2, settle: settle2 } = deps();
  await post(inbound("evt_next", "wamid.next", { type: "text", text: { body: "next" } }, "22236000078"), d2);
  await settle2();
  const retried = await one<{ done: boolean; attempts: number }>(
    `select processed_at is not null as done, attempts from public.wa_webhook_events where event_id = 'evt_retry'`,
  );
  assert.deepEqual(retried, { done: true, attempts: 2 });
  const m = await one<{ n: number }>(`select count(*)::int as n from public.wa_messages where wamid = 'wamid.retry'`);
  assert.equal(m.n, 1);
});

test("a delivery status for an unknown message is recorded as processed with no change", async () => {
  const { d, settle } = deps();
  await post(JSON.stringify({ id: "evt_st", type: "whatsapp.message.updated", whatsappMessage: { id: "zz", wamid: "wamid.zz", status: "read" } }), d);
  await settle();
  const ev = await one<{ done: boolean }>(`select processed_at is not null as done from public.wa_webhook_events where event_id = 'evt_st'`);
  assert.equal(ev.done, true);
});

test("typing hook: runs on the signed body before the event is stored; its answer reaches the bot as typingSent", async () => {
  const order: string[] = [];
  let started: Array<{ typingSent?: boolean; waId?: string | null }> = [];
  const events = createEventStore(supa.client);
  const { d, settle } = deps({
    events: { ...events, insert: async (...a: Parameters<typeof events.insert>) => (order.push("insert"), events.insert(...a)) },
    onSignedEvent: (raw, at) => (order.push(`typing:${JSON.parse(raw).type}:${typeof at}`), true),
    onCustomerMessages: async (m) => {
      started = m;
    },
  });
  const res = await post(inbound("evt-typing-1", "wamid.typing-1", { type: "text", text: { body: "سلام" } }, "22236000777"), d);
  assert.equal(res.status, 200);
  await settle();
  assert.deepEqual(order, ["typing:whatsapp.inbound_message.received:number", "insert"]);
  assert.deepEqual(started.map((m) => [m.typingSent, m.waId]), [[true, "22236000777"]]);
});

test("typing hook: never called for a bad signature", async () => {
  let called = false;
  const { d } = deps({ onSignedEvent: () => ((called = true), true) });
  const res = await post(inbound("evt-typing-2", "wamid.typing-2", { type: "text", text: { body: "x" } }), d, { secret: "wrong" });
  assert.equal(res.status, 401);
  assert.equal(called, false);
});

test("107: a 131060 placeholder then its real version (same wamid): one row upgraded to text, ad click kept, bot started for both", async () => {
  const started: Array<{ messageId: string; unavailable?: boolean }> = [];
  const { d, settle } = deps({
    onCustomerMessages: async (m) => {
      started.push(...m.map((x) => ({ messageId: x.messageId, ...(x.unavailable ? { unavailable: true } : {}) })));
    },
  });
  const wamid = "wamid.ad-131060";
  const phone = "22246444429";
  const r1 = await post(inbound("evt-u1", wamid, {
    type: "unsupported",
    unsupported: { type: "unknown" },
    errors: [{ code: "131060", title: "This message is unavailable." }],
  }, phone), d);
  assert.equal(r1.status, 200);
  await settle();
  const r2 = await post(inbound("evt-u2", wamid, {
    type: "text",
    text: { body: "مصباح شمسي بحساس حركة" },
    errors: [],
    referral: { ctwa_clid: "clid-131060", source_id: "ad-7", source_type: "ad", source_url: "https://fb.me/x" },
  }, phone), d);
  assert.equal(r2.status, 200);
  await settle();
  const rows = (await db.query<{ id: string; type: string; text: string }>(`select id, type, text from public.wa_messages where wamid = $1`, [wamid])).rows;
  assert.deepEqual(rows.map((r) => [r.type, r.text]), [["text", "مصباح شمسي بحساس حركة"]]);
  const conv = await one<{ ctwa_clid: string }>(`select ctwa_clid from public.wa_conversations where wa_id = $1`, [phone]);
  assert.equal(conv.ctwa_clid, "clid-131060");
  const click = await one<{ phone: string }>(`select phone from public.whatsapp_ad_clicks where ctwa_clid = 'clid-131060'`);
  assert.equal(click.phone, phone);
  assert.deepEqual(started, [{ messageId: rows[0].id, unavailable: true }, { messageId: rows[0].id }]);
  // A third delivery of the real version changes nothing and starts nothing.
  await post(inbound("evt-u3", wamid, { type: "text", text: { body: "x" }, errors: [] }, phone), d);
  await settle();
  assert.equal(started.length, 2);
});
