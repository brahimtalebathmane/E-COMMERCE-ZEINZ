import type { TransactionFilters, TransactionType } from "@/lib/treasury/data";

/** The transactions list filters live in the URL; these helpers read and write them. */

export const TRANSACTIONS_PAGE_SIZE = 50;

export const TRANSACTION_TYPES: readonly TransactionType[] = ["income", "expense", "settlement", "collection", "transfer", "adjustment"];
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const match = (value: unknown, re: RegExp): string | null => (typeof value === "string" && re.test(value) ? value : null);

/** A real calendar date: "2026-02-31" would make the database reject the whole query. */
function date(value: unknown): string | null {
  const v = match(value, ISO_DATE_RE);
  if (!v) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v) ? v : null;
}

/** Filters from the browser: anything malformed is dropped. */
export function cleanTransactionFilters(input: TransactionFilters): TransactionFilters {
  return {
    q: typeof input.q === "string" ? input.q.trim().slice(0, 120) || null : null,
    from: date(input.from),
    to: date(input.to),
    accountId: match(input.accountId, UUID_RE),
    categoryId: match(input.categoryId, UUID_RE),
    partyId: match(input.partyId, UUID_RE),
    settlementId: match(input.settlementId, UUID_RE),
    type: TRANSACTION_TYPES.find((t) => t === input.type) ?? null,
  };
}

type Params = Record<string, string | string[] | undefined>;

export function parseTransactionFilters(params: Params): TransactionFilters {
  const one = (key: string) => {
    const v = params[key];
    return Array.isArray(v) ? v[0] : v;
  };
  return cleanTransactionFilters({
    q: one("q"),
    from: one("from"),
    to: one("to"),
    accountId: one("account"),
    categoryId: one("category"),
    partyId: one("party"),
    settlementId: one("settlement"),
    type: one("type") as TransactionType | undefined,
  });
}

export function transactionFiltersQuery(f: TransactionFilters): string {
  const qs = new URLSearchParams();
  const set = (key: string, value: string | null | undefined) => {
    if (value) qs.set(key, value);
  };
  set("q", f.q);
  set("from", f.from);
  set("to", f.to);
  set("account", f.accountId);
  set("category", f.categoryId);
  set("party", f.partyId);
  set("settlement", f.settlementId);
  set("type", f.type);
  if (f.showDeleted) qs.set("deleted", "1");
  return qs.toString();
}

/** First and last day of a "YYYY-MM" month. */
export function monthBounds(month: string | null | undefined): { from: string; to: string } | null {
  if (!month || !MONTH_RE.test(month)) return null;
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, "0")}` };
}

/** The month a from/to pair covers exactly, if any. */
export function monthOfRange(from: string | null | undefined, to: string | null | undefined): string {
  const month = from?.slice(0, 7);
  const bounds = monthBounds(month);
  return month && bounds && bounds.from === from && bounds.to === to ? month : "";
}
