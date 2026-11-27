// 085: WhatsApp inbox (conversations, messages, webhook events) and the
// ingest function that also feeds whatsapp_contacts / whatsapp_ad_clicks.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createReporter, freshDb, readMigration, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/085_wa_inbox.down.sql");

async function ingest(db, event) {
  const res = await db.query(`select public.wa_ingest_message($1::jsonb) as r`, [JSON.stringify(event)]);
  return res.rows[0].r;
}

async function asRole(db, role, sql) {
  await db.exec(`set role ${role}`);
  try {
    return await db.query(sql);
  } finally {
    await db.exec(`reset role`);
  }
}

const PHONE = "22233000001";

export default async function run() {
  const r = createReporter("085 — WhatsApp inbox");
  const db = await freshDb({ before: "086" });

  await r.ok("tables, bucket and realtime exist; RLS on", async () => {
    const tables = await scalar(db, `select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname in ('wa_conversations','wa_messages','wa_webhook_events') and c.relrowsecurity`);
    const bucket = await scalar(db, `select public from storage.buckets where id = 'wa-media'`);
    const rt = await scalar(db, `select count(*)::int from pg_publication_tables where pubname = 'supabase_realtime'
      and tablename in ('wa_conversations','wa_messages')`);
    return r.equal([tables, bucket, rt], [3, false, 2], "tables/bucket/realtime");
  });

  await r.ok("inbound ad message creates the conversation and the message", async () => {
    const out = await ingest(db, {
      kind: "inbound", wa_id: PHONE, wa_user_id: "MR.111", customer_name: "Aicha",
      wamid: "wamid.A1", provider_message_id: "y1", type: "text", text: "السلام عليكم",
      sent_at: "2026-11-26T19:00:00Z",
      referral: { ctwa_clid: "clid-1", source_id: "ad-9", source_url: "https://fb.me/x", source_type: "ad" },
    });
    r.equal(out.inserted, true, "inserted");
    const c = (await db.query(`select wa_id, wa_user_id, customer_name, mode, ctwa_clid, ad_source->>'source_id' as ad,
      last_customer_message_at = '2026-11-26T19:00:00Z' as lcm, last_message_preview, last_message_sender from public.wa_conversations`)).rows[0];
    return r.equal(c, { wa_id: PHONE, wa_user_id: "MR.111", customer_name: "Aicha", mode: "bot", ctwa_clid: "clid-1",
      ad: "ad-9", lcm: true, last_message_preview: "السلام عليكم", last_message_sender: "customer" }, "conversation");
  });

  await r.ok("inbound feeds whatsapp_contacts and whatsapp_ad_clicks", async () => {
    const contact = (await db.query(`select inbound_count, last_ctwa_clid, last_ad_source_id, display_name from public.whatsapp_contacts where phone = $1`, [PHONE])).rows[0];
    const click = (await db.query(`select ad_source_id, source_type from public.whatsapp_ad_clicks where ctwa_clid = 'clid-1'`)).rows[0];
    return r.equal([contact, click], [
      { inbound_count: 1, last_ctwa_clid: "clid-1", last_ad_source_id: "ad-9", display_name: "Aicha" },
      { ad_source_id: "ad-9", source_type: "ad" },
    ], "contact + click");
  });

  await r.ok("redelivery of the same message changes nothing", async () => {
    const out = await ingest(db, {
      kind: "inbound", wa_id: PHONE, customer_name: "Aicha", wamid: "wamid.A1", provider_message_id: "y1",
      type: "text", text: "السلام عليكم", sent_at: "2026-11-26T19:00:00Z", referral: { ctwa_clid: "clid-1" },
    });
    const n = await scalar(db, `select count(*)::int from public.wa_messages`);
    const count = await scalar(db, `select inbound_count from public.whatsapp_contacts where phone = $1`, [PHONE]);
    const original = await scalar(db, `select id from public.wa_messages where wamid = 'wamid.A1'`);
    return r.equal([out.inserted, out.message_id === original, n, count], [false, true, 1, 1], "dup");
  });

  await r.ok("a follow-up without referral keeps the click id", async () => {
    await ingest(db, { kind: "inbound", wa_id: PHONE, wamid: "wamid.A2", type: "text", text: "بكم؟", sent_at: "2026-11-26T19:01:00Z" });
    const c = (await db.query(`select ctwa_clid, last_message_preview from public.wa_conversations where wa_id = $1`, [PHONE])).rows[0];
    const contact = await scalar(db, `select last_ctwa_clid from public.whatsapp_contacts where phone = $1`, [PHONE]);
    return r.equal([c.ctwa_clid, c.last_message_preview, contact], ["clid-1", "بكم؟", "clid-1"], "kept");
  });

  await r.ok("a staff echo is stored as staff and takes the chat over for 12 h", async () => {
    await ingest(db, { kind: "echo", wa_id: PHONE, wamid: "wamid.S1", type: "text", text: "مرحبا", sent_at: "2026-11-26T19:02:00Z" });
    const c = (await db.query(`select mode, human_until = '2026-11-27T07:02:00Z' as until12, last_customer_message_at = '2026-11-26T19:01:00Z' as lcm,
      last_message_sender from public.wa_conversations where wa_id = $1`, [PHONE])).rows[0];
    const m = (await db.query(`select direction, sender from public.wa_messages where wamid = 'wamid.S1'`)).rows[0];
    const count = await scalar(db, `select inbound_count from public.whatsapp_contacts where phone = $1`, [PHONE]);
    return r.equal([c, m, count], [{ mode: "human", until12: true, lcm: true, last_message_sender: "staff" },
      { direction: "out", sender: "staff" }, 2], "echo");
  });

  await r.ok("an echo on a chat stopped with no end keeps it stopped with no end", async () => {
    await db.query(`update public.wa_conversations set mode = 'human', human_until = null where wa_id = $1`, [PHONE]);
    await ingest(db, { kind: "echo", wa_id: PHONE, wamid: "wamid.S2", type: "text", text: "تمام", sent_at: "2026-11-26T19:03:00Z", takeover_hours: 12 });
    const until = await scalar(db, `select human_until from public.wa_conversations where wa_id = $1`, [PHONE]);
    return r.equal(until, null, "human_until");
  });

  await r.ok("history is context only: no window, no contacts feed, no takeover", async () => {
    const before = await scalar(db, `select inbound_count from public.whatsapp_contacts where phone = $1`, [PHONE]);
    await ingest(db, { kind: "history", direction: "in", wa_id: "22244000002", wamid: "wamid.H1", type: "image",
      has_media: true, sent_at: "2026-09-01T10:00:00Z" });
    await ingest(db, { kind: "history", direction: "out", wa_id: "22244000002", wamid: "wamid.H2", type: "text",
      text: "old reply", sent_at: "2026-09-01T10:05:00Z" });
    const c = (await db.query(`select mode, human_until, last_customer_message_at, last_message_preview from public.wa_conversations where wa_id = '22244000002'`)).rows[0];
    const ms = (await db.query(`select sender, is_history, media_status from public.wa_messages where wamid in ('wamid.H1','wamid.H2') order by sent_at`)).rows;
    const contacts = await scalar(db, `select count(*)::int from public.whatsapp_contacts where phone = '22244000002'`);
    const after = await scalar(db, `select inbound_count from public.whatsapp_contacts where phone = $1`, [PHONE]);
    return r.equal([c, ms, contacts, after === before], [
      { mode: "bot", human_until: null, last_customer_message_at: null, last_message_preview: "old reply" },
      [{ sender: "customer", is_history: true, media_status: "skipped" }, { sender: "staff", is_history: true, media_status: null }],
      0, true,
    ], "history");
  });

  await r.ok("a live message after history opens the window and is not marked history", async () => {
    await ingest(db, { kind: "inbound", wa_id: "22244000002", wamid: "wamid.L1", type: "image", has_media: true, media_mime: "image/jpeg",
      sent_at: "2026-11-26T19:05:00Z" });
    const c = await scalar(db, `select last_customer_message_at = '2026-11-26T19:05:00Z' from public.wa_conversations where wa_id = '22244000002'`);
    const m = (await db.query(`select is_history, media_status, media_mime, text from public.wa_messages where wamid = 'wamid.L1'`)).rows[0];
    return r.equal([c, m], [true, { is_history: false, media_status: "pending", media_mime: "image/jpeg", text: null }], "live");
  });

  await r.ok("user-id-only customer, then the same customer with a phone: one conversation", async () => {
    await ingest(db, { kind: "inbound", wa_user_id: "MR.999", customer_name: "Sidi", wamid: "wamid.U1", type: "text", text: "salut",
      sent_at: "2026-11-26T19:06:00Z" });
    const noPhone = await scalar(db, `select wa_id from public.wa_conversations where wa_user_id = 'MR.999'`);
    await ingest(db, { kind: "inbound", wa_id: "22233000003", wa_user_id: "MR.999", wamid: "wamid.U2", type: "text", text: "prix ?",
      sent_at: "2026-11-26T19:07:00Z" });
    const rows = (await db.query(`select wa_id, wa_user_id, customer_name from public.wa_conversations where wa_user_id = 'MR.999' or wa_id = '22233000003'`)).rows;
    const contactOnlyForPhone = await scalar(db, `select inbound_count from public.whatsapp_contacts where phone = '22233000003'`);
    return r.equal([noPhone, rows, contactOnlyForPhone], [null, [{ wa_id: "22233000003", wa_user_id: "MR.999", customer_name: "Sidi" }], 1], "merge");
  });

  await r.ok("a newer ad click replaces the old one; an older one arriving late does not", async () => {
    await ingest(db, { kind: "inbound", wa_id: PHONE, wamid: "wamid.A3", type: "text", text: "again",
      sent_at: "2026-11-28T10:00:00Z", referral: { ctwa_clid: "clid-2", source_id: "ad-10" } });
    await ingest(db, { kind: "inbound", wa_id: PHONE, wamid: "wamid.A0", type: "text", text: "late",
      sent_at: "2026-11-25T10:00:00Z", referral: { ctwa_clid: "clid-0", source_id: "ad-8" } });
    const c = (await db.query(`select ctwa_clid, ad_source->>'source_id' as ad, last_message_preview from public.wa_conversations where wa_id = $1`, [PHONE])).rows[0];
    const clicks = await scalar(db, `select count(*)::int from public.whatsapp_ad_clicks where phone = $1`, [PHONE]);
    return r.equal([c, clicks], [{ ctwa_clid: "clid-2", ad: "ad-10", last_message_preview: "again" }, 3], "clicks");
  });

  await r.fails("a bad phone is refused", () =>
    ingest(db, { kind: "inbound", wa_id: "+222 33", wamid: "wamid.X", type: "text", sent_at: "2026-11-26T19:00:00Z" }), "bad wa_id");
  await r.fails("no identity is refused", () =>
    ingest(db, { kind: "inbound", wamid: "wamid.X", type: "text", sent_at: "2026-11-26T19:00:00Z" }), "no customer identity");

  await r.ok("delivery status never moves backwards", async () => {
    const conv = await scalar(db, `select id from public.wa_conversations where wa_id = $1`, [PHONE]);
    await db.query(`insert into public.wa_messages (conversation_id, direction, sender, type, wamid, provider_message_id, sent_at)
      values ($1, 'out', 'bot', 'text', 'wamid.B1', 'yb1', now()), ($1, 'out', 'bot', 'text', 'wamid.B2', 'yb2', now())`, [conv]);
    const st = async (wamid, pid, s, err = null) =>
      scalar(db, `select public.wa_apply_message_status($1, $2, $3, now(), $4)`, [wamid, pid, s, err]);
    const changed = [await st("wamid.B1", null, "sent"), await st(null, "yb1", "read"), await st("wamid.B1", null, "sent"),
      await st("wamid.B1", null, "delivered"), await st("wamid.B2", null, "failed", "131047 window closed"),
      await st("wamid.B2", null, "delivered")];
    const rows = (await db.query(`select status, error from public.wa_messages where wamid in ('wamid.B1','wamid.B2') order by wamid`)).rows;
    return r.equal([changed, rows], [[1, 1, 0, 0, 1, 1],
      [{ status: "read", error: null }, { status: "delivered", error: "131047 window closed" }]], "status");
  });

  await r.ok("stale webhook claims are taken over, fresh ones are not", async () => {
    await db.query(`insert into public.wa_webhook_events (event_id, type, payload, claimed_at, attempts) values
      ('e-fresh', 't', '{}', now(), 1), ('e-stale', 't', '{}', now() - interval '5 minutes', 1),
      ('e-dead', 't', '{}', now() - interval '5 minutes', 5), ('e-done', 't', '{}', now() - interval '5 minutes', 1)`);
    await db.query(`update public.wa_webhook_events set processed_at = now() where event_id = 'e-done'`);
    const claimed = (await db.query(`select event_id, attempts from public.wa_claim_stale_webhook_events(10)`)).rows;
    const again = (await db.query(`select event_id from public.wa_claim_stale_webhook_events(10)`)).rows;
    return r.equal([claimed, again], [[{ event_id: "e-stale", attempts: 2 }], []], "claims");
  });

  await r.fails("anon cannot call the ingest function", () =>
    asRole(db, "anon", `select public.wa_ingest_message('{}'::jsonb)`), "permission denied");
  await r.fails("authenticated cannot call the ingest function", () =>
    asRole(db, "authenticated", `select public.wa_ingest_message('{}'::jsonb)`), "permission denied");
  await r.fails("authenticated cannot write conversations", () =>
    asRole(db, "authenticated", `update public.wa_conversations set mode = 'bot'`), "permission denied");
  await r.fails("authenticated cannot read webhook events", () =>
    asRole(db, "authenticated", `select * from public.wa_webhook_events`), "permission denied");
  await r.ok("authenticated without the permission sees no conversation (RLS)", async () => {
    const res = await asRole(db, "authenticated", `select count(*)::int as n from public.wa_conversations`);
    return r.equal(res.rows[0].n, 0, "visible rows");
  });

  await r.ok("085 down removes everything and keeps contacts; 085 up again works", async () => {
    const contactsBefore = await scalar(db, `select count(*)::int from public.whatsapp_contacts`);
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    const gone = await scalar(db, `select to_regclass('public.wa_conversations') is null and to_regclass('public.wa_messages') is null
      and to_regclass('public.wa_webhook_events') is null and not exists (select 1 from storage.buckets where id = 'wa-media')
      and not exists (select 1 from pg_proc where proname = 'wa_ingest_message')`);
    const contactsAfter = await scalar(db, `select count(*)::int from public.whatsapp_contacts`);
    await db.exec(readMigration("085_wa_inbox.sql"));
    const out = await ingest(db, { kind: "inbound", wa_id: PHONE, wamid: "wamid.R1", type: "text", text: "back", sent_at: "2026-11-29T10:00:00Z" });
    return r.equal([gone, contactsAfter === contactsBefore, out.inserted], [true, true, true], "down/up");
  });

  await db.close();
  return r.results;
}
