"use client";

import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import { formatDateAr } from "@/lib/format-date";
import { settlementPreview } from "@/lib/treasury/calculations";
import { AdminBadge, AdminButton, AdminCard, AdminEmptyState, AdminInput, AdminSelect } from "@/components/admin/ui";
import type { AgentBalance, TreasuryAccount, TreasuryParty, UnsettledOrder } from "@/lib/treasury/data";
import { assignAgentAction, settleAction } from "../actions";
import { AgentBalanceSummary, FeeSplit } from "../AgentBalanceSummary";

export function SettleForm({
  agents,
  selectedAgentId,
  accounts,
  unsettled,
  balance,
  canManage,
  today,
}: {
  agents: TreasuryParty[];
  selectedAgentId: string | null;
  accounts: TreasuryAccount[];
  unsettled: UnsettledOrder[];
  /** The selected agent's fees, all periods. */
  balance: AgentBalance | null;
  canManage: boolean;
  today: string;
}) {
  const router = useRouter();
  const mine = useMemo(() => unsettled.filter((o) => o.deliveryAgentId === selectedAgentId), [unsettled, selectedAgentId]);
  const sales = mine.filter((o) => o.kind === "sale");
  // 119: interior wallet payments awaiting confirmation — shown apart, never ticked into a settlement.
  const interiorAwaiting = mine.filter((o) => o.kind === "interior_payment");
  // 127: sales cash only. Fees of collected / returned orders are paid from the agent's account.
  const settleable = sales.length;
  const unassigned = unsettled.filter((o) => !o.deliveryAgentId);

  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [fees, setFees] = useState<Record<string, string>>({});
  const [keepFees, setKeepFees] = useState(true);
  const [received, setReceived] = useState("");
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? "");
  const [settledOn, setSettledOn] = useState(today);
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);

  const feeOf = (o: UnsettledOrder): number | null => {
    const raw = fees[o.orderId];
    if (raw !== undefined && raw.trim() !== "") return Number(raw);
    return o.deliveryCost;
  };
  const selectedSales = sales.filter((o) => ticked.has(o.orderId));
  const preview = settlementPreview({
    sales: selectedSales.map((o) => ({ totalPrice: o.totalPrice, fee: feeOf(o) })),
    returns: [],
    agentKeepsFees: keepFees,
    received: received.trim() === "" ? null : Number(received),
  });
  const selected = selectedSales;
  const stationFees = selected.reduce((s, o) => s + Math.min(o.stationFee, feeOf(o) ?? 0), 0);
  // 127: the price he hands over leaves «عليه»; the fees he keeps enter «عليه»; a corrected fee changes «له».
  const feeChange = selected.reduce((s, o) => s + ((feeOf(o) ?? 0) - (o.deliveryCost ?? 0)), 0);
  const keptFees = keepFees ? selected.reduce((s, o) => s + (feeOf(o) ?? 0), 0) : 0;
  const handedOver = selected.reduce((s, o) => s + o.totalPrice, 0);
  const balanceAfter = balance ? balance.balance + handedOver + feeChange - keptFees : 0;
  const missingFee = keepFees && selected.some((o) => feeOf(o) == null);

  function toggle(id: string, on: boolean) {
    setTicked((cur) => {
      const next = new Set(cur);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function assign(orderId: string, partyId: string) {
    const res = await assignAgentAction(orderId, partyId || null);
    if (!res.ok) toast.error(res.error);
    else {
      toast.success(a.treasury.saved);
      router.refresh();
    }
  }

  async function submit() {
    if (saving || sending.current || !selectedAgentId) return;
    sending.current = true;
    setSaving(true);
    try {
      const line = (o: UnsettledOrder) => {
        const raw = fees[o.orderId];
        return { orderId: o.orderId, fee: raw !== undefined && raw.trim() !== "" ? Number(raw) : null };
      };
      const res = await settleAction({
        partyId: selectedAgentId,
        accountId,
        settledOn,
        sales: selectedSales.map(line),
        agentKeepsFees: keepFees,
        received: Number(received),
        reason,
        note,
      });
      if (!res.ok) throw new Error(res.error);
      toast.success(a.treasury.settleDone);
      setTicked(new Set());
      setFees({});
      setReceived("");
      setReason("");
      setNote("");
      router.refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      sending.current = false;
      setSaving(false);
    }
  }

  const orderList = (list: UnsettledOrder[], kind: "sale") => (
    <ul className="divide-y divide-line">
      <li className="flex min-h-[44px] items-center gap-3 py-2 text-xs text-muted">
        <input
          type="checkbox"
          className="h-5 w-5 shrink-0 rounded accent-[var(--accent)] md:h-4 md:w-4"
          aria-label={a.treasury.selectAll}
          disabled={saving || !canManage}
          checked={list.length > 0 && list.every((o) => ticked.has(o.orderId))}
          onChange={(e) => list.forEach((o) => toggle(o.orderId, e.target.checked))}
        />
        {a.treasury.selectAll}
      </li>
      {list.map((o) => (
        <li key={o.orderId} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3 text-sm md:py-2">
          <input
            type="checkbox"
            className="h-5 w-5 shrink-0 rounded accent-[var(--accent)] md:h-4 md:w-4"
            disabled={saving || !canManage}
            checked={ticked.has(o.orderId)}
            onChange={(e) => toggle(o.orderId, e.target.checked)}
            aria-label={o.orderId}
          />
          <span className="min-w-0 flex-1 break-words">
            <span className="font-semibold">{o.productName}</span>
            {o.quantity > 1 ? <span dir="ltr"> ×{o.quantity}</span> : null}{" "}
            <span className="text-xs text-muted">
              {o.customerName ?? "—"} · {formatDateAr(kind === "sale" ? o.shippedAt ?? o.orderedAt : o.returnedAt ?? o.orderedAt)}
            </span>
            {o.carriedOver ? (
              <span className="ms-2">
                <AdminBadge hue="neutral" size="sm">
                  {a.treasury.carriedOver}
                </AdminBadge>
              </span>
            ) : null}
          </span>
          {kind === "sale" ? (
            <span className="shrink-0 text-end font-semibold tabular-nums md:w-24 md:font-normal" dir="ltr">
              {formatMoney(o.totalPrice, "MRU")}
            </span>
          ) : null}
          <label className="flex basis-full flex-wrap items-center gap-1 text-xs md:basis-auto md:flex-nowrap">
            <span className="text-muted">{a.treasury.colFee}</span>
            <input
              type="number"
              inputMode="decimal"
              min={0}
              step="0.01"
              dir="ltr"
              disabled={saving || !canManage}
              value={fees[o.orderId] ?? (o.deliveryCost == null ? "" : String(o.deliveryCost))}
              placeholder={a.treasury.feeMissing}
              onChange={(e) => setFees((cur) => ({ ...cur, [o.orderId]: e.target.value }))}
              className={`admin-input min-w-0 flex-1 text-end tabular-nums md:w-24 md:flex-none md:!min-h-[36px] ${o.deliveryCost == null && !fees[o.orderId] ? "border-amber-400/60" : ""}`}
            />
            {o.stationFee > 0 ? (
              <span className="text-muted">{a.treasury.agentBalance.stationIncluded.replace("{amount}", formatMoney(o.stationFee, "MRU"))}</span>
            ) : null}
          </label>
          {canManage && agents.length > 1 ? (
            <select
              aria-label={a.treasury.moveTo}
              className="admin-input basis-full md:w-36 md:basis-auto md:!min-h-[36px] md:text-xs"
              value=""
              disabled={saving}
              onChange={(e) => void assign(o.orderId, e.target.value)}
            >
              <option value="">{a.treasury.moveTo}</option>
              {agents
                .filter((ag) => ag.id !== selectedAgentId)
                .map((ag) => (
                  <option key={ag.id} value={ag.id}>
                    {ag.name}
                  </option>
                ))}
            </select>
          ) : null}
        </li>
      ))}
    </ul>
  );

  return (
    <div className="space-y-5">
      <AdminCard>
        <p className="mb-2 text-[13px] font-semibold text-muted">{a.treasury.chooseAgent}</p>
        <div className="admin-chip-strip" role="radiogroup" aria-label={a.treasury.chooseAgent}>
          {agents.map((ag) => (
            <button
              key={ag.id}
              type="button"
              role="radio"
              aria-checked={ag.id === selectedAgentId}
              className="admin-chip"
              data-active={ag.id === selectedAgentId}
              onClick={() => router.push(`/admin/treasury/settle?agent=${ag.id}`, { scroll: false })}
            >
              {ag.name}
            </button>
          ))}
        </div>
        {balance ? (
          <div className="mt-4">
            <AgentBalanceSummary balance={balance} />
          </div>
        ) : null}
      </AdminCard>

      {unassigned.length > 0 && canManage ? (
        <AdminCard title={`${a.treasury.unassignedSection} (${unassigned.length})`}>
          <ul className="divide-y divide-line">
            {unassigned.map((o) => (
              <li key={o.orderId} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3 text-sm md:py-2">
                <span className="min-w-0 flex-1 break-words">
                  <span className="font-semibold">{o.productName}</span>{" "}
                  <span className="text-xs text-muted">{o.customerName ?? "—"}</span>
                </span>
                <span className="tabular-nums" dir="ltr">
                  {formatMoney(o.totalPrice, "MRU")}
                </span>
                <select
                  aria-label={a.treasury.assignTo}
                  className="admin-input basis-full md:w-40 md:basis-auto md:!min-h-[36px] md:text-xs"
                  value=""
                  onChange={(e) => void assign(o.orderId, e.target.value)}
                >
                  <option value="">{a.treasury.assignTo}</option>
                  {agents.map((ag) => (
                    <option key={ag.id} value={ag.id}>
                      {ag.name}
                    </option>
                  ))}
                </select>
              </li>
            ))}
          </ul>
        </AdminCard>
      ) : null}

      {settleable === 0 ? (
        <div className="admin-card"><AdminEmptyState title={a.treasury.noUnsettled} /></div>
      ) : (
        <>
          {sales.length > 0 ? (
            <AdminCard title={`${a.treasury.salesSection} (${sales.length})`}>{orderList(sales, "sale")}</AdminCard>
          ) : null}
        </>
      )}

      {interiorAwaiting.length > 0 ? (
        <AdminCard title={`${a.treasury.interiorAwaiting} (${interiorAwaiting.length})`}>
          <p className="text-xs text-muted">{a.treasury.interiorAwaitingHint}</p>
          <ul className="mt-3 divide-y divide-line text-sm">
            {interiorAwaiting.map((o) => (
              <li key={o.orderId} className="flex items-center justify-between gap-3 py-2">
                <span className="min-w-0 break-words">
                  <span className="font-semibold">{o.productName}</span>{" "}
                  <span className="text-xs text-muted">
                    {o.customerName ?? "—"} · {formatDateAr(o.shippedAt ?? o.orderedAt)}
                  </span>
                </span>
                <span className="tabular-nums" dir="ltr">
                  {formatMoney(o.totalPrice, "MRU")}
                </span>
              </li>
            ))}
          </ul>
        </AdminCard>
      ) : null}

      {canManage && settleable > 0 ? (
        <AdminCard>
          <div className="grid gap-2 text-[14px] sm:grid-cols-2" role="radiogroup">
            <label className={`flex min-h-[48px] cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 transition-colors ${keepFees ? "bg-brand-soft font-semibold text-ink ring-1 ring-[var(--accent)]" : "bg-fill"}`}>
              <input type="radio" className="h-4 w-4 shrink-0 accent-[var(--accent)]" name="keep-fees" checked={keepFees} disabled={saving} onChange={() => setKeepFees(true)} />
              {a.treasury.agentKeepsFees}
            </label>
            <label className={`flex min-h-[48px] cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 transition-colors ${!keepFees ? "bg-brand-soft font-semibold text-ink ring-1 ring-[var(--accent)]" : "bg-fill"}`}>
              <input type="radio" className="h-4 w-4 shrink-0 accent-[var(--accent)]" name="keep-fees" checked={!keepFees} disabled={saving} onChange={() => setKeepFees(false)} />
              {a.treasury.agentKeepsFeesOff}
            </label>
          </div>
          <dl className="mt-4 grid grid-cols-2 gap-2 text-sm sm:grid-cols-3 [&>div]:rounded-xl [&>div]:bg-fill [&>div]:px-3 [&>div]:py-2.5">
            <div>
              <dt className="text-xs text-muted">{a.treasury.collected}</dt>
              <dd className="break-words font-bold tabular-nums" dir="ltr">
                {formatMoney(preview.collected, "MRU")}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted">{a.treasury.fees}</dt>
              <dd className="break-words font-bold tabular-nums" dir="ltr">
                {formatMoney(preview.fees, "MRU")}
              </dd>
              {preview.fees > 0 ? (
                <dd className="text-xs text-muted">
                  <FeeSplit total={preview.fees} station={stationFees} />
                </dd>
              ) : null}
            </div>
            <div className="col-span-2 sm:col-span-1">
              <dt className="text-xs text-muted">{a.treasury.expected}</dt>
              <dd className={`text-[18px] font-bold tabular-nums ${preview.expectedNet < 0 ? "text-warning" : "text-success"}`} dir="ltr">
                {formatMoney(preview.expectedNet, "MRU")}
              </dd>
            </div>
          </dl>
          {balance && selected.length > 0 ? (
            <p className="mt-3 break-words text-sm">
              {a.treasury.agentBalance.balance}:{" "}
              <span className="font-bold" dir="ltr">
                {formatMoney(balance.balance, "MRU")}
              </span>{" "}
              · {a.treasury.agentBalance.afterSettlement}:{" "}
              <span className="font-bold" dir="ltr">
                {formatMoney(balanceAfter, "MRU")}
              </span>
            </p>
          ) : null}
          {preview.expectedNet < 0 ? <p className="mt-1 text-xs text-warning">{a.treasury.expectedNegative}</p> : null}
          {missingFee ? <p className="mt-1 text-xs text-warning">{a.treasury.feeMissing}</p> : null}

          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <AdminInput
                label={a.treasury.received}
                hint={a.treasury.receivedHint}
                type="number"
                inputMode="decimal"
                step="0.01"
                dir="ltr"
                value={received}
                disabled={saving}
                onChange={(e) => setReceived(e.target.value)}
              />
              {preview.expectedNet > 0 && received.trim() === "" ? (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setReceived(String(Math.round(preview.expectedNet * 100) / 100))}
                  className="inline-flex min-h-[32px] items-center rounded-full bg-brand-soft px-3 text-[13px] font-semibold text-brand"
                >
                  استلمتُ المبلغ المتوقع (<span dir="ltr">{formatMoney(preview.expectedNet, "MRU")}</span>)
                </button>
              ) : null}
            </div>
            <AdminSelect label={a.treasury.receivedInto} value={accountId} disabled={saving} onChange={(e) => setAccountId(e.target.value)}>
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.name}
                </option>
              ))}
            </AdminSelect>
            <AdminInput
              label={a.treasury.date}
              type="date"
              dir="ltr"
              max={today}
              value={settledOn}
              disabled={saving}
              onChange={(e) => setSettledOn(e.target.value)}
            />
          </div>
          {received.trim() !== "" && preview.difference !== 0 ? (
            <div className="mt-3 space-y-2">
              <p className="text-sm font-semibold text-warning">
                {a.treasury.difference}: <span dir="ltr">{formatMoney(preview.difference, "MRU")}</span>
              </p>
              <AdminInput label={a.treasury.differenceReason} value={reason} disabled={saving} onChange={(e) => setReason(e.target.value)} />
            </div>
          ) : null}
          <div className="mt-3">
            <AdminInput label={a.treasury.note} value={note} disabled={saving} onChange={(e) => setNote(e.target.value)} />
          </div>
          <div className="admin-sticky-actions md:mt-4 md:justify-end">
            <AdminButton
              className="w-full md:w-auto md:min-w-[12rem]"
              disabled={
                saving ||
                ticked.size === 0 ||
                received.trim() === "" ||
                !accountId ||
                (preview.difference !== 0 && !reason.trim())
              }
              onClick={() => void submit()}
            >
              {saving ? a.treasury.saving : a.treasury.settleSubmit}
            </AdminButton>
          </div>
        </AdminCard>
      ) : null}
    </div>
  );
}
