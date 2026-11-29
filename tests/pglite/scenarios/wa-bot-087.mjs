// 087: bot settings, rules + history, run ledger, conversation lock, order
// and product fields, reversible.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createReporter, freshDb, insertProduct, readMigration, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/087_wa_bot.down.sql");

async function asRole(db, role, sql) {
  await db.exec(`set role ${role}`);
  try {
    return await db.query(sql);
  } finally {
    await db.exec(`reset role`);
  }
}

export default async function run() {
  const r = createReporter("087 — WhatsApp bot");
  const db = await freshDb({ before: "088" });

  await r.ok("settings row seeded: on, whitelist only, haiku low, 12 h / 8 s / 20", async () => {
    const s = (await db.query(`select enabled, whitelist_mode, whitelist_numbers, model, effort, human_takeover_hours, debounce_seconds, max_history_messages from public.bot_settings`)).rows;
    return r.equal(s, [{ enabled: true, whitelist_mode: true, whitelist_numbers: [], model: "claude-haiku-5-5", effort: "low",
      human_takeover_hours: 12, debounce_seconds: 8, max_history_messages: 20 }], "settings");
  });

  await r.fails("a second settings row is impossible", () => db.query(`insert into public.bot_settings (id) values (false)`), "check");

  await r.ok("7 starter rules, each with a 'create' history row", async () => {
    const rules = await scalar(db, `select count(*)::int from public.bot_rules where deleted_at is null and is_active`);
    const history = await scalar(db, `select count(*)::int from public.bot_rules_history where action = 'create'`);
    const first = await scalar(db, `select title from public.bot_rules order by sort_order limit 1`);
    return r.equal([rules, history, first], [7, 7, "الترحيب"], "seed");
  });

  await r.ok("history: edit, disable, delete and restore are logged; a pure reorder is not", async () => {
    const id = await scalar(db, `select id from public.bot_rules order by sort_order limit 1`);
    const user = "00000000-0000-0000-0000-000000000001";
    await db.query(`update public.bot_rules set content = 'جديد', updated_by = $2 where id = $1`, [id, user]);
    await db.query(`update public.bot_rules set sort_order = 999 where id = $1`, [id]);
    await db.query(`update public.bot_rules set is_active = false where id = $1`, [id]);
    await db.query(`update public.bot_rules set deleted_at = now() where id = $1`, [id]);
    await db.query(`update public.bot_rules set deleted_at = null where id = $1`, [id]);
    const actions = (await db.query(`select action, content, changed_by = $2 as by_user from public.bot_rules_history where rule_id = $1 order by changed_at, action`, [id, user])).rows;
    // Rows written within one clock tick share changed_at: compare as a multiset.
    return r.equal(actions.map((a) => a.action).sort(), ["create", "delete", "restore", "update", "update"], "actions");
  });

  await r.ok("lock: one holder at a time, same token re-enters, expired lease is taken over", async () => {
    const conv = await scalar(db, `select (public.wa_ingest_message('{"kind":"inbound","wa_id":"22236000001","wamid":"w1","type":"text","sent_at":"2026-11-27T10:00:00Z"}'::jsonb))->>'conversation_id'`);
    const a = "00000000-0000-0000-0000-00000000000a";
    const b = "00000000-0000-0000-0000-00000000000b";
    const lock = (t, s = 60) => scalar(db, `select public.wa_bot_try_lock($1, $2, $3)`, [conv, t, s]);
    const r1 = await lock(a);
    const r2 = await lock(b);
    const r3 = await lock(a);
    await db.query(`update public.wa_conversations set bot_lock_until = now() - interval '1 second' where id = $1`, [conv]);
    const r4 = await lock(b);
    await db.query(`select public.wa_bot_unlock($1, $2)`, [conv, a]);
    const stillB = await scalar(db, `select bot_lock_token = $2 from public.wa_conversations where id = $1`, [conv, b]);
    await db.query(`select public.wa_bot_unlock($1, $2)`, [conv, b]);
    const free = await scalar(db, `select bot_lock_token is null and bot_lock_until is null from public.wa_conversations where id = $1`, [conv]);
    return r.equal([r1, r2, r3, r4, stillB, free], [true, false, true, true, true, true], "lock");
  });

  await r.ok("runs ledger and cost per day", async () => {
    await db.query(`insert into public.bot_runs (model, outcome, input_tokens, output_tokens, cost_usd, dry_run) values
      ('claude-haiku-5-5', 'replied', 1000, 200, 0.0002, false), ('claude-haiku-5-5', 'dry_run', 500, 100, 0.0001, true)`);
    const rows = (await db.query(`select runs::int, live_runs::int, input_tokens::int, cost_usd::text from public.bot_cost_by_day(7)`)).rows;
    return r.equal(rows, [{ runs: 2, live_runs: 1, input_tokens: 1500, cost_usd: "0.0003" }], "cost");
  });

  await r.ok("orders: bot fields and the no-answer marker", async () => {
    await insertProduct(db, { slug: "b87", iso: "MR", price: 1500 });
    const pid = await scalar(db, `select id from public.products where slug = 'b87'`);
    const conv = await scalar(db, `select id from public.wa_conversations limit 1`);
    await db.query(`insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, quantity, status, source, manual_sale_channel, wa_conversation_id, delivery_area, delivery_address)
      values ($1, (select id from public.countries where iso_code = 'MR'), 'MRU', 'عائشة', '+22236000001', 1500, 1, 'pending', 'manual', 'whatsapp', $2, 'تفرغ زينة', 'قرب المسجد')`, [pid, conv]);
    await db.query(`update public.orders set call_outcome = 'no_answer', call_attempts = call_attempts + 1, last_call_attempt_at = now() where wa_conversation_id = $1`, [conv]);
    const o = (await db.query(`select status, call_outcome, call_attempts, delivery_area from public.orders where wa_conversation_id = $1`, [conv])).rows[0];
    const bot = await scalar(db, `select bot_enabled from public.products where id = $1`, [pid]);
    return r.equal([o, bot], [{ status: "pending", call_outcome: "no_answer", call_attempts: 1, delivery_area: "تفرغ زينة" }, false], "order");
  });

  await r.fails("unknown call outcome is refused", () => db.query(`update public.orders set call_outcome = 'busy'`), "orders_call_outcome_check");

  await r.ok("catalog: only bot-enabled, owned, local-operations, live products; price = discount, old price kept", async () => {
    await db.query(`update public.products set bot_enabled = true, discount_price = 1200, bot_notes = 'يقاوم الماء', bot_sort_order = 1 where slug = 'b87'`);
    await insertProduct(db, { slug: "b87off", iso: "MR", price: 900 });
    await insertProduct(db, { slug: "b87sa", iso: "SA", fulfillment: "affiliate", price: 50 });
    await db.query(`update public.products set bot_enabled = true where slug = 'b87sa'`);
    const cat = await scalar(db, `select public.wa_bot_catalog()`);
    return r.equal(cat.map((p) => [p.price, p.old_price, p.bot_notes]), [[1200, 1500, "يقاوم الماء"]], "catalog");
  });

  await r.ok("context: settings, conversation, active rules, catalog, newest messages oldest first", async () => {
    const conv = await scalar(db, `select id from public.wa_conversations limit 1`);
    for (let i = 2; i <= 4; i += 1) {
      await db.query(`select public.wa_ingest_message($1::jsonb)`, [JSON.stringify({ kind: "inbound", wa_id: "22236000001", wamid: `w${i}`, type: "text", text: `m${i}`, sent_at: `2026-11-27T10:0${i}:00Z` })]);
    }
    const ctx = await scalar(db, `select public.wa_bot_context($1, 3)`, [conv]);
    const latest = await scalar(db, `select public.wa_bot_latest($1)`, [conv]);
    // 6 rules: the history test above left the first one disabled.
    return r.equal([ctx.settings.model, ctx.rules.length, ctx.products.length, ctx.messages.map((m) => m.text), latest.last_customer_at.slice(0, 16), latest.last_staff_at],
      ["claude-haiku-5-5", 6, 1, ["m2", "m3", "m4"], "2026-11-27T10:04", null], "context");
  });

  await r.ok("update_conversation: only given keys; bot_last_input_at never goes back; attention time set", async () => {
    const conv = await scalar(db, `select id from public.wa_conversations limit 1`);
    await db.query(`select public.wa_bot_update_conversation($1, $2::jsonb)`, [conv, JSON.stringify({ area: "تفرغ زينة", language: "ar", bot_last_input_at: "2026-11-27T10:04:00Z" })]);
    await db.query(`select public.wa_bot_update_conversation($1, $2::jsonb)`, [conv, JSON.stringify({ bot_last_input_at: "2026-11-27T09:00:00Z", needs_attention: true, attention_reason: "شكوى", mode: "human", human_until: null })]);
    const c = (await db.query(`select area, language, bot_last_input_at = '2026-11-27T10:04:00Z' as kept, needs_attention, attention_at is not null as at, mode, human_until from public.wa_conversations where id = $1`, [conv])).rows[0];
    return r.equal(c, { area: "تفرغ زينة", language: "ar", kept: true, needs_attention: true, at: true, mode: "human", human_until: null }, "patch");
  });

  await r.fails("update_conversation refuses a bad mode", async () => {
    const conv = await scalar(db, `select id from public.wa_conversations limit 1`);
    await db.query(`select public.wa_bot_update_conversation($1, '{"mode":"robot"}'::jsonb)`, [conv]);
  }, "bad mode");
  await r.fails("anon cannot take the lock", () => asRole(db, "anon", `select public.wa_bot_try_lock(gen_random_uuid(), gen_random_uuid(), 10)`), "permission denied");
  await r.fails("authenticated cannot write rules", () => asRole(db, "authenticated", `update public.bot_rules set title = 'x'`), "permission denied");
  await r.ok("authenticated without the permission reads nothing (RLS)", async () => {
    const res = await asRole(db, "authenticated", `select count(*)::int as n from public.bot_rules`);
    return r.equal(res.rows[0].n, 0, "rows");
  });

  await r.ok("087 down removes it all, 087 up again works", async () => {
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    const gone = await scalar(db, `select to_regclass('public.bot_rules') is null and to_regclass('public.bot_runs') is null
      and not exists (select 1 from information_schema.columns where table_name = 'orders' and column_name in ('wa_conversation_id','call_outcome'))
      and not exists (select 1 from information_schema.columns where table_name = 'products' and column_name = 'bot_enabled')`);
    const ordersKept = await scalar(db, `select count(*)::int from public.orders where customer_name = 'عائشة'`);
    await db.exec(readMigration("087_wa_bot.sql"));
    const back = await scalar(db, `select count(*)::int from public.bot_rules`);
    return r.equal([gone, ordersKept, back], [true, 1, 7], "down/up");
  });

  await db.close();
  return r.results;
}
