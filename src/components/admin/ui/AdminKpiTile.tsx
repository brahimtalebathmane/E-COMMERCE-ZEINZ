type Props = {
  label: string;
  value: string;
  accent?: string;
  emphasize?: boolean;
  hint?: string;
};

export function AdminKpiTile({ label, value, accent, emphasize, hint }: Props) {
  const valueClass = emphasize
    ? value.trim().startsWith("-")
      ? "text-danger"
      : "text-success"
    : "text-ink";

  return (
    <div className="admin-kpi-tile">
      <p className="admin-kpi-label flex items-center gap-1.5">
        {accent ? (
          <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: accent }} aria-hidden />
        ) : null}
        <span className="min-w-0 truncate">{label}</span>
      </p>
      <p className={`admin-kpi-value ${valueClass}`} dir="ltr">
        {value}
      </p>
      {hint ? <p className="mt-1 text-[11px] text-muted">{hint}</p> : null}
    </div>
  );
}
