// 105: notify kinds and report thresholds; the rebuilt daily report (summary, open problems, staff errors, agents, cancellations, negotiation); reversible.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createReporter, ensureOwner, freshDb, insertProduct, OWNER_ID, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/105_automation_fixes_notifications_report.down.sql");

export default async function run() {
  const r = createReporter("105 — notifications on/off, the rebuilt daily report");
  const db = await freshDb();
  await ensureOwner(db);
  const product = await insertProduct(db, { slug: "rep-105", iso: "MR", price: 1500 });
  await db.query(`update public.products set discount_price = 1200, cost_price = 500 where id = $1`, [product]).catch(() => undefined);
  const country = await scalar(db, `select country_id from public.products where id = $1`, [product]);
  await db.query(`select public.treasury_go_live($1, current_date - 3, '[{"name":"Cash","type":"cash"}]'::jsonb, 'Default', null, '[]'::jsonb, p_user => '${OWNER_ID}')`, [country]);
  const agent = await scalar(db, `insert into public.treasury_parties (country_id, name, type, whatsapp_phone, default_delivery_fee, dispatch_enabled, is_available, available_since)
    values ($1, 'Ali', 'delivery_agent', '22236000501', 150, true, true, now()) returning id`, [country]);
  const order = async (extra = "") => scalar(db,
    `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, unit_price, unit_cost_price, quantity, status, source, manual_sale_channel, delivery_area ${extra ? "," + extra.split("=")[0] : ""})
     values ($1, $2, 'MRU', 'Zeinab', '+22236000599', 1200, 1200, 500, 1, 'pending', 'manual', 'whatsapp', 'عرفات' ${extra ? "," + extra.split("=")[1] : ""}) returning id`, [product, country]);
  const status = (id, from, to) => db.query(`select public.change_order_status($1, $2, $3)`, [id, from, to]);

  // A delivered order by the agent, with a price edit (1200 → 1100) by the bot.
  const delivered = await order();
  await status(delivered, "pending", "confirmed");
  await db.query(`update public.orders set delivery_agent_id = $2, delivery_state = 'accepted', accepted_at = now() where id = $1`, [delivered, agent]);
  await db.query(`select public.order_set_price($1, 1100, null, null, 'bot')`, [delivered]);
  await status(delivered, "confirmed", "shipped");
  await db.query(`select public.automation_after_agent_transition($1, $2, 'shipped', null)`, [delivered, agent]);
  // Cancelled with no reason and no note.
  const bare = await order();
  await status(bare, "pending", "cancelled");
  // Cancelled by the agent with a reason and a note.
  const noted = await order();
  await status(noted, "pending", "confirmed");
  await db.query(`update public.orders set delivery_agent_id = $2, delivery_state = 'accepted', accepted_at = now() where id = $1`, [noted, agent]);
  await status(noted, "confirmed", "cancelled");
  await db.query(`select public.automation_after_agent_transition($1, $2, 'cancelled', 'price')`, [noted, agent]);
  await db.query(`select public.automation_mark_cancel_source($1, 'agent', 'السعر أغلى من السوق')`, [noted]);
  // Open problems: confirmed with no agent for 2 hours, a call-list order, an overdue postponement, an old pending order.
  const unassigned = await order();
  await status(unassigned, "pending", "confirmed");
  await db.query(`update public.order_status_history set created_at = now() - interval '2 hours' where order_id = $1 and new_status = 'confirmed'`, [unassigned]);
  const call = await order();
  await db.query(`update public.orders set confirm_state = 'call_list', ordered_at = now() - interval '3 hours' where id = $1`, [call]);
  const overdue = await order();
  await status(overdue, "pending", "confirmed");
  await db.query(`update public.orders set postponed_until = now() - interval '10 minutes', delivery_agent_id = $2, delivery_state = 'postponed' where id = $1`, [overdue, agent]);
  // A chat waiting for a person, a voice note, a staff reply after 40 minutes.
  const conv = await scalar(db, `insert into public.wa_conversations (wa_id, customer_name, needs_attention, attention_reason, attention_at) values ('22236000598', 'Mariem', true, 'شكوى', now()) returning id`);
  await scalar(db, `insert into public.wa_conversations (wa_id, needs_attention, attention_reason) values ('22236000597', true, 'رسالة صوتية من العميل') returning id`);
  await db.query(`insert into public.wa_messages (conversation_id, direction, sender, type, text, sent_at) values
    ($1, 'out', 'bot', 'text', 'مرحبا', now() - interval '60 minutes'),
    ($1, 'in', 'customer', 'text', 'سؤال', now() - interval '50 minutes'),
    ($1, 'in', 'customer', 'text', 'سؤال 2', now() - interval '45 minutes'),
    ($1, 'out', 'staff', 'text', 'نعم', now() - interval '10 minutes')`, [conv]);

  const rep = await scalar(db, `select public.automation_daily_report_v2(current_date)`);

  await r.ok("summary: orders, confirmation, delivered, cancelled, sales, profit", async () => {
    const s = rep.summary;
    return r.equal([s.orders, s.delivered, s.cancelled, Number(s.sales), Number(s.profit)], [6, 1, 2, 1100, 1100 - 500 - 150], "summary");
  });

  await r.ok("open problems: attention, voice, call list, unaccepted, overdue, old pending, counted", async () => {
    const p = rep.problems;
    const ids = (xs) => xs.map((x) => x.id);
    return r.equal(
      [p.needs_attention.length, p.voice.length, ids(p.call_list).includes(call), ids(p.unaccepted).includes(unassigned), ids(p.overdue_postponed).includes(overdue), ids(p.old_pending).includes(call), p.total >= 6],
      [1, 1, true, true, true, true, true],
      "problems",
    );
  });

  await r.ok("staff: slow reply (50 min), unassigned > 30 min, price edit, cancel without reason", async () => {
    const s = rep.staff;
    return r.equal(
      [s.slow_replies[0]?.minutes, s.unassigned.some((x) => x.id === unassigned), s.price_edits[0]?.new_total, s.price_edits[0]?.by, s.cancels_without_reason.map((x) => x.id)],
      [40, true, 1100, "البوت", [bare]],
      "staff",
    );
  });

  await r.ok("per agent, cancellations with the note, negotiation", async () => {
    const a = rep.agents.find((x) => x.name === "Ali");
    const c = rep.cancellations;
    return r.equal(
      [a.delivered, a.cancelled, a.accepted >= 2, c.by_reason, c.list.find((x) => x.id === noted)?.note, rep.negotiation[0]?.orders],
      [1, 1, true, { price: 1, unknown: 1 }, "السعر أغلى من السوق", 1],
      "agents",
    );
  });

  await r.ok("thresholds are read from the settings", async () => {
    await db.exec(`update public.automation_settings set report_thresholds = '{"human_reply_minutes":60}'::jsonb`);
    const again = await scalar(db, `select public.automation_daily_report_v2(current_date)`);
    await db.exec(`update public.automation_settings set report_thresholds = default`);
    return r.equal([again.staff.slow_replies.length, again.thresholds.reply_min, again.thresholds.unassigned_min], [0, 60, 30], "thresholds");
  });

  await r.ok("service role only; rollback runs", async () => {
    const anon = await scalar(db, `select has_function_privilege('anon', 'public.automation_daily_report_v2(date)', 'execute')`);
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    const col = await scalar(db, `select count(*)::int from information_schema.columns where table_name = 'automation_settings' and column_name = 'notify_kinds'`);
    return r.equal([anon, col], [false, 0], "rollback");
  });
  return r.results;
}
