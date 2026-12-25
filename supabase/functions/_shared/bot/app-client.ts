/**
 * Calls the Next.js internal endpoint (/api/internal/wa-bot) for what lives
 * on the app side: creating orders, admin push (lead_submitted is a no-op since migration 139). Auth is
 * the service-role key as a Bearer token (the app compares it in constant time).
 */
import type { AppClient, CreateOrderResult } from "./types.ts";

export const APP_TIMEOUT_MS = 20_000;

type Fetch = typeof fetch;

export function createAppClient(opts: { baseUrl: string; serviceKey: string; fetch?: Fetch }) {
  const f = opts.fetch ?? fetch;
  const url = `${opts.baseUrl.replace(/\/+$/, "")}/api/internal/wa-bot`;

  async function post(body: Record<string, unknown>): Promise<{ status: number; data: Record<string, unknown> }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), APP_TIMEOUT_MS);
    try {
      const res = await f(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.serviceKey}` },
        body: JSON.stringify(body),
        signal: ctrl.signal,
        redirect: "error",
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { status: res.status, data };
    } finally {
      clearTimeout(timer);
    }
  }

  const client: AppClient & { ping(): Promise<{ ok: boolean; status: number; detail?: string }> } = {
    async createOrder(input): Promise<CreateOrderResult> {
      const { status, data } = await post({ action: "create_order", ...input });
      if (status === 200 && data.ok === true && typeof data.orderId === "string") {
        return {
          ok: true,
          orderId: data.orderId,
          unitPrice: Number(data.unitPrice),
          total: Number(data.total),
          currency: String(data.currency ?? "MRU"),
          stationFee: Number(data.stationFee ?? 0) || 0,
          interior: data.interior === true || Number(data.stationFee ?? 0) > 0,
          wilaya: typeof data.wilaya === "string" ? data.wilaya : null,
        };
      }
      return { ok: false, error: typeof data.error === "string" ? data.error : `app answered ${status}` };
    },
    async leadSubmitted(conversationId) {
      const { status, data } = await post({ action: "lead_submitted", conversationId });
      if (status !== 200) return { state: "failed", reason: `app answered ${status}` };
      return { state: String(data.state ?? "unknown"), reason: typeof data.reason === "string" ? data.reason : undefined };
    },
    async notifyHandoff(input) {
      const { status } = await post({ action: "notify_handoff", ...input });
      if (status !== 200) throw new Error(`app answered ${status}`);
    },
    async orderAction(input) {
      const { action, ...rest } = input;
      const { status, data } = await post({ action: "order_action", order_action: action, ...rest });
      if (status === 200 && data.ok === true) return { ok: true, status: String(data.status ?? ""), unchanged: data.unchanged === true };
      return { ok: false, code: typeof data.code === "string" ? data.code : undefined, error: typeof data.error === "string" ? data.error : `app answered ${status}` };
    },
    async setPrice(input) {
      const { status, data } = await post({ action: "set_price", ...input });
      return status === 200 && data.ok === true ? { ok: true } : { ok: false, error: typeof data.error === "string" ? data.error : `app answered ${status}` };
    },
    async alert(input) {
      const { status } = await post({ action: "automation_alert", ...input });
      if (status !== 200) throw new Error(`app answered ${status}`);
    },
    async ping() {
      try {
        const { status, data } = await post({ action: "ping" });
        return { ok: status === 200 && data.ok === true, status };
      } catch (e) {
        return { ok: false, status: 0, detail: e instanceof Error ? e.message : String(e) };
      }
    },
    async syncAdSpend(day) {
      // Its own route (the same sync as the analytics page). 12 s at most: the tick caller (Netlify) gives up at 25 s.
      try {
        const res = await f(`${opts.baseUrl.replace(/\/+$/, "")}/api/cron/ad-spend-sync`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.serviceKey}` },
          body: JSON.stringify({ day }),
          signal: AbortSignal.timeout(12_000),
          redirect: "error",
        });
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (res.status === 200 && data.ok === true) return { ok: true };
        return { ok: false, error: typeof data.error === "string" ? data.error : `app answered ${res.status}` };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
  return client;
}
