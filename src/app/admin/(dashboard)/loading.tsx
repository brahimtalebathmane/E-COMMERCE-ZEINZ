import { ZeinaLoader } from "@/components/ZeinaLoader";

/**
 * Instant Suspense fallback for every dynamic panel under `/admin/*`.
 *
 * Without this boundary, the App Router blocks the client-side transition
 * until the `force-dynamic` server component finishes its Supabase fetch.
 * With it, navigation is instant: the Zeina logo animation renders inside the
 * content area (the shell, sidebar and bottom bar stay usable) while data
 * streams in. It stays invisible for the first 200ms so fast loads don't flash.
 */
export default function AdminDashboardLoading() {
  return <ZeinaLoader screen />;
}
