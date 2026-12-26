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
import type { NumberStatus, TemplateMessage } from "./provider/types.ts";
import { encodePayload, STOP_PROMO_PAYLOAD } from "./automation/logic.ts";

export { STOP_PROMO_PAYLOAD };
/** {{1}} when a recipient has no name. */
export const NAME_FALLBACK = "عميلنا العزيز";
/** 141: the same for a French-speaking recipient. */
export const NAME_FALLBACK_FR = "Cher client";
export const CAMPAIGN_DAILY_CAP_DEFAULT = 250;
export const CAMPAIGN_BATCH = 20;

export type ClaimedRecipient = {
  recipient_id: string;
  campaign_id: string;
  phone: string;
  customer_name: string | null;
  /** 141: ar / fr (the template language follows it when a French version exists). */
  language?: string | null;
  template_name: string;
  template_language: string;
  template_params: unknown;
  header_image_url: string | null;
  /** 141 */
  header_video_url?: string | null;
  stop_button_index: number | null;
  /** 141: promo templates — «اطلب الآن» / «لست مهتمًا». */
  order_button_index?: number | null;
  decline_button_index?: number | null;
  /** 146: image template with «شاهد الفيديو» (the bot then sends followup_video_url). */
  video_button_index?: number | null;
  promo_product_id?: string | null;
  /** 141: the full body as the customer reads it ({{1}} still the name placeholder). */
  template_text?: string | null;
};

export type NumberGuard = { blocked: boolean; paused: number; alert: boolean; quality: string | null };

export interface CampaignStore {
  /** 141: tierLimit = Meta's current messaging limit (null = unknown / unlimited); the cap and the hours are in SQL. */
  claim(limit: number, tierLimit: number | null): Promise<ClaimedRecipient[]>;
  /** Returns the campaign's status afterwards (null when the row was not 'sending'). */
  finish(recipientId: string, status: "sent" | "failed" | "skipped", error: string | null, providerMessageId: string | null, wamid: string | null): Promise<string | null>;
  release(recipientIds: string[]): Promise<number>;
  /** 141: stores the number's standing; YELLOW / RED pauses every sending campaign. */
  recordNumberStatus?(status: NumberStatus | null): Promise<NumberGuard>;
}

export type TickResult = {
  claimed: number;
  sent: number;
  failed: number;
  skipped: number;
  released: number;
  paused: string[];
  /** 141 */
  quality?: string | null;
  blocked?: boolean;
  alerted?: boolean;
};

/** 141: TIER_250 → 250, TIER_1K → 1000 …; null when unknown or unlimited. */
export function tierLimit(limit: string | null | undefined): number | null {
  const m = /^TIER_(\d+)(K)?$/i.exec((limit ?? "").trim());
  if (!m) return null;
  return Number(m[1]) * (m[2] ? 1000 : 1);
}

/** {{n}} values for one recipient from the campaign's parameter list. */
export function resolveParams(specs: unknown, customerName: string | null, language?: string | null): string[] {
  if (!Array.isArray(specs)) return [];
  const name = customerName?.trim() || (language === "fr" ? NAME_FALLBACK_FR : NAME_FALLBACK);
  return specs.map((spec) => {
    if (spec && typeof spec === "object" && (spec as { kind?: unknown }).kind === "customer_name") return name;
    const value = spec && typeof spec === "object" ? (spec as { value?: unknown }).value : null;
    return typeof value === "string" && value.trim() ? value.trim() : "-";
  });
}

function validIndex(i: number | null | undefined): i is number {
  return typeof i === "number" && Number.isInteger(i) && i >= 0 && i < 10;
}

export function templateFor(row: ClaimedRecipient): TemplateMessage {
  const slots: string[] = [];
  const put = (i: number | null | undefined, payload: string) => {
    if (!validIndex(i)) return;
    while (slots.length <= i) slots.push("");
    slots[i] = payload;
  };
  put(row.stop_button_index, STOP_PROMO_PAYLOAD);
  if (row.promo_product_id) {
    put(row.order_button_index, encodePayload({ kind: "promo", recipientId: row.recipient_id, answer: "yes" }));
    put(row.decline_button_index, encodePayload({ kind: "promo", recipientId: row.recipient_id, answer: "no" }));
    put(row.video_button_index, encodePayload({ kind: "promo", recipientId: row.recipient_id, answer: "video" }));
  }
  return {
    name: row.template_name,
    language: row.template_language,
    bodyParams: resolveParams(row.template_params, row.customer_name, row.language),
    headerImageUrl: row.header_image_url,
    headerVideoUrl: row.header_video_url ?? null,
    quickReplyPayloads: slots,
  };
}

/** What the inbox (and the bot) read for the template: its full body with the values. */
export function templateTextFor(row: ClaimedRecipient): string | null {
  const body = row.template_text?.trim();
  if (!body) return null;
  const values = resolveParams(row.template_params, row.customer_name, row.language);
  return body.replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n: string) => values[Number(n) - 1] ?? m);
}

export async function runCampaignTick(deps: {
  store: CampaignStore;
  outbound: OutboundDeps;
  /** 141: the number's standing (quality pause + Meta tier); null when the provider cannot tell. */
  numberStatus?: () => Promise<NumberStatus | null>;
  /** 141: told once when the quality drops to YELLOW / RED. */
  onQualityAlert?: (quality: string | null, paused: number) => Promise<void>;
  /** Kept for old callers / tests: used only when numberStatus is not given. */
  dailyCap?: number;
  batch?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}): Promise<TickResult> {
  let tier: number | null = null;
  let quality: string | null = null;
  let alerted = false;
  if (deps.numberStatus && deps.store.recordNumberStatus) {
    let status: NumberStatus | null = null;
    try {
      status = await deps.numberStatus();
    } catch (e) {
      deps.log?.("campaign tick: number status unavailable", { error: e instanceof Error ? e.message : String(e) });
    }
    if (status) {
      tier = tierLimit(status.messagingLimit);
      quality = status.qualityRating ?? null;
      const guard = await deps.store.recordNumberStatus(status);
      if (guard.alert && deps.onQualityAlert) {
        alerted = true;
        await deps.onQualityAlert(guard.quality, guard.paused).catch((e) =>
          deps.log?.("campaign tick: quality alert failed", { error: e instanceof Error ? e.message : String(e) }),
        );
      }
      if (guard.blocked) {
        return { claimed: 0, sent: 0, failed: 0, skipped: 0, released: 0, paused: [], quality, blocked: true, alerted };
      }
    }
  } else if (deps.dailyCap !== undefined) {
    tier = deps.dailyCap;
  }

  const rows = await deps.store.claim(deps.batch ?? CAMPAIGN_BATCH, tier);
  const result: TickResult = { claimed: rows.length, sent: 0, failed: 0, skipped: 0, released: 0, paused: [], quality, blocked: false, alerted };
  const paused = new Set<string>();

  for (const row of rows) {
    if (paused.has(row.campaign_id)) continue;
    let status: "sent" | "failed" | "skipped";
    let error: string | null = null;
    let providerMessageId: string | null = null;
    let wamid: string | null = null;
    try {
      const sent = await sendOutbound(
        {
          purpose: "campaign",
          to: { phone: row.phone, userId: null },
          template: templateFor(row),
          ref: row.recipient_id,
          templateText: templateTextFor(row),
        },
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
    if (campaignStatus === "failed" || campaignStatus === "paused") paused.add(row.campaign_id);
  }

  // Recipients of a campaign paused mid-batch were claimed but not sent.
  const unsent = rows.filter((r) => paused.has(r.campaign_id)).map((r) => r.recipient_id);
  if (unsent.length) result.released = await deps.store.release(unsent);
  result.paused = [...paused];
  if (rows.length) deps.log?.("campaign tick", { ...result });
  return result;
}
