// 101: the daily report numbers (rates, reasons, postponed, unaccepted, discounts, agent cash and fees), once-per-day mark, reversible.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createReporter, ensureOwner, freshDb, insertProduct, OWNER_ID, readMigration, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/101_automation_daily_report.down.sql");

export default async function run() {
  const r = createReporter("101 — daily report");
  const db = await freshDb();
  await ensureOwner(db);
  const product = await insertProduct(db, { slug: "rep-101", iso: "MR", price: 1500 });
  const country = await scalar(db, `select country_id from public.products where id = $1`, [product]);
  await db.query(`select public.treasury_go_live($1, current_date, '[{"name":"Cash","type":"cash"}]'::jsonb, 'Default', null, '[]'::jsonb, p_user => '${OWNER_ID}')`, [country]);
  const agent = await scalar(db, `insert into public.treasury_parties (country_id, name, type, default_delivery_fee) values ($1, 'Ali', 'delivery_agent', 150) returning id`, [country]);
  const order = async (unit = 1500) =>
    scalar(db, `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, unit_price, quantity, status, source, manual_sale_channel)
                values ($1, $2, 'MRU', 'x', '+22236000101', $3, $3, 1, 'pending', 'manual', 'whatsapp') returning id`, [product, country, unit]);
  const to = (id, from, t) => db.query(`select public.change_order_status($1, $2, $3)`, [id, from, t]);

  // 5 orders today: 1 pending, 1 confirmed + postponed, 1 shipped by Ali (discounted to 1300), 1 cancelled (price), 1 confirmed unaccepted.
  await order();
  const postponed = await order();
  await to(postponed, "pending", "confirmed");
  await db.query(`update public.orders set delivery_state = 'postponed', delivery_agent_id = $2 where id = $1`, [postponed, agent]);
  const shipped = await order(1300);
  await to(shipped, "pending", "confirmed");
  await db.query(`update public.orders set delivery_agent_id = $2 where id = $1`, [shipped, agent]);
  await to(shipped, "confirmed", "shipped");
  await db.query(`update public.orders set delivery_cost = 150 where id = $1`, [shipped]);
  const cancelled = await order();
  await to(cancelled, "pending", "confirmed");
  await to(cancelled, "confirmed", "cancelled");
  await db.query(`update public.orders set cancel_reason = 'price' where id = $1`, [cancelled]);
  const unaccepted = await order();
  await to(unaccepted, "pending", "confirmed");
  await db.query(`update public.orders set delivery_state = 'offered' where id = $1`, [unaccepted]);

  await r.ok("numbers of the day", async () => {
    const rep = await scalar(db, `select public.automation_daily_report(current_date)`);
    return r.equal(
      [rep.orders, rep.confirmed, rep.delivered, rep.cancelled, rep.pending, Number(rep.confirmation_rate), Number(rep.delivery_rate), rep.cancellations_by_reason, rep.postponed, rep.unaccepted],
      [5, 3, 1, 1, 1, 60, 33.3, { price: 1 }, 1, 1],
      "report",
    );
  });

  await r.ok("discounts per product, agent cash due and fees", async () => {
    const rep = await scalar(db, `select public.automation_daily_report(current_date)`);
    const a = rep.agents.find((x) => x.id === agent);
    return r.equal(
      [rep.discounted.map((d) => [d.orders, Number(d.avg_discount)]), Number(a.cash_held), Number(a.fees_due), a.delivered_today, Number(rep.cash_held_total)],
      [[[1, 200]], 1300, 150, 1, 1300],
      "agents",
    );
  });

  await r.ok("another day is empty", async () => {
    const rep = await scalar(db, `select public.automation_daily_report(current_date - 3)`);
    return r.equal([rep.orders, rep.confirmation_rate], [0, null], "empty");
  });

  await r.ok("the WhatsApp summary is marked once per day", async () => {
    const a = await scalar(db, `select public.automation_mark_report_sent(current_date)`);
    const b = await scalar(db, `select public.automation_mark_report_sent(current_date)`);
    return r.equal([a, b], [true, false], "once");
  });

  await r.ok("anon cannot execute; rollback and re-apply", async () => {
    const anon = await scalar(db, `select has_function_privilege('anon', to_regprocedure('public.automation_daily_report(date)'), 'EXECUTE')`);
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    const gone = await scalar(db, `select to_regprocedure('public.automation_daily_report(date)') is null`);
    await db.exec(readMigration("101_automation_daily_report.sql"));
    return r.equal([anon, gone], [false, true], "rollback");
  });

  return r.results;
}
