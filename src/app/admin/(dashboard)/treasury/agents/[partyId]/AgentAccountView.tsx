"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import { formatDateAr } from "@/lib/format-date";
import {
  AdminButton,
  AdminCard,
  AdminInput,
  AdminLinkButton,
  AdminSelect,
  AdminSheet,
  AdminSheetActions,
} from "@/components/admin/ui";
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

type DialogKind = "pay" | "charge";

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
  const lines = statement.filter((l) => l.entryType !== "opening");
  const periodCredit = lines.reduce((s, l) => s + (l.credit ?? 0), 0);
  const periodDebit = lines.reduce((s, l) => s + (l.debit ?? 0), 0);
  const newestFirst = [...statement].reverse();
  const base = `/admin/treasury/agents/${b.partyId}`;

  return (
    <div className="space-y-5">
      <AdminCard>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-xs font-semibold text-muted">{t.balanceAllTime}</p>
            <BalanceFigure balance={b.balance} size="xl" />
          </div>
          <div className="min-w-0 text-end">
            <p className="text-xs font-semibold text-muted">{t.cashHeld}</p>
            <p className={`text-lg font-bold tabular-nums ${b.cashHeld > 0 ? "text-warning" : ""}`} dir="ltr">
              {mru(b.cashHeld)}
            </p>
            <p className="text-xs text-muted">{t.cashHeldInDebit.replace("{count}", String(b.cashOrders))}</p>
          </div>
        </div>

        <form method="get" action={base} className="mt-4 rounded-xl bg-fill p-2.5">
          <span className="mb-1.5 block px-1 text-[12px] font-semibold text-muted">{t.month}</span>
          <div className="flex items-center gap-2">
            <input
              type="month"
              name="month"
              defaultValue={month}
              dir="ltr"
              aria-label={t.month}
              className="admin-input min-w-0 flex-1 !bg-surface"
            />
            <button type="submit" className="admin-btn-primary shrink-0 !px-4">
              {t.apply}
            </button>
          </div>
          <Link
            href={base}
            aria-current={month ? undefined : "page"}
            className={`mt-2 inline-flex min-h-[34px] items-center rounded-full px-3 text-[13px] font-semibold ${
              month ? "text-brand hover:bg-fill-strong" : "bg-[var(--foreground)] text-[var(--background)]"
            }`}
          >
            {t.periodAll}
          </Link>
        </form>

        <dl className="mt-3 grid grid-cols-3 gap-2 text-center">
          <div className="rounded-xl bg-fill px-2 py-2.5">
            <dt className="text-[12px] text-muted">{t.colFor}</dt>
            <dd className="mt-0.5 break-words text-[15px] font-bold tabular-nums text-success" dir="ltr">
              {mru(periodCredit)}
            </dd>
          </div>
          <div className="rounded-xl bg-fill px-2 py-2.5">
            <dt className="text-[12px] text-muted">{t.colOn}</dt>
            <dd className="mt-0.5 break-words text-[15px] font-bold tabular-nums text-danger" dir="ltr">
              {mru(periodDebit)}
            </dd>
          </div>
          <div className="rounded-xl bg-fill px-2 py-2.5">
            <dt className="text-[12px] text-muted">{t.remaining}</dt>
            <dd className={`mt-0.5 break-words text-[15px] font-bold tabular-nums ${balanceLabel(periodCredit - periodDebit).tone}`} dir="ltr">
              {mru(periodCredit - periodDebit)}
            </dd>
          </div>
        </dl>

        {canManage ? (
          <div className="mt-4 grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
            <AdminButton disabled={accounts.length === 0} onClick={() => setDialog("pay")}>
              {t.pay}
            </AdminButton>
            <AdminButton variant="secondary" disabled={accounts.length === 0} onClick={() => setDialog("charge")}>
              {t.charge}
            </AdminButton>
            {b.cashHeld > 0 ? (
              <AdminLinkButton variant="secondary" className="col-span-2" href={`/admin/treasury/settle?agent=${b.partyId}`}>
                {t.collectCash}
              </AdminLinkButton>
            ) : null}
          </div>
        ) : null}
      </AdminCard>

      {missing.length > 0 ? (
        <AdminCard title={`${t.missingTitle} (${missing.length})`}>
          <p className="text-xs text-muted">{t.missingHint}</p>
          <ul className="mt-3 divide-y divide-line">
            {missing.map((o) => (
              <MissingFeeRow key={o.orderId} order={o} defaultFee={b.defaultFee} canManage={canManage} />
            ))}
          </ul>
          {b.defaultFee == null ? <p className="mt-2 text-xs text-muted">{t.noDefaultFee}</p> : null}
        </AdminCard>
      ) : null}

      <AdminCard title={t.statement} noPadding>
        {lines.length === 0 && statement.length <= 1 && !statement.some((l) => l.balance !== 0) ? (
          <p className="p-4 text-sm text-muted">{t.statementEmpty}</p>
        ) : (
          <ul className="divide-y divide-line">
            {newestFirst.map((line) => (
              <StatementRow
                key={`${line.entryType}-${line.transactionId ?? line.orderId ?? "opening"}`}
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

function StatementRow({ line, onOpenTx }: { line: AgentStatementLine; onOpenTx: (id: string) => void }) {
  const opening = line.entryType === "opening";
  const station = line.stationFee > 0 && (line.credit ?? 0) > 0 ? ` · ${t.station.replace("{amount}", mru(line.stationFee))}` : "";
  const body = (
    <span className={`flex items-start gap-3 px-4 py-3 ${opening ? "bg-[var(--surface-2,transparent)]" : ""}`}>
      <span className="min-w-0 flex-1">
        <span className={`block break-words text-sm ${opening ? "font-bold" : "font-medium"}`}>
          {line.description}
          {station}
          {line.feeMissing ? ` · ${t.noFee}` : ""}
        </span>
        <span className="block break-words text-xs text-muted">
          {formatDateAr(line.occurredOn)}
          {line.accountName ? ` · ${line.accountName}` : ""}
        </span>
      </span>
      <span className="shrink-0 space-y-0.5 text-end">
        {line.credit ? (
          <span className="block text-sm font-bold tabular-nums text-success" dir="ltr">
            {t.colFor} {mru(line.credit)}
          </span>
        ) : null}
        {line.debit ? (
          <span className={`block text-sm font-bold tabular-nums ${line.debit > 0 ? "text-danger" : "text-success"}`} dir="ltr">
            {t.colOn} {mru(line.debit)}
          </span>
        ) : null}
        <span className={`block text-xs tabular-nums ${balanceLabel(line.balance).tone}`} dir="ltr">
          {t.colBalance}: {mru(line.balance)}
        </span>
      </span>
    </span>
  );
  if (line.orderId && !line.transactionId) {
    return (
      <li>
        <Link href={`/admin/orders?open=${line.orderId}`} className="block hover:bg-[var(--admin-hover,transparent)]">
          {body}
        </Link>
      </li>
    );
  }
  if (line.transactionId) {
    const id = line.transactionId;
    return (
      <li>
        <button type="button" className="block w-full text-start hover:bg-[var(--admin-hover,transparent)]" onClick={() => onOpenTx(id)}>
          {body}
        </button>
      </li>
    );
  }
  return <li>{body}</li>;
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
      <span className="min-w-0 flex-1 basis-full break-words sm:basis-auto">
        <span className="font-semibold">{o.productName}</span>{" "}
        <span className="text-xs text-muted">
          {o.customerName ?? "—"} · {formatDateAr(o.shippedAt ?? o.orderedAt)}
          {o.stationFee > 0 ? ` · ${t.station.replace("{amount}", mru(o.stationFee))}` : ""}
        </span>
      </span>
      {canManage ? (
        <span className="flex w-full items-center gap-2 sm:w-auto">
          <input
            type="number"
            inputMode="decimal"
            min={0}
            step="0.01"
            dir="ltr"
            value={fee}
            disabled={busy}
            onChange={(e) => setFee(e.target.value)}
            className="admin-input min-w-0 flex-1 text-end tabular-nums sm:w-24 sm:flex-none md:!min-h-[40px]"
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
  const [amount, setAmount] = useState(() => (kind === "pay" && b.balance > 0 ? String(round2(b.balance)) : ""));
  const [chargeKind, setChargeKind] = useState<"advance" | "charge">("advance");
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? "");
  const [occurredOn, setOccurredOn] = useState(today);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  // A second tap before React re-renders must not record the payment twice.
  const sending = useRef(false);
  const [confirmedOverpay, setConfirmedOverpay] = useState(false);

  const value = Number(amount);
  const valid = Number.isFinite(value) && value > 0;
  const after = valid ? round2(b.balance - value) : b.balance;
  const overpay = kind === "pay" && valid && after < -0.004;
  const title = (kind === "pay" ? t.payTitle : t.chargeTitle).replace("{name}", b.name);

  async function submit() {
    if (sending.current || busy || !valid || !accountId) return;
    if (overpay && !confirmedOverpay) {
      setConfirmedOverpay(true);
      return;
    }
    sending.current = true;
    setBusy(true);
    try {
      const res = await agentRecordAction({
        partyId: b.partyId,
        kind: kind === "pay" ? "payout" : chargeKind,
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
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <AdminSheet
      title={title}
      onClose={onClose}
      busy={busy}
      closeLabel={t.cancel}
      footer={
        <div className="space-y-2">
          {overpay ? <p className="text-sm font-semibold text-danger">{t.overpay.replace("{amount}", mru(-after))}</p> : null}
          <AdminSheetActions>
            <AdminButton variant="ghost" disabled={busy} onClick={onClose}>
              {t.cancel}
            </AdminButton>
            <AdminButton
              variant={overpay && confirmedOverpay ? "danger" : "primary"}
              disabled={busy || !valid || !accountId}
              aria-busy={busy}
              onClick={() => void submit()}
            >
              {busy ? t.saving : overpay && confirmedOverpay ? t.confirmAgain : t.confirm}
            </AdminButton>
          </AdminSheetActions>
        </div>
      }
    >
      <div className="rounded-xl border border-line p-3">
        <p className="break-words text-sm font-semibold">{b.name}</p>
        <p className="mt-2 text-xs font-semibold text-muted">{t.dueNow}</p>
        <BalanceFigure balance={b.balance} size="xl" />
      </div>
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
      <p className="break-words rounded-xl border border-line p-3 text-sm">
        {t.nowAfter.replace("{now}", mru(b.balance)).replace("{after}", mru(after))}{" "}
        <span className={`text-xs font-semibold ${balanceLabel(after).tone}`}>({balanceLabel(after).label})</span>
      </p>
    </AdminSheet>
  );
}
