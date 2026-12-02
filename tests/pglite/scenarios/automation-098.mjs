// 098: automation settings (all off, test mode on), price changes (B), interior wallet payment (D), confirm-state CAS (A), reversible.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createReporter, freshDb, insertProduct, readMigration, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/098_automation_track1_core.down.sql");

export default async function run() {
  const r = createReporter("098 — automation core (settings, price, wallet payment, confirm state)");
  const db = await freshDb({ before: "099" });
  const product = await insertProduct(db, { slug: "auto-098", iso: "MR", price: 1500 });
  const country = await scalar(db, `select country_id from public.products where id = $1`, [product]);
  await db.query(`select public.treasury_go_live($1, current_date, '[{"name":"Bankily","type":"bank"},{"name":"Cash","type":"cash"}]'::jsonb, 'Ahmed', '+22233333333', '[]'::jsonb)`, [country]);
  const account = await scalar(db, `select id from public.treasury_accounts where name = 'Bankily'`);
  const newOrder = async (extra = "") =>
    scalar(
      db,
      `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, unit_price, quantity, status, source, manual_sale_channel${extra ? ", " + extra.split("=")[0] : ""})
       values ($1, $2, 'MRU', 'x', '+22236000098', 1500, 1500, 1, 'pending', 'manual', 'whatsapp'${extra ? ", " + extra.split("=")[1] : ""}) returning id`,
      [product, country],
    );

  await r.ok("settings: one row, every switch off, test mode on", async () => {
    const s = await scalar(db, `select public.automation_settings_get()`);
    const switches = Object.entries(s).filter(([k]) => k.endsWith("_enabled")).map(([, v]) => v);
    return r.equal([switches.every((v) => v === false), switches.length, s.test_mode, s.interior_station_fee, s.whitelist_mode], [true, 8, true, 100, true], "settings");
  });

  await r.ok("order_set_price: total, unit price, silent log; unsent Purchase = no Meta log", async () => {
    const o = await newOrder();
    const res = await scalar(db, `select public.order_set_price($1, 1200, null, null, 'admin')`, [o]);
    const row = (await db.query(`select total_price::float, unit_price::float from public.orders where id = $1`, [o])).rows[0];
    const log = await scalar(db, `select count(*)::int from public.order_price_changes where order_id = $1 and old_total = 1500 and new_total = 1200`, [o]);
    const meta = await scalar(db, `select count(*)::int from public.meta_event_log where order_id = $1`, [o]);
    return r.equal([res.ok, row.total_price, row.unit_price, log, meta], [true, 1200, 1200, 1, 0], "price");
  });

  await r.ok("order_set_price after a sent Purchase: difference in meta_event_log, never a resend", async () => {
    const o = await newOrder("meta_purchase_sent=true");
    await db.query(`select public.order_set_price($1, 1300, null, null, 'admin')`, [o]);
    const m = (await db.query(`select event_type, state, reason from public.meta_event_log where order_id = $1`, [o])).rows;
    const log = await scalar(db, `select purchase_already_sent from public.order_price_changes where order_id = $1`, [o]);
    return r.equal([m, log], [[{ event_type: "purchase", state: "skipped", reason: "price_changed_after_purchase" }], true], "meta");
  });

  await r.ok("order_set_price refuses 0 and keeps the station fee out of the unit price", async () => {
    const o = await newOrder("station_fee=100");
    const bad = await scalar(db, `select public.order_set_price($1, 0)`, [o]);
    await db.query(`select public.order_set_price($1, 1600)`, [o]);
    const unit = Number(await scalar(db, `select unit_price from public.orders where id = $1`, [o]));
    return r.equal([bad.ok, bad.error, unit], [false, "invalid_amount", 1500], "fee");
  });

  await r.ok("price log is append-only", async () => {
    let refused = false;
    try {
      await db.exec(`update public.order_price_changes set new_total = 1`);
    } catch {
      refused = true;
    }
    return r.equal(refused, true, "append-only");
  });

  await r.ok("wallet payment: only awaiting orders, one sales entry, then paid", async () => {
    const o = await newOrder("payment_state='awaiting_payment'");
    const first = await scalar(db, `select public.order_confirm_wallet_payment($1, $2)`, [o, account]);
    const again = await scalar(db, `select public.order_confirm_wallet_payment($1, $2)`, [o, account]);
    const tx = (await db.query(`select amount::float, order_role, kind from public.treasury_transactions where order_id = $1`, [o])).rows;
    const state = await scalar(db, `select payment_state from public.orders where id = $1`, [o]);
    return r.equal([first.ok, again.error, tx, state], [true, "not_awaiting_payment", [{ amount: 1500, order_role: "sale", kind: "normal" }], "paid"], "wallet");
  });

  await r.ok("unsettled view: a shipped wallet order is fee-only; other orders unchanged", async () => {
    const agent = await scalar(db, `select id from public.treasury_parties where is_default_delivery_agent`);
    const wallet = await newOrder("payment_state='awaiting_payment'");
    const cash = await newOrder();
    for (const o of [wallet, cash]) {
      await db.query(`select public.change_order_status($1, 'pending', 'confirmed')`, [o]);
      await db.query(`select public.change_order_status($1, 'confirmed', 'shipped')`, [o]);
    }
    const kinds = (await db.query(`select order_id, kind, (select payment_state is not null from public.orders where id = order_id) as wallet_payment from public.treasury_unsettled_orders where order_id in ($1, $2)`, [wallet, cash])).rows;
    const byId = Object.fromEntries(kinds.map((k) => [k.order_id, [k.kind, k.wallet_payment]]));
    return r.equal([byId[wallet], byId[cash], agent !== null], [["return_fee", true], ["sale", false], true], "view");
  });

  await r.ok("confirm state: compare-and-set, reminders counted, due list", async () => {
    const o = await newOrder();
    const a = await scalar(db, `select public.automation_set_confirm_state($1, null, 'awaiting')`, [o]);
    const twice = await scalar(db, `select public.automation_set_confirm_state($1, null, 'awaiting')`, [o]);
    const b = await scalar(db, `select public.automation_set_confirm_state($1, array['awaiting'], 'reminded_1', true)`, [o]);
    const due = await scalar(db, `select public.automation_confirm_due(10)`);
    const row = (await db.query(`select confirm_state, confirm_reminders from public.orders where id = $1`, [o])).rows[0];
    return r.equal([a, twice, b, due.some((d) => d.id === o), row], [true, false, true, true, { confirm_state: "reminded_1", confirm_reminders: 1 }], "cas");
  });

  await r.ok("anon and authenticated cannot execute the functions; RLS on", async () => {
    const fns = ["public.order_set_price(uuid, numeric, uuid, uuid, text)", "public.order_confirm_wallet_payment(uuid, uuid, uuid)", "public.automation_settings_get()"];
    const flags = [];
    for (const fn of fns) for (const role of ["anon", "authenticated"]) flags.push(await scalar(db, `select has_function_privilege($1, to_regprocedure($2), 'EXECUTE')`, [role, fn]));
    const rls = await scalar(db, `select bool_and(relrowsecurity) from pg_class where relname in ('automation_settings', 'order_price_changes')`);
    return r.equal([flags.every((f) => f === false), rls], [true, true], "grants");
  });

  await r.ok("rollback removes it all; re-apply works (idempotent)", async () => {
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    const gone = await scalar(db, `select to_regclass('public.automation_settings') is null and not exists (select 1 from information_schema.columns where table_name = 'orders' and column_name = 'payment_state')`);
    await db.exec(readMigration("098_automation_track1_core.sql"));
    await db.exec(readMigration("098_automation_track1_core.sql"));
    const back = await scalar(db, `select count(*)::int from public.automation_settings`);
    return r.equal([gone, back], [true, 1], "rollback");
  });

  return r.results;
}
