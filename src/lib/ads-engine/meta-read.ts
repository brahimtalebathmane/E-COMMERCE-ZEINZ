import "server-only";

/**
 * The ads engine's only door to Meta: a read-only Graph API client.
 *
 * - It can issue GET requests and nothing else: there is no method parameter,
 *   no body, and every call goes through `fetch(url, { method: "GET" })`.
 * - Token: META_READONLY_ACCESS_TOKEN (ads_read only) when set; otherwise the
 *   existing marketing token META_MARKETING_ACCESS_TOKEN, used for GET only
 *   (the run records which one, so the report can flag the fallback).
 * The engine recommends; it never pauses an ad or changes a budget.
 */

function env(name: string): string {
  return (process.env[name] ?? "").trim().replace(/^['"]|['"]$/g, "");
}

export type TokenKind = "readonly" | "marketing_get_only" | "none";

export type MetaReadConfig = {
  token: string;
  tokenKind: TokenKind;
  accountId: string;
  apiVersion: string;
};

export function metaReadConfig(): MetaReadConfig | null {
  const readonly = env("META_READONLY_ACCESS_TOKEN");
  const marketing = env("META_MARKETING_ACCESS_TOKEN");
  const accountId = env("META_AD_ACCOUNT_ID").replace(/^act_/, "");
  const apiVersion = env("META_MARKETING_API_VERSION") || env("META_CAPI_VERSION") || "v22.0";
  const token = readonly || marketing;
  if (!token || !accountId) return null;
  return { token, tokenKind: readonly ? "readonly" : "marketing_get_only", accountId, apiVersion };
}

export function metaTokenKind(): TokenKind {
  return metaReadConfig()?.tokenKind ?? "none";
}

export class MetaReadError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: number | null,
  ) {
    super(message);
  }
}

type GraphPage<T> = { data?: T[]; paging?: { cursors?: { after?: string }; next?: string }; error?: { message?: string; code?: number } };

/** One GET on the Graph API. `path` is relative ("act_1/ads", "123/insights"). */
export async function metaGet<T = unknown>(
  cfg: MetaReadConfig,
  path: string,
  params: Record<string, string | number | undefined>,
  timeoutMs = 20_000,
): Promise<T> {
  const url = new URL(`https://graph.facebook.com/${cfg.apiVersion}/${path.replace(/^\//, "")}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  url.searchParams.set("access_token", cfg.token);
  const res = await fetch(url.toString(), { method: "GET", cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const err = (body as { error?: { message?: string; code?: number } } | null)?.error;
    throw new MetaReadError(`Meta GET ${path} ${res.status}: ${(err?.message ?? text).slice(0, 300)}`, res.status, err?.code ?? null);
  }
  return body as T;
}

/** One page of an edge. Returns the rows and the `after` cursor of the next page (null when last). */
export async function metaGetPage<T>(
  cfg: MetaReadConfig,
  path: string,
  params: Record<string, string | number | undefined>,
): Promise<{ rows: T[]; after: string | null }> {
  const body = await metaGet<GraphPage<T>>(cfg, path, params);
  const after = body.paging?.next ? (body.paging?.cursors?.after ?? null) : null;
  return { rows: body.data ?? [], after };
}
