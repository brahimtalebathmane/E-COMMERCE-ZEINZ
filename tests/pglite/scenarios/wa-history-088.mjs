// 088: history queue — global drain throttle, batch ingest, stale sweep leaves history alone, reversible.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createReporter, freshDb, readMigration, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/088_wa_history_queue.down.sql");

const hist = (id, phone) => JSON.stringify({ id, type: "whatsapp.smb.history", whatsappInboundMessage: { id, wamid: `wamid.${id}`, from: phone, type: "text" } });

export default async function run() {
  const r = createReporter("088 — WhatsApp history queue");
  const db = await freshDb({ before: "089" });

  await r.ok("stale sweep takes live events only; history stays queued", async () => {
    await db.query(`insert into public.wa_webhook_events (event_id, type, payload, attempts, claimed_at) values
      ('h1','whatsapp.smb.history',$1::jsonb,0,null), ('h2','whatsapp.smb.history',$2::jsonb,0,null),
      ('l1','whatsapp.message.updated','{}',1, now() - interval '5 minutes')`, [hist("h1", "22236000001"), hist("h2", "22236000002")]);
    const swept = (await db.query(`select event_id from public.wa_claim_stale_webhook_events(20)`)).rows.map((x) => x.event_id);
    return r.equal(swept, ["l1"], "swept");
  });

  await r.ok("claim: oldest first, then nothing until the interval passes (global)", async () => {
    const first = (await db.query(`select event_id from public.wa_history_claim(1, 60000)`)).rows.map((x) => x.event_id);
    const second = (await db.query(`select event_id from public.wa_history_claim(1, 60000)`)).rows.length;
    await db.query(`update public.wa_history_drain_state set last_claim_at = now() - interval '2 minutes'`);
    const third = (await db.query(`select event_id from public.wa_history_claim(5, 60000)`)).rows.map((x) => x.event_id);
    return r.equal([first, second, third], [["h1"], 0, ["h2"]], "claims");
  });

  await r.ok("batch ingest: messages stored as history, events processed, a bad message does not fail the batch", async () => {
    const items = [
      { event_id: "h1", messages: [{ kind: "history", direction: "in", wa_id: "22236000001", wamid: "wamid.h1", type: "text", text: "old", sent_at: "2026-06-01T00:00:00Z" }] },
      { event_id: "h2", messages: [{ kind: "inbound", wa_id: "22236000002", wamid: "wamid.h2", type: "text" }] },
    ];
    const res = await scalar(db, `select public.wa_ingest_history_batch($1::jsonb)`, [JSON.stringify(items)]);
    const ev = (await db.query(`select event_id, processed_at is not null as done, error from public.wa_webhook_events where event_id in ('h1','h2') order by event_id`)).rows;
    const msg = await scalar(db, `select count(*)::int from public.wa_messages where wamid = 'wamid.h1' and is_history`);
    return r.equal([res, ev.map((e) => [e.event_id, e.done, e.error ? "error" : null]), msg],
      [{ failed: 1, ingested: 1 }, [["h1", true, null], ["h2", true, "error"]], 1], "batch");
  });

  await r.fails("anon cannot drain", async () => {
    await db.exec(`set role anon`);
    try {
      await db.query(`select * from public.wa_history_claim(1, 0)`);
    } finally {
      await db.exec(`reset role`);
    }
  }, "permission denied");

  await r.ok("088 down restores the old sweep; up again works", async () => {
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    const gone = await scalar(db, `select to_regprocedure('public.wa_history_claim(integer,integer)') is null and to_regclass('public.wa_history_drain_state') is null`);
    await db.exec(readMigration("088_wa_history_queue.sql"));
    const back = await scalar(db, `select to_regprocedure('public.wa_history_claim(integer,integer)') is not null`);
    return r.equal([gone, back], [true, true], "down/up");
  });

  await db.close();
  return r.results;
}
