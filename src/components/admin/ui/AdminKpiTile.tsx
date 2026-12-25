import Link from "next/link";
import type { ReactNode } from "react";
import { STATUS_HUE_CLASSES, type StatusHue } from "./status-colors";

type Props = {
  label: string;
  value: string;
  /** Colour of the small dot before the label (when there is no icon). */
  accent?: string;
  /** Value green when positive, red when negative. */
  emphasize?: boolean;
  hint?: ReactNode;
  /** Icon in a tinted tile (redesign 2026-12-25). */
  icon?: ReactNode;
  tone?: StatusHue;
  /** Change against the previous period, e.g. "+12%". */
  delta?: { label: string; direction: "up" | "down" | "flat"; good?: boolean } | null;
  href?: string;
};

/**
 * One figure: label, big number, optional icon, change and hint.
 * Server-safe (no state). With href the whole tile is a link.
 */
export function AdminKpiTile({ label, value, accent, emphasize, hint, icon, tone = "neutral", delta, href }: Props) {
  const valueClass = emphasize
    ? value.trim().startsWith("-")
      ? "text-danger"
      : "text-success"
    : "text-ink";
  const hue = STATUS_HUE_CLASSES[tone];
  const deltaGood = delta ? (delta.good ?? delta.direction === "up") : false;

  const body = (
    <>
      <div className="flex items-start justify-between gap-2">
        <p className="admin-kpi-label flex min-w-0 items-center gap-1.5">
          {accent && !icon ? (
            <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: accent }} aria-hidden />
          ) : null}
          <span className="min-w-0 truncate">{label}</span>
        </p>
        {icon ? (
          <span className={`-mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] ${hue.pill}`} aria-hidden>
            {icon}
          </span>
        ) : null}
      </div>
      <p className={`admin-kpi-value ${valueClass}`} dir="ltr">
        {value}
      </p>
      {delta || hint ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
          {delta ? (
            <span
              className={`inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 font-semibold tabular-nums ${
                delta.direction === "flat"
                  ? "bg-fill text-muted"
                  : deltaGood
                    ? "bg-[var(--hue-emerald-bg)] text-[var(--hue-emerald-fg)]"
                    : "bg-[var(--hue-red-bg)] text-[var(--hue-red-fg)]"
              }`}
              dir="ltr"
            >
              {delta.direction === "up" ? "↑" : delta.direction === "down" ? "↓" : "→"} {delta.label}
            </span>
          ) : null}
          {hint ? <span className="min-w-0 text-muted">{hint}</span> : null}
        </div>
      ) : null}
    </>
  );

  if (href) {
    return (
      <Link href={href} className="admin-kpi-tile admin-pressable block">
        {body}
      </Link>
    );
  }
  return <div className="admin-kpi-tile">{body}</div>;
}
