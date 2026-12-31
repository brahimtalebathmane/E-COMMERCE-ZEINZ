import { formatMoney } from "@/lib/currency";
import { formatDateAr } from "@/lib/format-date";
import type { CommissionStatementLine } from "@/lib/commissions/data";

const mru = (n: number) => formatMoney(n, "MRU");

const REVERSE_LABEL: Record<string, string> = {
  internal_return: "مرتجع",
  cancelled: "ملغى",
  deleted: "محذوف",
};

/** 155: the commission statement, newest first. */
export function StatementList({ lines }: { lines: CommissionStatementLine[] }) {
  if (lines.length === 0) {
    return <p className="text-sm text-muted">لا توجد عمولات أو دفعات بعد.</p>;
  }
  return (
    <ul className="divide-y divide-line">
      {lines.map((l, i) => {
        const isCommission = l.entryType === "commission";
        const title = isCommission
          ? `طلب ${l.orderCode ?? ""}${l.productName ? ` · ${l.productName}` : ""}`
          : l.entryType === "payout_reversal"
            ? "عكس دفع عمولة"
            : `دفع عمولة${l.accountName ? ` · ${l.accountName}` : ""}`;
        const sign = isCommission ? (l.counted ? "+" : "") : l.amount >= 0 ? "−" : "+";
        const tone = isCommission ? (l.counted ? "text-success" : "text-muted line-through") : "text-danger";
        return (
          <li key={`${l.entryType}-${l.orderId ?? l.transactionId ?? i}`} className="flex items-start justify-between gap-3 py-2.5">
            <div className="min-w-0">
              <p className="truncate text-[14px] font-semibold text-ink">{title}</p>
              <p className="text-xs text-muted">
                {formatDateAr(l.occurredAt)}
                {isCommission && !l.counted ? ` · لا تُحتسب: ${REVERSE_LABEL[l.reverseStatus ?? ""] ?? "لم يعد مسلّماً"}` : ""}
                {!isCommission && l.note ? ` · ${l.note}` : ""}
              </p>
            </div>
            <span className={`shrink-0 text-[15px] font-bold tabular-nums ${tone}`} dir="ltr">
              {sign}
              {mru(Math.abs(l.amount))}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
