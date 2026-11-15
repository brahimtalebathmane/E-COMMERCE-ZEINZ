// 080: product statuses five -> three, reversible through test_status_legacy.
// Up, down and up again must give identical schema and data.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createReporter, ensureCountry, freshDb, insertProduct, readMigration, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const DOWN = fs.readFileSync(path.resolve(here, "../../../supabase/rollbacks/080_product_status_three.down.sql"), "utf8");
const UP = readMigration("080_product_status_three.sql");

async function snapshot(db) {
  const q = async (sql) => (await db.query(sql)).rows;
  return JSON.stringify({
    data: await q(`select slug, test_status::text as s, deleted_at is not null as del from public.products order by slug`),
    columns: await q(`select column_name, udt_name, column_default, is_nullable from information_schema.columns
                      where table_schema = 'public' and table_name = 'products' order by column_name`),
    labels: await q(`select e.enumlabel from pg_enum e join pg_type t on t.oid = e.enumtypid
                     where t.typname = 'product_testing_status' order by e.enumsortorder`),
    types: await q(`select typname from pg_type where typname like 'product_testing_status%' order by 1`),
    view: await q(`select pg_get_viewdef('public.products_public'::regclass, true) as d,
                          obj_description('public.products_public'::regclass, 'pg_class') as c`),
    viewCols: await q(`select attname, format_type(atttypid, atttypmod) as t from pg_attribute
                       where attrelid = 'public.products_public'::regclass and attnum > 0 order by attnum`),
    comment: await q(`select col_description('public.products'::regclass, attnum) as c from pg_attribute
                      where attrelid = 'public.products'::regclass and attname = 'test_status'`),
    indexes: await q(`select indexdef from pg_indexes where schemaname = 'public' and tablename = 'products' order by indexname`),
    grants: await q(`select r, p, has_table_privilege(r, 'public.products_public', p) as g
                     from unnest(array['anon','authenticated']) r, unnest(array['SELECT','INSERT','UPDATE','DELETE']) p
                     order by 1, 2`),
  });
}

const OLD = ["under_research", "ready_for_test", "testing", "winner", "failed"];

async function seed(db) {
  await ensureCountry(db, "SA", "SAR");
  for (const s of OLD) {
    const id = await insertProduct(db, { slug: `s-${s}`, iso: "MR" });
    await db.query(`update public.products set test_status = $1 where id = $2`, [s, id]);
  }
  const del = await insertProduct(db, { slug: "s-deleted-testing", iso: "MR" });
  await db.query(`update public.products set test_status = 'testing', deleted_at = now() where id = $1`, [del]);
  const aff = await insertProduct(db, { slug: "s-affiliate-ready", iso: "SA", fulfillment: "affiliate" });
  await db.query(`update public.products set test_status = 'ready_for_test' where id = $1`, [aff]);
}

export default async function run() {
  const r = createReporter("080 — three product statuses, reversible");
  const db = await freshDb({ before: "080" });
  await seed(db);
  const before = await snapshot(db);

  await db.exec(UP);
  const afterUp = await snapshot(db);

  await r.ok("every product mapped, old value kept in test_status_legacy", async () => {
    const rows = (await db.query(`select slug, test_status::text as s, test_status_legacy as l from public.products order by slug`)).rows;
    const got = Object.fromEntries(rows.map((x) => [x.slug, `${x.s}<-${x.l}`]));
    return r.equal(got, {
      "s-affiliate-ready": "research<-ready_for_test",
      "s-deleted-testing": "research<-testing",
      "s-failed": "failed<-failed",
      "s-ready_for_test": "research<-ready_for_test",
      "s-testing": "research<-testing",
      "s-under_research": "research<-under_research",
      "s-winner": "winner<-winner",
    }, "mapping");
  });
  await r.ok("type has exactly research, winner, failed and keeps its name", async () =>
    r.equal((await db.query(`select e.enumlabel from pg_enum e join pg_type t on t.oid = e.enumtypid
                              where t.typname = 'product_testing_status' order by e.enumsortorder`)).rows.map((x) => x.enumlabel),
      ["research", "winner", "failed"], "labels"));
  await r.ok("no leftover temporary type", async () =>
    r.equal(Number(await scalar(db, `select count(*) from pg_type where typname like 'product_testing_status_%'`)), 0, "types"));
  await r.ok("new products default to research", async () => {
    await insertProduct(db, { slug: "s-new", iso: "MR" });
    const v = await scalar(db, `select test_status::text from public.products where slug = 's-new'`);
    await db.query(`delete from public.products where slug = 's-new'`);
    return r.equal(v, "research", "default");
  });
  await r.fails("an old value is refused", () =>
    db.query(`update public.products set test_status = 'testing' where slug = 's-winner'`), "invalid input value");
  await r.ok("products_public keeps its columns, hides deleted rows, stays select-only", async () => {
    const hidden = Number(await scalar(db, `select count(*) from public.products_public where slug = 's-deleted-testing'`));
    const ro = await scalar(db, `select not has_table_privilege('anon', 'public.products_public', 'INSERT,UPDATE,DELETE')
                                    and has_table_privilege('anon', 'public.products_public', 'SELECT')`);
    const sameCols = JSON.stringify(JSON.parse(before).viewCols.map((c) => c.attname)) ===
      JSON.stringify(JSON.parse(afterUp).viewCols.map((c) => c.attname));
    return r.equal([hidden, ro, sameCols], [0, true, true], "view");
  });
  await r.ok("both test_status indexes survive", async () =>
    r.equal(Number(await scalar(db, `select count(*) from pg_indexes where tablename = 'products' and indexdef ilike '%test_status)%'`)) +
      Number(await scalar(db, `select count(*) from pg_indexes where tablename = 'products' and indexdef ilike '%test_status, created_at%'`)), 2, "indexes"));

  await db.exec(DOWN);
  await r.ok("down restores the exact pre-080 schema and data", async () => {
    const now = await snapshot(db);
    if (now !== before) throw new Error(`snapshot differs:\n${now}\n---\n${before}`);
    return true;
  });
  await db.exec(UP);
  await r.ok("up again gives the same result as the first up", async () => {
    const now = await snapshot(db);
    if (now !== afterUp) throw new Error("snapshot differs from the first up");
    return true;
  });
  await db.close();

  // Changes made after 080 survive the down migration.
  const db2 = await freshDb({ before: "080" });
  await seed(db2);
  await db2.exec(UP);
  await db2.query(`update public.products set test_status = 'winner' where slug = 's-testing'`);
  await db2.query(`update public.products set test_status = 'research' where slug = 's-failed'`);
  await insertProduct(db2, { slug: "s-created-after", iso: "MR" });
  await db2.exec(DOWN);
  await r.ok("down keeps statuses changed after 080; new or retested products become under_research", async () => {
    const rows = (await db2.query(`select slug, test_status::text as s from public.products order by slug`)).rows;
    const got = Object.fromEntries(rows.map((x) => [x.slug, x.s]));
    return r.equal(
      [got["s-testing"], got["s-failed"], got["s-created-after"], got["s-ready_for_test"], got["s-under_research"]],
      ["winner", "under_research", "under_research", "ready_for_test", "under_research"],
      "after down",
    );
  });
  await db2.close();

  return r.results;
}
