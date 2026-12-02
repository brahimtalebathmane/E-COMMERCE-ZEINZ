// 099: agents (availability, phones only while dispatch is on), first-accept-wins claim, delivery state CAS, agent on the history row, reversible.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createReporter, freshDb, insertProduct, readMigration, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/099_automation_agents_dispatch.down.sql");

export default async function run() {
  const r = createReporter("099 — agents and dispatch (claim, states, history)");
  const db = await freshDb({ before: "100" });
  const product = await insertProduct(db, { slug: "auto-099", iso: "MR", price: 1500 });
  const country = await scalar(db, `select country_id from public.products where id = $1`, [product]);
  await db.query(`select public.treasury_go_live($1, current_date, '[{"name":"Cash","type":"cash"}]'::jsonb, 'Default', null, '[]'::jsonb)`, [country]);
  const agent = async (name, phone) =>
    scalar(db, `insert into public.treasury_parties (country_id, name, type, whatsapp_phone, default_delivery_fee, dispatch_enabled, is_available, available_since)
                values ($1, $2, 'delivery_agent', $3, 150, true, true, now()) returning id`, [country, name, phone]);
  const a1 = await agent("Ali", "22236000101");
  const a2 = await agent("Sidi", "22236000102");
  const order = async () => {
    const id = await scalar(db,
      `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, unit_price, quantity, status, source, manual_sale_channel, delivery_area)
       values ($1, $2, 'MRU', 'x', '+22236000099', 1500, 1500, 1, 'pending', 'manual', 'whatsapp', 'عرفات') returning id`, [product, country]);
    await db.query(`select public.change_order_status($1, 'pending', 'confirmed')`, [id]);
    return id;
  };

  await r.ok("agent phones are empty while dispatch is off, listed when on", async () => {
    const off = await scalar(db, `select public.automation_agent_phones()`);
    await db.exec(`update public.automation_settings set agents_dispatch_enabled = true, agents_dispatch_enabled_at = now() - interval '1 hour'`);
    const on = await scalar(db, `select public.automation_agent_phones()`);
    return r.equal([off.phones.length, on.phones.sort()], [0, ["22236000101", "22236000102"]], "phones");
  });

  await r.ok("dispatch_due lists confirmed orders after the switch; offered once", async () => {
    const o = await order();
    const due = await scalar(db, `select public.automation_dispatch_due(10)`);
    const first = await scalar(db, `select public.automation_mark_offered($1)`, [o]);
    const again = await scalar(db, `select public.automation_mark_offered($1)`, [o]);
    const after = await scalar(db, `select public.automation_dispatch_due(10)`);
    return r.equal([due.to_offer.includes(o), first, again, after.to_offer.includes(o)], [true, true, false, false], "due");
  });

  await r.ok("first accept wins: one 'won', the other 'taken'; the winner tapping again stays 'won'", async () => {
    const o = await order();
    await db.query(`select public.automation_mark_offered($1)`, [o]);
    for (const a of [a1, a2]) await db.query(`select public.automation_record_offer($1, $2, 'wamid', null)`, [o, a]);
    const [x, y] = await Promise.all([
      scalar(db, `select public.dispatch_claim_order($1, $2)`, [o, a1]),
      scalar(db, `select public.dispatch_claim_order($1, $2)`, [o, a2]),
    ]);
    const again = await scalar(db, `select public.dispatch_claim_order($1, $2)`, [o, a1]);
    const row = (await db.query(`select delivery_agent_id, delivery_state from public.orders where id = $1`, [o])).rows[0];
    const offers = (await db.query(`select agent_id, response from public.order_dispatch_offers where order_id = $1 order by response`, [o])).rows;
    return r.equal([x, y, again, row.delivery_agent_id === a1, row.delivery_state, offers.map((f) => f.response)], ["won", "taken", "won", true, "accepted", ["accepted", "taken"]], "claim");
  });

  await r.ok("a cancelled or pending order cannot be claimed", async () => {
    const o = await order();
    await db.query(`select public.change_order_status($1, 'confirmed', 'cancelled')`, [o]);
    return r.equal(await scalar(db, `select public.dispatch_claim_order($1, $2)`, [o, a1]), "not_open", "closed");
  });

  await r.ok("delivery state: only the holder, only from the allowed states; no answer counts calls", async () => {
    const o = await order();
    await db.query(`select public.dispatch_claim_order($1, $2)`, [o, a1]);
    const other = await scalar(db, `select public.automation_set_delivery_state($1, $2, array['accepted'], 'no_answer', '{"inc_call":true}')`, [o, a2]);
    const na = await scalar(db, `select public.automation_set_delivery_state($1, $2, array['accepted','no_answer','postponed'], 'no_answer', '{"inc_call":true}')`, [o, a1]);
    const na2 = await scalar(db, `select public.automation_set_delivery_state($1, $2, array['accepted','no_answer','postponed'], 'no_answer', '{"inc_call":true}')`, [o, a1]);
    const pp = await scalar(db, `select public.automation_set_delivery_state($1, $2, array['accepted','no_answer','postponed'], 'postponed', $3::jsonb)`,
      [o, a1, JSON.stringify({ postponed_until: new Date(Date.now() - 60_000).toISOString() })]);
    const stale = await scalar(db, `select public.automation_set_delivery_state($1, $2, array['delivered'], 'cancelled', '{}')`, [o, a1]);
    const row = (await db.query(`select call_attempts, call_outcome, delivery_state from public.orders where id = $1`, [o])).rows[0];
    const due = await scalar(db, `select public.automation_dispatch_due(10)`);
    const events = await scalar(db, `select count(*)::int from public.order_delivery_events where order_id = $1`, [o]);
    return r.equal([other, na, na2, pp, stale, row, due.postponed_due.includes(o), events],
      [false, true, true, true, false, { call_attempts: 2, call_outcome: "no_answer", delivery_state: "postponed" }, true, 4], "states");
  });

  await r.ok("shipped by an agent: agent on the history row, delivered, his default fee as delivery cost", async () => {
    const o = await order();
    await db.query(`select public.dispatch_claim_order($1, $2)`, [o, a2]);
    await db.query(`select public.change_order_status($1, 'confirmed', 'shipped')`, [o]);
    await db.query(`select public.automation_after_agent_transition($1, $2, 'shipped', null)`, [o, a2]);
    const h = await scalar(db, `select changed_by_agent_id from public.order_status_history where order_id = $1 and new_status = 'shipped'`, [o]);
    const row = (await db.query(`select delivery_state, delivery_cost::float, delivery_agent_id from public.orders where id = $1`, [o])).rows[0];
    return r.equal([h === a2, row.delivery_state, row.delivery_cost, row.delivery_agent_id === a2], [true, "delivered", 150, true], "shipped");
  });

  await r.ok("cancel reason is kept; availability resets after midnight only", async () => {
    const o = await order();
    await db.query(`select public.dispatch_claim_order($1, $2)`, [o, a1]);
    await db.query(`select public.change_order_status($1, 'confirmed', 'cancelled')`, [o]);
    await db.query(`select public.automation_after_agent_transition($1, $2, 'cancelled', 'price')`, [o, a1]);
    const reason = await scalar(db, `select cancel_reason from public.orders where id = $1`, [o]);
    const today = await scalar(db, `select public.automation_agents_reset_availability()`);
    await db.query(`update public.treasury_parties set available_since = now() - interval '2 days' where id = $1`, [a1]);
    const yesterday = await scalar(db, `select public.automation_agents_reset_availability()`);
    const avail = (await db.query(`select name, is_available from public.treasury_parties where id in ($1, $2) order by name`, [a1, a2])).rows;
    return r.equal([reason, today, yesterday, avail], ["price", 0, 1, [{ name: "Ali", is_available: false }, { name: "Sidi", is_available: true }]], "cancel");
  });

  await r.ok("agent session: set, read, cleared", async () => {
    const o = await order();
    await db.query(`select public.automation_agent_session_set($1, $2, 'amount', 1)`, [a1, o]);
    const s = await scalar(db, `select public.automation_agent_session_get($1)`, [a1]);
    await db.query(`select public.automation_agent_session_set($1, null, null, 0)`, [a1]);
    const cleared = await scalar(db, `select public.automation_agent_session_get($1)`, [a1]);
    return r.equal([s.kind, s.failures, cleared], ["amount", 1, null], "session");
  });

  await r.ok("anon cannot execute; RLS on the new tables", async () => {
    const flags = [];
    for (const fn of ["public.dispatch_claim_order(uuid, uuid)", "public.automation_agent_phones()", "public.automation_message_text(uuid)"]) {
      flags.push(await scalar(db, `select has_function_privilege('anon', to_regprocedure($1), 'EXECUTE')`, [fn]));
      flags.push(await scalar(db, `select has_function_privilege('authenticated', to_regprocedure($1), 'EXECUTE')`, [fn]));
    }
    const rls = await scalar(db, `select bool_and(relrowsecurity) from pg_class where relname in ('order_dispatch_offers','order_delivery_events','agent_sessions')`);
    return r.equal([flags.every((f) => !f), rls], [true, true], "grants");
  });

  await r.ok("rollback removes it; re-apply works twice", async () => {
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    const gone = await scalar(db, `select to_regclass('public.order_dispatch_offers') is null and not exists (select 1 from information_schema.columns where table_name = 'orders' and column_name = 'delivery_state')`);
    await db.exec(readMigration("099_automation_agents_dispatch.sql"));
    await db.exec(readMigration("099_automation_agents_dispatch.sql"));
    return r.equal([gone, await scalar(db, `select to_regclass('public.agent_sessions') is not null`)], [true, true], "rollback");
  });

  return r.results;
}
