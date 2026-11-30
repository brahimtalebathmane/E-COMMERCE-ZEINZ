// 089: bot v6 — night texts, no_reply outcome, conversation product + follow-up state, richer context, follow-up functions, reversible.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createReporter, freshDb, insertProduct, readMigration, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/089_wa_bot_v6.down.sql");

export default async function run() {
  const r = createReporter("089 — WhatsApp bot v6");
  const db = await freshDb();
  const productId = await insertProduct(db, { slug: "watch-089", iso: "MR", price: 1500 });
  const ingest = async (e) => (await scalar(db, `select public.wa_ingest_message($1::jsonb)`, [JSON.stringify(e)])).conversation_id;
  const conv = await ingest({ kind: "inbound", wa_id: "22236000089", customer_name: "x", wamid: "wamid.089-in", type: "text", text: "مرحبا", sent_at: new Date(Date.now() - 3600_000).toISOString() });
  await ingest({ kind: "outbound", sender: "bot", wa_id: "22236000089", wamid: "wamid.089-out", provider_message_id: "p-089", type: "image", text: "مرحباً بك في متجر زينة… طويل", status: "accepted", sent_at: new Date(Date.now() - 3500_000).toISOString(), raw: { purpose: "bot", product_id: productId } });

  await r.ok("settings: night texts seeded, follow-ups off by default", async () => {
    const s = (await db.query(`select handoff_message_night_ar, handoff_message_night_fr, followups_enabled from public.bot_settings`)).rows[0];
    return r.equal(s, { handoff_message_night_ar: "شكراً لك، سيرد عليك فريقنا هنا من الساعة 08:00 صباحاً", handoff_message_night_fr: "Merci, notre équipe vous répond ici dès 08:00", followups_enabled: false }, "settings");
  });

  await r.ok("update_conversation: product_id set for a real product, kept for an unknown one", async () => {
    await db.query(`select public.wa_bot_update_conversation($1, $2::jsonb)`, [conv, JSON.stringify({ product_id: productId })]);
    await db.query(`select public.wa_bot_update_conversation($1, $2::jsonb)`, [conv, JSON.stringify({ product_id: "00000000-0000-0000-0000-000000000000" })]);
    return r.equal(await scalar(db, `select product_id from public.wa_conversations where id = $1`, [conv]), productId, "product");
  });

  await r.ok("context: sent count, photos by product name, recent orders", async () => {
    const country = await scalar(db, `select country_id from public.products where id = $1`, [productId]);
    await db.query(
      `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, quantity, status, source, manual_sale_channel, wa_conversation_id, delivery_area, delivery_address)
       values ($1, $2, 'MRU', 'x', '+22236000089', 1500, 2, 'pending', 'manual', 'whatsapp', $3, 'عرفات', 'عرفات')`,
      [productId, country, conv],
    );
    const ctx = await scalar(db, `select public.wa_bot_context($1, 20)`, [conv]);
    return r.equal(
      [ctx.sent_count, ctx.photos_sent, ctx.orders.map((o) => [o.product_id, o.quantity, o.status]), ctx.conversation.product_id],
      [1, ["watch-089"], [[productId, 2, "pending"]], productId],
      "context",
    );
  });

  await r.ok("bot_runs accepts outcome no_reply", async () => {
    await db.query(`insert into public.bot_runs (id, conversation_id, model, outcome, skip_reason) values (gen_random_uuid(), $1, 'claude-haiku-5-5', 'no_reply', 'thanks')`, [conv]);
    return r.equal(await scalar(db, `select count(*)::int from public.bot_runs where outcome = 'no_reply'`), 1, "runs");
  });

  await r.ok("follow-up candidates skip chats with an order; mark is at most once", async () => {
    const before = (await scalar(db, `select public.wa_followup_candidates(50)`)).candidates.length;
    await db.query(`delete from public.orders where wa_conversation_id = $1`, [conv]);
    const cand = (await scalar(db, `select public.wa_followup_candidates(50)`)).candidates;
    const first = await scalar(db, `select public.wa_followup_mark($1, 'A', 1, null, now())`, [conv]);
    const second = await scalar(db, `select public.wa_followup_mark($1, 'A', 1, null, now())`, [conv]);
    return r.equal([before, cand.map((c) => [c.id, c.product_id, c.area]), first, second], [0, [[conv, productId, null]], true, false], "candidates");
  });

  await r.fails("anon cannot list follow-up candidates", async () => {
    await db.exec(`set role anon`);
    try {
      await db.query(`select public.wa_followup_candidates(1)`);
    } finally {
      await db.exec(`reset role`);
    }
  }, "permission denied");

  await r.ok("089 down: no_reply → skipped, columns and functions gone; 089 up works again", async () => {
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    const state = (await db.query(`select
        (select outcome from public.bot_runs where skip_reason = 'thanks') as outcome,
        to_regprocedure('public.wa_followup_candidates(integer)') is null as fn_gone,
        (select count(*)::int from information_schema.columns where table_name = 'wa_conversations' and column_name in ('product_id','followup_stage','followup_count','last_followup_at')) as cols,
        (select count(*)::int from information_schema.columns where table_name = 'bot_settings' and column_name in ('handoff_message_night_ar','followups_enabled')) as settings_cols`)).rows[0];
    const ctxOld = await scalar(db, `select public.wa_bot_context($1, 20) ? 'orders'`, [conv]);
    await db.exec(readMigration("089_wa_bot_v6.sql"));
    const back = await scalar(db, `select to_regprocedure('public.wa_followup_mark(uuid,text,integer,timestamptz,timestamptz)') is not null`);
    return r.equal([state, ctxOld, back], [{ outcome: "skipped", fn_gone: true, cols: 0, settings_cols: 0 }, false, true], "down/up");
  });

  await db.close();
  return r.results;
}
