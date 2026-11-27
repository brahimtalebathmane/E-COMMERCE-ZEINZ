// 086: outbound API messages, stop-promotions opt-out, conversation state,
// template campaigns (claim / finish), reversible.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createReporter, freshDb, readMigration, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/086_wa_outbound_template_campaigns.down.sql");

async function ingest(db, event) {
  return (await db.query(`select public.wa_ingest_message($1::jsonb) as r`, [JSON.stringify(event)])).rows[0].r;
}
async function asRole(db, role, sql) {
  await db.exec(`set role ${role}`);
  try {
    return await db.query(sql);
  } finally {
    await db.exec(`reset role`);
  }
}
async function campaign(db, { channel = "template", status = "sending", createdAt = "2026-11-27T08:00:00Z" } = {}) {
  const res = await db.query(
    `insert into public.marketing_campaigns (message_text, audience_type, status, channel, template_name, template_language, template_params, created_at, country_id)
     values ('body', 'manual', $1, $2, case when $2 = 'template' then 'zeinz_new_product' end, case when $2 = 'template' then 'ar' end,
             '[{"kind":"customer_name"},{"kind":"text","value":"ساعة"}]'::jsonb, $3, (select id from public.countries where iso_code = 'MR')) returning id`,
    [status, channel, createdAt],
  );
  return res.rows[0].id;
}
async function recipients(db, campaignId, phones) {
  for (const p of phones) {
    await db.query(`insert into public.marketing_campaign_recipients (campaign_id, phone, customer_name) values ($1, $2, 'X')`, [campaignId, p]);
  }
}
const claim = async (db, limit, cap) =>
  (await db.query(`select * from public.marketing_claim_recipients($1, $2)`, [limit, cap])).rows;
const finish = async (db, id, status, error = null) =>
  scalar(db, `select public.marketing_finish_recipient($1, $2, $3, 'pid', 'wamid.x')`, [id, status, error]);

export default async function run() {
  const r = createReporter("086 — outbound sends, opt-out, template campaigns");
  const db = await freshDb({
    before: "087",
    beforeEach: async (file, d) => {
      if (file === "086_wa_outbound_template_campaigns.sql") {
        // A Baileys-era campaign that exists before 086.
        await d.query(`insert into public.marketing_campaigns (message_text, audience_type, status, country_id)
          values ('old text', 'manual', 'failed', (select id from public.countries where iso_code = 'MR'))`);
      }
    },
  });

  await r.ok("old campaigns become channel baileys_text", async () =>
    r.equal(await scalar(db, `select channel from public.marketing_campaigns where message_text = 'old text'`), "baileys_text", "channel"));

  await r.ok("an outbound API send creates the conversation and is stored as system, without window or takeover", async () => {
    const out = await ingest(db, { kind: "outbound", sender: "system", wa_id: "22236000001", wamid: "wamid.O1", provider_message_id: "yo1",
      type: "template", text: "[zeinz_order_received] Aicha", status: "accepted", sent_at: "2026-11-27T10:00:00Z" });
    const c = (await db.query(`select mode, human_until, last_customer_message_at, last_message_sender, customer_name from public.wa_conversations where wa_id = '22236000001'`)).rows[0];
    const m = (await db.query(`select direction, sender, status, status_at is not null as has_status_at from public.wa_messages where wamid = 'wamid.O1'`)).rows[0];
    const contacts = await scalar(db, `select count(*)::int from public.whatsapp_contacts where phone = '22236000001'`);
    return r.equal([out.inserted, c, m, contacts], [true,
      { mode: "bot", human_until: null, last_customer_message_at: null, last_message_sender: "system", customer_name: null },
      { direction: "out", sender: "system", status: "accepted", has_status_at: true }, 0], "outbound");
  });

  await r.ok("an echo of our own send is a duplicate and does not hand the chat to staff", async () => {
    const out = await ingest(db, { kind: "echo", wa_id: "22236000001", wamid: "wamid.O1", type: "text", text: "x", sent_at: "2026-11-27T10:00:01Z" });
    const mode = await scalar(db, `select mode from public.wa_conversations where wa_id = '22236000001'`);
    return r.equal([out.inserted, mode], [false, "bot"], "echo");
  });

  await r.fails("an outbound sender other than system/bot is refused", () =>
    ingest(db, { kind: "outbound", sender: "staff", wa_id: "22236000001", wamid: "wamid.O2", type: "text", sent_at: "2026-11-27T10:00:00Z" }), "bad outbound sender");

  await r.ok("the stop-promotions button sets marketing_opt_out; other buttons do not", async () => {
    await ingest(db, { kind: "inbound", wa_id: "22236000002", wamid: "wamid.B1", type: "button", text: "أريد", button_payload: "SOMETHING", sent_at: "2026-11-27T10:01:00Z" });
    const before = await scalar(db, `select marketing_opt_out from public.wa_conversations where wa_id = '22236000002'`);
    await ingest(db, { kind: "inbound", wa_id: "22236000002", wamid: "wamid.B2", type: "button", text: "إيقاف العروض", button_payload: "ZEINZ_STOP_PROMO", sent_at: "2026-11-27T10:02:00Z" });
    const after = (await db.query(`select marketing_opt_out, marketing_opt_out_at = '2026-11-27T10:02:00Z' as at, opted_out from public.wa_conversations where wa_id = '22236000002'`)).rows[0];
    return r.equal([before, after], [false, { marketing_opt_out: true, at: true, opted_out: false }], "opt-out");
  });

  await r.ok("conversation state for the send decision", async () => {
    const known = await scalar(db, `select public.wa_conversation_state('22236000002', null)`);
    const unknown = await scalar(db, `select public.wa_conversation_state('22299999999', null)`);
    return r.equal([known.marketing_opt_out, known.opted_out, Boolean(known.last_customer_message_at), unknown], [true, false, true, null], "state");
  });

  await r.fails("a template campaign needs a template name", () =>
    db.query(`insert into public.marketing_campaigns (message_text, audience_type, channel, template_language, country_id)
      values ('x','manual','template','ar', (select id from public.countries where iso_code = 'MR'))`), "marketing_campaigns_template_check");

  let c1;
  await r.ok("claim: oldest sending template campaign first, within the daily cap; old/paused campaigns ignored", async () => {
    c1 = await campaign(db, { createdAt: "2026-11-27T08:00:00Z" });
    const c2 = await campaign(db, { createdAt: "2026-11-27T09:00:00Z" });
    const paused = await campaign(db, { status: "failed" });
    const old = await campaign(db, { channel: "baileys_text" });
    await recipients(db, c1, ["+22240000001", "+22240000002", "+22240000003"]);
    await recipients(db, c2, ["+22240000011"]);
    await recipients(db, paused, ["+22240000021"]);
    await recipients(db, old, ["+22240000031"]);
    const first = await claim(db, 2, 250);
    const second = await claim(db, 10, 250);
    const third = await claim(db, 10, 250);
    const statuses = (await db.query(`select status, count(*)::int n from public.marketing_campaign_recipients group by 1 order by 1`)).rows;
    return r.equal([first.map((x) => x.campaign_id === c1), first[0].template_name, first[0].template_params.length, second.length, third.length, statuses],
      [[true, true], "zeinz_new_product", 2, 2, 0, [{ status: "pending", n: 2 }, { status: "sending", n: 4 }]], "claims");
  });

  await r.ok("finish: sent/skipped/failed; 3 failures in a row pause the campaign", async () => {
    const rows = (await db.query(`select id, phone from public.marketing_campaign_recipients where campaign_id = $1 order by phone`, [c1])).rows;
    const s1 = await finish(db, rows[0].id, "sent");
    const s2 = await finish(db, rows[1].id, "skipped", "opted_out");
    const again = await finish(db, rows[0].id, "failed", "late");
    const counters = (await db.query(`select sent_count, failed_count, consecutive_failures, status from public.marketing_campaigns where id = $1`, [c1])).rows[0];
    const s3 = await finish(db, rows[2].id, "sent");
    return r.equal([s1, s2, again, counters, s3], ["sending", "sending", null,
      { sent_count: 1, failed_count: 0, consecutive_failures: 0, status: "sending" }, "completed"], "finish");
  });

  await r.ok("three failures in a row pause a campaign", async () => {
    const c3 = await campaign(db, { createdAt: "2026-11-27T07:00:00Z" });
    await recipients(db, c3, ["+22241000001", "+22241000002", "+22241000003", "+22241000004"]);
    const claimed = (await claim(db, 10, 250)).filter((x) => x.campaign_id === c3);
    const results = [];
    for (const row of claimed.slice(0, 3)) results.push(await finish(db, row.recipient_id, "failed", "132001 template missing"));
    const released = await scalar(db, `select public.marketing_release_recipients($1::uuid[])`, [[claimed[3].recipient_id, claimed[0].recipient_id]]);
    const back = await scalar(db, `select status from public.marketing_campaign_recipients where id = $1`, [claimed[3].recipient_id]);
    return r.equal([results, released, back], [["sending", "sending", "failed"], 1, "pending"], "auto-pause + release");
  });

  await r.ok("the daily cap counts sent and in-flight sends of today", async () => {
    const c4 = await campaign(db, { createdAt: "2026-11-27T06:00:00Z" });
    await recipients(db, c4, ["+22242000001", "+22242000002"]);
    const sentToday = await scalar(db, `select count(*)::int from public.marketing_campaign_recipients where (status = 'sent' and sent_at >= date_trunc('day', now())) or status = 'sending'`);
    const none = await claim(db, 10, sentToday);
    const one = await claim(db, 10, sentToday + 1);
    return r.equal([none.length, one.length], [0, 1], "cap");
  });

  await r.fails("anon cannot claim recipients", () => asRole(db, "anon", `select * from public.marketing_claim_recipients(1, 1)`), "permission denied");
  await r.fails("authenticated cannot read conversation state", () => asRole(db, "authenticated", `select public.wa_conversation_state('1', null)`), "permission denied");

  await r.ok("086 down maps new statuses to failed and restores 085; 086 up works again", async () => {
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    const statuses = (await db.query(`select distinct status from public.marketing_campaign_recipients order by 1`)).rows.map((x) => x.status);
    const outboundRefused = await db.query(`select public.wa_ingest_message('{"kind":"outbound","wa_id":"22236000009","wamid":"w9","sent_at":"2026-11-27T10:00:00Z"}'::jsonb)`)
      .then(() => false, (e) => String(e.message).includes("unknown kind"));
    const colsGone = await scalar(db, `select count(*)::int from information_schema.columns where table_name in ('marketing_campaigns','marketing_campaign_recipients','wa_conversations')
      and column_name in ('channel','template_name','claimed_at','wamid','marketing_opt_out')`);
    await db.exec(readMigration("086_wa_outbound_template_campaigns.sql"));
    const out = await ingest(db, { kind: "outbound", wa_id: "22236000009", wamid: "wamid.R9", type: "text", text: "hi", sent_at: "2026-11-27T10:00:00Z" });
    return r.equal([statuses, outboundRefused, colsGone, out.inserted], [["failed", "pending", "sent"], true, 0, true], "down/up");
  });

  await db.close();
  return r.results;
}
