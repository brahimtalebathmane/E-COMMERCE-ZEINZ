/**
 * "Is this caller our own backend?" without syncing a secret between Supabase
 * and Netlify. The Edge runtime's service key and Netlify's can be different
 * credentials (legacy JWT vs. secret key, or two JWTs), so a plain comparison
 * is not enough. A caller is accepted when its key:
 *   1. equals this runtime's own service key (constant time), or
 *   2. is accepted by Supabase itself for a function only the service role may
 *      execute (wa_bot_latest; anon and user sessions get permission denied).
 * Accepted keys are remembered for 10 minutes. Runtime-neutral (fetch only).
 */

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
export const SERVICE_AUTH_CACHE_MS = 10 * 60 * 1000;

/** The key a caller presented: the Bearer token, else the apikey header. */
export function presentedKey(headers: Headers): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(headers.get("Authorization")?.trim() ?? "");
  if (m) return m[1];
  return headers.get("apikey")?.trim() || null;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}

export function createServiceAuth(opts: { ownKey: string; supabaseUrl: string; fetch?: typeof fetch; now?: () => number }) {
  const doFetch = opts.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const accepted = new Map<string, number>();
  const base = opts.supabaseUrl.replace(/\/+$/, "");

  return async function isServiceCaller(headers: Headers): Promise<boolean> {
    const key = presentedKey(headers);
    if (!key || key.length > 4096) return false;
    if (opts.ownKey && constantTimeEqual(key, opts.ownKey)) return true;
    const now = (opts.now ?? Date.now)();
    const until = accepted.get(key);
    if (until && until > now) return true;
    if (!base) return false;
    const h: Record<string, string> = { apikey: key, "Content-Type": "application/json" };
    if (JWT.test(key)) h.Authorization = `Bearer ${key}`;
    try {
      const res = await doFetch(`${base}/rest/v1/rpc/wa_bot_latest`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({ p_conversation: ZERO_UUID }),
      });
      await res.body?.cancel();
      if (!res.ok) return false;
    } catch {
      return false;
    }
    if (accepted.size > 50) accepted.clear();
    accepted.set(key, now + SERVICE_AUTH_CACHE_MS);
    return true;
  };
}
