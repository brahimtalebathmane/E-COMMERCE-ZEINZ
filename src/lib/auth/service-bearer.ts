import "server-only";
import { timingSafeEqual } from "node:crypto";

/** True when the Authorization header is "Bearer <key>" for this exact key (constant-time compare). */
export function isServiceBearer(header: string | null, key: string | undefined): boolean {
  const expected = key?.trim();
  if (!expected) return false;
  const m = /^Bearer\s+(.+)$/.exec(header?.trim() ?? "");
  if (!m) return false;
  const a = Buffer.from(m[1].trim());
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const CACHE_MS = 10 * 60 * 1000;
const accepted = new Map<string, number>();

/**
 * Our own backend calling us (the wa-bot Edge Function). Its service key may
 * be a different credential from ours (Supabase gives Edge Functions their
 * own), so besides an exact match the key is accepted when Supabase itself
 * runs a service-role-only function with it. Accepted keys are cached 10 min.
 */
export async function isServiceCaller(
  header: string | null,
  ownKey: string | undefined,
  supabaseUrl: string | undefined,
  doFetch: typeof fetch = fetch,
): Promise<boolean> {
  if (isServiceBearer(header, ownKey)) return true;
  const m = /^Bearer\s+(\S+)$/.exec(header?.trim() ?? "");
  const key = m?.[1];
  const base = supabaseUrl?.trim().replace(/\/+$/, "");
  if (!key || key.length > 4096 || !base) return false;
  const until = accepted.get(key);
  if (until && until > Date.now()) return true;
  const headers: Record<string, string> = { apikey: key, "Content-Type": "application/json" };
  if (JWT.test(key)) headers.Authorization = `Bearer ${key}`;
  try {
    const res = await doFetch(`${base}/rest/v1/rpc/wa_bot_latest`, {
      method: "POST",
      headers,
      body: JSON.stringify({ p_conversation: ZERO_UUID }),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return false;
  } catch {
    return false;
  }
  if (accepted.size > 50) accepted.clear();
  accepted.set(key, Date.now() + CACHE_MS);
  return true;
}
