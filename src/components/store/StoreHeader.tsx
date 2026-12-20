"use client";

import Link from "next/link";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { SiteLogo } from "@/components/SiteLogo";
import { useLanguage } from "@/contexts/LanguageContext";
import { BRAND_NAME } from "@/lib/site-branding";

export function StoreHeader() {
  const { t } = useLanguage();
  return (
    <div className="sticky top-0 z-40 border-b border-[var(--border)] bg-[var(--background)]/95 pt-[env(safe-area-inset-top)] md:bg-[var(--background)]/80 md:[backdrop-filter:saturate(160%)_blur(12px)] md:supports-[backdrop-filter]:bg-[var(--background)]/70">
      <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-2.5 sm:px-6 sm:py-3 lg:px-8">
        <Link
          href="/"
          className="flex min-w-0 shrink items-center gap-2 rounded-lg outline-none ring-[var(--accent)] transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--background)]"
          aria-label={t("siteFooter.brand")}
        >
          {/*
            Width from the logo's 2000×1080 ratio, set here: SITE_LOGO_FRAME_CLASS's
            widths live in src/lib, which Tailwind does not scan, so on its own the
            frame is 0px wide and the logo is invisible.
          */}
          <SiteLogo priority objectAlign="start" className="!w-auto aspect-[50/27]" />
          {/* The logo is the word زينة, so the header reads "زينة | ZAINE" (the name Meta has). */}
          <span className="whitespace-nowrap text-base font-bold tracking-wide text-[var(--foreground)] sm:text-lg">
            | {BRAND_NAME}
          </span>
        </Link>
        <LanguageSwitcher />
      </div>
    </div>
  );
}
