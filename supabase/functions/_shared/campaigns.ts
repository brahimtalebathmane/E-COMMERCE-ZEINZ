/**
 * Campaign sender (replaces the Railway marketing worker). One tick, called
 * every minute by the Netlify scheduler through wa-send:
 *
 *   claim up to `batch` recipients within today's cap → send each as the
 *   campaign's approved template, one after the other → record the outcome.
 *
 * Kept from the old worker: a daily cap shared by all campaigns, and the
 * automatic pause after 3 failures in a row (in SQL). Dropped: the 20–45 s
 * random delays, which only existed to keep an unofficial client from being
 * banned. Opted-out customers are skipped (sendOutbound, purpose campaign).
 */
import { sendOutbound, type OutboundDeps } from "./outbound.ts";
import type { TemplateMessage } from "./provider/types.ts";

/** Payload of the stop-promotions quick-reply button; migration 086 matches it too. */
export const STOP_PROMO_PAYLOAD = "ZEINZ_STOP_PROMO";
/** {{1}} when a recipient has no name. */
export const NAME_FALLBACK = "عميلنا العزيز";
export const CAMPAIGN_DAILY_CAP_DEFAULT = 250;
export const CAMPAIGN_BATCH = 20;

export type ClaimedRecipient = {
  recipient_id: string;
  campaign_id: string;
  phone: string;
  customer_name: string | null;
  template_name: string;
  template_language: string;
  template_params: unknown;
  header_image_url: string | null;
  stop_button_index: number | null;
};

export interface CampaignStore {
  claim(limit: number, dailyCap: number): Promise<ClaimedRecipient[]>;
  /** Returns the campaign's status afterwards (null when the row was not 'sending'). */
  finish(recipientId: string, status: "sent" | "failed" | "skipped", error: string | null, providerMessageId: string | null, wamid: string | null): Promise<string | null>;
  release(recipientIds: string[]): Promise<number>;
}

export type TickResult = { claimed: number; sent: number; failed: number; skipped: number; released: number; paused: string[] };

/** {{n}} values for one recipient from the campaign's parameter list. */
export function resolveParams(specs: unknown, customerName: string | null): string[] {
  if (!Array.isArray(specs)) return [];
  const name = customerName?.trim() || NAME_FALLBACK;
  return specs.map((spec) => {
    if (spec && typeof spec === "object" && (spec as { kind?: unknown }).kind === "customer_name") return name;
    const value = spec && typeof spec === "object" ? (spec as { value?: unknown }).value : null;
    return typeof value === "string" && value.trim() ? value.trim() : "-";
  });
}

export function templateFor(row: ClaimedRecipient): TemplateMessage {
  const payloads: string[] = [];
  if (row.stop_button_index != null && row.stop_button_index >= 0 && row.stop_button_index < 10) {
    for (let i = 0; i < row.stop_button_index; i += 1) payloads.push("");
    payloads.push(STOP_PROMO_PAYLOAD);
  }
  return {
    name: row.template_name,
    language: row.template_language,
    bodyParams: resolveParams(row.template_params, row.customer_name),
    headerImageUrl: row.header_image_url,
    quickReplyPayloads: payloads,
  };
}

export async function runCampaignTick(deps: {
  store: CampaignStore;
  outbound: OutboundDeps;
  dailyCap: number;
  batch?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}): Promise<TickResult> {
  const rows = await deps.store.claim(deps.batch ?? CAMPAIGN_BATCH, deps.dailyCap);
  const result: TickResult = { claimed: rows.length, sent: 0, failed: 0, skipped: 0, released: 0, paused: [] };
  const paused = new Set<string>();

  for (const row of rows) {
    if (paused.has(row.campaign_id)) continue;
    let status: "sent" | "failed" | "skipped";
    let error: string | null = null;
    let providerMessageId: string | null = null;
    let wamid: string | null = null;
    try {
      const sent = await sendOutbound(
        { purpose: "campaign", to: { phone: row.phone, userId: null }, template: templateFor(row), ref: row.recipient_id },
        deps.outbound,
      );
      if (sent.ok) {
        status = "sent";
        providerMessageId = sent.providerMessageId;
        wamid = sent.wamid;
      } else if (sent.skipped === "opted_out") {
        status = "skipped";
        error = "opted_out";
      } else if (sent.skipped) {
        status = "failed";
        error = sent.skipped;
      } else {
        status = "failed";
        error = [sent.errorCode, sent.errorMessage].filter(Boolean).join(" ");
      }
    } catch (e) {
      status = "failed";
      error = e instanceof Error ? e.message : String(e);
    }
    result[status] += 1;
    const campaignStatus = await deps.store.finish(row.recipient_id, status, error, providerMessageId, wamid);
    if (campaignStatus === "failed") paused.add(row.campaign_id);
  }

  // Recipients of a campaign paused mid-batch were claimed but not sent.
  const unsent = rows.filter((r) => paused.has(r.campaign_id)).map((r) => r.recipient_id);
  if (unsent.length) result.released = await deps.store.release(unsent);
  result.paused = [...paused];
  if (rows.length) deps.log?.("campaign tick", { ...result });
  return result;
}
