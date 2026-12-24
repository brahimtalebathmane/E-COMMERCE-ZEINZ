import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import type { AgentBalance } from "@/lib/treasury/data";

const t = a.treasury.agentBalance;
const acc = a.treasury.agentAccount;
const mru = (n: number) => formatMoney(n, "MRU");

/** "delivery X / station Y": the two parts of one fees total. */
export function FeeSplit({ total, station }: { total: number; station: number }) {
  return (
    <>
      {t.split.replace("{delivery}", mru(total - station)).replace("{station}", mru(station))}
    </>
  );
}

/** 126: «له عندنا» (positive, green) / «عليه لنا» (negative, red) / «الحساب مصفّى». */
export function balanceLabel(balance: number): { label: string; tone: string } {
  if (Math.abs(balance) < 0.005) return { label: acc.settled, tone: "text-[var(--muted)]" };
  return balance > 0
    ? { label: acc.forHim, tone: "text-[var(--success)]" }
    : { label: acc.onHim, tone: "text-[var(--danger)]" };
}

export function BalanceFigure({ balance, size = "lg" }: { balance: number; size?: "lg" | "xl" }) {
  const { label, tone } = balanceLabel(balance);
  return (
    <span className="block">
      <span className={`block font-bold tabular-nums ${size === "xl" ? "text-3xl" : "text-xl"} ${tone}`} dir="ltr">
        {mru(Math.abs(balance))}
      </span>
      <span className={`block text-xs font-semibold ${tone}`}>{label}</span>
    </span>
  );
}

/** A delivery agent's running account: the all-periods balance, cash in hand, missing fees. */
export function AgentBalanceSummary({ balance: b }: { balance: AgentBalance }) {
  return (
    <div className="space-y-3">
      <dl className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl border border-[var(--admin-border)] p-3">
          <dt className="text-xs font-semibold text-[var(--muted)]">{acc.balanceAllTime}</dt>
          <dd>
            <BalanceFigure balance={b.balance} />
          </dd>
        </div>
        <div className="rounded-xl border border-[var(--admin-border)] p-3">
          <dt className="text-xs font-semibold text-[var(--muted)]">{acc.cashHeld}</dt>
          <dd>
            <span className={`block text-xl font-bold tabular-nums ${b.cashHeld > 0 ? "text-[var(--warning)]" : ""}`} dir="ltr">
              {mru(b.cashHeld)}
            </span>
            <span className="block text-xs text-[var(--muted)]">{acc.cashHeldInDebit.replace("{count}", String(b.cashOrders))}</span>
          </dd>
        </div>
      </dl>
      {b.missingFeeOrders > 0 ? (
        <p className="text-xs font-semibold text-[var(--warning)]">{acc.missingFees.replace("{count}", String(b.missingFeeOrders))}</p>
      ) : null}
      {b.interiorAwaitingOrders > 0 ? (
        <p className="text-xs text-[var(--muted)]">
          {a.treasury.interiorAwaitingLine
            .replace("{count}", String(b.interiorAwaitingOrders))
            .replace("{amount}", mru(b.interiorAwaitingAmount))}
        </p>
      ) : null}
    </div>
  );
}
