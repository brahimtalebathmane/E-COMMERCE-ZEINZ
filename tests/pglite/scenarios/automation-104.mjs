// 104: the new negotiation rule text (old kept, only where unedited), the chat's language in the quote, reversible.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createReporter, freshDb, insertProduct, MIGRATIONS_DIR, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/104_automation_fixes_negotiation.down.sql");
const UP = path.join(MIGRATIONS_DIR, "104_automation_fixes_negotiation.sql");

export default async function run() {
  const r = createReporter("104 — negotiation redesign (rule text, language)");
  const db = await freshDb();
  const old = await scalar(db, `select find from public.automation_rule_edits where migration = '104'`);

  await r.ok("the rule text is replaced, the old one kept", async () => {
    const text = await scalar(db, `select negotiation_rule_text from public.automation_settings`);
    return r.equal(
      [text.includes("ask_location") && text.includes("اسم المكان يعني التأكيد"), old.includes("say_last_price أو offer_last_price"), text === old],
      [true, true, false],
      "text",
    );
  });

  await r.ok("the quote returns the chat's language", async () => {
    const pid = await insertProduct(db, { slug: "neg-104", iso: "MR", price: 1500 });
    await db.query(`update public.products set bot_enabled = true, bot_last_price = 1300 where id = $1`, [pid]);
    const conv = await scalar(db, `insert into public.wa_conversations (wa_id, language) values ('22236000401', 'fr') returning id`);
    const q = await scalar(db, `select public.wa_negotiation_quote($1, $2)`, [conv, pid]);
    return r.equal([q.language, Number(q.last_price)], ["fr", 1300], "quote");
  });

  await r.ok("re-running 104 changes nothing; a text edited by hand is never replaced", async () => {
    await db.exec(fs.readFileSync(UP, "utf8"));
    const n = await scalar(db, `select count(*)::int from public.automation_rule_edits where migration = '104'`);
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    await db.exec(`update public.automation_settings set negotiation_rule_text = 'نص المالك'`);
    await db.exec(fs.readFileSync(UP, "utf8"));
    const kept = await scalar(db, `select negotiation_rule_text from public.automation_settings`);
    return r.equal([n, kept], [1, "نص المالك"], "idempotent");
  });

  await r.ok("rollback 104 puts the old text back", async () => {
    await db.exec(`update public.automation_settings set negotiation_rule_text = $1`.replace("$1", `'${old.replaceAll("'", "''")}'`));
    await db.exec(`delete from public.automation_rule_edits where migration = '104'`);
    await db.exec(fs.readFileSync(UP, "utf8"));
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    const text = await scalar(db, `select negotiation_rule_text from public.automation_settings`);
    const anon = await scalar(db, `select has_function_privilege('anon', 'public.wa_negotiation_quote(uuid,uuid)', 'execute')`);
    return r.equal([text === old, anon], [true, false], "rollback");
  });
  return r.results;
}
