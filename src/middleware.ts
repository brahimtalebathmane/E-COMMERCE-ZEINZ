import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import {
  canAccessRoute,
  parsePermissions,
  type AdminAccess,
} from "@/lib/auth/permissions";

type ProfileGateRow = {
  role: string;
  permissions: unknown;
  is_active: boolean;
};

function buildAccess(userId: string, profile: ProfileGateRow): AdminAccess {
  const role = profile.role === "staff" ? "staff" : "owner";
  return {
    userId,
    role,
    isOwner: role === "owner",
    permissions: parsePermissions(profile.permissions),
    isActive: profile.is_active !== false,
    displayName: null,
    email: null,
  };
}

function forbiddenRedirect(request: NextRequest, reason: "forbidden" | "suspended" = "forbidden") {
  const url = request.nextUrl.clone();
  url.pathname = "/admin/login";
  url.searchParams.set("error", reason);
  return NextResponse.redirect(url);
}

/** True for Next.js App Router link prefetch / RSC payload requests. */
function isRscPrefetch(request: NextRequest): boolean {
  return (
    request.headers.get("rsc") === "1" ||
    request.headers.get("next-router-prefetch") === "1" ||
    request.nextUrl.searchParams.has("_rsc")
  );
}

/** Supabase SSR stores the session in sb-<project-ref>-auth-token cookies. */
function hasSupabaseSessionCookie(request: NextRequest): boolean {
  return request.cookies.getAll().some((cookie) => {
    const name = cookie.name.toLowerCase();
    return name.startsWith("sb-") && name.includes("auth");
  });
}

/**
 * Each Supabase call from the middleware gets at most this long. A slow or
 * exhausted database must not hang the edge function (incident 2026-11-27:
 * "edge function timed out" while the database was saturated); past the limit
 * the request gets a fast 503 and the browser retries.
 */
const MIDDLEWARE_SUPABASE_TIMEOUT_MS = 3500;

function withTimeout(signal: AbortSignal | null | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  if (!signal) return timeout;
  return typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : timeout;
}

function busyResponse(): NextResponse {
  return new NextResponse(
    '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>زينة</title><body style="font-family:system-ui;padding:2rem;text-align:center"><p>الخدمة مشغولة الآن. أعد المحاولة بعد لحظات.</p></body></html>',
    { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Retry-After": "15", "Cache-Control": "no-store" } },
  );
}

export async function middleware(request: NextRequest) {
  const path = request.nextUrl.pathname;
  let timedOut = false;
  const fastFetch: typeof fetch = async (input, init) => {
    try {
      return await fetch(input, { ...init, signal: withTimeout(init?.signal, MIDDLEWARE_SUPABASE_TIMEOUT_MS) });
    } catch (error) {
      timedOut = true;
      throw error;
    }
  };

  // Prefetch requests fire in parallel for every sidebar <Link prefetch> while
  // the user is already on an authenticated admin page. Running two Supabase
  // network round-trips per prefetch (getUser + profiles) saturates Netlify edge
  // concurrency and surfaces as HTTP 503, even though full navigations succeed.
  // Session validity is still enforced in the dashboard layout via getAdminSession;
  // route permissions remain enforced here on real navigations (non-prefetch).
  if (
    isRscPrefetch(request) &&
    path.startsWith("/admin") &&
    !path.startsWith("/admin/login")
  ) {
    if (!hasSupabaseSessionCookie(request)) {
      const url = request.nextUrl.clone();
      url.pathname = "/admin/login";
      const nextPath = path.startsWith("/") ? path : "/admin";
      if (nextPath.startsWith("/admin") && !nextPath.includes("//")) {
        url.searchParams.set("next", nextPath);
      }
      return NextResponse.redirect(url);
    }
    return NextResponse.next({ request });
  }

  let supabaseResponse = NextResponse.next({
    request,
  });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: { fetch: fastFetch },
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(
          cookiesToSet: {
            name: string;
            value: string;
            options?: Record<string, unknown>;
          }[],
        ) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value),
          );
          supabaseResponse = NextResponse.next({
            request,
          });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options),
          );
        },
      },
    },
  );

  let user: { id: string } | null = null;
  try {
    const { data } = await supabase.auth.getUser();
    user = data.user;
  } catch {
    user = null;
  }
  // Supabase too slow: do not guess (a timeout is not "logged out").
  if (timedOut) return busyResponse();

  if (path.startsWith("/admin") && !path.startsWith("/admin/login")) {
    if (!user) {
      const url = request.nextUrl.clone();
      url.pathname = "/admin/login";
      const nextPath = path.startsWith("/") ? path : "/admin";
      if (nextPath.startsWith("/admin") && !nextPath.includes("//")) {
        url.searchParams.set("next", nextPath);
      }
      return NextResponse.redirect(url);
    }

    const { data: profile } = await supabase
      .from("profiles")
      .select("role, permissions, is_active")
      .eq("id", user.id)
      .maybeSingle();
    if (timedOut) return busyResponse();

    if (!profile || !["owner", "staff"].includes(profile.role)) {
      return forbiddenRedirect(request, "forbidden");
    }

    if (profile.is_active === false) {
      return forbiddenRedirect(request, "suspended");
    }

    const access = buildAccess(user.id, profile as ProfileGateRow);
    if (!canAccessRoute(access, path)) {
      const url = request.nextUrl.clone();
      url.pathname = "/admin";
      url.searchParams.set("error", "forbidden");
      return NextResponse.redirect(url);
    }
  }

  if (path === "/admin/login" && user) {
    const { data: profile } = await supabase
      .from("profiles")
      .select("role, is_active")
      .eq("id", user.id)
      .maybeSingle();
    // Slow database on the login page: just show the login page.
    if (timedOut) return supabaseResponse;
    if (
      profile &&
      ["owner", "staff"].includes(profile.role) &&
      profile.is_active !== false
    ) {
      const url = request.nextUrl.clone();
      url.pathname = "/admin";
      return NextResponse.redirect(url);
    }
  }

  return supabaseResponse;
}

export const config = {
  matcher: ["/admin", "/admin/:path*"],
};
