import { formatMoney } from "@/lib/currency";
import type { StaffCommissionBalance } from "@/lib/commissions/data";

const mru = (n: number) => formatMoney(n, "MRU");

/** 155: balance, earned, paid, and orders still waiting for delivery. */
export function BalanceTiles({ b }: { b: StaffCommissionBalance }) {
  return (
    <div className="space-y-3">
      <div>
        <p className="text-xs font-semibold text-muted">الرصيد المستحق</p>
        <p className={`text-3xl font-bold tabular-nums ${b.balance < 0 ? "text-danger" : "text-success"}`} dir="ltr">
          {mru(b.balance)}
        </p>
      </div>
      <dl className="grid grid-cols-3 gap-2 text-center">
        <div className="rounded-xl bg-fill px-2 py-2.5">
          <dt className="text-[12px] text-muted">العمولات</dt>
          <dd className="mt-0.5 text-[15px] font-bold tabular-nums" dir="ltr">{mru(b.earned)}</dd>
          <dd className="text-[11px] text-muted">{b.earnedOrders} طلب مسلّم</dd>
        </div>
        <div className="rounded-xl bg-fill px-2 py-2.5">
          <dt className="text-[12px] text-muted">المدفوع</dt>
          <dd className="mt-0.5 text-[15px] font-bold tabular-nums" dir="ltr">{mru(b.paid)}</dd>
        </div>
        <div className="rounded-xl bg-fill px-2 py-2.5">
          <dt className="text-[12px] text-muted">بانتظار التسليم</dt>
          <dd className="mt-0.5 text-[15px] font-bold tabular-nums">{b.awaitingOrders}</dd>
          <dd className="text-[11px] text-muted">طلب أكّدته</dd>
        </div>
      </dl>
      <p className="text-xs text-muted">
        {b.rate > 0
          ? `عمولتك الحالية ${mru(b.rate)} عن كل طلب تؤكّده ويُسلَّم. تظهر بعد التسليم، وتُلغى إذا رجع الطلب.`
          : "لم تُحدَّد لك عمولة بعد."}
      </p>
    </div>
  );
}
