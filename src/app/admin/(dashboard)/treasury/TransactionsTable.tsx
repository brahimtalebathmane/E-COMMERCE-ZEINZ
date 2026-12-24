"use client";

import { useRouter } from "next/navigation";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import { formatDateAr } from "@/lib/format-date";
import {
  AdminButton,
  AdminInput,
  AdminSheet,
  AdminSheetActions,
  AdminTable,
  AdminTableBody,
  AdminTableHead,
  AdminTd,
  AdminTh,
} from "@/components/admin/ui";
import type { TreasuryTransaction } from "@/lib/treasury/data";
import { reverseTransactionAction } from "./actions";
import { OwnerTransactionEditor, type OwnerTreasuryOptions } from "./OwnerTransactionEditor";
import dynamic from "next/dynamic";

// The details dialog (and the owner's editor inside it) loads on first open only.
const TransactionDetailsDialog = dynamic(
  () => import("./TransactionDetailsDialog").then((m) => m.TransactionDetailsDialog),
  { ssr: false },
);

export function TransactionsTable({
  rows,
  canReverse,
  owner,
}: {
  rows: TreasuryTransaction[];
  /** Owner only (116). */
  canReverse: boolean;
  /** Owner only: edit / delete / restore any row. */
  owner?: OwnerTreasuryOptions;
}) {
  const router = useRouter();
  const [reversing, setReversing] = useState<TreasuryTransaction | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [editing, setEditing] = useState<TreasuryTransaction | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const closeDetails = useCallback(() => setOpenId(null), []);

  async function confirmReverse() {
    if (!reversing || busy || sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const res = await reverseTransactionAction(reversing.id, reason);
      if (!res.ok) throw new Error(res.error);
      toast.success(a.treasury.saved);
      setReversing(null);
      setReason("");
      router.refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  if (rows.length === 0) {
    return <p className="p-4 text-sm text-[var(--muted)]">{a.treasury.noTransactions}</p>;
  }

  const reversibleOf = (t: TreasuryTransaction) =>
    !t.deletedAt && canReverse && t.kind !== "reversal" && !t.isReversed && !t.settlementId && !t.stockPurchaseId;

  const actionsOf = (t: TreasuryTransaction, phone: boolean) => {
    const cls = phone
      ? "inline-flex min-h-[44px] items-center rounded-xl bg-[var(--fill)] px-3 text-xs font-semibold"
      : "me-3 min-h-[44px] text-xs font-semibold underline-offset-2 hover:underline";
    return (
      <>
        <button type="button" onClick={() => setOpenId(t.id)} className={`${cls} text-[var(--accent)]`}>
          {a.treasury.details.open}
        </button>
        {owner ? (
          <button type="button" onClick={() => setEditing(t)} className={`${cls} text-[var(--accent)]`}>
            {t.deletedAt ? a.owner.restore : a.owner.edit}
          </button>
        ) : null}
        {reversibleOf(t) ? (
          <button
            type="button"
            onClick={() => setReversing(t)}
            className={phone ? `${cls} text-[var(--danger)]` : "text-xs font-semibold text-[var(--danger)] underline-offset-2 hover:underline"}
          >
            {a.treasury.reverse}
          </button>
        ) : null}
      </>
    );
  };

  return (
    <>
      {/* Phones: one card per transaction with every column and action of the table. */}
      <ul className="divide-y divide-[var(--admin-border)] md:hidden">
        {rows.map((t) => {
          const kindLabel = a.treasury.kinds[t.kind];
          return (
            <li
              key={t.id}
              className={`cursor-pointer px-4 py-3 ${t.isReversed || t.deletedAt ? "opacity-60" : ""}`}
              onClick={(e) => {
                if (!(e.target as HTMLElement).closest("a, button")) setOpenId(t.id);
              }}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <p className="break-words text-sm font-semibold">
                    {t.categoryName}
                    {kindLabel ? <span className="font-normal text-[var(--muted)]"> · {kindLabel}</span> : null}
                  </p>
                  <p className="mt-0.5 break-words text-xs text-[var(--muted)]">
                    {formatDateAr(t.occurredOn)} · {t.accountName} · {t.partyName ?? a.treasury.none}
                  </p>
                </div>
                <span
                  className={`shrink-0 text-sm font-bold tabular-nums ${t.amount < 0 ? "text-[var(--danger)]" : "text-[var(--success)]"}`}
                  dir="ltr"
                >
                  {formatMoney(t.amount, "MRU")}
                </span>
              </div>
              <div className="mt-1 break-words text-xs">
                <TxDetails t={t} />
              </div>
              <div className="mt-2 flex flex-wrap gap-2">{actionsOf(t, true)}</div>
            </li>
          );
        })}
      </ul>

      <div className="hidden md:block">
      <AdminTable>
        <AdminTableHead>
          <tr>
            <AdminTh>{a.treasury.colDate}</AdminTh>
            <AdminTh>{a.treasury.colAccount}</AdminTh>
            <AdminTh>{a.treasury.colCategory}</AdminTh>
            <AdminTh>{a.treasury.colParty}</AdminTh>
            <AdminTh align="end">{a.treasury.colAmount}</AdminTh>
            <AdminTh>{a.treasury.colDetails}</AdminTh>
            <AdminTh align="end">{a.treasury.colActions}</AdminTh>
          </tr>
        </AdminTableHead>
        <AdminTableBody>
          {rows.map((t) => {
            const kindLabel = a.treasury.kinds[t.kind];
            return (
              <tr
                key={t.id}
                className={`admin-table-row cursor-pointer ${t.isReversed || t.deletedAt ? "opacity-60" : ""}`}
                onClick={(e) => {
                  // The row opens the details; its own links and buttons keep their action.
                  if (!(e.target as HTMLElement).closest("a, button")) setOpenId(t.id);
                }}
              >
                <AdminTd className="whitespace-nowrap text-xs">{formatDateAr(t.occurredOn)}</AdminTd>
                <AdminTd className="text-xs">{t.accountName}</AdminTd>
                <AdminTd className="text-xs">
                  {t.categoryName}
                  {kindLabel ? <span className="text-[var(--muted)]"> · {kindLabel}</span> : null}
                </AdminTd>
                <AdminTd className="text-xs">{t.partyName ?? a.treasury.none}</AdminTd>
                <AdminTd align="end" mono>
                  <span className={t.amount < 0 ? "text-[var(--danger)]" : "text-[var(--success)]"} dir="ltr">
                    {formatMoney(t.amount, "MRU")}
                  </span>
                </AdminTd>
                <AdminTd className="max-w-[18rem] text-xs">
                  <TxDetails t={t} />
                </AdminTd>
                <AdminTd align="end">
                  {actionsOf(t, false)}
                </AdminTd>
              </tr>
            );
          })}
        </AdminTableBody>
      </AdminTable>
      </div>

      {openId ? (
        <TransactionDetailsDialog key={openId} transactionId={openId} isOwner={Boolean(owner)} onClose={closeDetails} />
      ) : null}

      {editing && owner ? (
        <OwnerTransactionEditor key={editing.id} txn={editing} rows={rows} options={owner} onClose={() => setEditing(null)} />
      ) : null}

      {reversing ? (
        <AdminSheet
          title={a.treasury.reverseTitle}
          onClose={() => setReversing(null)}
          busy={busy}
          closeLabel={a.treasury.cancel}
          footer={
            <AdminSheetActions>
              <AdminButton variant="ghost" disabled={busy} onClick={() => setReversing(null)}>
                {a.treasury.cancel}
              </AdminButton>
              <AdminButton variant="danger" disabled={busy || !reason.trim()} onClick={() => void confirmReverse()}>
                {busy ? a.treasury.saving : a.treasury.confirm}
              </AdminButton>
            </AdminSheetActions>
          }
        >
          <p className="text-xs text-[var(--muted)]">{a.treasury.reverseHint}</p>
          <p className="break-words text-sm" dir="ltr">
            {formatMoney(reversing.amount, "MRU")} · {reversing.categoryName}
          </p>
          <AdminInput label={a.treasury.reason} value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)} />
        </AdminSheet>
      ) : null}
    </>
  );
}

/** Items, order, note, receipt and badges of one transaction (table cell and phone card). */
function TxDetails({ t }: { t: TreasuryTransaction }): ReactNode {
  return (
    <>
      {t.items.length > 0 ? (
        <span className="block text-[13px] font-semibold">
          {t.items.map((i, n) => (
            <span key={n}>
              {n > 0 ? "، " : ""}
              {i.name}
              {i.quantity > 1 || t.items.length > 1 || t.stockPurchaseId ? <span dir="ltr"> ×{i.quantity}</span> : null}
            </span>
          ))}
        </span>
      ) : null}
      {t.orderCode ? (
        <span className="block text-[var(--muted)]">
          <span className="font-mono" dir="ltr">
            #{t.orderCode}
          </span>
          {t.customerName ? ` · ${t.customerName.slice(0, 24)}` : ""}
        </span>
      ) : null}
      {t.note}
      {t.receiptUrl ? (
        <>
          {" "}
          <a
            href={t.receiptUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="font-semibold text-[var(--accent)] underline-offset-2 hover:underline"
          >
            {a.treasury.receiptView}
          </a>
        </>
      ) : null}
      {t.isReversed ? <span className="text-[var(--warning)]"> · {a.treasury.reversed}</span> : null}
      {t.editedAt ? <span className="text-[var(--info)]"> · {a.owner.editedBadge}</span> : null}
      {t.deletedAt ? <span className="text-[var(--danger)]"> · {a.owner.deletedBadge}</span> : null}
    </>
  );
}
