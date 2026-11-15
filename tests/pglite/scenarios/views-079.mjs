// 079: products_public and countries_public become read-only for anon/authenticated.
// Reproduces production's grants first: Supabase's default privileges give
// anon/authenticated every privilege on new relations in `public`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createReporter, freshDb, insertProduct, readMigration, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/079_public_views_select_only.down.sql");

async function asRole(db, role, sql) {
  await db.exec(`set role ${role}`);
  try {
    return await db.query(sql);
  } finally {
    await db.exec(`reset role`);
  }
}

export default async function run() {
  const r = createReporter("079 — public views read-only");
  const db = await freshDb({
    before: "079",
    beforeEach: async (file, d) => {
      if (file === "001_initial.sql") {
        await d.exec(`alter default privileges in schema public grant all on tables to anon, authenticated, service_role;`);
      }
    },
  });
  await insertProduct(db, { slug: "v79", iso: "MR", price: 100 });

  await r.ok("before 079: anon can update a product through products_public (the hole)", async () => {
    await asRole(db, "anon", `update public.products_public set price = 1 where slug = 'v79'`);
    r.equal(Number(await scalar(db, `select price from public.products where slug = 'v79'`)), 1, "price");
    await db.query(`update public.products set price = 100 where slug = 'v79'`);
  });

  await db.exec(readMigration("079_public_views_select_only.sql"));

  await r.fails("after 079: anon update on products_public refused", () =>
    asRole(db, "anon", `update public.products_public set price = 1 where slug = 'v79'`), "permission denied");
  await r.fails("after 079: anon delete on products_public refused", () =>
    asRole(db, "anon", `delete from public.products_public where slug = 'v79'`), "permission denied");
  await r.fails("after 079: authenticated update on products_public refused", () =>
    asRole(db, "authenticated", `update public.products_public set price = 1`), "permission denied");
  await r.fails("after 079: anon update on countries_public refused", () =>
    asRole(db, "anon", `update public.countries_public set currency = 'XXX'`), "permission denied");
  await r.fails("after 079: anon insert on countries_public refused", () =>
    asRole(db, "anon", `insert into public.countries_public (name_ar, name_fr, iso_code, currency) values ('x','x','XX','XXX')`),
    "permission denied");
  await r.ok("after 079: anon still reads both views", async () => {
    const p = await asRole(db, "anon", `select count(*)::int as n from public.products_public`);
    const c = await asRole(db, "anon", `select count(*)::int as n from public.countries_public`);
    return r.equal([p.rows[0].n > 0, c.rows[0].n > 0], [true, true], "rows visible");
  });
  await r.ok("price untouched by the refused writes", async () =>
    r.equal(Number(await scalar(db, `select price from public.products where slug = 'v79'`)), 100, "price"));

  await r.ok("079 down restores the old grants, then 079 up removes them again", async () => {
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    await asRole(db, "anon", `update public.products_public set price = price where slug = 'v79'`);
    await db.exec(readMigration("079_public_views_select_only.sql"));
    const ro = await scalar(db, `select not has_table_privilege('anon', 'public.products_public', 'INSERT,UPDATE,DELETE,TRUNCATE')
                                   and has_table_privilege('anon', 'public.products_public', 'SELECT')`);
    return r.equal(ro, true, "read-only again");
  });

  await db.close();
  return r.results;
}
