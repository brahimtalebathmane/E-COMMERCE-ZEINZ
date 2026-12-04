// 109: agents' languages and the order's customer_language — the backfill
// touches only null rows of confirmed, not-delivered orders; reversible and
// idempotent.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createReporter, freshDb, insertProduct, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const UP = path.resolve(here, "../../../supabase/migrations/109_agent_languages.sql");
const DOWN = path.resolve(here, "../../../supabase/rollbacks/109_agent_languages.down.sql");

export default async function run() {
  const r = createReporter("109 — agent languages / customer_language");
  const db = await freshDb();
  const productId = await insertProduct(db, { slug: "lang-109", iso: "MR" });
  const country = await scalar(db, `select country_id from public.products where id = $1`, [productId]);
  const conv = await scalar(db, `insert into public.wa_conversations (wa_id, language) values ('22237009901', 'fr') returning id`);
  await db.query(`insert into public.treasury_parties (country_id, name, type) values ($1, 'Agent 109', 'delivery_agent')`, [country]);
  const order = (status, state) =>
    scalar(
      db,
      `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, unit_price, quantity, status, wa_conversation_id, delivery_state)
       values ($1, $2, 'MRU', 'X', '37009901', 100, 100, 1, $3, $4, $5) returning id`,
      [productId, country, status, conv, state],
    );

  await r.ok("rollback removes both columns and the trigger", async () => {
    await db.exec(fs.readFileSync(DOWN, "utf8"));
    const cols = await scalar(db, `select count(*)::int from information_schema.columns
      where table_schema = 'public' and column_name in ('customer_language', 'delivery_languages')`);
    const trg = await scalar(db, `select count(*)::int from pg_trigger where tgname = 'trg_orders_customer_language'`);
    return r.equal([cols, trg], [0, 0], "down");
  });

  const open = await order("confirmed", "offered");
  const delivered = await order("confirmed", "delivered");
  const pending = await order("pending", null);

  await r.ok("re-applied: backfill only confirmed, not delivered orders, from their conversation", async () => {
    await db.exec(fs.readFileSync(UP, "utf8"));
    const rows = (await db.query(`select id, customer_language as l from public.orders where id = any($1)`, [[open, delivered, pending]])).rows;
    const by = Object.fromEntries(rows.map((x) => [x.id, x.l]));
    return r.equal([by[open], by[delivered], by[pending]], ["fr", null, null], "backfill");
  });

  await r.ok("existing agents default to Arabic", async () => {
    return r.equal(await scalar(db, `select delivery_languages from public.treasury_parties where name = 'Agent 109'`), ["ar"], "default");
  });

  await r.ok("idempotent: applying 109 again changes nothing", async () => {
    await db.exec(fs.readFileSync(UP, "utf8"));
    return r.equal(await scalar(db, `select count(*)::int from public.orders where customer_language is not null`), 1, "rows");
  });

  await r.fails("anon cannot change an order's language", async () => {
    await db.exec(`set role anon`);
    try {
      await db.query(`select public.order_set_customer_language($1, 'ar', null)`, [open]);
    } finally {
      await db.exec(`reset role`);
    }
  }, "permission denied");

  return r.results;
}
