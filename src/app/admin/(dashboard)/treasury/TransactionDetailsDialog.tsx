"use client";

import { ZeinaLoader } from "@/components/ZeinaLoader";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import { formatDateAr, formatDateTimeAr } from "@/lib/format-date";
import type { LinkedTransaction, TransactionDetails } from "@/lib/treasury/data";
import { transactionDetailsAction } from "./actions";

const t = a.treasury.details;
const mru = (n: number) => formatMoney(n, "MRU");
const shortId = (id: string) => id.slice(0, 8).toUpperCase();

/** Everything about one transaction. Linked transactions open in the same dialog. */
export function TransactionDetailsDialog({
  transactionId,
  isOwner,
  onClose,
}: {
  transactionId: string;
  isOwner: boolean;
  onClose: () => void;
}) {
  const [id, setId] = useState(transactionId);
  const [loaded, setLoaded] = useState<{ id: string; details?: TransactionDetails; error?: string } | null>(null);
  const current = loaded?.id === id ? loaded : null;

  useEffect(() => {
    let live = true;
    transactionDetailsAction(id)
      .then((res) => {
        if (live) setLoaded(res.ok ? { id, details: res.details } : { id, error: res.error });
      })
      .catch((e: unknown) => {
        if (live) setLoaded({ id, error: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      live = false;
    };
  }, [id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose]);

  return createPortal(
    <div className="admin-shell fixed inset-0 z-[100] flex items-end justify-center sm:items-center sm:p-4" dir="rtl" lang="ar">
      <button type="button" aria-label={t.close} className="absolute inset-0 bg-[var(--overlay)]" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t.title}
        className="relative flex max-h-[92dvh] w-full flex-col rounded-t-[22px] bg-[var(--background)] shadow-[var(--admin-shadow-lg)] sm:max-w-xl sm:rounded-[22px]"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 px-4 pb-2 pt-3">
          <p className="text-[17px] font-semibold">{t.title}</p>
          <button type="button" autoFocus className="min-h-[44px] px-1 text-[15px] font-semibold text-[var(--accent)]" onClick={onClose}>
            {t.close}
          </button>
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 pb-[max(env(safe-area-inset-bottom),1rem)]">
          {!current ? <ZeinaLoader size="sm" /> : null}
          {current?.error ? <p className="admin-alert-error">{current.error}</p> : null}
          {current?.details ? <Details d={current.details} isOwner={isOwner} onOpen={setId} /> : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function Section({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="rounded-[14px] bg-[var(--card)] px-4 py-2">
      {title ? <h3 className="pt-1 text-[13px] font-semibold text-[var(--muted)]">{title}</h3> : null}
      <dl className="divide-y divide-[var(--admin-border)]">{children}</dl>
    </section>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  if (children == null || children === "" || children === false) return null;
  return (
    <div className="flex items-start justify-between gap-4 py-2 text-sm">
      <dt className="shrink-0 text-[var(--muted)]">{label}</dt>
      <dd className="min-w-0 break-words text-end font-medium">{children}</dd>
    </div>
  );
}

function Money({ value }: { value: number }) {
  return (
    <span dir="ltr" className="tabular-nums">
      {mru(value)}
    </span>
  );
}

const whoWhen = (at: string | null, name: string | null) =>
  at ? t.by.replace("{date}", formatDateTimeAr(at)).replace("{name}", name ?? t.system) : null;

function Details({ d, isOwner, onOpen }: { d: TransactionDetails; isOwner: boolean; onOpen: (id: string) => void }) {
  const o = d.order;
  // The station fee is a part of the order's delivery cost, not an extra.
  const station = o ? Math.min(o.station_fee ?? 0, o.delivery_cost ?? 0) : 0;
  const statusLabel = o ? a.orderStatus[o.status as keyof typeof a.orderStatus] ?? o.status : "";
  const linked: [string, LinkedTransaction | null][] = [
    [t.reverses, d.reverses],
    [t.reversedBy, d.reversed_by],
    [t.transferTo, d.transfer],
  ];
  const hasLinks = linked.some(([, l]) => l);

  return (
    <>
      <div className="py-1 text-center">
        <p className={`text-3xl font-bold tabular-nums ${d.amount < 0 ? "text-[var(--danger)]" : "text-[var(--success)]"}`} dir="ltr">
          {mru(d.amount)}
        </p>
        <p className="mt-1 text-sm text-[var(--muted)]">{d.category_name}</p>
      </div>

      {(o && !o.deleted) || d.purchase ? (
        <div className="flex flex-wrap gap-2">
          {o && !o.deleted ? (
            <Link href={`/admin/orders?open=${o.id}`} className="admin-btn-primary flex min-h-[48px] flex-1 items-center justify-center">
              {t.openOrder}
            </Link>
          ) : null}
          {d.purchase ? (
            <Link
              href={isOwner ? `/admin/inventory/restock/${d.purchase.id}` : `/admin/inventory?purchase=${d.purchase.id}`}
              className="admin-btn-primary flex min-h-[48px] flex-1 items-center justify-center"
            >
              {t.openPurchase}
            </Link>
          ) : null}
        </div>
      ) : null}

      <Section>
        <Row label={t.direction}>{a.treasury.directions[d.direction]}</Row>
        <Row label={t.kind}>{a.treasury.kinds[d.kind] || t.kindNormal}</Row>
        <Row label={t.orderRole}>{d.order_role ? a.owner.orderRoles[d.order_role] : null}</Row>
        <Row label={a.treasury.category}>{d.category_name}</Row>
        <Row label={a.treasury.account}>{d.account_name}</Row>
        <Row label={a.treasury.colParty}>
          {d.party_id ? (
            <Link href={`/admin/treasury/parties/${d.party_id}`} className="text-[var(--accent)] hover:underline">
              {d.party_name}
            </Link>
          ) : null}
        </Row>
        <Row label={a.treasury.date}>{formatDateAr(d.occurred_on)}</Row>
        <Row label={a.treasury.note}>{d.note}</Row>
        <Row label={t.createdAt}>{whoWhen(d.created_at, d.created_by)}</Row>
        <Row label={t.editedAt}>{whoWhen(d.edited_at, d.edited_by)}</Row>
        <Row label={t.deletedAt}>{whoWhen(d.deleted_at, d.deleted_by)}</Row>
      </Section>

      {d.receiptUrl ? (
        <Section title={t.receipt}>
          <a href={d.receiptUrl} target="_blank" rel="noopener noreferrer" className="block py-2 text-sm font-semibold text-[var(--accent)]">
            {/\.pdf$/i.test(d.receipt_path ?? "") ? null : (
              // eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL of a private bucket
              <img src={d.receiptUrl} alt={t.receipt} className="mb-2 max-h-72 w-full rounded-lg object-contain" />
            )}
            {a.treasury.receiptView}
          </a>
        </Section>
      ) : null}

      {o ? (
        <Section title={t.order}>
          <Row label={t.orderCode}>
            <span dir="ltr" className="font-mono">
              #{o.code}
            </span>
          </Row>
          <Row label={t.items}>
            {o.items.map((i, n) => (
              <span key={n} className="block">
                {i.name} × <span dir="ltr">{i.quantity}</span>
              </span>
            ))}
          </Row>
          <Row label={t.salePrice}>
            <span dir="ltr">{formatMoney(Number(o.total_price), o.currency)}</span>
          </Row>
          <Row label={t.deliveryFee}>{o.delivery_cost == null ? a.treasury.feeMissing : <Money value={o.delivery_cost - station} />}</Row>
          <Row label={t.stationFee}>
            <Money value={o.station_fee ?? 0} />
          </Row>
          <Row label={t.agentFees}>{o.delivery_cost != null && station > 0 ? <Money value={o.delivery_cost} /> : null}</Row>
          <Row label={t.customer}>{o.customer_name}</Row>
          <Row label={t.area}>{o.area}</Row>
          <Row label={t.agent}>{o.agent_name}</Row>
          <Row label={t.status}>{o.deleted ? `${statusLabel} · ${t.orderDeleted}` : statusLabel}</Row>
        </Section>
      ) : null}

      {d.settlement ? (
        <Section title={t.settlement}>
          <div className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
            <span>
              {t.settlementLine
                .replace("{id}", shortId(d.settlement.id))
                .replace("{date}", formatDateAr(d.settlement.settled_on))
                .replace("{name}", d.settlement.party_name)}
              {d.settlement.voided ? <span className="text-[var(--danger)]"> · {a.treasury.voided}</span> : null}
            </span>
            <a href={`/admin/treasury/transactions?settlement=${d.settlement.id}`} className="min-h-[44px] content-center font-semibold text-[var(--accent)]">
              {t.openSettlement}
            </a>
          </div>
          <Row label={a.treasury.collected}>
            <Money value={d.settlement.collected} />
          </Row>
          <Row label={a.treasury.fees}>
            <Money value={d.settlement.fees} />
          </Row>
          <Row label={a.treasury.received}>
            <Money value={d.settlement.received} />
          </Row>
        </Section>
      ) : null}

      {d.purchase ? (
        <Section title={t.purchase}>
          <Row label={t.supplier}>{d.purchase.supplier}</Row>
          <Row label={a.treasury.date}>{formatDateAr(d.purchase.purchased_on)}</Row>
          {d.purchase.lines.map((l, n) => (
            <Row key={n} label={l.name}>
              <span dir="ltr">
                {l.quantity} × {mru(l.unit_cost)}
              </span>
            </Row>
          ))}
          <Row label={a.inventory.extraCosts}>{d.purchase.extra_costs > 0 ? <Money value={d.purchase.extra_costs} /> : null}</Row>
        </Section>
      ) : null}

      {hasLinks ? (
        <Section title={t.links}>
          {linked.map(([label, l]) =>
            l ? (
              <button
                key={label}
                type="button"
                onClick={() => onOpen(l.id)}
                className="flex min-h-[44px] w-full items-center justify-between gap-3 py-2 text-start text-sm font-semibold text-[var(--accent)]"
              >
                <span>{label}</span>
                <span className="text-end">
                  <Money value={l.amount} /> · {l.account_name} · {formatDateAr(l.occurred_on)}
                </span>
              </button>
            ) : null,
          )}
        </Section>
      ) : null}

      <section className="rounded-[14px] bg-[var(--card)] px-4 py-2">
        <h3 className="pt-1 text-[13px] font-semibold text-[var(--muted)]">{t.audit}</h3>
        {d.audit.length === 0 ? <p className="py-2 text-sm text-[var(--muted)]">—</p> : null}
        <ul className="divide-y divide-[var(--admin-border)]">
          {d.audit.map((e, n) => (
            <li key={n} className="py-2 text-sm">
              <span className="font-semibold">{t.auditActions[e.action as keyof typeof t.auditActions] ?? e.action}</span>{" "}
              <span className="text-xs text-[var(--muted)]">{whoWhen(e.at, e.by)}</span>
              {e.changes?.map((c) => (
                <p key={c.field} className="mt-1 text-xs">
                  {FIELD_LABELS[c.field] ?? c.field}: <span className="text-[var(--muted)] line-through">{auditValue(c.field, c.from)}</span> ←{" "}
                  <span className="font-semibold">{auditValue(c.field, c.to)}</span>
                </p>
              ))}
              {e.reason ? (
                <p className="mt-1 text-xs text-[var(--muted)]">
                  {a.treasury.reason}: {e.reason}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

const f = a.owner.fields;
const FIELD_LABELS: Record<string, string> = {
  amount: f.amount,
  occurred_on: f.date,
  account_id: f.account,
  category_id: f.category,
  party_id: f.party,
  note: f.note,
  receipt_path: f.receipt,
  kind: f.kind,
  order_id: f.orderId,
  order_role: f.orderRole,
};

function auditValue(field: string, value: string | null): string {
  if (!value) return a.treasury.none;
  if (field === "amount") return mru(Number(value));
  if (field === "kind") return a.treasury.kinds[value as keyof typeof a.treasury.kinds] || t.kindNormal;
  if (field === "order_role") return a.owner.orderRoles[value as "sale" | "delivery_fee"] ?? value;
  if (field === "receipt_path") return "✓";
  return value;
}
