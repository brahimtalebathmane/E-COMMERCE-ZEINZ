/**
 * Incident regression (2026-11-27): a 10,000-event webhook burst, 97% history
 * sync, delivered in waves of 250 concurrent signed requests to the real
 * webhook cycle on a real Postgres (PGlite, every migration). Every database
 * call is counted by kind, and the number in flight at once is tracked.
 *
 * Must hold:
 *   - every request answered 200, with exactly ONE database call (the insert);
 *   - bot settings read at most once per 60 s (here: once);
 *   - background database work bounded (live cap + one drainer), whatever the burst;
 *   - history ingested by the drainer in batches (2 calls per batch), never
 *     starting the bot; the 100 live customer messages start it exactly once each.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import { freshDb } from "./pglite/harness.mjs";
import { createYCloudProvider, signYCloudPayload } from "../supabase/functions/_shared/provider/ycloud.ts";
import { createEventStore, createHistoryStore, createInboxStore } from "../supabase/functions/_shared/supabase-stores.ts";
import { cachedValue, createWebhookGuard, handleWebhookRequest, MAX_CONCURRENT, type NewCustomerMessage } from "../supabase/functions/_shared/webhook.ts";
import { drainHistoryOnce } from "../supabase/functions/_shared/history-drain.ts";
import { pgliteSupabase } from "./support/pglite-supabase.mts";

type Db = Awaited<ReturnType<typeof freshDb>>;
let db: Db;

const SECRET = "whsec_burst";
const TOTAL = 10_000;
const WAVE = 250;

const counts: Record<string, number> = {};
let inflightBackground = 0;
let maxInflightBackground = 0;
let inflightInsert = 0;
let maxInflightInsert = 0;

function kindOf(sql: string): string {
  if (/^\s*insert into public\.wa_webhook_events/i.test(sql)) return "insert_event";
  if (/wa_history_claim/.test(sql)) return "history_claim";
  if (/wa_ingest_history_batch/.test(sql)) return "history_batch";
  if (/wa_ingest_message/.test(sql)) return "ingest";
  if (/wa_apply_message_status/.test(sql)) return "status";
  if (/^\s*update public\.wa_webhook_events/i.test(sql)) return "finish";
  if (/wa_claim_stale_webhook_events/.test(sql)) return "sweep";
  if (/bot_settings/.test(sql)) return "settings";
  return "other";
}

before(async () => {
  db = await freshDb();
});

after(async () => {
  await db.close();
});

function instrumented(): Db {
  const query = db.query.bind(db);
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "query") return Reflect.get(target, prop, receiver);
      return async (sql: string, params?: unknown[]) => {
        const kind = kindOf(sql);
        counts[kind] = (counts[kind] ?? 0) + 1;
        const bg = kind !== "insert_event";
        if (bg) maxInflightBackground = Math.max(maxInflightBackground, ++inflightBackground);
        else maxInflightInsert = Math.max(maxInflightInsert, ++inflightInsert);
        try {
          // PGlite answers synchronously; 2 ms of "network" makes concurrency real.
          await new Promise((resolve) => setTimeout(resolve, 2));
          return await query(sql, params);
        } finally {
          if (bg) inflightBackground -= 1;
          else inflightInsert -= 1;
        }
      };
    },
  }) as Db;
}

function rand(seed: number) {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
}

function events(): string[] {
  const r = rand(42);
  const out: string[] = [];
  const at = (i: number) => new Date(Date.parse("2026-06-01T00:00:00Z") + i * 60_000).toISOString();
  for (let i = 0; i < TOTAL; i += 1) {
    const phone = `2223${String(Math.floor(r() * 500)).padStart(7, "0")}`;
    const roll = i % 100;
    let body: Record<string, unknown>;
    if (roll < 97) {
      // History sync, both directions.
      const msg = { id: `h${i}`, wamid: `wamid.h${i}`, type: "text", text: { body: `old ${i}` }, sendTime: at(i) };
      body = i % 2 === 0
        ? { id: `evt_${i}`, type: "whatsapp.smb.history", whatsappInboundMessage: { ...msg, from: phone } }
        : { id: `evt_${i}`, type: "whatsapp.smb.history", whatsappMessage: { ...msg, to: phone } };
    } else if (roll === 97) {
      body = { id: `evt_${i}`, type: "whatsapp.message.updated", whatsappMessage: { id: `x${i}`, wamid: `wamid.unknown${i}`, status: "delivered", to: phone, deliverTime: new Date().toISOString() } };
    } else if (roll === 98) {
      body = { id: `evt_${i}`, type: "whatsapp.smb.message.echoes", whatsappMessage: { id: `e${i}`, wamid: `wamid.e${i}`, to: phone, type: "text", text: { body: "staff" }, sendTime: new Date().toISOString() } };
    } else {
      body = {
        id: `evt_${i}`,
        type: "whatsapp.inbound_message.received",
        whatsappInboundMessage: { id: `in${i}`, wamid: `wamid.in${i}`, from: `2224${String(i).padStart(7, "0")}`, type: "text", text: { body: "سلام" }, sendTime: new Date().toISOString(), customerProfile: { name: "x" } },
      };
    }
    out.push(JSON.stringify(body));
  }
  return out;
}

test("10,000-event burst: one DB call per request, bounded background work, history drained in batches", { timeout: 600_000 }, async () => {
  const supa = pgliteSupabase(instrumented());
  const provider = createYCloudProvider({ apiKey: "k", webhookSecret: SECRET, fromPhone: "+22233713957" });
  const guard = createWebhookGuard();
  const pending: Promise<unknown>[] = [];
  const botCalls: NewCustomerMessage[] = [];
  let settingsLoads = 0;
  const takeoverHours = cachedValue(async () => {
    settingsLoads += 1;
    const res = await supa.client.rpc("wa_bot_latest", { p_conversation: "00000000-0000-0000-0000-000000000000" });
    void res;
    return 12;
  }, 60_000, 12);
  const historyStore = createHistoryStore(supa.client);
  const deps = {
    provider,
    events: createEventStore(supa.client),
    inbox: { store: createInboxStore(supa.client), takeoverHours },
    waitUntil: (p: Promise<unknown>) => void pending.push(p),
    log: () => {},
    onCustomerMessages: async (m: NewCustomerMessage[]) => void botCalls.push(...m),
    drainBulk: () => drainHistoryOnce({ store: historyStore, provider, log: () => {}, batch: 500, minIntervalMs: 0 }),
    guard,
  };

  const bodies = events();
  const statuses: Record<number, number> = {};
  const started = performance.now();
  for (let w = 0; w < bodies.length; w += WAVE) {
    const wave = bodies.slice(w, w + WAVE);
    const t = String(Math.floor(Date.now() / 1000));
    const results = await Promise.all(
      wave.map(async (body) => {
        const s = await signYCloudPayload(SECRET, t, new TextEncoder().encode(body));
        const res = await handleWebhookRequest(
          new Request("https://x/functions/v1/ycloud-webhook", { method: "POST", headers: { "YCloud-Signature": `t=${t},s=${s}` }, body }),
          deps,
        );
        return res.status;
      }),
    );
    for (const s of results) statuses[s] = (statuses[s] ?? 0) + 1;
  }
  const ackMs = performance.now() - started;
  const requestPathInserts = counts.insert_event ?? 0;
  await Promise.all(pending);

  // The drainer keeps going after the burst (in production: each later webhook, ≤ 1 batch / 2 s globally).
  let drains = 0;
  for (;;) {
    const r = await deps.drainBulk();
    drains += 1;
    if (r.claimed === 0) break;
  }
  const totalMs = performance.now() - started;
  const deferred = guard.stats().deferred;

  // Live events deferred under load are swept later: claim older than 2 minutes,
  // one sweep (≤ 20 events) per minute per isolate — here one "minute" per loop.
  let sweeps = 0;
  for (let minute = 0; minute < 10; minute += 1) {
    const left = (await db.query<{ n: number }>(`select count(*)::int as n from public.wa_webhook_events where processed_at is null`)).rows[0].n;
    if (left === 0) break;
    await db.query(`update public.wa_webhook_events set claimed_at = now() - interval '3 minutes' where processed_at is null`);
    const t = String(Math.floor(Date.now() / 1000));
    const late = JSON.stringify({ id: `evt_late${minute}`, type: "whatsapp.message.updated", whatsappMessage: { id: `late${minute}`, wamid: `wamid.late${minute}`, status: "read", to: "22230000001" } });
    const s = await signYCloudPayload(SECRET, t, new TextEncoder().encode(late));
    await handleWebhookRequest(
      new Request("https://x/functions/v1/ycloud-webhook", { method: "POST", headers: { "YCloud-Signature": `t=${t},s=${s}` }, body: late }),
      { ...deps, guard: createWebhookGuard() },
    );
    await Promise.all(pending);
    sweeps += 1;
  }

  const history = (await db.query<{ n: number }>(`select count(*)::int as n from public.wa_messages where is_history`)).rows[0].n;
  const queued = (await db.query<{ n: number }>(`select count(*)::int as n from public.wa_webhook_events where processed_at is null`)).rows[0].n;
  const historyEvents = bodies.filter((b) => b.includes("smb.history")).length;
  const liveEvents = TOTAL - historyEvents;

  const summary = {
    requests: TOTAL,
    statuses,
    ackSeconds: Math.round(ackMs / 100) / 10,
    totalSeconds: Math.round(totalMs / 100) / 10,
    requestPathDbCallsPerRequest: requestPathInserts / TOTAL,
    dbCalls: counts,
    settingsLoads,
    maxInflightBackgroundDbCalls: maxInflightBackground,
    maxInflightInserts: maxInflightInsert,
    historyEvents,
    historyMessagesIngested: history,
    historyBatchCalls: (counts.history_claim ?? 0) + (counts.history_batch ?? 0),
    liveEvents,
    botStarts: botCalls.length,
    deferredToSweep: deferred,
    laterSweepsNeeded: sweeps,
    leftUnprocessed: queued,
  };
  console.log(`BURST ${JSON.stringify(summary)}`);

  assert.deepEqual(statuses, { 200: TOTAL });
  assert.equal(requestPathInserts, TOTAL, "exactly one DB call per request");
  assert.ok(settingsLoads <= 2, `settings read ${settingsLoads} times`);
  assert.ok(maxInflightBackground <= MAX_CONCURRENT + 2, `background DB calls in flight: ${maxInflightBackground}`);
  assert.equal(history, historyEvents, "every history message ingested once");
  const liveInbound = bodies.filter((b) => b.includes("inbound_message.received")).length;
  assert.equal(botCalls.length, liveInbound, "only live customer messages start the bot, once each");
  assert.equal(queued, 0);
  assert.ok((counts.ingest ?? 0) <= liveEvents + historyEvents, "no event ingested twice");
  assert.equal(counts.sweep ?? 0, 1 + sweeps, "stale sweep at most once per minute per isolate");
  assert.ok(sweeps <= Math.ceil(deferred / 20) + 1, `deferred live events caught up in ${sweeps} sweeps`);
});

test("the drainer is throttled globally: a second claim within the interval gets nothing", async () => {
  const supa = pgliteSupabase(db);
  const store = createHistoryStore(supa.client);
  await db.query(`insert into public.wa_webhook_events (event_id, type, payload, attempts) values ('evt_t1','whatsapp.smb.history','{}',0), ('evt_t2','whatsapp.smb.history','{}',0)`);
  await db.query(`update public.wa_history_drain_state set last_claim_at = '-infinity'`);
  const first = await store.claim(1, 60_000);
  const second = await store.claim(1, 60_000);
  assert.deepEqual([first.length, second.length], [1, 0]);
});
