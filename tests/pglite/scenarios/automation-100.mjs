// 100: bot_last_price, negotiation state, never below the last price, agreed price only while the switch is on, rule snapshot, reversible.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createReporter, freshDb, insertProduct, readMigration, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/100_automation_bot_negotiation.down.sql");

export default async function run() {
  const r = createReporter("100 — bot negotiation (last price, state, agreed price)");
  const db = await freshDb({
    before: "101",
    beforeEach: async (file, d) => {
      if (file === "100_automation_bot_negotiation.sql") {
        await d.exec(`insert into public.bot_rules (title, content) values ('السعر', '- لا تعطِ أي تخفيض أبداً، ولا تذكر سعراً سابقاً')`);
      }
    },
  });
  const product = await insertProduct(db, { slug: "neg-100", iso: "MR", price: 1500 });
  await db.query(`update public.products set bot_enabled = true, bot_last_price = 1300 where id = $1`, [product]);
  const conv = (await scalar(db, `select public.wa_ingest_message($1::jsonb)`, [JSON.stringify({ kind: "inbound", wa_id: "22236000100", wamid: "wamid.100", type: "text", text: "غالي", sent_at: new Date().toISOString() })])).conversation_id;

  await r.ok("quote: catalog price, last price, empty state", async () => {
    const q = await scalar(db, `select public.wa_negotiation_quote($1, $2)`, [conv, product]);
    return r.equal([Number(q.price), Number(q.last_price), q.objections, q.last_price_said, q.agreed_price], [1500, 1300, 0, false, null], "quote");
  });

  await r.fails("an agreed price below the last price is refused by the database", () =>
    db.query(`select public.wa_negotiation_save($1, $2, 0, false, 1200)`, [conv, product]), "below the last price");

  await r.ok("save state; agreed price returned only while the switch is on", async () => {
    await db.query(`select public.wa_negotiation_save($1, $2, 1, true, 1350)`, [conv, product]);
    const off = await scalar(db, `select public.wa_negotiation_agreed_price($1, $2)`, [conv, product]);
    await db.exec(`update public.automation_settings set bot_negotiation_enabled = true`);
    const on = await scalar(db, `select public.wa_negotiation_agreed_price($1, $2)`, [conv, product]);
    const q = await scalar(db, `select public.wa_negotiation_quote($1, $2)`, [conv, product]);
    return r.equal([off, Number(on), q.objections, q.last_price_said], [null, 1350, 1, true], "agreed");
  });

  await r.ok("the price rule was snapshotted in bot_rules_history; no rule edited", async () => {
    const snap = await scalar(db, `select count(*)::int from public.bot_rules_history h join public.bot_rules b on b.id = h.rule_id where b.title = 'السعر' and h.action = 'update'`);
    const content = await scalar(db, `select content from public.bot_rules where title = 'السعر'`);
    const s = (await db.query(`select negotiation_rule_text, negotiation_rule_patches from public.automation_settings`)).rows[0];
    return r.equal([snap, content.includes("لا تعطِ أي تخفيض أبداً"), s.negotiation_rule_text.includes("check_price_offer"), s.negotiation_rule_patches.length], [1, true, true, 4], "rules");
  });

  await r.fails("bot_last_price must be positive", () => db.query(`update public.products set bot_last_price = 0 where id = $1`, [product]), "products_bot_last_price_check");

  await r.ok("anon cannot execute; rollback and re-apply", async () => {
    const anon = await scalar(db, `select has_function_privilege('anon', to_regprocedure('public.wa_negotiation_save(uuid, uuid, integer, boolean, numeric)'), 'EXECUTE')`);
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    const gone = await scalar(db, `select to_regclass('public.wa_negotiations') is null`);
    await db.exec(readMigration("100_automation_bot_negotiation.sql"));
    await db.exec(readMigration("100_automation_bot_negotiation.sql"));
    const snaps = await scalar(db, `select count(*)::int from public.bot_rules_history where action = 'update' and changed_by is null`);
    return r.equal([anon, gone, snaps], [false, true, 1], "rollback (snapshot not duplicated)");
  });

  return r.results;
}
