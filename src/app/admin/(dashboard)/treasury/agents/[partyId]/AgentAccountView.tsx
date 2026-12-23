"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import { formatDateAr } from "@/lib/format-date";
import { AdminButton, AdminCard, AdminInput, AdminLinkButton, AdminSelect } from "@/components/admin/ui";
import type { AgentBalance, AgentStatementLine, TreasuryAccount, UnsettledOrder } from "@/lib/treasury/data";
import { agentRecordAction, agentSetFeeAction } from "../../actions";
import { BalanceFigure, balanceLabel } from "../../AgentBalanceSummary";

const TransactionDetailsDialog = dynamic(
  () => import("../../TransactionDetailsDialog").then((m) => m.TransactionDetailsDialog),
  { ssr: false },
);

const t = a.treasury.agentAccount;
const mru = (n: number) => formatMoney(n, "MRU");
const round2 = (n: number) => Math.round(n * 100) / 100;

type DialogKind = "pay" | "charge" | "repay";

function newRequestId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
    (Number(c) ^ (Math.random() * 16) >> (Number(c) / 4)).toString(16),
  );
}

export function AgentAccountView({
  balance: b,
  statement,
  accounts,
  missing,
  canManage,
  isOwner,
  today,
  month,
}: {
  balance: AgentBalance;
  statement: AgentStatementLine[];
  accounts: TreasuryAccount[];
  missing: UnsettledOrder[];
  canManage: boolean;
  isOwner: boolean;
  today: string;
  month: string;
}) {
  const [dialog, setDialog] = useState<DialogKind | null>(null);
  const [openTx, setOpenTx] = useState<string | null>(null);
  const takenNet = b.periodTaken - b.periodRepaid;
  const remaining = b.periodEarned - takenNet;
  const base = `/admin/treasury/agents/${b.partyId}`;

  return (
    <div className="space-y-5">
      <AdminCard>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-xs font-semibold text-[var(--muted)]">{t.balanceAllTime}</p>
            <BalanceFigure balance={b.balance} size="xl" />
          </div>
          <div className="text-end">
            <p className="text-xs font-semibold text-[var(--muted)]">{t.cashHeld}</p>
            <p className={`text-lg font-bold tabular-nums ${b.cashHeld > 0 ? "text-[var(--warning)]" : ""}`} dir="ltr">
              {mru(b.cashHeld)}
            </p>
            <p className="text-xs text-[var(--muted)]">{t.cashHeldHint.replace("{count}", String(b.cashOrders))}</p>
          </div>
        </div>

        <form method="get" action={base} className="mt-4 flex flex-wrap items-end gap-2">
          <label className="block space-y-1.5">
            <span className="text-xs font-semibold">{t.month}</span>
            <input type="month" name="month" defaultValue={month} dir="ltr" className="admin-input" />
          </label>
          <button type="submit" className="admin-btn-primary">
            {t.apply}
          </button>
          <Link href={base} aria-current={month ? undefined : "page"} className={month ? "admin-btn-ghost" : "admin-btn-ghost font-bold text-[var(--accent)]"}>
            {t.periodAll}
          </Link>
        </form>

        <dl className="mt-4 grid grid-cols-3 gap-2 text-center">
          <div className="rounded-xl border border-[var(--admin-border)] p-2.5">
            <dt className="text-xs text-[var(--muted)]">{t.earned}</dt>
            <dd className="font-bold tabular-nums text-[var(--success)]" dir="ltr">
              {mru(b.periodEarned)}
            </dd>
          </div>
          <div className="rounded-xl border border-[var(--admin-border)] p-2.5">
            <dt className="text-xs text-[var(--muted)]">{t.taken}</dt>
            <dd className="font-bold tabular-nums text-[var(--danger)]" dir="ltr">
              {mru(takenNet)}
            </dd>
          </div>
          <div className="rounded-xl border border-[var(--admin-border)] p-2.5">
            <dt className="text-xs text-[var(--muted)]">{t.remaining}</dt>
            <dd className={`font-bold tabular-nums ${balanceLabel(remaining).tone}`} dir="ltr">
              {mru(remaining)}
            </dd>
          </div>
        </dl>
        {b.periodRepaid !== 0 ? (
          <p className="mt-2 text-xs text-[var(--muted)]">
            {t.repaid}: <span dir="ltr">{mru(b.periodRepaid)}</span>
          </p>
        ) : null}

        {canManage ? (
          <div className="mt-4 grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
            <AdminButton disabled={accounts.length === 0} onClick={() => setDialog("pay")}>
              {t.pay}
            </AdminButton>
            <AdminButton variant="ghost" disabled={accounts.length === 0} onClick={() => setDialog("charge")}>
              {t.charge}
            </AdminButton>
            {b.cashHeld > 0 ? (
              <AdminLinkButton variant="ghost" href={`/admin/treasury/settle?agent=${b.partyId}`}>
                {t.collectCash}
              </AdminLinkButton>
            ) : null}
            {b.balance < 0 ? (
              <AdminButton variant="ghost" disabled={accounts.length === 0} onClick={() => setDialog("repay")}>
                {t.repay}
              </AdminButton>
            ) : null}
          </div>
        ) : null}
      </AdminCard>

      {missing.length > 0 ? (
        <AdminCard title={`${t.missingTitle} (${missing.length})`}>
          <p className="text-xs text-[var(--muted)]">{t.missingHint}</p>
          <ul className="mt-3 divide-y divide-[var(--admin-border)]">
            {missing.map((o) => (
              <MissingFeeRow key={o.orderId} order={o} defaultFee={b.defaultFee} canManage={canManage} />
            ))}
          </ul>
          {b.defaultFee == null ? <p className="mt-2 text-xs text-[var(--muted)]">{t.noDefaultFee}</p> : null}
        </AdminCard>
      ) : null}

      <AdminCard title={t.statement} noPadding>
        {statement.length === 0 ? (
          <p className="p-4 text-sm text-[var(--muted)]">{t.statementEmpty}</p>
        ) : (
          <ul className="divide-y divide-[var(--admin-border)]">
            {statement.map((line) => (
              <StatementRow
                key={`${line.entryType}-${line.transactionId ?? line.orderId}`}
                line={line}
                onOpenTx={setOpenTx}
              />
            ))}
          </ul>
        )}
      </AdminCard>

      {dialog ? (
        <EntryDialog
          kind={dialog}
          balance={b}
          accounts={accounts}
          today={today}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {openTx ? <TransactionDetailsDialog transactionId={openTx} isOwner={isOwner} onClose={() => setOpenTx(null)} /> : null}
    </div>
  );
}

function describe(line: AgentStatementLine): string {
  if (line.entryType === "order") {
    const head = t.orderLine.replace("{code}", line.orderCode ?? "—").replace("{product}", line.productName ?? "—");
    const parts = [head];
    if ((line.quantity ?? 1) > 1) parts[0] += ` ×${line.quantity}`;
    if (line.orderStatus === "internal_return") parts.push(t.returned);
    if (line.stationFee > 0 && line.effect > 0) parts.push(t.station.replace("{amount}", mru(line.stationFee)));
    if (line.feeMissing && line.effect === 0) parts.push(t.noFee);
    return parts.join(" · ");
  }
  const parts: string[] = [];
  if (line.txKind === "reversal") parts.push(t.reversal);
  parts.push(line.agentKind === "fee" && line.settlementId ? t.settlementFee : line.categoryName ?? "—");
  if (line.orderCode) parts.push(t.orderLine.replace("{code}", line.orderCode).replace("{product}", line.productName ?? "—"));
  if (line.note) parts.push(line.note);
  return parts.join(" · ");
}

function StatementRow({ line, onOpenTx }: { line: AgentStatementLine; onOpenTx: (id: string) => void }) {
  const body = (
    <span className="flex items-start gap-3 px-4 py-3">
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{describe(line)}</span>
        <span className="block text-xs text-[var(--muted)]">
          {formatDateAr(line.entryOn)}
          {line.accountName ? ` · ${line.accountName}` : ""}
        </span>
      </span>
      <span className="shrink-0 text-end">
        {line.effect > 0 ? (
          <span className="block text-sm font-bold tabular-nums text-[var(--success)]" dir="ltr">
            +{mru(line.effect)}
          </span>
        ) : line.effect < 0 ? (
          <span className="block text-sm font-bold tabular-nums text-[var(--danger)]" dir="ltr">
            −{mru(-line.effect)}
          </span>
        ) : (
          <span className="block text-sm tabular-nums text-[var(--muted)]" dir="ltr">
            {mru(0)}
          </span>
        )}
        <span className={`block text-xs tabular-nums ${balanceLabel(line.balanceAfter).tone}`} dir="ltr">
          {t.colBalance}: {mru(line.balanceAfter)}
        </span>
      </span>
    </span>
  );
  if (line.entryType === "order" && line.orderId) {
    return (
      <li>
        <Link href={`/admin/orders?open=${line.orderId}`} className="block hover:bg-[var(--admin-hover,transparent)]">
          {body}
        </Link>
      </li>
    );
  }
  return (
    <li>
      <button
        type="button"
        className="block w-full text-start hover:bg-[var(--admin-hover,transparent)]"
        onClick={() => line.transactionId && onOpenTx(line.transactionId)}
      >
        {body}
      </button>
    </li>
  );
}

function MissingFeeRow({ order: o, defaultFee, canManage }: { order: UnsettledOrder; defaultFee: number | null; canManage: boolean }) {
  const router = useRouter();
  const [fee, setFee] = useState(defaultFee == null ? "" : String(defaultFee));
  const [busy, setBusy] = useState(false);

  async function save() {
    if (busy) return;
    setBusy(true);
    try {
      const res = await agentSetFeeAction(o.orderId, Number(fee));
      if (!res.ok) throw new Error(res.error);
      toast.success(t.saved);
      router.refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <li className="flex flex-wrap items-center gap-2 py-2 text-sm">
      <span className="min-w-0 flex-1">
        <span className="font-semibold">{o.productName}</span>{" "}
        <span className="text-xs text-[var(--muted)]">
          {o.customerName ?? "—"} · {formatDateAr(o.shippedAt ?? o.orderedAt)}
          {o.stationFee > 0 ? ` · ${t.station.replace("{amount}", mru(o.stationFee))}` : ""}
        </span>
      </span>
      {canManage ? (
        <span className="flex items-center gap-2">
          <input
            type="number"
            inputMode="decimal"
            min={0}
            step="0.01"
            dir="ltr"
            value={fee}
            disabled={busy}
            onChange={(e) => setFee(e.target.value)}
            className="admin-input w-24 !min-h-[40px] text-end tabular-nums"
            aria-label={a.treasury.colFee}
          />
          <AdminButton variant="sm-ghost" disabled={busy || fee.trim() === "" || !(Number(fee) >= 0)} onClick={() => void save()}>
            {busy ? t.saving : t.saveFee}
          </AdminButton>
        </span>
      ) : null}
    </li>
  );
}

function EntryDialog({
  kind,
  balance: b,
  accounts,
  today,
  onClose,
}: {
  kind: DialogKind;
  balance: AgentBalance;
  accounts: TreasuryAccount[];
  today: string;
  onClose: () => void;
}) {
  const router = useRouter();
  const [requestId] = useState(newRequestId);
  const [amount, setAmount] = useState(() =>
    kind === "pay" ? (b.balance > 0 ? String(round2(b.balance)) : "") : kind === "repay" ? String(round2(-b.balance)) : "",
  );
  const [chargeKind, setChargeKind] = useState<"advance" | "charge">("advance");
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? "");
  const [occurredOn, setOccurredOn] = useState(today);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmedOverpay, setConfirmedOverpay] = useState(false);

  const value = Number(amount);
  const valid = Number.isFinite(value) && value > 0;
  const after = valid ? round2(kind === "repay" ? b.balance + value : b.balance - value) : b.balance;
  const overpay = kind === "pay" && valid && after < -0.004;
  const title = (kind === "pay" ? t.payTitle : kind === "charge" ? t.chargeTitle : t.repayTitle).replace("{name}", b.name);

  async function submit() {
    if (busy || !valid || !accountId) return;
    if (overpay && !confirmedOverpay) {
      setConfirmedOverpay(true);
      return;
    }
    setBusy(true);
    try {
      const res = await agentRecordAction({
        partyId: b.partyId,
        kind: kind === "pay" ? "payout" : kind === "repay" ? "repayment" : chargeKind,
        accountId,
        amount: value,
        occurredOn,
        note,
        requestId,
      });
      if (!res.ok) throw new Error(res.error);
      toast.success(t.saved);
      onClose();
      router.refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-[var(--overlay)] p-0 sm:items-center sm:p-4" role="dialog" aria-modal="true">
      <div className="admin-card max-h-[92vh] w-full max-w-md space-y-3 overflow-y-auto rounded-b-none p-5 sm:rounded-b-2xl">
        <h2 className="text-base font-semibold">{title}</h2>
        <AdminInput
          label={t.amount}
          type="number"
          inputMode="decimal"
          step="0.01"
          min={0}
          dir="ltr"
          value={amount}
          disabled={busy}
          onChange={(e) => {
            setAmount(e.target.value);
            setConfirmedOverpay(false);
          }}
        />
        {kind === "charge" ? (
          <AdminSelect label={t.type} value={chargeKind} disabled={busy} onChange={(e) => setChargeKind(e.target.value as "advance" | "charge")}>
            <option value="advance">{t.advance}</option>
            <option value="charge">{t.expense}</option>
          </AdminSelect>
        ) : null}
        <AdminSelect label={t.account} value={accountId} disabled={busy} onChange={(e) => setAccountId(e.target.value)}>
          {accounts.map((acc) => (
            <option key={acc.id} value={acc.id}>
              {acc.name} ({mru(acc.balance)})
            </option>
          ))}
        </AdminSelect>
        <AdminInput label={t.date} type="date" dir="ltr" max={today} value={occurredOn} disabled={busy} onChange={(e) => setOccurredOn(e.target.value)} />
        <AdminInput label={t.note} value={note} disabled={busy} onChange={(e) => setNote(e.target.value)} />
        <p className="rounded-xl border border-[var(--admin-border)] p-3 text-sm">
          {t.nowAfter.replace("{now}", mru(b.balance)).replace("{after}", mru(after))}{" "}
          <span className={`text-xs font-semibold ${balanceLabel(after).tone}`}>({balanceLabel(after).label})</span>
        </p>
        {overpay ? (
          <p className="text-sm font-semibold text-[var(--danger)]">{t.overpay.replace("{amount}", mru(-after))}</p>
        ) : null}
        <div className="flex justify-end gap-2">
          <AdminButton variant="ghost" disabled={busy} onClick={onClose}>
            {t.cancel}
          </AdminButton>
          <AdminButton variant={overpay && confirmedOverpay ? "danger" : "primary"} disabled={busy || !valid || !accountId} onClick={() => void submit()}>
            {busy ? t.saving : overpay && confirmedOverpay ? t.confirmAgain : t.confirm}
          </AdminButton>
        </div>
      </div>
    </div>
  );
}
