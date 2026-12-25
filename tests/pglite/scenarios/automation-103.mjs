// 103: short codes, reply-linked agent messages, open-order limit, cancel note,
// customer cancel, staff postponement and its once-only due claim, rule patches
// while the switch is on; reversible.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createReporter, ensureOwner, freshDb, insertProduct, OWNER_ID, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/103_automation_fixes_agents_postpone_cancel.down.sql");

export default async function run() {
  const r = createReporter("103 — agents (codes, links, limit), postponement, cancel note, customer cancel");
  const db = await freshDb();
  await ensureOwner(db);
  const product = await insertProduct(db, { slug: "auto-103", iso: "MR", price: 1300 });
  const country = await scalar(db, `select country_id from public.products where id = $1`, [product]);
  await db.query(`select public.treasury_go_live($1, current_date, '[{"name":"Cash","type":"cash"}]'::jsonb, 'Default', null, '[]'::jsonb, p_user => '${OWNER_ID}')`, [country]);
  const agent = async (name, phone) =>
    scalar(db, `insert into public.treasury_parties (country_id, name, type, whatsapp_phone, default_delivery_fee, dispatch_enabled, is_available, available_since)
                values ($1, $2, 'delivery_agent', $3, 150, true, true, now()) returning id`, [country, name, phone]);
  const a1 = await agent("Ali", "22236000201");
  const a2 = await agent("Sidi", "22236000202");
  const conv = await scalar(db, `insert into public.wa_conversations (wa_id) values ('22236000299') returning id`);
  const order = async (confirm = true) => {
    const id = await scalar(db,
      `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, unit_price, quantity, status, source, manual_sale_channel, delivery_area, wa_conversation_id)
       values ($1, $2, 'MRU', 'Mariem', '+22236000299', 1300, 1300, 1, 'pending', 'manual', 'whatsapp', 'عرفات', $3) returning id`, [product, country, conv]);
    if (confirm) await db.query(`select public.change_order_status($1, 'pending', 'confirmed')`, [id]);
    return id;
  };
  const accept = async (o, a) => {
    await db.query(`select public.automation_mark_offered($1)`, [o]);
    return scalar(db, `select public.dispatch_claim_order($1, $2)`, [o, a]);
  };
  await db.exec(`update public.automation_settings set agents_dispatch_enabled = true, agents_dispatch_enabled_at = now() - interval '1 hour'`);

  await r.ok("short codes: A1, A2 … on new orders, unique; the code helper rolls A999 → B1 → AA1", async () => {
    const o1 = await order(false);
    const o2 = await order(false);
    const c = (await db.query(`select short_code from public.orders where id in ($1, $2) order by short_code`, [o1, o2])).rows.map((x) => x.short_code);
    const roll = (await db.query(`select public.order_short_code_for(999) a, public.order_short_code_for(1000) b, public.order_short_code_for(26 * 999 + 1) c`)).rows[0];
    return r.equal([c.length, new Set(c).size, /^A\d+$/.test(c[0]), roll], [2, 2, true, { a: "A999", b: "B1", c: "AA1" }], "codes");
  });

  await r.ok("an agent's reply is tied to HIS linked message's order only", async () => {
    const o = await order();
    await accept(o, a1);
    await db.query(`select public.automation_agent_link('wamid-x1', $1, $2)`, [a1, o]);
    const agentConv = await scalar(db, `insert into public.wa_conversations (wa_id) values ('22236000201') returning id`);
    const msg = await scalar(db, `insert into public.wa_messages (conversation_id, direction, sender, type, text, reply_to_wamid, sent_at)
      values ($1, 'in', 'customer', 'text', '1200', 'wamid-x1', now()) returning id`, [agentConv]);
    const mine = await scalar(db, `select public.automation_agent_inbound($1, $2)`, [msg, a1]);
    const other = await scalar(db, `select public.automation_agent_inbound($1, $2)`, [msg, a2]);
    return r.equal([mine.text, mine.reply_order_id === o, other.reply_order_id], ["1200", true, null], "inbound");
  });

  await r.ok("open-order limit: an agent at the limit gets no new offers; null = no limit", async () => {
    await db.exec(`update public.automation_settings set max_open_orders_per_agent = 2`);
    // a1 already holds one; give him one more → at the limit.
    const o = await order();
    await accept(o, a1);
    const list = (await scalar(db, `select public.automation_dispatchable_agents()`)).map((x) => x.name);
    await db.exec(`update public.automation_settings set max_open_orders_per_agent = null`);
    const all = (await scalar(db, `select public.automation_dispatchable_agents()`)).map((x) => x.name).sort();
    const open = await scalar(db, `select public.automation_agent_open_orders($1)`, [a1]);
    return r.equal([list, all, open.length, !!open[0].short_code], [["Sidi"], ["Ali", "Sidi"], 2, true], "limit");
  });

  await r.ok("cancel note: requested, saved once within 10 minutes; late = no note", async () => {
    const o = await order();
    await accept(o, a2);
    await db.query(`select public.change_order_status($1, 'confirmed', 'cancelled')`, [o]);
    await db.query(`select public.automation_mark_cancel_source($1, 'agent', null)`, [o]);
    await db.query(`select public.automation_agent_note_request($1, $2)`, [a2, o]);
    const pending = await scalar(db, `select public.automation_agent_note_get($1)`, [a2]);
    const saved = await scalar(db, `select public.automation_agent_note_save($1, $2, '  رفض لأن اللون مختلف ')`, [a2, o]);
    const again = await scalar(db, `select public.automation_agent_note_save($1, $2, 'ثانية')`, [a2, o]);
    const row = (await db.query(`select cancel_note, cancel_source from public.orders where id = $1`, [o])).rows[0];
    const o2 = await order();
    await accept(o2, a2);
    await db.query(`select public.automation_agent_note_request($1, $2)`, [a2, o2]);
    await db.query(`update public.agent_pending_notes set requested_at = now() - interval '11 minutes' where agent_id = $1`, [a2]);
    const late = await scalar(db, `select public.automation_agent_note_get($1)`, [a2]);
    return r.equal([pending === o, saved, again, row, late], [true, true, false, { cancel_note: "رفض لأن اللون مختلف", cancel_source: "agent" }, null], "note");
  });

  await r.ok("customer cancel: source + note, open offers closed, the holding agent returned; a late accept is refused", async () => {
    const held = await order();
    await accept(held, a1);
    await db.query(`select public.change_order_status($1, 'confirmed', 'cancelled')`, [held]);
    const after = await scalar(db, `select public.automation_after_customer_cancel($1)`, [held]);
    const row = (await db.query(`select cancel_source, cancel_note, delivery_state from public.orders where id = $1`, [held])).rows[0];
    const offered = await order();
    await db.query(`select public.automation_mark_offered($1)`, [offered]);
    await db.query(`select public.automation_record_offer($1, $2, 'w-off', null)`, [offered, a2]);
    await db.query(`select public.change_order_status($1, 'confirmed', 'cancelled')`, [offered]);
    await scalar(db, `select public.automation_after_customer_cancel($1)`, [offered]);
    const open = await scalar(db, `select count(*)::int from public.order_dispatch_offers where order_id = $1 and response is null`, [offered]);
    const late = await scalar(db, `select public.dispatch_claim_order($1, $2)`, [offered, a2]);
    return r.equal(
      [after.ok, after.agent_id === a1, after.delivery_state, row, open, late === "won"],
      [true, true, "accepted", { cancel_source: "customer", cancel_note: "ألغاه الزبون عبر واتساب", delivery_state: "cancelled" }, 0, false],
      "cancel",
    );
  });

  await r.ok("automation_customer_order: the chat's latest open order", async () => {
    const o = await order(false);
    const c = await scalar(db, `select public.automation_customer_order($1)`, [conv]);
    return r.equal([c.id === o, c.status], [true, "pending"], "customer order");
  });

  await r.ok("staff postponement: limits, then the due reminder is claimed exactly once", async () => {
    const o = await order();
    const past = await scalar(db, `select public.order_staff_postpone($1, now() - interval '1 minute', null)`, [o]);
    const ok = await scalar(db, `select public.order_staff_postpone($1, now() + interval '2 hours', null)`, [o]);
    const notYet = await scalar(db, `select public.automation_postponed_due_claim(20)`);
    await db.query(`update public.orders set postponed_until = now() - interval '1 minute' where id = $1`, [o]);
    const [x, y] = await Promise.all([
      scalar(db, `select public.automation_postponed_due_claim(20)`),
      scalar(db, `select public.automation_postponed_due_claim(20)`),
    ]);
    const third = await scalar(db, `select public.automation_postponed_due_claim(20)`);
    const hits = [...x, ...y, ...third].filter((d) => d.id === o);
    return r.equal([past.error, ok.ok, notYet.filter((d) => d.id === o).length, hits.length, !!hits[0]?.short_code, hits[0]?.product_name], ["past", true, 0, 1, true, "auto-103"], "postpone");
  });

  await r.ok("a delivered order cannot be postponed by the staff", async () => {
    const o = await order();
    await db.query(`select public.change_order_status($1, 'confirmed', 'shipped')`, [o]);
    const res = await scalar(db, `select public.order_staff_postpone($1, now() + interval '2 hours', null)`, [o]);
    return r.equal(res.error, "not_open", "shipped");
  });

  await r.ok("customer_cancel rule patches are stored (applied only while the switch is on)", async () => {
    const p = await scalar(db, `select switch_rule_patches -> 'customer_cancel_enabled' from public.automation_settings`);
    const off = await scalar(db, `select customer_cancel_enabled from public.automation_settings`);
    return r.equal([Array.isArray(p) && p.length, off], [3, false], "patches");
  });

  await r.ok("new functions and tables: service role only", async () => {
    const fn = await scalar(db, `select bool_or(has_function_privilege('anon', f, 'execute') or has_function_privilege('authenticated', f, 'execute'))
      from unnest(array['public.automation_agent_inbound(uuid,uuid)', 'public.order_staff_postpone(uuid,timestamptz,uuid)',
                        'public.automation_postponed_due_claim(integer)', 'public.automation_after_customer_cancel(uuid)']) f`);
    const tb = await scalar(db, `select has_table_privilege('authenticated', 'public.agent_message_links', 'select')`);
    return r.equal([fn, tb], [false, false], "grants");
  });

  await r.ok("rollback 103 runs and leaves the orders", async () => {
    const before = await scalar(db, `select count(*)::int from public.orders`);
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    const after = await scalar(db, `select count(*)::int from public.orders`);
    const col = await scalar(db, `select count(*)::int from information_schema.columns where table_name = 'orders' and column_name = 'short_code'`);
    const ins = await order(false);
    return r.equal([after, col, !!ins], [before, 0, true], "rollback");
  });

  return r.results;
}
