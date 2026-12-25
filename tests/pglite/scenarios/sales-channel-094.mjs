// 094: products.sales_channel (landing_page | whatsapp). Backfill by landing
// page completeness, up -> down -> up identical, rules enforced, no landing
// content ever touched, and a WhatsApp product sells end to end like any
// other: manual WhatsApp sale -> confirmed -> shipped (stock out) -> settled
// with the delivery agent (treasury).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createReporter, ensureCountry, ensureOwner, freshDb, insertProduct, OWNER_ID, readMigration, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const DOWN = fs.readFileSync(path.resolve(here, "../../../supabase/rollbacks/094_product_sales_channel.down.sql"), "utf8");
const UP = readMigration("094_product_sales_channel.sql");
const MR = `(select id from public.countries where iso_code = 'MR')`;

/** Fills a product's landing page with exactly the minimum the old form required. */
async function fillLanding(db, id) {
  await db.query(
    `update public.products set
       hero_subtitle_ar = 's', cta_text_ar = 'c', features_title_ar = 'f', testimonials_title_ar = 't',
       media_caption_ar = 'm', faq_title_ar = 'q', contact_title_ar = 'ct', description_ar = 'd',
       media_url = 'https://example.com/a.jpg',
       features_ar = array['1','2','3','4'],
       testimonials_ar = '[{"name":"a","quote":"1"},{"name":"b","quote":"2"},{"name":"c","quote":"3"},{"name":"d","quote":"4"}]',
       faqs_ar = '[{"q":"1","a":"1"},{"q":"2","a":"2"},{"q":"3","a":"3"},{"q":"4","a":"4"}]',
       stats_ar = array['1','2','3'], contact_lines_ar = array['1','2','3']
     where id = $1`,
    [id],
  );
}

const LANDING_CONTENT = `select hero_subtitle_ar, cta_text_ar, description_ar, features_ar, testimonials_ar,
  faqs_ar, stats_ar, contact_lines_ar, media_url from public.products where id = $1`;

async function snapshot(db) {
  const q = async (sql) => (await db.query(sql)).rows;
  return JSON.stringify({
    data: await q(`select slug, test_status::text as s, features_ar, faqs_ar from public.products order by slug`),
    columns: await q(`select column_name, udt_name, column_default, is_nullable from information_schema.columns
                      where table_schema = 'public' and table_name = 'products' order by column_name`),
    constraints: await q(`select conname, pg_get_constraintdef(oid) as d from pg_constraint
                          where conrelid = 'public.products'::regclass order by conname`),
    view: await q(`select pg_get_viewdef('public.products_public'::regclass, true) as d,
                          obj_description('public.products_public'::regclass, 'pg_class') as c`),
    grants: await q(`select r, p, has_table_privilege(r, 'public.products_public', p) as g
                     from unnest(array['anon','authenticated']) r, unnest(array['SELECT','INSERT','UPDATE','DELETE']) p
                     order by 1, 2`),
  });
}

export default async function run() {
  const r = createReporter("094 — sales channel (landing page / WhatsApp)");
  const db = await freshDb({ before: "094" });
  await ensureOwner(db);
  await ensureCountry(db, "SA", "SAR");
  const complete = await insertProduct(db, { slug: "c-complete", iso: "MR", price: 1500, costPrice: 600 });
  await fillLanding(db, complete);
  const almost = await insertProduct(db, { slug: "c-almost", iso: "MR", price: 1000 });
  await fillLanding(db, almost);
  await db.query(`update public.products set stats_ar = array['1','2',' '] where id = $1`, [almost]);
  const owned = await insertProduct(db, { slug: "c-owned", iso: "MR", price: 1200, costPrice: 500 });
  const affiliate = await insertProduct(db, { slug: "c-affiliate", iso: "SA", fulfillment: "affiliate" });
  const before = await snapshot(db);
  const contentBefore = (await db.query(LANDING_CONTENT, [complete])).rows[0];

  await db.exec(UP);
  const afterUp = await snapshot(db);
  const channel = (id) => scalar(db, `select sales_channel from public.products where id = $1`, [id]);

  await r.ok("backfill: complete page -> landing_page, incomplete owned -> whatsapp, affiliate -> landing_page", async () =>
    r.equal(
      [await channel(complete), await channel(almost), await channel(owned), await channel(affiliate)],
      ["landing_page", "whatsapp", "whatsapp", "landing_page"],
      "channels",
    ));
  await r.ok("backfill deletes no landing content", async () =>
    r.equal(JSON.stringify((await db.query(LANDING_CONTENT, [complete])).rows[0]), JSON.stringify(contentBefore), "content"));
  await r.ok("new products default to landing_page in the database", async () => {
    const id = await insertProduct(db, { slug: "c-new", iso: "MR" });
    const v = await channel(id);
    await db.query(`delete from public.products where id = $1`, [id]);
    return r.equal(v, "landing_page", "default");
  });
  await r.fails("an affiliate product cannot be whatsapp", () =>
    db.query(`update public.products set sales_channel = 'whatsapp' where id = $1`, [affiliate]),
    "products_sales_channel_whatsapp_owned_check");
  await r.fails("an unknown channel is refused", () =>
    db.query(`update public.products set sales_channel = 'whatsapp_only' where id = $1`, [owned]), "products_sales_channel_check");
  await r.ok("products_public exposes sales_channel and stays select-only", async () => {
    const v = await scalar(db, `select sales_channel from public.products_public where id = $1`, [owned]);
    const ro = await scalar(db, `select not has_table_privilege('anon', 'public.products_public', 'INSERT,UPDATE,DELETE')
                                    and has_table_privilege('anon', 'public.products_public', 'SELECT')`);
    return r.equal([v, ro], ["whatsapp", true], "view");
  });

  // (a) Edit the price of a WhatsApp product with no landing page: nothing in
  // the database requires landing content.
  await r.ok("(a) price edit of a WhatsApp product with an empty landing page saves", async () => {
    await db.query(`update public.products set price = 1300 where id = $1`, [owned]);
    return r.equal(Number(await scalar(db, `select price from public.products where id = $1`, [owned])), 1300, "price");
  });
  // (b) Edit the name of a landing_page product: same, no landing step.
  await r.ok("(b) name edit of a landing_page product saves", async () => {
    await db.query(`update public.products set name_ar = 'اسم جديد' where id = $1`, [complete]);
    return r.equal(await scalar(db, `select name_ar from public.products where id = $1`, [complete]), "اسم جديد", "name");
  });
  // (c) landing_page -> whatsapp -> landing_page: content intact.
  await r.ok("(c) landing_page -> whatsapp -> landing_page keeps the landing content", async () => {
    const start = JSON.stringify((await db.query(LANDING_CONTENT, [complete])).rows[0]);
    await db.query(`update public.products set sales_channel = 'whatsapp' where id = $1`, [complete]);
    const mid = await scalar(db, `select sales_channel from public.products_public where id = $1`, [complete]);
    await db.query(`update public.products set sales_channel = 'landing_page' where id = $1`, [complete]);
    const end = JSON.stringify((await db.query(LANDING_CONTENT, [complete])).rows[0]);
    return r.equal([mid, end === start, await channel(complete)], ["whatsapp", true, "landing_page"], "switch");
  });
  await db.query(`update public.products set name_ar = slug, price = 1200 where id in ($1, $2)`, [complete, owned]);
  await db.query(`update public.products set price = 1500 where id = $1`, [complete]);

  await db.exec(DOWN);
  await r.ok("down restores the exact pre-094 schema and data", async () => {
    const now = await snapshot(db);
    if (now !== before) throw new Error(`snapshot differs:\n${now}\n---\n${before}`);
    return true;
  });
  await db.exec(UP);
  await r.ok("up again gives the same result as the first up", async () => {
    if ((await snapshot(db)) !== afterUp) throw new Error("snapshot differs from the first up");
    return r.equal([await channel(complete), await channel(owned)], ["landing_page", "whatsapp"], "channels");
  });

  // --- (d) A WhatsApp product sells end to end ----------------------------
  await db.query(`select public.inventory_go_live(${MR}, $1::jsonb, p_user => '${OWNER_ID}')`, [JSON.stringify([{ product_id: owned, quantity: 5 }])]);
  await db.query(
    `select public.treasury_go_live(${MR}, current_date, $1::jsonb, 'Agent', null, '[]'::jsonb, p_user => '${OWNER_ID}')`,
    [JSON.stringify([{ name: "Cash", type: "cash", opening_balance: 0 }])],
  );
  const agent = String(await scalar(db, `select id from public.treasury_parties where name = 'Agent'`));
  const cash = String(await scalar(db, `select id from public.treasury_accounts where name = 'Cash'`));

  const order = String(await scalar(db,
    `insert into public.orders (product_id, customer_name, phone, total_price, currency, status, quantity,
       delivery_cost, source, manual_sale_channel, unit_price, unit_cost_price)
     values ($1, 'Client', '+22246123456', 1200, 'MRU', 'pending', 1, 100, 'manual', 'whatsapp', 1200, 500)
     returning id`, [owned]));

  await r.ok("(d) manual sale of a WhatsApp product: confirmed then shipped", async () => {
    await db.query(`select public.change_order_status($1, 'pending', 'confirmed')`, [order]);
    await db.query(`select public.change_order_status($1, 'confirmed', 'shipped')`, [order]);
    return r.equal(await scalar(db, `select status from public.orders where id = $1`, [order]), "shipped", "status");
  });
  await r.ok("(d) stock: 5 counted, 1 shipped -> 4 on hand", async () =>
    r.equal(Number(await scalar(db, `select on_hand from public.inventory_stock where product_id = $1`, [owned])), 4, "on_hand"));
  await r.ok("(d) treasury: the agent settles the sale (1200 - 100 fee = 1100 into cash)", async () => {
    await db.query(
      `select public.treasury_settle(${MR}, $1, $2, current_date, $3::jsonb, '[]'::jsonb, true, 1100, null, null)`,
      [agent, cash, JSON.stringify([{ order_id: order }])],
    );
    const settled = Number(await scalar(db,
      `select count(*) from public.treasury_settlement_orders where order_id = $1 and kind = 'sale' and not voided`, [order]));
    const balance = Number(await scalar(db, `select balance from public.treasury_account_balances where account_id = $1`, [cash]));
    return r.equal([settled, balance], [1, 1100], "settlement");
  });

  await db.close();
  return r.results;
}
