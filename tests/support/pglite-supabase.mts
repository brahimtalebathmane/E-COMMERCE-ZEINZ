/**
 * The few supabase-js calls the Edge Function stores make (rpc, insert,
 * update().eq(), storage upload), executed on a PGlite database built from
 * the real migrations. RPCs use Postgres named-argument notation, so any
 * function works without per-function code.
 */
import type { SupabaseLike } from "../../supabase/functions/_shared/supabase-stores.ts";

type Db = {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[]; fields: Array<{ name: string }> }>;
};

export type PgliteSupabaseHooks = {
  /** Throw to simulate a failing RPC. */
  beforeRpc?: (fn: string) => void;
  /** Throw to simulate a failing insert. */
  beforeInsert?: (table: string) => void;
};

function result(data: unknown, error: { message: string; code?: string } | null = null) {
  return { data, error };
}

async function guard<T>(fn: () => Promise<T>) {
  try {
    return result(await fn());
  } catch (error) {
    const e = error as { message: string; code?: string };
    return result(null, { message: e.message, code: e.code });
  }
}

const param = (v: unknown) => (v !== null && typeof v === "object" && !Array.isArray(v) ? JSON.stringify(v) : v);

export function pgliteSupabase(db: Db, hooks: PgliteSupabaseHooks = {}) {
  const uploads = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const client: SupabaseLike = {
    rpc(fn, args = {}) {
      return guard(async () => {
        hooks.beforeRpc?.(fn);
        if (!/^[a-z_][a-z0-9_]*$/.test(fn)) throw new Error("bad function name");
        const keys = Object.keys(args);
        const res = await db.query(
          `select * from public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")})`,
          keys.map((k) => param(args[k])),
        );
        const scalar = res.fields.length === 1 && res.fields[0].name === fn;
        return scalar ? (res.rows[0] as Record<string, unknown> | undefined)?.[fn] ?? null : res.rows;
      });
    },
    from(table) {
      return {
        /** select("a, alias:col->>key").eq / in / gte / not(col, "is", null) / order / limit — enough for the stores' reads. */
        select(columns: string) {
          // Each filter: SQL with "?" for its one parameter (none for "is not null").
          const filters: Array<{ sql: string; value?: unknown }> = [];
          let limit: number | null = null;
          let orderBy = "";
          const ref = (c: string) => {
            const m = /^([a-z_][a-z0-9_]*)(?:->>([a-z_][a-z0-9_]*))?$/.exec(c.trim());
            if (!m) throw new Error(`unsupported column ${c}`);
            return m[2] ? `${m[1]}->>'${m[2]}'` : m[1];
          };
          const list = columns
            .split(",")
            .map((part) => {
              const [alias, col] = part.includes(":") ? part.split(":") : [null, part];
              return alias ? `${ref(col)} as ${alias.trim()}` : ref(col);
            })
            .join(", ");
          const run = () =>
            guard(async () => {
              const values: unknown[] = [];
              const parts = filters.map((f) => {
                if (!("value" in f)) return f.sql;
                values.push(f.value);
                return f.sql.replace("?", `$${values.length}`);
              });
              const where = parts.length ? ` where ${parts.join(" and ")}` : "";
              const res = await db.query(`select ${list} from public.${table}${where}${orderBy}${limit === null ? "" : ` limit ${limit}`}`, values);
              return res.rows;
            });
          const builder = {
            eq(column: string, value: unknown) {
              filters.push({ sql: `${ref(column)} = ?`, value });
              return builder;
            },
            in(column: string, values: unknown[]) {
              filters.push({ sql: `${ref(column)}::text = any(?::text[])`, value: values.map(String) });
              return builder;
            },
            gte(column: string, value: unknown) {
              filters.push({ sql: `${ref(column)} >= ?`, value });
              return builder;
            },
            not(column: string, op: string, value: unknown) {
              if (op !== "is" || value !== null) throw new Error("only not(col, 'is', null) is supported");
              filters.push({ sql: `${ref(column)} is not null` });
              return builder;
            },
            is(column: string, value: null) {
              if (value !== null) throw new Error("only is(col, null) is supported");
              filters.push({ sql: `${ref(column)} is null` });
              return builder;
            },
            order(column: string, opts?: { ascending?: boolean }) {
              orderBy = ` order by ${ref(column)} ${opts?.ascending === false ? "desc" : "asc"}`;
              return builder;
            },
            limit(n: number) {
              limit = Math.max(0, Math.floor(n));
              return builder;
            },
            then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
              return run().then(onFulfilled, onRejected);
            },
          };
          return builder as never;
        },
        insert(values) {
          return guard(async () => {
            hooks.beforeInsert?.(table);
            const cols = Object.keys(values);
            await db.query(
              `insert into public.${table} (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
              cols.map((c) => param(values[c])),
            );
            return null;
          });
        },
        update(values) {
          const filters: Array<[string, unknown]> = [];
          const run = () =>
            guard(async () => {
              const cols = Object.keys(values);
              const set = cols.map((c, i) => `${c} = $${i + 1}`).join(", ");
              const where = filters.map(([c], i) => `${c} = $${cols.length + i + 1}`).join(" and ");
              await db.query(`update public.${table} set ${set} where ${where}`, [
                ...cols.map((c) => param(values[c])),
                ...filters.map(([, v]) => v),
              ]);
              return null;
            });
          const builder = {
            eq(column: string, value: unknown) {
              filters.push([column, value]);
              return builder;
            },
            is() {
              return builder;
            },
            then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
              return run().then(onFulfilled, onRejected);
            },
          };
          return builder as never;
        },
      };
    },
    storage: {
      from(bucket) {
        return {
          upload(path, body, options) {
            uploads.set(`${bucket}/${path}`, { bytes: body, contentType: options.contentType });
            return Promise.resolve(result({ path }));
          },
        };
      },
    },
  };
  return { client, uploads };
}
