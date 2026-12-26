/**
 * InboxStore and EventStore on a Supabase service-role client. The client is
 * typed structurally (only the calls used here) so this file needs no npm
 * import and stays testable in Node.
 */
import { MEDIA_BUCKET, type IngestResult, type InboxStore, type MediaPatch } from "./inbox.ts";
import type { CampaignStore, ClaimedRecipient } from "./campaigns.ts";
import type { ConversationState, OutboundStore } from "./outbound.ts";
import type { NormalizedStatus, Recipient, WebhookEnvelope } from "./provider/types.ts";
import type { EventStore, StoredEvent } from "./webhook.ts";
import type { ClaimedHistoryEvent, HistoryStore } from "./history-drain.ts";

type DbError = { message: string; code?: string } | null;
type DbResult<T = unknown> = PromiseLike<{ data: T | null; error: DbError }>;

type Filterable = {
  eq(column: string, value: unknown): Filterable & DbResult;
  is(column: string, value: null): Filterable & DbResult;
};

export type SupabaseLike = {
  rpc(fn: string, args?: Record<string, unknown>): DbResult;
  from(table: string): {
    insert(values: Record<string, unknown>): DbResult;
    update(values: Record<string, unknown>): Filterable;
  };
  storage: {
    from(bucket: string): {
      upload(path: string, body: Uint8Array, options: { contentType: string; upsert: boolean }): DbResult;
    };
  };
};

function fail(what: string, error: DbError): never {
  throw new Error(`${what}: ${error?.message ?? "unknown error"}`);
}

export function createInboxStore(db: SupabaseLike): InboxStore {
  return {
    async ingestMessage(payload) {
      const { data, error } = await db.rpc("wa_ingest_message", { p_event: payload });
      if (error) fail("wa_ingest_message", error);
      const r = (data ?? {}) as Record<string, unknown>;
      if (typeof r.conversation_id !== "string" || typeof r.message_id !== "string") {
        throw new Error("wa_ingest_message returned no ids");
      }
      return {
        conversationId: r.conversation_id,
        messageId: r.message_id,
        inserted: r.inserted === true,
        ...(r.upgraded === true ? { upgraded: true } : {}),
      } satisfies IngestResult;
    },
    async applyStatus(s: NormalizedStatus) {
      const { data, error } = await db.rpc("wa_apply_message_status", {
        p_wamid: s.wamid,
        p_provider_message_id: s.providerMessageId,
        p_status: s.status,
        p_at: s.at,
        p_error: s.error,
      });
      if (error) fail("wa_apply_message_status", error);
      return typeof data === "number" ? data : 0;
    },
    async setMedia(messageId: string, patch: MediaPatch) {
      const { error } = await db.from("wa_messages").update(patch).eq("id", messageId);
      if (error) fail("wa_messages media update", error);
    },
    async uploadMedia(path, bytes, mimeType) {
      const { error } = await db.storage.from(MEDIA_BUCKET).upload(path, bytes, { contentType: mimeType, upsert: true });
      if (error) fail("media upload", error);
    },
  };
}

export function createOutboundStore(db: SupabaseLike): OutboundStore {
  return {
    async conversationState(recipient: Recipient): Promise<ConversationState | null> {
      const { data, error } = await db.rpc("wa_conversation_state", {
        p_wa_id: recipient.phone,
        p_wa_user_id: recipient.userId,
      });
      if (error) fail("wa_conversation_state", error);
      if (!data || typeof data !== "object") return null;
      const s = data as Record<string, unknown>;
      return {
        lastCustomerMessageAt: typeof s.last_customer_message_at === "string" ? s.last_customer_message_at : null,
        optedOut: s.opted_out === true,
        marketingOptOut: s.marketing_opt_out === true,
      };
    },
    async recordOutbound(payload) {
      const { data, error } = await db.rpc("wa_ingest_message", { p_event: payload });
      if (error) fail("wa_ingest_message (outbound)", error);
      return data;
    },
  };
}

export function createCampaignStore(db: SupabaseLike): CampaignStore {
  return {
    async claim(limit, tierLimit) {
      // 141: cap (settings + Meta tier − reserve), sending hours and the 7-day rule live in SQL.
      const { data, error } = await db.rpc("marketing_claim_recipients_v2", { p_limit: limit, p_tier_limit: tierLimit });
      if (error) fail("marketing_claim_recipients_v2", error);
      return (data ?? []) as ClaimedRecipient[];
    },
    async recordNumberStatus(status) {
      const { data, error } = await db.rpc("marketing_record_number_status", {
        p_status: status?.status ?? null,
        p_quality: status?.qualityRating ?? null,
        p_limit: status?.messagingLimit ?? null,
      });
      if (error) fail("marketing_record_number_status", error);
      const r = (data ?? {}) as Record<string, unknown>;
      return { blocked: r.blocked === true, paused: Number(r.paused ?? 0), alert: r.alert === true, quality: typeof r.quality === "string" ? r.quality : null };
    },
    async finish(recipientId, status, errorText, providerMessageId, wamid) {
      const { data, error } = await db.rpc("marketing_finish_recipient", {
        p_recipient_id: recipientId,
        p_status: status,
        p_error: errorText,
        p_provider_message_id: providerMessageId,
        p_wamid: wamid,
      });
      if (error) fail("marketing_finish_recipient", error);
      return typeof data === "string" ? data : null;
    },
    async release(ids) {
      const { data, error } = await db.rpc("marketing_release_recipients", { p_ids: ids });
      if (error) fail("marketing_release_recipients", error);
      return typeof data === "number" ? data : 0;
    },
  };
}

export function createHistoryStore(db: SupabaseLike): HistoryStore {
  return {
    async claim(limit, minIntervalMs) {
      const { data, error } = await db.rpc("wa_history_claim", { p_limit: limit, p_min_interval_ms: minIntervalMs });
      if (error) fail("wa_history_claim", error);
      return ((data ?? []) as ClaimedHistoryEvent[]).map((r) => ({ event_id: r.event_id, payload: r.payload }));
    },
    async ingestBatch(items) {
      const { data, error } = await db.rpc("wa_ingest_history_batch", { p_items: items });
      if (error) fail("wa_ingest_history_batch", error);
      const r = (data ?? {}) as Record<string, unknown>;
      return { ingested: Number(r.ingested ?? 0), failed: Number(r.failed ?? 0) };
    },
  };
}

export function createEventStore(db: SupabaseLike): EventStore {
  return {
    async insert(envelope: WebhookEnvelope, payload: unknown) {
      // A live event is claimed by this worker; a bulk (history) event is queued unclaimed for the drainer.
      const { error } = await db.from("wa_webhook_events").insert({
        event_id: envelope.eventId,
        type: envelope.eventType,
        payload,
        ...(envelope.bulk ? { attempts: 0 } : { claimed_at: new Date().toISOString(), attempts: 1 }),
      });
      if (!error) return "inserted";
      if (error.code === "23505") return "duplicate";
      fail("wa_webhook_events insert", error);
    },
    async finish(eventId, result) {
      const patch = result.processed
        ? { processed_at: new Date().toISOString(), error: result.error }
        : { error: result.error };
      const { error } = await db.from("wa_webhook_events").update(patch).eq("event_id", eventId);
      if (error) fail("wa_webhook_events update", error);
    },
    async claimStale(limit) {
      const { data, error } = await db.rpc("wa_claim_stale_webhook_events", { p_limit: limit });
      if (error) fail("wa_claim_stale_webhook_events", error);
      return ((data ?? []) as StoredEvent[]).map((e) => ({ event_id: e.event_id, payload: e.payload }));
    },
  };
}
