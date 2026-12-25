"use client";

import { useId, useState, type ChangeEvent, type ReactNode } from "react";

/**
 * Arabic file field (redesign 2026-12-25). The native input shows the phone's
 * own words ("Choose File / no file selected" in English on iOS); this one
 * shows a dashed row with our words and the chosen file's name. The change
 * event is passed through unchanged, so handlers stay as they were.
 */
export function AdminFilePicker({
  accept,
  disabled,
  onChange,
  label,
  hint,
  buttonLabel = "اختيار ملف",
  emptyLabel = "لم يُختر ملف",
  status,
  className = "",
}: {
  accept?: string;
  disabled?: boolean;
  onChange: (e: ChangeEvent<HTMLInputElement>) => void;
  label?: ReactNode;
  hint?: ReactNode;
  buttonLabel?: string;
  emptyLabel?: string;
  /** Replaces the file name line (e.g. «جارٍ الرفع…» or «✓ تم الرفع»). */
  status?: ReactNode;
  className?: string;
}) {
  const id = useId();
  const [name, setName] = useState<string | null>(null);

  return (
    <div className={`block min-w-0 space-y-1.5 ${className}`}>
      {label ? (
        <label htmlFor={id} className="block text-[13px] font-semibold text-ink">
          {label}
        </label>
      ) : null}
      <label
        htmlFor={id}
        className={`flex min-h-[52px] w-full min-w-0 items-center gap-3 rounded-xl border border-dashed border-line-strong bg-fill px-3 py-2 transition-colors ${
          disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:bg-fill-strong"
        }`}
      >
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface text-brand" aria-hidden>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="m21.4 11.1-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5" />
          </svg>
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-semibold text-brand">{buttonLabel}</span>
          <span className="block truncate text-[12px] text-muted" dir="auto">
            {status ?? name ?? emptyLabel}
          </span>
        </span>
        <input
          id={id}
          type="file"
          accept={accept}
          disabled={disabled}
          className="sr-only"
          onChange={(e) => {
            setName(e.target.files?.[0]?.name ?? null);
            onChange(e);
          }}
        />
      </label>
      {hint ? <p className="text-[12px] text-muted">{hint}</p> : null}
    </div>
  );
}
