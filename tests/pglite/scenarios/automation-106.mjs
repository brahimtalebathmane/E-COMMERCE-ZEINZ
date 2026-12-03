// 106: usage video — product columns (≤ 16 MB), the chat/order lookups, the once-only mark,
// message status, the report comparison, the switch's rule patches; reversible.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createReporter, freshDb, insertProduct, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/106_automation_fixes_usage_video.down.sql");

export default async function run() {
  const r = createReporter("106 — usage video");
  const db = await freshDb();
  const product = await insertProduct(db, { slug: "vid-106", iso: "MR", price: 1500 });
  const plain = await insertProduct(db, { slug: "novid-106", iso: "MR", price: 900 });
  const country = await scalar(db, `select country_id from public.products where id = $1`, [product]);
  const conv = await scalar(db, `insert into public.wa_conversations (wa_id) values ('22236000699') returning id`);
  const conv2 = await scalar(db, `insert into public.wa_conversations (wa_id) values ('22236000698') returning id`);
  const order = async (p, c, status = "pending") => scalar(db,
    `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, unit_price, quantity, status, source, manual_sale_channel, delivery_area, wa_conversation_id)
     values ($1, $2, 'MRU', 'Aicha', '+22236000699', 1500, 1500, 1, $4, 'manual', 'whatsapp', 'تفرغ زينة', $3) returning id`, [p, country, c, status]);

  await r.ok("switch off by default; the size limit is enforced in the database", async () => {
    const off = await scalar(db, `select usage_video_enabled from public.automation_settings`);
    let refused = false;
    try {
      await db.query(`update public.products set usage_video_url = 'https://x/v.mp4', usage_video_bytes = 16777217 where id = $1`, [product]);
    } catch {
      refused = true;
    }
    await db.query(`update public.products set usage_video_url = 'https://x/v.mp4', usage_video_bytes = 5000000 where id = $1`, [product]);
    return r.equal([off, refused], [false, true], "limits");
  });

  await r.ok("lookups: a product with a video; none for a product without; already_sent after a video message", async () => {
    const before = await scalar(db, `select public.automation_usage_video($1, $2)`, [product, conv]);
    const none = await scalar(db, `select public.automation_usage_video($1, $2)`, [plain, conv]);
    await db.query(`insert into public.wa_messages (conversation_id, direction, sender, type, text, wamid, status, sent_at, raw)
      values ($1, 'out', 'system', 'video', 'طريقة الاستخدام', 'wamid-v1', 'accepted', now(), jsonb_build_object('product_id', $2::text))`, [conv, product]);
    const after = await scalar(db, `select public.automation_usage_video($1, $2)`, [product, conv]);
    const other = await scalar(db, `select public.automation_usage_video($1, $2)`, [product, conv2]);
    return r.equal([before.url, before.already_sent, none, after.already_sent, other.already_sent], ["https://x/v.mp4", false, null, true, false], "lookup");
  });

  await r.ok("a failed video does not count as sent", async () => {
    await db.query(`select public.wa_apply_message_status('wamid-v1', null, 'failed', now(), '131053 media')`);
    const s = await scalar(db, `select public.automation_message_status('wamid-v1')`);
    const again = await scalar(db, `select public.automation_usage_video($1, $2)`, [product, conv]);
    return r.equal([s, again.already_sent], ["failed", false], "failed");
  });

  await r.ok("the order mark is set once", async () => {
    const o = await order(product, conv2);
    const v = await scalar(db, `select public.automation_usage_video_order($1)`, [o]);
    const a = await scalar(db, `select public.automation_usage_video_mark($1)`, [o]);
    const b = await scalar(db, `select public.automation_usage_video_mark($1)`, [o]);
    const row = (await db.query(`select usage_video_sent, usage_video_sent_at is not null as at from public.orders where id = $1`, [o])).rows[0];
    const v2 = await scalar(db, `select public.automation_usage_video_order($1)`, [o]);
    return r.equal([v.order_sent, a, b, row, v2.order_sent], [false, true, false, { usage_video_sent: true, at: true }, true], "mark");
  });

  await r.ok("report: with / without the video, confirmed and delivered", async () => {
    const without = await order(product, conv);
    await db.query(`select public.change_order_status($1, 'pending', 'confirmed')`, [without]);
    await order(plain, conv); // no video on the product: not in the comparison
    const rep = await scalar(db, `select public.automation_report_video(current_date)`);
    const x = rep[0] ?? {};
    return r.equal(
      [rep.length, x.product_name, x.with_video, x.with_video_confirmed, x.with_video_delivered, x.without_video, x.without_video_confirmed, x.without_video_delivered],
      [1, "vid-106", 1, 0, 0, 1, 1, 0],
      "report",
    );
  });

  await r.ok("rule patches stored under the switch; functions service role only", async () => {
    const p = await scalar(db, `select jsonb_array_length(switch_rule_patches -> 'usage_video_enabled') from public.automation_settings`);
    const anon = await scalar(db, `select bool_or(has_function_privilege('anon', f, 'execute') or has_function_privilege('authenticated', f, 'execute'))
      from unnest(array['public.automation_usage_video(uuid,uuid)', 'public.automation_usage_video_mark(uuid)', 'public.automation_message_status(text)', 'public.automation_report_video(date)']) f`);
    return r.equal([p, anon], [2, false], "grants");
  });

  await r.ok("rollback 106 runs and leaves the orders and products", async () => {
    const before = await scalar(db, `select (select count(*) from public.orders) + (select count(*) from public.products)`);
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    const after = await scalar(db, `select (select count(*) from public.orders) + (select count(*) from public.products)`);
    const cols = await scalar(db, `select count(*)::int from information_schema.columns where column_name like 'usage_video%'`);
    const patch = await scalar(db, `select switch_rule_patches ? 'usage_video_enabled' from public.automation_settings`);
    return r.equal([String(after), cols, patch], [String(before), 0, false], "rollback");
  });
  return r.results;
}
