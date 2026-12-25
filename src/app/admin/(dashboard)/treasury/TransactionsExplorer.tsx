"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import { AdminButton, AdminCard, AdminInput, AdminSelect } from "@/components/admin/ui";
import type {
  TransactionFilters,
  TransactionPage,
  TransactionType,
  TreasuryAccount,
  TreasuryCategory,
  TreasuryParty,
  TreasuryTransaction,
} from "@/lib/treasury/data";
import { monthBounds, monthOfRange, TRANSACTION_TYPES, transactionFiltersQuery } from "@/lib/treasury/filters";
import { loadMoreTransactionsAction } from "./actions";
import { TransactionsTable } from "./TransactionsTable";

const t = a.treasury.search;
const PATH = "/admin/treasury/transactions";
const TYPING_DELAY_MS = 350;

/**
 * Search and filters over every treasury transaction. The filters live in the
 * URL and the server runs the search; this component only edits the URL and
 * appends further pages.
 */
export function TransactionsExplorer({
  page,
  filters,
  accounts,
  categories,
  parties,
  isOwner,
}: {
  page: TransactionPage;
  filters: TransactionFilters;
  accounts: TreasuryAccount[];
  categories: TreasuryCategory[];
  parties: TreasuryParty[];
  isOwner: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [form, setForm] = useState(filters);
  const query = transactionFiltersQuery(filters);
  const [pushed, setPushed] = useState(query);
  const [seen, setSeen] = useState({ page, query });
  const [extra, setExtra] = useState<TreasuryTransaction[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [loading, setLoading] = useState(false);
  const [exhausted, setExhausted] = useState(false);

  // New server data (a search, or a refresh after an edit): drop the appended pages.
  if (seen.page !== page) {
    setSeen({ page, query });
    setExtra([]);
    setExhausted(false);
    if (seen.query !== query) setShowAll(false);
    // The URL changed from outside (back button, settlement link): follow it.
    if (query !== pushed) {
      setPushed(query);
      setForm(filters);
    }
  }

  const ids = new Set(page.rows.map((r) => r.id));
  const rows = [...page.rows, ...extra.filter((r) => !ids.has(r.id))];
  const more = !exhausted && rows.length < page.count;

  const formQuery = transactionFiltersQuery({ ...form, q: form.q?.trim() || null });
  useEffect(() => {
    if (formQuery === pushed) return;
    const timer = setTimeout(() => {
      setPushed(formQuery);
      startTransition(() => router.replace(formQuery ? `${PATH}?${formQuery}` : PATH, { scroll: false }));
    }, TYPING_DELAY_MS);
    return () => clearTimeout(timer);
  }, [formQuery, pushed, router]);

  const currentPage = useRef(page);
  useEffect(() => {
    currentPage.current = page;
  }, [page]);

  const offset = page.rows.length + extra.length;
  const loadMore = useCallback(async () => {
    setLoading(true);
    try {
      const res = await loadMoreTransactionsAction(filters, offset);
      if (currentPage.current !== page) return; // another search finished meanwhile
      if (!res.ok) throw new Error(res.error);
      if (res.rows.length === 0) setExhausted(true);
      setExtra((cur) => {
        const known = new Set(cur.map((r) => r.id));
        return [...cur, ...res.rows.filter((r) => !known.has(r.id))];
      });
    } catch (e) {
      setShowAll(false);
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [filters, offset, page]);

  // "Show all": the next page loads each time the end of the list comes near.
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!showAll || !more || loading || !el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadMore();
      },
      { rootMargin: "600px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [showAll, more, loading, loadMore]);

  const set = (patch: TransactionFilters) => setForm((cur) => ({ ...cur, ...patch }));
  const busy = pending || formQuery !== query;
  const [filtersOpen, setFiltersOpen] = useState(false);
  const activeFilters = (["from", "to", "type", "accountId", "partyId", "categoryId"] as const).filter((k) => Boolean(form[k])).length;

  return (
    <>
      <AdminCard>
        <div className="space-y-3">
          <AdminInput
            label={t.label}
            type="search"
            enterKeyHint="search"
            placeholder={t.placeholder}
            maxLength={120}
            value={form.q ?? ""}
            onChange={(e) => set({ q: e.target.value })}
          />
          <button
            type="button"
            className="admin-chip w-full justify-center md:hidden"
            data-active={activeFilters > 0 ? "true" : undefined}
            aria-expanded={filtersOpen}
            onClick={() => setFiltersOpen((v) => !v)}
          >
            {filtersOpen ? "إخفاء الفلاتر" : "فلترة"}
            {activeFilters > 0 ? <span className="admin-chip-count">{activeFilters}</span> : null}
          </button>
          <div className={`${filtersOpen ? "grid" : "hidden"} grid-cols-2 gap-3 md:grid lg:grid-cols-4`}>
            <AdminInput
              label={t.month}
              type="month"
              dir="ltr"
              value={monthOfRange(form.from, form.to)}
              onChange={(e) => set(monthBounds(e.target.value) ?? { from: null, to: null })}
            />
            <AdminInput label={a.treasury.filters.from} type="date" dir="ltr" value={form.from ?? ""} onChange={(e) => set({ from: e.target.value || null })} />
            <AdminInput label={a.treasury.filters.to} type="date" dir="ltr" value={form.to ?? ""} onChange={(e) => set({ to: e.target.value || null })} />
            <AdminSelect label={t.type} value={form.type ?? ""} onChange={(e) => set({ type: (e.target.value || null) as TransactionType | null })}>
              <option value="">{a.treasury.filters.all}</option>
              {TRANSACTION_TYPES.map((k) => (
                <option key={k} value={k}>
                  {t.types[k]}
                </option>
              ))}
            </AdminSelect>
            <AdminSelect label={a.treasury.account} value={form.accountId ?? ""} onChange={(e) => set({ accountId: e.target.value || null })}>
              <option value="">{a.treasury.filters.all}</option>
              {accounts.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </AdminSelect>
            <AdminSelect label={a.treasury.colParty} value={form.partyId ?? ""} onChange={(e) => set({ partyId: e.target.value || null })}>
              <option value="">{a.treasury.filters.all}</option>
              {parties.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </AdminSelect>
            <AdminSelect label={a.treasury.category} value={form.categoryId ?? ""} onChange={(e) => set({ categoryId: e.target.value || null })}>
              <option value="">{a.treasury.filters.all}</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.parentId ? `— ${c.name}` : c.name}
                </option>
              ))}
            </AdminSelect>
            <div className="flex items-end">
              <AdminButton variant="ghost" className="w-full" disabled={!formQuery} onClick={() => setForm({})}>
                {a.treasury.filters.reset}
              </AdminButton>
            </div>
          </div>
          {form.settlementId ? (
            <p className="flex flex-wrap items-center gap-3 text-sm font-semibold">
              {t.settlementOnly.replace("{id}", form.settlementId.slice(0, 8).toUpperCase())}
              <button type="button" className="min-h-[44px] text-brand" onClick={() => set({ settlementId: null })}>
                {a.treasury.filters.reset}
              </button>
            </p>
          ) : null}
        </div>
      </AdminCard>

      <AdminCard noPadding title={filters.showDeleted ? `${a.treasury.nav.transactions} · ${a.owner.deletedBadge}` : a.treasury.nav.transactions}>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 px-4 py-3 text-sm" aria-live="polite">
          <span className="font-bold">{busy ? t.searching : t.count.replace("{count}", page.count.toLocaleString("en-US"))}</span>
          <span>
            {t.sum}:{" "}
            <span dir="ltr" className={`font-bold tabular-nums ${page.sum < 0 ? "text-danger" : "text-success"}`}>
              {formatMoney(page.sum, "MRU")}
            </span>
          </span>
          <span className="text-xs text-muted">
            {t.sumIn} <span dir="ltr">{formatMoney(page.sumIn, "MRU")}</span> · {t.sumOut} <span dir="ltr">{formatMoney(page.sumOut, "MRU")}</span>
          </span>
          {isOwner ? (
            <button
              type="button"
              className="min-h-[44px] text-[15px] font-semibold text-brand sm:ms-auto"
              onClick={() => set({ showDeleted: !form.showDeleted })}
            >
              {form.showDeleted ? a.owner.hideDeleted : a.owner.showDeleted}
            </button>
          ) : null}
        </div>

        <div className={busy ? "opacity-60 transition-opacity" : ""}>
          {rows.length === 0 ? (
            <p className="p-4 text-sm text-muted">{query ? t.noResults : a.treasury.noTransactions}</p>
          ) : (
            <TransactionsTable rows={rows} canReverse={isOwner} owner={isOwner ? { accounts, categories, parties } : undefined} />
          )}
        </div>

        {rows.length > 0 ? (
          <div ref={sentinel} className="flex flex-wrap items-center justify-center gap-3 p-4 text-sm">
            <span className="text-muted">
              {t.shown.replace("{shown}", rows.length.toLocaleString("en-US")).replace("{count}", page.count.toLocaleString("en-US"))}
            </span>
            {more && !showAll ? (
              <>
                <AdminButton variant="ghost" disabled={loading || busy} onClick={() => void loadMore()}>
                  {loading ? t.loadingMore : t.loadMore}
                </AdminButton>
                <AdminButton variant="ghost" disabled={loading || busy} onClick={() => setShowAll(true)}>
                  {t.showAll}
                </AdminButton>
              </>
            ) : null}
            {more && showAll ? <span className="text-muted">{t.loadingMore}</span> : null}
          </div>
        ) : null}
      </AdminCard>
    </>
  );
}
