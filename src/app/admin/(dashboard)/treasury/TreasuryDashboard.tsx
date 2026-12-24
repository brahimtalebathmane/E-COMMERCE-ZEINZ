"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import {
  AdminBadge,
  AdminButton,
  AdminCard,
  AdminInput,
  AdminSelect,
  AdminSheet,
  AdminSheetActions,
} from "@/components/admin/ui";
import type { AgentBalance, AgentHolding, TreasuryAccount, TreasuryCategory, TreasuryParty } from "@/lib/treasury/data";
import { addTransactionAction, cashCountAction, transferAction } from "./actions";
import { balanceLabel } from "./AgentBalanceSummary";

/** Categories that have their own screen and never appear in the quick add. */
const DEDICATED_KEYS = new Set(["transfer", "opening_balance", "cash_difference", "settlement_difference"]);

export function TreasuryDashboard({
  accounts,
  holdings,
  balances,
  categories,
  parties,
  canManage,
  isOwner,
  today,
}: {
  accounts: TreasuryAccount[];
  holdings: AgentHolding[];
  balances: AgentBalance[];
  categories: TreasuryCategory[];
  parties: TreasuryParty[];
  canManage: boolean;
  /** Cash count (116). */
  isOwner: boolean;
  today: string;
}) {
  const active = accounts.filter((acc) => acc.isActive);
  const total = accounts.reduce((s, acc) => s + acc.balance, 0);
  // 127: every agent's running balance; orders delivered without an agent keep their own line.
  const agentRows = balances.filter((b) => b.isActive || Math.abs(b.balance) >= 0.005 || b.cashHeld > 0);
  const unassigned = holdings.find((h) => !h.partyId && (h.unsettledOrders > 0 || h.cashHeld > 0)) ?? null;
  const [dialog, setDialog] = useState<null | { kind: "count"; account: TreasuryAccount } | { kind: "transfer" }>(null);

  return (
    <div className="space-y-5">
      <div className="grid gap-5 lg:grid-cols-2">
        <AdminCard
          title={a.treasury.accountsTitle}
          action={
            canManage && active.length > 1 ? (
              <AdminButton variant="sm-ghost" onClick={() => setDialog({ kind: "transfer" })}>
                {a.treasury.transfer}
              </AdminButton>
            ) : null
          }
        >
          {accounts.length === 0 ? (
            <p className="text-sm text-[var(--muted)]">{a.treasury.noAccounts}</p>
          ) : (
            <ul className="divide-y divide-[var(--admin-border)]">
              {accounts.map((acc) => (
                <li key={acc.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <span className="min-w-0 break-words">
                    <span className="font-semibold">{acc.name}</span>{" "}
                    <span className="text-xs text-[var(--muted)]">{a.treasury.accountTypes[acc.type]}</span>
                    {!acc.isActive ? (
                      <span className="ms-2">
                        <AdminBadge hue="neutral" size="sm">
                          {a.treasury.archived}
                        </AdminBadge>
                      </span>
                    ) : null}
                  </span>
                  <span className="flex items-center gap-3">
                    <span className={`font-bold tabular-nums ${acc.balance < 0 ? "text-[var(--danger)]" : ""}`} dir="ltr">
                      {formatMoney(acc.balance, "MRU")}
                    </span>
                    {isOwner && acc.isActive ? (
                      <button
                        type="button"
                        onClick={() => setDialog({ kind: "count", account: acc })}
                        className="inline-flex min-h-[44px] items-center text-xs font-semibold text-[var(--accent)] underline-offset-2 hover:underline md:min-h-0"
                      >
                        {a.treasury.cashCount}
                      </button>
                    ) : null}
                  </span>
                </li>
              ))}
              <li className="flex items-center justify-between py-2.5 text-sm">
                <span className="font-semibold">{a.treasury.total}</span>
                <span className="font-bold tabular-nums" dir="ltr">
                  {formatMoney(total, "MRU")}
                </span>
              </li>
            </ul>
          )}
        </AdminCard>

        <AdminCard
          title={a.treasury.agentAccount.title}
          action={
            <Link href="/admin/treasury/agents" className="inline-flex min-h-[44px] items-center text-xs font-semibold text-[var(--accent)] underline-offset-2 hover:underline md:min-h-0">
              {a.treasury.viewAll}
            </Link>
          }
        >
          {agentRows.length === 0 && !unassigned ? (
            <p className="text-sm text-[var(--muted)]">{a.treasury.noAgents}</p>
          ) : (
            <ul className="divide-y divide-[var(--admin-border)]">
              {agentRows.map((b) => {
                const tone = balanceLabel(b.balance);
                return (
                  <li key={b.partyId} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                    <Link href={`/admin/treasury/agents/${b.partyId}`} className="min-w-0 break-words">
                      <span className="block font-semibold">{b.name}</span>
                      <span className="block text-xs text-[var(--muted)]">
                        {a.treasury.agentAccount.cashHeld}:{" "}
                        <span className={`font-bold tabular-nums ${b.cashHeld > 0 ? "text-[var(--warning)]" : ""}`} dir="ltr">
                          {formatMoney(b.cashHeld, "MRU")}
                        </span>
                        {b.missingFeeOrders > 0
                          ? ` · ${a.treasury.agentAccount.missingFees.replace("{count}", String(b.missingFeeOrders))}`
                          : ""}
                      </span>
                    </Link>
                    <span className="flex items-center gap-3">
                      <span className="text-end">
                        <span className={`block font-bold tabular-nums ${tone.tone}`} dir="ltr">
                          {formatMoney(Math.abs(b.balance), "MRU")}
                        </span>
                        <span className={`block text-xs ${tone.tone}`}>{tone.label}</span>
                      </span>
                      {canManage && b.cashHeld > 0 ? (
                        <Link
                          href={`/admin/treasury/settle?agent=${b.partyId}`}
                          className="inline-flex min-h-[44px] items-center text-xs font-semibold text-[var(--accent)] underline-offset-2 hover:underline md:min-h-0"
                        >
                          {a.treasury.agentAccount.collectCash}
                        </Link>
                      ) : null}
                    </span>
                  </li>
                );
              })}
              {unassigned ? (
                <li className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <span>
                    <span className="font-semibold">{a.treasury.unassigned}</span>{" "}
                    <span className="text-xs text-[var(--muted)]">
                      {a.treasury.agentOrders.replace("{count}", String(unassigned.unsettledOrders))}
                    </span>
                  </span>
                  <Link href="/admin/treasury/settle" className="inline-flex min-h-[44px] items-center text-xs font-semibold text-[var(--accent)] md:min-h-0">
                    {a.treasury.assignTo}
                  </Link>
                </li>
              ) : null}
            </ul>
          )}
        </AdminCard>
      </div>

      {canManage && active.length > 0 ? (
        <QuickAddForm accounts={active} categories={categories} parties={parties} balances={balances} today={today} />
      ) : null}

      {dialog?.kind === "count" ? (
        <CashCountDialog account={dialog.account} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === "transfer" ? (
        <TransferDialog accounts={active} today={today} onClose={() => setDialog(null)} />
      ) : null}
    </div>
  );
}

function QuickAddForm({
  accounts,
  categories,
  parties,
  balances,
  today,
}: {
  accounts: TreasuryAccount[];
  categories: TreasuryCategory[];
  parties: TreasuryParty[];
  balances: AgentBalance[];
  today: string;
}) {
  const router = useRouter();
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? "");
  const [categoryId, setCategoryId] = useState("");
  const [amount, setAmount] = useState("");
  const [partyId, setPartyId] = useState("");
  const party = parties.find((p) => p.id === partyId) ?? null;
  const partyIsAgent = party?.type === "delivery_agent";
  const agentBalance = partyIsAgent ? balances.find((b) => b.partyId === partyId) ?? null : null;
  const options = useMemo(() => {
    const usable = categories.filter((c) => c.isActive && !(c.systemKey && DEDICATED_KEYS.has(c.systemKey)));
    const roots = usable.filter((c) => !c.parentId);
    const all = roots.flatMap((root) => [root, ...usable.filter((c) => c.parentId === root.id)]);
    // 127: with an agent chosen, his account's categories come first.
    if (!partyIsAgent) return all;
    const mine = usable.filter((c) => c.agentKind);
    return [...mine, ...all.filter((c) => !c.agentKind)];
  }, [categories, partyIsAgent]);

  function pick(nextCategoryId: string, nextPartyId: string) {
    setCategoryId(nextCategoryId);
    setPartyId(nextPartyId);
  }
  const [occurredOn, setOccurredOn] = useState(today);
  const [note, setNote] = useState("");
  const [receiptPath, setReceiptPath] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const category = categories.find((c) => c.id === categoryId);
  // 127: only these count on an agent's account: delivery fees (and subcategories), salaries, «مسحوبات».
  const rootOf = (c: TreasuryCategory) => (c.parentId ? categories.find((x) => x.id === c.parentId) ?? c : c);
  const affectsAgent = Boolean(
    category &&
      (() => {
        const root = rootOf(category);
        return root.systemKey === "delivery_fees" || root.systemKey === "salaries" || root.name.trim() === "مسحوبات";
      })(),
  );
  const amountValue = Math.abs(Number(amount) || 0);
  const agentAfter = agentBalance
    ? Math.round((agentBalance.balance - amountValue) * 100) / 100
    : 0;

  async function upload(file: File | undefined) {
    if (!file) return;
    setUploading(true);
    try {
      const body = new FormData();
      body.append("file", file);
      const res = await fetch("/api/admin/treasury/receipt", { method: "POST", body, credentials: "same-origin" });
      const json = (await res.json().catch(() => ({}))) as { path?: string; error?: string };
      if (!res.ok || !json.path) throw new Error(json.error || "upload failed");
      setReceiptPath(json.path);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
    }
  }

  async function submit() {
    if (saving || !category) return;
    setSaving(true);
    try {
      const res = await addTransactionAction({
        accountId,
        categoryId,
        amount: Number(amount),
        partyId: partyId || null,
        occurredOn,
        note,
        receiptPath,
      });
      if (!res.ok) throw new Error(res.error);
      toast.success(a.treasury.saved);
      setAmount("");
      setNote("");
      setReceiptPath(null);
      router.refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <AdminCard title={a.treasury.quickAddTitle}>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <AdminSelect label={a.treasury.category} value={categoryId} disabled={saving} onChange={(e) => pick(e.target.value, partyId)}>
          <option value="">—</option>
          {options.map((c) => (
            <option key={c.id} value={c.id}>
              {c.parentId && !(partyIsAgent && c.agentKind) ? `— ${c.name}` : c.name} ({a.treasury.directions[c.direction]})
            </option>
          ))}
        </AdminSelect>
        <AdminInput
          label={a.treasury.amount}
          hint={category?.direction === "adjustment" ? a.treasury.amountSignedHint : undefined}
          type="number"
          inputMode="decimal"
          step="0.01"
          dir="ltr"
          value={amount}
          disabled={saving}
          onChange={(e) => setAmount(e.target.value)}
        />
        <AdminSelect label={a.treasury.account} value={accountId} disabled={saving} onChange={(e) => setAccountId(e.target.value)}>
          {accounts.map((acc) => (
            <option key={acc.id} value={acc.id}>
              {acc.name}
            </option>
          ))}
        </AdminSelect>
        <AdminSelect label={a.treasury.party} value={partyId} disabled={saving} onChange={(e) => pick(categoryId, e.target.value)}>
          <option value="">—</option>
          {parties
            .filter((p) => p.isActive)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({a.treasury.partyTypes[p.type]})
              </option>
            ))}
        </AdminSelect>
        <AdminInput
          label={a.treasury.date}
          type="date"
          dir="ltr"
          max={today}
          value={occurredOn}
          disabled={saving}
          onChange={(e) => setOccurredOn(e.target.value)}
        />
        <AdminInput label={a.treasury.note} value={note} disabled={saving} onChange={(e) => setNote(e.target.value)} />
        <label className="block space-y-1.5 sm:col-span-2 lg:col-span-3">
          <span className="text-xs font-semibold">{a.treasury.receipt}</span>
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp,application/pdf"
            disabled={saving || uploading}
            onChange={(e) => void upload(e.target.files?.[0])}
            className="block w-full min-w-0 text-xs max-md:file:me-3 max-md:file:min-h-[44px] max-md:file:rounded-xl max-md:file:border-0 max-md:file:bg-[var(--fill)] max-md:file:px-4 max-md:file:text-sm max-md:file:font-semibold max-md:file:text-[var(--accent)]"
          />
          {uploading ? <span className="text-xs text-[var(--muted)]">{a.treasury.receiptUploading}</span> : null}
          {receiptPath ? <span className="text-xs text-[var(--success)]">✓</span> : null}
        </label>
      </div>
      {agentBalance && category && affectsAgent ? (
        <p className="mt-3 rounded-xl border border-[var(--admin-border)] p-3 text-sm font-semibold">
          {a.treasury.agentAccount.deductLine
            .replace("{name}", agentBalance.name)
            .replace("{now}", formatMoney(agentBalance.balance, "MRU"))
            .replace("{after}", formatMoney(agentAfter, "MRU"))}
        </p>
      ) : null}
      {category?.agentKind && !partyIsAgent ? (
        <p className="mt-3 text-xs text-[var(--warning)]">{a.treasury.agentAccount.generalHint}</p>
      ) : null}
      <div className="mt-4 flex justify-end">
        <AdminButton className="w-full sm:w-auto" disabled={saving || uploading || !category || !Number(amount) || !accountId || Boolean(category?.agentKind && !partyIsAgent)} onClick={() => void submit()}>
          {saving ? a.treasury.saving : a.treasury.save}
        </AdminButton>
      </div>
    </AdminCard>
  );
}

function CashCountDialog({ account, onClose }: { account: TreasuryAccount; onClose: () => void }) {
  const router = useRouter();
  const [counted, setCounted] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const diff = counted.trim() === "" ? null : Math.round((Number(counted) - account.balance) * 100) / 100;

  async function submit() {
    if (busy || sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const res = await cashCountAction({ accountId: account.id, counted: Number(counted), reason });
      if (!res.ok) throw new Error(res.error);
      toast.success(res.difference === 0 ? a.treasury.cashCountMatch : a.treasury.cashCountDone);
      onClose();
      router.refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <AdminSheet
      title={`${a.treasury.cashCountTitle} — ${account.name}`}
      onClose={onClose}
      busy={busy}
      closeLabel={a.treasury.cancel}
      footer={
        <AdminSheetActions>
          <AdminButton variant="ghost" disabled={busy} onClick={onClose}>
            {a.treasury.cancel}
          </AdminButton>
          <AdminButton disabled={busy || diff == null || (diff !== 0 && !reason.trim())} onClick={() => void submit()}>
            {busy ? a.treasury.saving : a.treasury.confirm}
          </AdminButton>
        </AdminSheetActions>
      }
    >
      <p className="text-xs text-[var(--muted)]">{a.treasury.cashCountHint}</p>
      <p className="text-sm">
        {a.treasury.systemBalance}: <span dir="ltr">{formatMoney(account.balance, "MRU")}</span>
      </p>
      <AdminInput
        label={a.treasury.countedAmount}
        type="number"
        inputMode="decimal"
        step="0.01"
        min={0}
        dir="ltr"
        value={counted}
        disabled={busy}
        onChange={(e) => setCounted(e.target.value)}
      />
      {diff != null ? (
        <p className={`text-sm font-semibold ${diff === 0 ? "text-[var(--success)]" : "text-[var(--warning)]"}`}>
          {a.treasury.difference}: <span dir="ltr">{formatMoney(diff, "MRU")}</span>
        </p>
      ) : null}
      {diff != null && diff !== 0 ? (
        <AdminInput label={a.treasury.reason} value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)} />
      ) : null}
    </AdminSheet>
  );
}

function TransferDialog({ accounts, today, onClose }: { accounts: TreasuryAccount[]; today: string; onClose: () => void }) {
  const router = useRouter();
  const [from, setFrom] = useState(accounts[0]?.id ?? "");
  const [to, setTo] = useState(accounts[1]?.id ?? "");
  const [amount, setAmount] = useState("");
  const [occurredOn, setOccurredOn] = useState(today);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);

  async function submit() {
    if (busy || sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const res = await transferAction({ fromAccountId: from, toAccountId: to, amount: Number(amount), occurredOn, note });
      if (!res.ok) throw new Error(res.error);
      toast.success(a.treasury.saved);
      onClose();
      router.refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <AdminSheet
      title={a.treasury.transferTitle}
      onClose={onClose}
      busy={busy}
      closeLabel={a.treasury.cancel}
      footer={
        <AdminSheetActions>
          <AdminButton variant="ghost" disabled={busy} onClick={onClose}>
            {a.treasury.cancel}
          </AdminButton>
          <AdminButton disabled={busy || !(Number(amount) > 0) || from === to} onClick={() => void submit()}>
            {busy ? a.treasury.saving : a.treasury.transfer}
          </AdminButton>
        </AdminSheetActions>
      }
    >
      <AdminSelect label={a.treasury.from} value={from} disabled={busy} onChange={(e) => setFrom(e.target.value)}>
        {accounts.map((acc) => (
          <option key={acc.id} value={acc.id}>
            {acc.name} ({formatMoney(acc.balance, "MRU")})
          </option>
        ))}
      </AdminSelect>
      <AdminSelect label={a.treasury.to} value={to} disabled={busy} onChange={(e) => setTo(e.target.value)}>
        {accounts.map((acc) => (
          <option key={acc.id} value={acc.id}>
            {acc.name}
          </option>
        ))}
      </AdminSelect>
      <AdminInput
        label={a.treasury.amount}
        type="number"
        inputMode="decimal"
        step="0.01"
        min={0}
        dir="ltr"
        value={amount}
        disabled={busy}
        onChange={(e) => setAmount(e.target.value)}
      />
      <AdminInput label={a.treasury.date} type="date" dir="ltr" max={today} value={occurredOn} disabled={busy} onChange={(e) => setOccurredOn(e.target.value)} />
      <AdminInput label={a.treasury.note} value={note} disabled={busy} onChange={(e) => setNote(e.target.value)} />
    </AdminSheet>
  );
}
