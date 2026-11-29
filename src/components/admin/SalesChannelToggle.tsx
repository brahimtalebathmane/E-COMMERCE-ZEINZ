"use client";

import type { ProductSalesChannel } from "@/types";
import { AdminLinkButton } from "@/components/admin/ui";
import { adminAr as a } from "@/locales/admin-ar";

const OPTIONS: { value: ProductSalesChannel; label: string }[] = [
  { value: "landing_page", label: a.productForm.salesChannelLanding },
  { value: "whatsapp", label: a.productForm.salesChannelWhatsApp },
];

/**
 * «صفحة هبوط» / «واتساب فقط» (migration 094). Can change at any time: the
 * landing page content is never deleted, a WhatsApp product just has no
 * public page. Affiliate products are locked to the landing page.
 */
export function SalesChannelToggle({
  value,
  onChange,
  locked = false,
  lockedNote,
}: {
  value: ProductSalesChannel;
  onChange: (next: ProductSalesChannel) => void;
  locked?: boolean;
  lockedNote?: string;
}) {
  return (
    <fieldset className="rounded-xl border border-[var(--accent-muted)] bg-[var(--card)] p-4">
      <legend className="px-1 text-sm font-semibold text-[var(--foreground)]">{a.productForm.salesChannel}</legend>
      <div role="radiogroup" aria-label={a.productForm.salesChannel} className="mt-1 grid grid-cols-2 gap-2">
        {OPTIONS.map((o) => {
          const selected = value === o.value;
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={locked && !selected}
              onClick={() => onChange(o.value)}
              className={`min-h-[44px] rounded-xl border px-3 py-2 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-50 ${
                selected
                  ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                  : "border-[var(--admin-border-strong)] bg-[var(--fill)] text-[var(--foreground)] hover:bg-[var(--fill-strong)]"
              }`}
            >
              {o.label}
            </button>
          );
        })}
      </div>
      <p className="mt-2 text-xs text-[var(--muted)]">{locked && lockedNote ? lockedNote : a.productForm.salesChannelHint}</p>
    </fieldset>
  );
}

/** Non-blocking notice: the product saves, the page is just not published yet. */
export function LandingIncompleteNotice({
  missing,
  completeHref,
}: {
  missing: string[];
  completeHref?: string;
}) {
  return (
    <div
      className="flex flex-col gap-3 rounded-xl border border-amber-400/50 bg-amber-400/10 p-4 text-sm sm:flex-row sm:items-center sm:justify-between"
      role="status"
    >
      <div>
        <p className="font-semibold">{a.productForm.landingIncompleteTitle}</p>
        <p className="mt-1 text-xs text-[var(--muted)]">
          {a.productForm.landingIncompleteBody} {missing.join("، ")}
        </p>
      </div>
      {completeHref ? (
        <AdminLinkButton href={completeHref} variant="sm-ghost" className="shrink-0">
          {a.productForm.landingIncompleteAction}
        </AdminLinkButton>
      ) : null}
    </div>
  );
}
