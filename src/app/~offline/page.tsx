import Link from "next/link";
import { BRAND_NAME } from "@/lib/site-branding";

export const metadata = {
  title: `Offline — ${BRAND_NAME}`,
};

export default function OfflinePage() {
  return (
    <main className="mx-auto flex min-h-[100dvh] max-w-md flex-col items-center justify-center gap-6 px-6 py-12 text-center">
      {/* The precached logo, static (no network needed offline). */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/icons/logo-zeina.png" alt={BRAND_NAME} width={160} height={86} className="h-auto w-40" />
      <div className="space-y-2">
        <h1 className="text-xl font-semibold">You&apos;re offline</h1>
        <p className="text-sm text-[var(--muted)]">
          Check your connection, then reload to continue managing {BRAND_NAME}.
        </p>
      </div>
      <Link
        href="/admin"
        className="rounded-xl bg-[var(--accent)] px-5 py-3 text-sm font-semibold text-[var(--accent-foreground)]"
      >
        Try again
      </Link>
    </main>
  );
}
