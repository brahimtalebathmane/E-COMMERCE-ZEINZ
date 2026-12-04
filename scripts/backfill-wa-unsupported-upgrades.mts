/**
 * Backfill for migration 107: messages stored as "unsupported" (Meta error
 * 131060) whose real version (same wamid) arrived later and was dropped as a
 * duplicate. Re-processes the stored `whatsapp.inbound_message.received`
 * events of those wamids through the same parser and wa_ingest_message() as the
 * live webhook, so the row becomes the real text and the referral's ctwa_clid
 * reaches wa_conversations, whatsapp_contacts and whatsapp_ad_clicks.
 *
 * HARD RULES: never starts the bot and never sends a WhatsApp message.
 *   - Only wa_ingest_message() is called (no wa-bot call; the webhook's
 *     bot start lives in ycloud-webhook, which is not used here).
 *   - The provider is built with NO API key and a fetch that throws: it can
 *     only parse; any network call (send, typing, media download) fails.
 *   - Media is not copied: an upgraded image/audio is marked media "failed"
 *     with the reason "backfill: media not copied".
 *   - whatsapp_contacts' last ad click is put back when the contact already had
 *     a newer one (record_whatsapp_inbound would replace it with this older click).
 *
 * Run (dry run, writes nothing):  npx tsx scripts/backfill-wa-unsupported-upgrades.mts
 * Apply:                          npx tsx scripts/backfill-wa-unsupported-upgrades.mts --apply
 * Needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (from .env).
 */
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { createYCloudProvider } from "../supabase/functions/_shared/provider/ycloud.ts";
import { processEvent, type InboxStore } from "../supabase/functions/_shared/inbox.ts";
import { createInboxStore, type SupabaseLike } from "../supabase/functions/_shared/supabase-stores.ts";

const APPLY = process.argv.includes("--apply");

function loadEnv() {
  try {
    for (const line of readFileSync(".env", "utf8").split(/\r?\n/)) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {
    /* env from the shell */
  }
}
loadEnv();
const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

// Parse-only provider: no key, and every network call throws.
const provider = createYCloudProvider({
  apiKey: "",
  webhookSecret: "",
  fromPhone: "+22233713957",
  fetch: (async () => {
    throw new Error("backfill: network disabled");
  }) as typeof fetch,
});
const noDownload = {
  async downloadMedia(): Promise<never> {
    throw new Error("backfill: media not copied");
  },
};

type Row = { id: string; wamid: string; conversation_id: string; sent_at: string };
type Contact = { phone: string; last_ctwa_clid: string | null; last_ad_source_id: string | null; last_ad_clicked_at: string | null };

async function unsupportedRows(): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db
      .from("wa_messages")
      .select("id, wamid, conversation_id, sent_at")
      .eq("type", "unsupported")
      .eq("direction", "in")
      .not("wamid", "is", null)
      .order("sent_at")
      .range(from, from + 999);
    if (error) throw new Error(`wa_messages: ${error.message}`);
    out.push(...((data ?? []) as Row[]));
    if (!data || data.length < 1000) return out;
  }
}

type StoredEvent = { event_id: string; received_at: string; payload: Record<string, unknown> };

async function realEvents(wamids: string[]): Promise<StoredEvent[]> {
  const out: StoredEvent[] = [];
  for (let i = 0; i < wamids.length; i += 50) {
    const { data, error } = await db
      .from("wa_webhook_events")
      .select("event_id, received_at, payload")
      .eq("type", "whatsapp.inbound_message.received")
      .in("payload->whatsappInboundMessage->>wamid", wamids.slice(i, i + 50))
      .neq("payload->whatsappInboundMessage->>type", "unsupported")
      .order("received_at");
    if (error) throw new Error(`wa_webhook_events: ${error.message}`);
    out.push(...((data ?? []) as StoredEvent[]));
  }
  return out.sort((a, b) => a.received_at.localeCompare(b.received_at));
}

async function contact(phone: string): Promise<Contact | null> {
  const { data, error } = await db
    .from("whatsapp_contacts")
    .select("phone, last_ctwa_clid, last_ad_source_id, last_ad_clicked_at")
    .eq("phone", phone)
    .maybeSingle();
  if (error) throw new Error(`whatsapp_contacts: ${error.message}`);
  return (data as Contact | null) ?? null;
}

async function clickExists(clid: string): Promise<boolean> {
  const { count, error } = await db.from("whatsapp_ad_clicks").select("id", { count: "exact", head: true }).eq("ctwa_clid", clid);
  if (error) throw new Error(`whatsapp_ad_clicks: ${error.message}`);
  return (count ?? 0) > 0;
}

async function main() {
  const rows = await unsupportedRows();
  const byWamid = new Map(rows.map((r) => [r.wamid, r]));
  const events = await realEvents([...byWamid.keys()]);
  const store: InboxStore = createInboxStore(db as unknown as SupabaseLike);
  const report = {
    mode: APPLY ? "apply" : "dry-run",
    unsupported_rows: rows.length,
    events_with_real_version: events.length,
    upgraded: 0,
    already_upgraded_or_ignored: 0,
    ctwa_clids_in_events: 0,
    ctwa_clids_recovered: 0,
    ctwa_clids_already_known: 0,
    contacts_restored: 0,
    media_not_copied: 0,
    errors: [] as string[],
    upgraded_wamids: [] as string[],
  };
  const seen = new Set<string>();

  for (const ev of events) {
    for (const parsed of provider.parseWebhook(JSON.stringify(ev.payload))) {
      if (parsed.kind !== "message") continue;
      const m = parsed.message;
      if (m.kind !== "inbound" || m.type === "unsupported" || !m.wamid || !byWamid.has(m.wamid) || seen.has(m.wamid)) continue;
      seen.add(m.wamid);
      const clid = m.referral?.ctwaClid ?? null;
      if (clid) report.ctwa_clids_in_events += 1;
      const clickBefore = clid ? await clickExists(clid) : false;
      if (!APPLY) {
        report.upgraded += 1;
        report.upgraded_wamids.push(m.wamid);
        if (clid) clickBefore ? (report.ctwa_clids_already_known += 1) : (report.ctwa_clids_recovered += 1);
        continue;
      }
      try {
        const before = m.customer.phone ? await contact(m.customer.phone) : null;
        const outcome = await processEvent(parsed, { store, provider: noDownload, takeoverHours: 12 });
        if (outcome.kind !== "message" || !outcome.upgraded) {
          report.already_upgraded_or_ignored += 1;
          continue;
        }
        report.upgraded += 1;
        report.upgraded_wamids.push(m.wamid);
        if (outcome.media) report.media_not_copied += 1;
        if (clid) {
          const clickAfter = await clickExists(clid);
          if (!clickBefore && clickAfter) report.ctwa_clids_recovered += 1;
          else if (clickBefore) report.ctwa_clids_already_known += 1;
        }
        // An older click must not replace the contact's newer one.
        if (before?.last_ad_clicked_at && Date.parse(before.last_ad_clicked_at) > Date.parse(m.sentAt)) {
          const { error } = await db
            .from("whatsapp_contacts")
            .update({
              last_ctwa_clid: before.last_ctwa_clid,
              last_ad_source_id: before.last_ad_source_id,
              last_ad_clicked_at: before.last_ad_clicked_at,
            })
            .eq("phone", before.phone);
          if (error) throw new Error(`restore contact: ${error.message}`);
          report.contacts_restored += 1;
        }
      } catch (e) {
        report.errors.push(`${m.wamid}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length) process.exitCode = 1;
}

await main();
