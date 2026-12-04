// 107: a message first stored as 'unsupported' (Meta error 131060) is upgraded
// in place when its real version (same wamid) arrives; the referral's ctwa_clid
// reaches the conversation, whatsapp_contacts and whatsapp_ad_clicks. Any other
// duplicate is still ignored. Reversible.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createReporter, freshDb, scalar } from "../harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROLLBACK = path.resolve(here, "../../../supabase/rollbacks/107_wa_ingest_unsupported_upgrade.down.sql");

async function ingest(db, event) {
  const res = await db.query(`select public.wa_ingest_message($1::jsonb) as r`, [JSON.stringify(event)]);
  return res.rows[0].r;
}

const PHONE = "22246000107";
const WAMID = "wamid.UPGRADE107";
const SENT = "2026-12-04T00:05:48Z";
const REFERRAL = {
  ctwa_clid: "clid-107",
  source_id: "120254918830940181",
  source_url: "https://fb.me/8lBv3Yl7V",
  source_type: "ad",
  welcome_message: { text: "مصباح شمسي بحساس حركة" },
};

const unsupported = {
  kind: "inbound", wa_id: PHONE, wa_user_id: "MR.107", customer_name: "Aicha",
  wamid: WAMID, provider_message_id: "y107", type: "unsupported", text: null, sent_at: SENT,
  raw: { type: "unsupported", errors: [{ code: "131060", title: "This message is unavailable." }] },
};
const real = {
  ...unsupported, type: "text", text: "مصباح شمسي بحساس حركة",
  raw: { type: "text", text: { body: "مصباح شمسي بحساس حركة" }, errors: [] },
  referral: REFERRAL,
};

export default async function run() {
  const r = createReporter("107 — unsupported → real message upgrade");
  const db = await freshDb();
  // The rule sentence 107 rewrites (as production had it).
  await db.query(`insert into public.bot_rules (title, content, category, is_active, sort_order)
    values ('وسائط', 'رسالة لم تصل:' || chr(10) || '- إذا لم تعرف المنتج: "عذراً، لم تصلنا رسالتك، هل يمكنك إعادة إرسالها؟" في سطر واحد، دون سؤال عن المنتج.', 'تحويل', true, 80)`);
  // Re-run 107 so its rule update sees the row (the migration ran before the row existed).
  await db.exec(fs.readFileSync(path.resolve(here, "../../../supabase/migrations/107_wa_ingest_unsupported_upgrade.sql"), "utf8"));

  await r.ok("the unsupported placeholder is stored as a new message", async () => {
    const out = await ingest(db, unsupported);
    const row = (await db.query(`select type, text from public.wa_messages where wamid = $1`, [WAMID])).rows[0];
    return r.equal([out.inserted, out.upgraded, row], [true, false, { type: "unsupported", text: null }], "placeholder");
  });

  await r.ok("unsupported → text: the same row is upgraded (upgraded = true, inserted = false)", async () => {
    const before = await scalar(db, `select id from public.wa_messages where wamid = $1`, [WAMID]);
    const out = await ingest(db, real);
    const rows = (await db.query(`select id, type, text, raw->>'type' as raw_type, media_status from public.wa_messages where wamid = $1`, [WAMID])).rows;
    return r.equal(
      [out.inserted, out.upgraded, out.message_id === before, rows.length, rows[0].type, rows[0].text, rows[0].raw_type, rows[0].media_status],
      [false, true, true, 1, "text", "مصباح شمسي بحساس حركة", "text", null],
      "upgrade",
    );
  });

  await r.ok("on upgrade the referral's ctwa_clid reaches the conversation, the contact and whatsapp_ad_clicks", async () => {
    const c = (await db.query(`select ctwa_clid, ad_source->>'source_id' as ad, ad_referral_at = $1::timestamptz as at, last_message_preview
      from public.wa_conversations where wa_id = $2`, [SENT, PHONE])).rows[0];
    const click = (await db.query(`select phone, ad_source_id, source_type, clicked_at = $1::timestamptz as at from public.whatsapp_ad_clicks where ctwa_clid = 'clid-107'`, [SENT])).rows[0];
    const contact = (await db.query(`select inbound_count, last_ctwa_clid, last_ad_source_id from public.whatsapp_contacts where phone = $1`, [PHONE])).rows[0];
    return r.equal([c, click, contact], [
      { ctwa_clid: "clid-107", ad: "120254918830940181", at: true, last_message_preview: "مصباح شمسي بحساس حركة" },
      { phone: PHONE, ad_source_id: "120254918830940181", source_type: "ad", at: true },
      { inbound_count: 1, last_ctwa_clid: "clid-107", last_ad_source_id: "120254918830940181" },
    ], "ad click");
  });

  await r.ok("a second delivery of the real version is an ordinary duplicate (ignored)", async () => {
    const out = await ingest(db, { ...real, text: "changed" });
    const text = await scalar(db, `select text from public.wa_messages where wamid = $1`, [WAMID]);
    const clicks = await scalar(db, `select count(*)::int from public.whatsapp_ad_clicks where ctwa_clid = 'clid-107'`);
    return r.equal([out.inserted, out.upgraded, text, clicks], [false, false, "مصباح شمسي بحساس حركة", 1], "dup");
  });

  await r.ok("normal duplicate (text then text) is ignored; unsupported after a real message never downgrades", async () => {
    const first = await ingest(db, { ...real, wamid: "wamid.N1", provider_message_id: "yN1", referral: null, text: "مرحبا" });
    const again = await ingest(db, { ...real, wamid: "wamid.N1", provider_message_id: "yN1", referral: null, text: "other" });
    const down = await ingest(db, { ...unsupported, wamid: "wamid.N1", provider_message_id: "yN1" });
    const row = (await db.query(`select type, text from public.wa_messages where wamid = 'wamid.N1'`)).rows[0];
    return r.equal(
      [first.inserted, again.inserted, again.upgraded, down.inserted, down.upgraded, row],
      [true, false, false, false, false, { type: "text", text: "مرحبا" }],
      "plain dup",
    );
  });

  await r.ok("an unsupported duplicate of an unsupported message stays ignored", async () => {
    await ingest(db, { ...unsupported, wamid: "wamid.U2", provider_message_id: "yU2" });
    const again = await ingest(db, { ...unsupported, wamid: "wamid.U2", provider_message_id: "yU2" });
    return r.equal([again.inserted, again.upgraded], [false, false], "unsupported dup");
  });

  await r.ok("an upgraded image keeps media pending so the webhook copies it", async () => {
    await ingest(db, { ...unsupported, wamid: "wamid.I1", provider_message_id: "yI1" });
    const out = await ingest(db, { ...unsupported, wamid: "wamid.I1", provider_message_id: "yI1", type: "image", text: "caption", has_media: true, media_mime: "image/jpeg", raw: { type: "image" } });
    const row = (await db.query(`select type, media_status, media_mime from public.wa_messages where wamid = 'wamid.I1'`)).rows[0];
    return r.equal([out.upgraded, row], [true, { type: "image", media_status: "pending", media_mime: "image/jpeg" }], "image");
  });

  await r.ok("the bot rule no longer says «لم تصلنا رسالتك»; history logged", async () => {
    const content = await scalar(db, `select content from public.bot_rules where title = 'وسائط'`);
    return r.equal([content.includes("لم تصلنا رسالتك"), content.includes("مرحباً بك، كيف يمكننا مساعدتك؟")], [false, true], "rule");
  });

  await r.ok("anon / authenticated still cannot execute it", async () => {
    const anon = await scalar(db, `select has_function_privilege('anon', 'public.wa_ingest_message(jsonb)', 'EXECUTE')`);
    const auth = await scalar(db, `select has_function_privilege('authenticated', 'public.wa_ingest_message(jsonb)', 'EXECUTE')`);
    return r.equal([anon, auth], [false, false], "grants");
  });

  await r.ok("rollback restores the old behaviour and the rule sentence", async () => {
    await db.exec(fs.readFileSync(ROLLBACK, "utf8"));
    await ingest(db, { ...unsupported, wamid: "wamid.R1", provider_message_id: "yR1" });
    const out = await ingest(db, { ...real, wamid: "wamid.R1", provider_message_id: "yR1", referral: null });
    const type = await scalar(db, `select type from public.wa_messages where wamid = 'wamid.R1'`);
    const content = await scalar(db, `select content from public.bot_rules where title = 'وسائط'`);
    return r.equal([out.inserted, out.upgraded ?? null, type, content.includes("لم تصلنا رسالتك")], [false, null, "unsupported", true], "rollback");
  });

  return r.results;
}
