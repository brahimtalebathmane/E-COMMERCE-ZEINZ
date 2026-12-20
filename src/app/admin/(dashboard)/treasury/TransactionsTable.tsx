"use client";

import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import { toast } from "sonner";
import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import { formatDateAr } from "@/lib/format-date";
import {
  AdminButton,
  AdminInput,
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
  const [editing, setEditing] = useState<TreasuryTransaction | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const closeDetails = useCallback(() => setOpenId(null), []);

  async function confirmReverse() {
    if (!reversing || busy) return;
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
      setBusy(false);
    }
  }

  if (rows.length === 0) {
    return <p className="p-4 text-sm text-[var(--muted)]">{a.treasury.noTransactions}</p>;
  }

  return (
    <>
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
            const reversible =
              !t.deletedAt && canReverse && t.kind !== "reversal" && !t.isReversed && !t.settlementId && !t.stockPurchaseId;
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
                </AdminTd>
                <AdminTd align="end">
                  <button
                    type="button"
                    onClick={() => setOpenId(t.id)}
                    className="me-3 min-h-[44px] text-xs font-semibold text-[var(--accent)] underline-offset-2 hover:underline"
                  >
                    {a.treasury.details.open}
                  </button>
                  {owner ? (
                    <button
                      type="button"
                      onClick={() => setEditing(t)}
                      className="me-3 min-h-[44px] text-xs font-semibold text-[var(--accent)] underline-offset-2 hover:underline"
                    >
                      {t.deletedAt ? a.owner.restore : a.owner.edit}
                    </button>
                  ) : null}
                  {reversible ? (
                    <button
                      type="button"
                      onClick={() => setReversing(t)}
                      className="text-xs font-semibold text-[var(--danger)] underline-offset-2 hover:underline"
                    >
                      {a.treasury.reverse}
                    </button>
                  ) : null}
                </AdminTd>
              </tr>
            );
          })}
        </AdminTableBody>
      </AdminTable>

      {openId ? (
        <TransactionDetailsDialog key={openId} transactionId={openId} isOwner={Boolean(owner)} onClose={closeDetails} />
      ) : null}

      {editing && owner ? (
        <OwnerTransactionEditor key={editing.id} txn={editing} rows={rows} options={owner} onClose={() => setEditing(null)} />
      ) : null}

      {reversing ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--overlay)] p-4" role="dialog" aria-modal="true">
          <div className="admin-card w-full max-w-md space-y-3 p-5">
            <h2 className="text-base font-semibold">{a.treasury.reverseTitle}</h2>
            <p className="text-xs text-[var(--muted)]">{a.treasury.reverseHint}</p>
            <p className="text-sm" dir="ltr">
              {formatMoney(reversing.amount, "MRU")} · {reversing.categoryName}
            </p>
            <AdminInput label={a.treasury.reason} value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)} />
            <div className="flex justify-end gap-2">
              <AdminButton variant="ghost" disabled={busy} onClick={() => setReversing(null)}>
                {a.treasury.cancel}
              </AdminButton>
              <AdminButton variant="danger" disabled={busy || !reason.trim()} onClick={() => void confirmReverse()}>
                {a.treasury.confirm}
              </AdminButton>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
