import { adminAr as a } from "@/locales/admin-ar";
import { formatMoney } from "@/lib/currency";
import type { AgentBalance } from "@/lib/treasury/data";

const t = a.treasury.agentBalance;
const mru = (n: number) => formatMoney(n, "MRU");

/** "delivery X / station Y": the two parts of one fees total. */
export function FeeSplit({ total, station }: { total: number; station: number }) {
  return (
    <>
      {t.split.replace("{delivery}", mru(total - station)).replace("{station}", mru(station))}
    </>
  );
}

function Tile({ label, value, tone, children }: { label: string; value: number; tone?: string; children?: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-[var(--admin-border)] p-3">
      <dt className="text-xs font-semibold text-[var(--muted)]">{label}</dt>
      <dd>
        <span className={`block text-lg font-bold tabular-nums ${tone ?? ""}`} dir="ltr">
          {mru(value)}
        </span>
        <span className="block space-y-0.5 text-xs text-[var(--muted)]">{children}</span>
      </dd>
    </div>
  );
}

/** A delivery agent's account: owed to him, taken, what he owes, net. */
export function AgentBalanceSummary({ balance: b }: { balance: AgentBalance }) {
  const net = b.owedTotal - b.cashHeld;
  return (
    <div className="space-y-3">
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Tile label={`${t.owed} (${t.balance})`} value={b.owedTotal} tone="text-[var(--success)]">
          <span className="block">{t.owedHint.replace("{count}", String(b.owedOrders))}</span>
          <span className="block font-semibold">
            <FeeSplit total={b.owedTotal} station={b.owedStation} />
          </span>
        </Tile>
        <Tile label={t.taken} value={b.takenTotal}>
          <span className="block">{t.takenHint}</span>
          <span className="block font-semibold">
            <FeeSplit total={b.takenTotal} station={b.takenStation} />
          </span>
        </Tile>
        <Tile label={t.owes} value={b.cashHeld} tone={b.cashHeld > 0 ? "text-[var(--warning)]" : undefined}>
          {t.owesHint.replace("{count}", String(b.cashOrders))}
        </Tile>
        <Tile label={t.net} value={Math.abs(net)}>
          {net === 0 ? null : net > 0 ? t.netForHim : t.netOnHim}
        </Tile>
      </dl>
      {b.owedInteriorAwaiting > 0 ? (
        <p className="text-xs text-[var(--muted)]">{t.interiorPart.replace("{amount}", mru(b.owedInteriorAwaiting))}</p>
      ) : null}
      {b.owedMissingFee > 0 ? (
        <p className="text-xs text-[var(--warning)]">{t.missing.replace("{count}", String(b.owedMissingFee))}</p>
      ) : null}
      {b.deferred > 0 ? <p className="text-xs text-[var(--warning)]">{t.deferred.replace("{amount}", mru(b.deferred))}</p> : null}
    </div>
  );
}
