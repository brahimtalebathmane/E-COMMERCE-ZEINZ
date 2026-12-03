// 102: rule-text edits (snapshot first, exact sentences only), the chat's
// language read, and the interior station fee inside delivery_cost.
import { createReporter, freshDb, insertProduct, scalar } from "../harness.mjs";

export default async function () {
  const r = createReporter("102 — language, interior fee as our cost, rule texts");
  const ok = (label, fn) => r.ok(label, fn);
  const db = await freshDb({
    beforeEach: async (file, d) => {
      if (file === "102_automation_fixes_language_interior.sql") {
        await d.exec(`insert into public.bot_rules (title, content) values
          ('التوصيل والدفع والضمان والمتجر', '- {وقت التوصيل}: من 08:00 إلى 21:59 = "خلال ساعات" | آخر
- مدة الشحن إلى الداخل غير محددة في بياناتنا: إذا سأل، قل إن المندوب يخبره بها عند الاتصال.'),
          ('القوالب الثابتة بالفرنسية', 'texte édité à la main')`);
      }
    },
  });
  await ok("the delivery rule is edited, its old text kept in bot_rules_history", async () => {
    const c = await scalar(db, `select content from public.bot_rules where title = 'التوصيل والدفع والضمان والمتجر'`);
    if (!c.includes("خلال ساعة أو ساعتين") || !c.includes("محطة النقل خلال ساعات") || c.includes("غير محددة")) throw new Error(c);
    const old = await scalar(db, `select count(*)::int from public.bot_rules_history h join public.bot_rules b on b.id = h.rule_id
      where b.title = 'التوصيل والدفع والضمان والمتجر' and h.content like '%غير محددة%'`);
    if (old < 1) throw new Error("no snapshot");
  });
  await ok("a rule edited by hand (sentence not found) is left as it is", async () => {
    const c = await scalar(db, `select content from public.bot_rules where title = 'القوالب الثابتة بالفرنسية'`);
    if (c !== "texte édité à la main") throw new Error(c);
    const n = await scalar(db, `select count(*)::int from public.automation_rule_edits where rule_title = 'القوالب الثابتة بالفرنسية' and applied_at is not null`);
    if (n !== 0) throw new Error(String(n));
  });
  await ok("re-running 102 changes nothing more", async () => {
    const before = await scalar(db, `select count(*)::int from public.bot_rules_history`);
    const fs = await import("node:fs");
    const { MIGRATIONS_DIR } = await import("../harness.mjs");
    await db.exec(fs.readFileSync(`${MIGRATIONS_DIR}/102_automation_fixes_language_interior.sql`, "utf8"));
    const after = await scalar(db, `select count(*)::int from public.bot_rules_history`);
    if (after !== before) throw new Error(`${before} → ${after}`);
  });
  await ok("agent delivery: delivery_cost = agent fee + station fee (never overwrites a cost set by hand)", async () => {
    const pid = await insertProduct(db, { slug: "p102", iso: "MR", price: 1150 });
    const country = await scalar(db, `select country_id from public.products where id = $1`, [pid]);
    const agent = await scalar(db, `insert into public.treasury_parties (country_id, type, name, default_delivery_fee) values ($1, 'delivery_agent', 'م', 150) returning id`, [country]);
    const mk = async (cost) => scalar(db, `insert into public.orders (product_id, country_id, currency, customer_name, phone, total_price, quantity, status, is_interior, station_fee, delivery_cost)
      values ($1, $2, 'MRU', 'x', '22236000001', 1150, 1, 'shipped', true, 100, $3) returning id`, [pid, country, cost]);
    const a = await mk(100);
    const b = await mk(80);
    await db.query(`select public.automation_after_agent_transition($1, $2, 'shipped', null)`, [a, agent]);
    await db.query(`select public.automation_after_agent_transition($1, $2, 'shipped', null)`, [b, agent]);
    const ca = Number(await scalar(db, `select delivery_cost from public.orders where id = $1`, [a]));
    const cb = Number(await scalar(db, `select delivery_cost from public.orders where id = $1`, [b]));
    const total = Number(await scalar(db, `select total_price from public.orders where id = $1`, [a]));
    if (ca !== 250 || cb !== 80 || total !== 1150) throw new Error(`${ca} ${cb} ${total}`);
  });
  await ok("automation_conversation_brief: service role only", async () => {
    const g = await scalar(db, `select has_function_privilege('anon', 'public.automation_conversation_brief(uuid)', 'execute')`);
    if (g) throw new Error("anon can execute");
  });
  return r.results;
}
