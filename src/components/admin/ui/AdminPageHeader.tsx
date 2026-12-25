import Link from "next/link";
import type { ReactNode } from "react";

type Props = {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  /** Small link above the title, back to the parent page. */
  back?: { href: string; label: string };
  /** Small line above the title (context, e.g. the section). */
  eyebrow?: ReactNode;
};

/**
 * In-page header (redesign 2026-12-25). The shell bar names the section, so
 * this is the only title on the page: 22px on the phone, 28px on a computer.
 * A long helper text folds to one line on the phone (tap to read it all), so
 * the first screen shows the work, not the explanation.
 */
export function AdminPageHeader({ title, subtitle, actions, back, eyebrow }: Props) {
  const longSubtitle = typeof subtitle === "string" && subtitle.length > 70;
  return (
    <header className="mb-5 flex flex-col gap-3 md:mb-7 md:flex-row md:items-end md:justify-between md:gap-6">
      <div className="min-w-0 flex-1">
        {back ? (
          <Link
            href={back.href}
            className="mb-1.5 inline-flex min-h-[32px] items-center gap-1 text-[14px] font-medium text-brand hover:underline"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="ltr:-scale-x-100">
              <path d="m9 18 6-6-6-6" />
            </svg>
            {back.label.replace(/^[→←]\s*/, "")}
          </Link>
        ) : null}
        {eyebrow ? <p className="admin-eyebrow mb-1">{eyebrow}</p> : null}
        <h1 className="admin-page-title break-words">{title}</h1>
        {subtitle ? (
          longSubtitle ? (
            <details className="group mt-1.5 max-w-3xl">
              <summary className="cursor-pointer list-none text-[14px] leading-relaxed text-muted md:cursor-auto [&::-webkit-details-marker]:hidden">
                <span className="line-clamp-1 group-open:line-clamp-none md:line-clamp-none">{subtitle}</span>
                <span className="text-[13px] font-medium text-brand group-open:hidden md:hidden">عرض الشرح</span>
              </summary>
            </details>
          ) : (
            <p className="mt-1 max-w-3xl text-[14px] leading-relaxed text-muted">{subtitle}</p>
          )
        ) : null}
      </div>
      {actions ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 max-md:[&>*]:flex-1">{actions}</div>
      ) : null}
    </header>
  );
}
