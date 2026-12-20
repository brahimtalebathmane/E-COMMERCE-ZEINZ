"use client";

import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { formatPrice } from "@/lib/currency";

/**
 * The recharts charts of the profit pages, in their own chunk: recharts is
 * the heaviest library of the admin, so it loads only where a chart is drawn
 * (next/dynamic, ssr: false, Zeina loader meanwhile — see charts-lazy.tsx).
 */
const TOOLTIP_STYLE = {
  background: "var(--admin-elevated)",
  border: "1px solid var(--admin-border-strong)",
  borderRadius: 8,
  fontSize: 12,
};

export default function NetProfitLineChart({
  data,
  tickFormatter,
  labelFormatter,
  showPrev = false,
}: {
  data: object[];
  tickFormatter: (value: string) => string;
  labelFormatter?: (label: string) => string;
  /** Dashed previous-period line (dataKey "prevNetProfit"). */
  showPrev?: boolean;
}) {
  return (
    <ResponsiveContainer width="100%" height="100%">
      <LineChart data={data}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--admin-border)" />
        <XAxis dataKey="date" tickFormatter={tickFormatter} stroke="var(--muted)" fontSize={11} />
        <YAxis stroke="var(--muted)" fontSize={11} width={70} tickFormatter={(v) => formatPrice(Number(v))} />
        <Tooltip
          formatter={(value) => formatPrice(Number(value))}
          {...(labelFormatter ? { labelFormatter: (label: unknown) => labelFormatter(String(label)) } : {})}
          contentStyle={TOOLTIP_STYLE}
        />
        <Line type="monotone" dataKey="netProfit" stroke="var(--accent)" strokeWidth={2} dot={false} />
        {showPrev ? (
          <Line
            type="monotone"
            dataKey="prevNetProfit"
            stroke="var(--muted)"
            strokeWidth={1.5}
            strokeDasharray="5 4"
            dot={false}
          />
        ) : null}
      </LineChart>
    </ResponsiveContainer>
  );
}

export function NetProfitSparklineChart({ data }: { data: object[] }) {
  return (
    <ResponsiveContainer width="100%" height="100%">
      <LineChart data={data}>
        <Line type="monotone" dataKey="netProfit" stroke="var(--accent)" strokeWidth={1.5} dot={false} />
      </LineChart>
    </ResponsiveContainer>
  );
}
