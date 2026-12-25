// 090 + 091: short photo captions; upsell offers (one per order, accept adds to the same order), run context, timings, reversible.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createReporter, freshDb, insertProduct, readMigration, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/091_wa_bot_upsell_speed.down.sql");

export default async function run() {
  const r = createReporter("090/091 — bot captions, upsell offers, run context");
  const db = await freshDb();
  const main = await insertProduct(db, { slug: "main-091", iso: "MR", price: 1500 });
  const extra = await insertProduct(db, { slug: "extra-091", iso: "MR", price: 500 });
  await db.query(`update public.products set bot_enabled = true where id in ($1, $2)`, [main, extra]);
  const ingest = async (e) => (await scalar(db, `select public.wa_ingest_message($1::jsonb)`, [JSON.stringify(e)])).conversation_id;
  const conv = await ingest({ kind: "inbound", wa_id: "22236000091", wamid: "wamid.091-in", type: "text", text: "نعم", sent_at: new Date(Date.now() - 60_000).toISOString() });
  await ingest({ kind: "outbound", sender: "bot", wa_id: "22236000091", wamid: "wamid.091-out", provider_message_id: "p-091", type: "image", text: "مرحبا بك في متجر زينة\n*مكنسة السيارة اللاسلكية*\n💰 *1150 أوقية*", status: "accepted", sent_at: new Date(Date.now() - 120_000).toISOString() });
  const country = await scalar(db, `select country_id from public.products where id = $1`, [main]);
  const order = await scalar(db,
    `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, quantity, status, source, manual_sale_channel, wa_conversation_id, delivery_area, delivery_address)
     values ($1, $2, 'MRU', 'x', '+22236000091', 1500, 1, 'pending', 'manual', 'whatsapp', $3, 'عرفات', 'عرفات') returning id`, [main, country, conv]);
  const offer = await scalar(db,
    `insert into public.wa_upsell_offers (name, message, offer_product_id, special_price, trigger_product_ids) values ('o', 'أضف', $1, 400, array[$2]::uuid[]) returning id`, [extra, main]);

  await r.ok("090: a photo caption is at most 30 characters", async () => {
    const ctx = await scalar(db, `select public.wa_bot_context($1, 20)`, [conv]);
    return r.equal(ctx.photos_sent.map((t) => [...t].length <= 30), [true], "captions");
  });

  await r.ok("latest: newest customer wamid and marketing_opt_out", async () => {
    const l = await scalar(db, `select public.wa_bot_latest($1)`, [conv]);
    return r.equal([l.last_customer_wamid, l.conversation.marketing_opt_out], ["wamid.091-in", false], "latest");
  });

  await r.ok("run context: static parts only when asked, active offers listed", async () => {
    const light = await scalar(db, `select public.wa_bot_run_context($1, 20, false)`, [conv]);
    const full = await scalar(db, `select public.wa_bot_run_context($1, 20, true)`, [conv]);
    return r.equal([light.rules === undefined, light.products === undefined, full.products.length, full.offers.map((o) => o.id), light.upsell],
      [true, true, 2, [offer], null], "context");
  });

  await r.ok("record_sent: once per order, special price; pending offer in the context", async () => {
    // 097: the offer is recorded only for a confirmed order (the team confirmed it).
    await db.query(`update public.orders set status = 'confirmed' where id = $1`, [order]);
    const a = await scalar(db, `select public.wa_upsell_record_sent($1, $2, $3)`, [offer, order, conv]);
    const b = await scalar(db, `select public.wa_upsell_record_sent($1, $2, $3)`, [offer, order, conv]);
    const ctx = await scalar(db, `select public.wa_bot_run_context($1, 20, false)`, [conv]);
    return r.equal([Number(a.unit_price), b, ctx.upsell.id === a.id, ctx.upsell.product_id], [400, null, true, extra], "sent");
  });

  await r.ok("accept: same order, total + price, note, event accepted; a second answer is refused", async () => {
    const ev = await scalar(db, `select id from public.wa_upsell_events where order_id = $1`, [order]);
    const res = await scalar(db, `select public.wa_upsell_respond($1, true)`, [ev]);
    const again = await scalar(db, `select public.wa_upsell_respond($1, false)`, [ev]);
    const o = (await db.query(`select total_price, upsell_items, note from public.orders where id = $1`, [order])).rows[0];
    const e = (await db.query(`select status, added_revenue from public.wa_upsell_events where id = $1`, [ev])).rows[0];
    return r.equal([res.ok, Number(res.total), Number(o.total_price), o.upsell_items.length, o.note.includes("عرض تكميلي"), e.status, Number(e.added_revenue), again.ok],
      [true, 1900, 1900, 1, true, "accepted", 400, false], "accept");
  });

  await r.ok("an offer for a product already in the order is not recorded", async () => {
    const o2 = await scalar(db,
      `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, quantity, status, source, manual_sale_channel, wa_conversation_id)
       values ($1, $2, 'MRU', 'x', '+22236000091', 500, 1, 'pending', 'manual', 'whatsapp', $3) returning id`, [extra, country, conv]);
    return r.equal(await scalar(db, `select public.wa_upsell_record_sent($1, $2, $3)`, [offer, o2, conv]), null, "skip");
  });

  await r.ok("record_run stores timings; debounce is 2 s", async () => {
    await db.query(`select public.wa_bot_record_run($1::jsonb, null)`, [JSON.stringify({ model: "claude-haiku-5-5", outcome: "replied", timings: { model_ms: 900 } })]);
    const t = await scalar(db, `select timings from public.bot_runs order by created_at desc limit 1`);
    return r.equal([t, await scalar(db, `select debounce_seconds from public.bot_settings`)], [{ model_ms: 900 }, 2], "timings");
  });

  await r.ok("down removes 091, up works again", async () => {
    // 136's order_items_v reads orders.upsell_items: on a database past 136 that view goes first.
    await db.exec(`drop view if exists public.order_items_v`);
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    const gone = await scalar(db, `select to_regclass('public.wa_upsell_offers') is null and to_regprocedure('public.wa_bot_run_context(uuid,integer,boolean)') is null`);
    await db.exec(readMigration("091_wa_bot_upsell_speed.sql"));
    const back = await scalar(db, `select to_regclass('public.wa_upsell_events') is not null`);
    return r.equal([gone, back], [true, true], "down/up");
  });

  await db.close();
  return r.results;
}
