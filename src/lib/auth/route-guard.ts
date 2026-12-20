import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getAdminAuthState, type AdminSession } from "@/lib/auth/admin";
import { canAccessRoute } from "@/lib/auth/permissions";

/** Request header the middleware sets to the requested pathname. */
export const ADMIN_PATHNAME_HEADER = "x-pathname";

/**
 * Route permission gate for `/admin/*` server components.
 *
 * Moved out of the middleware (which used to run its own `profiles` query on
 * every navigation): it reuses the per-request session the dashboard already
 * loads, and keeps the exact redirects the middleware used — no session →
 * login with `next`, no panel profile → `?error=forbidden`, inactive →
 * `?error=suspended`, route not allowed → `/admin?error=forbidden`.
 *
 * Called by the dashboard layout (full page loads) and by every dashboard page
 * (client-side navigations, where the shared layout is not rendered again).
 * Each page's own `assert*` checks stay as a second layer.
 */
export async function enforceAdminRoute(): Promise<AdminSession> {
  const [state, headerList] = await Promise.all([getAdminAuthState(), headers()]);
  const raw = headerList.get(ADMIN_PATHNAME_HEADER) ?? "/admin";
  const path = raw.startsWith("/admin") && !raw.includes("//") ? raw : "/admin";

  if (state.kind !== "ok") {
    if (state.kind === "anonymous") {
      redirect(`/admin/login?next=${encodeURIComponent(path)}`);
    }
    redirect(`/admin/login?error=${state.kind === "suspended" ? "suspended" : "forbidden"}`);
  }

  const { session } = state;
  if (!canAccessRoute(session.access, path)) {
    redirect("/admin?error=forbidden");
  }
  return session;
}
