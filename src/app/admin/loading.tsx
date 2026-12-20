import { ZeinaLoader } from "@/components/ZeinaLoader";

/**
 * First entry into the app. The dashboard layout waits for the session, the
 * route permission and the country list before it renders, and its own
 * loading.tsx sits inside it, so on a cold open nothing was painted until those
 * finished. This boundary sits above that layout: the Zeina logo is in the very
 * first bytes of the page, centred on the screen, on the admin background.
 */
export default function AdminEntryLoading() {
  return (
    <div className="admin-shell admin-root" dir="rtl" lang="ar">
      <ZeinaLoader size="lg" screen delayMs={0} />
    </div>
  );
}
