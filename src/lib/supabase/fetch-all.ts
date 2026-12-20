import "server-only";

/**
 * PostgREST caps a response at `db-max-rows` (1000 by default) and gives no
 * signal that it truncated. Anything that must be COMPLETE to be correct —
 * every row feeding a profit total — has to be read in explicit ranges.
 */
const PAGE_SIZE = 1000;
/** Refuse to spin forever if a query somehow never terminates. */
const MAX_PAGES = 100;
/** Pages read at once after the first full page. */
const PARALLEL_PAGES = 3;

type PageResult<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>;

/** Minimal shape a Supabase query builder must support for paginated reads. */
type OrderedQuery<T> = {
  order: (column: string, opts: { ascending: boolean }) => OrderedQuery<T>;
  range: (from: number, to: number) => PageResult<T>;
};

type RangeableQuery<T> = {
  order: (column: string, opts: { ascending: boolean }) => OrderedQuery<T>;
};

/**
 * Reads every row of `build()` in pages of PAGE_SIZE.
 *
 * `orderColumns` must identify a row UNIQUELY (a primary key, or a column
 * list that forms one). Paging is by offset, and Postgres doesn't keep ties in
 * the same order from one page query to the next — ordering by a non-unique
 * column alone (e.g. `date` on a per-product, per-day table) can return a row
 * on two pages or on none, double-counting or dropping it from a total.
 */
export async function fetchAllRows<T>(
  build: () => RangeableQuery<T>,
  orderColumns: string | readonly [string, ...string[]],
): Promise<{ rows: T[]; error: string | null; truncated: boolean }> {
  const columns: readonly string[] = typeof orderColumns === "string" ? [orderColumns] : orderColumns;
  const readPage = (page: number) => {
    const from = page * PAGE_SIZE;
    let query = build().order(columns[0], { ascending: true });
    for (const column of columns.slice(1)) {
      query = query.order(column, { ascending: true });
    }
    return query.range(from, from + PAGE_SIZE - 1);
  };
  const rows: T[] = [];
  // Page 0 alone (most reads fit in it); after a full page, the next pages are
  // read PARALLEL_PAGES at a time and appended in page order — the same rows
  // in the same order as reading them one by one, with fewer round trips.
  let page = 0;
  while (page < MAX_PAGES) {
    const wave = page === 0 ? 1 : Math.min(PARALLEL_PAGES, MAX_PAGES - page);
    const results = await Promise.all(Array.from({ length: wave }, (_, i) => readPage(page + i)));
    for (const { data, error } of results) {
      if (error) return { rows, error: error.message, truncated: false };
      const batch = data ?? [];
      rows.push(...batch);
      if (batch.length < PAGE_SIZE) return { rows, error: null, truncated: false };
    }
    page += wave;
  }
  return { rows, error: null, truncated: true };
}
