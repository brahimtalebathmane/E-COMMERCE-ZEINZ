// 096: customer phone functions are service-role only; six functions get search_path=public; reversible.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createReporter, freshDb, readMigration, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/096_lock_marketing_audience_functions.down.sql");

const FNS = ["public.marketing_audience_confirmed(uuid, uuid)", "public.marketing_shipped_phones(uuid[])"];
const PINNED = [
  "enforce_product_brand_identity",
  "inventory_settings_immutable",
  "forbid_update_delete",
  "treasury_today",
  "set_updated_at",
  "is_owner_edit",
];

async function execFlags(db) {
  const out = [];
  for (const fn of FNS) {
    for (const role of ["anon", "authenticated", "service_role"]) {
      out.push(await scalar(db, `select has_function_privilege($1, to_regprocedure($2), 'EXECUTE')`, [role, fn]));
    }
  }
  return out;
}

async function pinnedCount(db) {
  return Number(
    await scalar(
      db,
      `select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = any($1) and 'search_path=public' = any(coalesce(p.proconfig, '{}'))`,
      [PINNED],
    ),
  );
}

export default async function run() {
  const r = createReporter("096 — lock marketing audience functions");
  const db = await freshDb();

  await r.ok("anon and authenticated cannot execute; service_role can", async () =>
    r.equal(await execFlags(db), [false, false, true, false, false, true], "execute flags"),
  );

  await r.ok("six functions have search_path=public", async () => r.equal(await pinnedCount(db), 6, "pinned"));

  await r.ok("functions still work: treasury_today", async () => {
    const today = await scalar(db, `select public.treasury_today() is not null`);
    return r.equal(today, true, "treasury_today");
  });

  await r.ok("rollback restores the grants and clears search_path; re-apply works", async () => {
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    const after = [await execFlags(db), await pinnedCount(db)];
    await db.exec(readMigration("096_lock_marketing_audience_functions.sql"));
    const again = [await execFlags(db), await pinnedCount(db)];
    return r.equal(
      [after, again],
      [
        [[true, true, true, true, true, true], 0],
        [[false, false, true, false, false, true], 6],
      ],
      "down/up",
    );
  });

  return r.results;
}
