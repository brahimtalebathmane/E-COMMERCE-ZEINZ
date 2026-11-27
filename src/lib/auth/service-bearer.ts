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
