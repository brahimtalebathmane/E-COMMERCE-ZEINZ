/**
 * YCloud adapter: signature, parsing of every event the webhook handles, and
 * the request shapes of the send / download calls (fetch is faked; nothing
 * leaves the machine). Payloads follow the examples on docs.ycloud.com.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createYCloudProvider,
  parseSignatureHeader,
  phoneDigits,
  signYCloudPayload,
} from "../supabase/functions/_shared/provider/ycloud.ts";
import type { NormalizedMessage } from "../supabase/functions/_shared/provider/types.ts";
import { createProviderFromEnv, missingProviderSecrets } from "../supabase/functions/_shared/provider/index.ts";

const SECRET = "whsec_test_secret";
const NOW_MS = Date.parse("2026-11-26T19:00:00Z");
const NOW_SEC = String(Math.floor(NOW_MS / 1000));

type FetchCall = { url: string; init: RequestInit | undefined };

function provider(responses: Array<Response | Error> = []) {
  const calls: FetchCall[] = [];
  const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    const next = responses.shift();
    if (!next) throw new Error("no fake response left");
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  const p = createYCloudProvider({ apiKey: "ycloud-key", webhookSecret: SECRET, fromPhone: "+22233713957", fetch: fake });
  return { p, calls };
}

const enc = (s: string) => new TextEncoder().encode(s);

async function signedRequest(body: string, t = NOW_SEC, secret = SECRET) {
  const s = await signYCloudPayload(secret, t, enc(body));
  return { rawBody: enc(body), headers: new Headers({ "YCloud-Signature": `t=${t},s=${s}` }) };
}

function inboundEvent(message: Record<string, unknown>) {
  return JSON.stringify({
    id: "evt_in_1",
    type: "whatsapp.inbound_message.received",
    apiVersion: "v2",
    createTime: "2026-11-26T18:59:59.000Z",
    whatsappInboundMessage: {
      id: "63f872f6741c165b4342a751",
      wamid: "wamid.HBgNIN1",
      wabaId: "24706440769025917",
      from: "+22236000000",
      fromUserId: "MR.13491208655302741918",
      customerProfile: { name: "Aicha" },
      to: "+22233713957",
      sendTime: "2026-11-26T18:59:58.000Z",
      ...message,
    },
  });
}

function onlyMessage(events: ReturnType<ReturnType<typeof provider>["p"]["parseWebhook"]>): NormalizedMessage {
  assert.equal(events.length, 1);
  const [e] = events;
  assert.equal(e.kind, "message");
  return (e as { kind: "message"; message: NormalizedMessage }).message;
}

// ------------------------------------------------------------- signature

test("a correctly signed request verifies", async () => {
  const { p } = provider();
  const body = inboundEvent({ type: "text", text: { body: "hi" } });
  assert.equal(await p.verifySignature(await signedRequest(body), NOW_MS), true);
});

test("a tampered body, a wrong secret, a missing header or an old timestamp is rejected", async () => {
  const { p } = provider();
  const body = inboundEvent({ type: "text", text: { body: "hi" } });
  const good = await signedRequest(body);
  assert.equal(await p.verifySignature({ ...good, rawBody: enc(body.replace("hi", "ho")) }, NOW_MS), false);
  assert.equal(await p.verifySignature(await signedRequest(body, NOW_SEC, "other"), NOW_MS), false);
  assert.equal(await p.verifySignature({ rawBody: enc(body), headers: new Headers() }, NOW_MS), false);
  const old = String(Number(NOW_SEC) - 301);
  assert.equal(await p.verifySignature(await signedRequest(body, old), NOW_MS), false);
  const recent = String(Number(NOW_SEC) - 299);
  assert.equal(await p.verifySignature(await signedRequest(body, recent), NOW_MS), true);
});

test("the signature covers the exact bytes (no JSON re-serialisation)", async () => {
  const { p } = provider();
  const body = '{"id":"evt_x", "type":"whatsapp.message.updated"}';
  const req = await signedRequest(body);
  assert.equal(await p.verifySignature(req, NOW_MS), true);
  const reserialised = JSON.stringify(JSON.parse(body));
  assert.equal(await p.verifySignature({ ...req, rawBody: enc(reserialised) }, NOW_MS), false);
});

test("one valid signature among several is enough; garbage values are ignored", async () => {
  const { p } = provider();
  const body = "{}";
  const s = await signYCloudPayload(SECRET, NOW_SEC, enc(body));
  const headers = new Headers({ "YCloud-Signature": `t=${NOW_SEC},s=zz,s=${"0".repeat(64)},s=${s}` });
  assert.equal(await p.verifySignature({ rawBody: enc(body), headers }, NOW_MS), true);
});

test("signature header parsing", () => {
  assert.deepEqual(parseSignatureHeader("t=1762224357,s=abc"), { t: "1762224357", signatures: ["abc"] });
  assert.equal(parseSignatureHeader("s=abc"), null);
  assert.equal(parseSignatureHeader("t=x,s=abc"), null);
  assert.equal(parseSignatureHeader(null), null);
});

test("an adapter with no webhook secret verifies nothing", async () => {
  const p = createYCloudProvider({ apiKey: "k", webhookSecret: "", fromPhone: "+22233713957" });
  const body = "{}";
  assert.equal(await p.verifySignature(await signedRequest(body), NOW_MS), false);
});

test("missing secrets are reported, and sends/downloads fail clearly without calling the API", async () => {
  const env = (vals: Record<string, string>) => (name: string) => vals[name];
  assert.deepEqual(missingProviderSecrets(env({})), ["YCLOUD_API_KEY", "YCLOUD_WEBHOOK_SECRET", "WA_BUSINESS_PHONE"]);
  assert.deepEqual(missingProviderSecrets(env({ YCLOUD_API_KEY: "k", WA_BUSINESS_PHONE: " +222 " })), ["YCLOUD_WEBHOOK_SECRET"]);
  const p = createProviderFromEnv(env({}));
  const sent = await p.sendText({ phone: "22236000000", userId: null }, "x");
  assert.equal(sent.ok, false);
  await assert.rejects(p.downloadMedia("https://api.ycloud.com/v2/whatsapp/media/download/1"), /YCLOUD_API_KEY/);
});

// --------------------------------------------------------------- parsing

test("envelope", () => {
  const { p } = provider();
  assert.deepEqual(p.readEnvelope(inboundEvent({ type: "text", text: { body: "x" } })), {
    eventId: "evt_in_1",
    eventType: "whatsapp.inbound_message.received",
    occurredAt: "2026-11-26T18:59:59.000Z",
  });
  assert.equal(p.readEnvelope("not json"), null);
  assert.equal(p.readEnvelope('{"type":"x"}'), null);
});

test("inbound text from an ad keeps the click id and the referral as sent", () => {
  const { p } = provider();
  const referral = {
    source_url: "https://fb.me/xxx",
    source_type: "ad",
    source_id: "120212345678901234",
    headline: "Chat with us",
    media_type: "image",
    image_url: "https://example.com/ad.jpg",
    ctwa_clid: "ARAkLkA8rmlFeiCktEJQ",
  };
  const m = onlyMessage(p.parseWebhook(inboundEvent({ type: "text", text: { body: "السلام عليكم" }, referral })));
  assert.equal(m.kind, "inbound");
  assert.equal(m.direction, "in");
  assert.deepEqual(m.customer, { phone: "22236000000", userId: "MR.13491208655302741918", name: "Aicha" });
  assert.equal(m.wamid, "wamid.HBgNIN1");
  assert.equal(m.providerMessageId, "63f872f6741c165b4342a751");
  assert.equal(m.text, "السلام عليكم");
  assert.equal(m.sentAt, "2026-11-26T18:59:58.000Z");
  assert.equal(m.referral?.ctwaClid, "ARAkLkA8rmlFeiCktEJQ");
  assert.equal(m.referral?.sourceId, "120212345678901234");
  assert.deepEqual(m.referral?.raw, referral);
  assert.equal(m.media, null);
});

test("inbound image, audio and document carry the download link and mime type", () => {
  const { p } = provider();
  const link = "https://api.ycloud.com/v2/whatsapp/media/download/592623615738103?sig=abc";
  const image = onlyMessage(p.parseWebhook(inboundEvent({
    type: "image",
    image: { link, caption: "هذا؟", id: "592623615738103", sha256: "x", mime_type: "image/jpeg" },
  })));
  assert.deepEqual(image.media, { ref: link, mimeType: "image/jpeg", caption: "هذا؟", filename: null });
  assert.equal(image.text, "هذا؟");

  const audio = onlyMessage(p.parseWebhook(inboundEvent({
    type: "audio",
    audio: { link, id: "1", sha256: "x", mime_type: "audio/ogg; codecs=opus" },
  })));
  assert.equal(audio.type, "audio");
  assert.equal(audio.text, null);
  assert.equal(audio.media?.mimeType, "audio/ogg; codecs=opus");

  const doc = onlyMessage(p.parseWebhook(inboundEvent({
    type: "document",
    document: { link, id: "2", mime_type: "application/pdf", filename: "facture.pdf" },
  })));
  assert.equal(doc.media?.filename, "facture.pdf");
});

test("location, button, interactive and reaction render as readable text", () => {
  const { p } = provider();
  const loc = onlyMessage(p.parseWebhook(inboundEvent({
    type: "location",
    location: { latitude: 18.08, longitude: -15.97, name: "Tevragh Zeina", address: "Nouakchott" },
  })));
  assert.equal(loc.text, "Tevragh Zeina — Nouakchott 18.08,-15.97");

  const button = onlyMessage(p.parseWebhook(inboundEvent({ type: "button", button: { payload: "YES", text: "نعم" } })));
  assert.equal(button.text, "نعم");

  const reply = onlyMessage(p.parseWebhook(inboundEvent({
    type: "interactive",
    interactive: { type: "button_reply", button_reply: { id: "b1", title: "Confirmer" } },
  })));
  assert.equal(reply.text, "Confirmer");

  const reaction = onlyMessage(p.parseWebhook(inboundEvent({
    type: "reaction",
    reaction: { message_id: "wamid.TARGET", emoji: "👍" },
  })));
  assert.equal(reaction.text, "👍");
  assert.equal(reaction.replyToWamid, "wamid.TARGET");
});

test("a customer with no phone is identified by WhatsApp user id", () => {
  const { p } = provider();
  const m = onlyMessage(p.parseWebhook(inboundEvent({ from: undefined, type: "text", text: { body: "salut" } })));
  assert.deepEqual(m.customer, { phone: null, userId: "MR.13491208655302741918", name: "Aicha" });
});

test("an inbound message with no identity at all is ignored, not stored", () => {
  const { p } = provider();
  const events = p.parseWebhook(inboundEvent({ from: undefined, fromUserId: undefined, type: "text", text: { body: "?" } }));
  assert.equal(events[0].kind, "ignored");
});

test("a staff echo from the WhatsApp Business app is an outbound staff message to the customer", () => {
  const { p } = provider();
  const body = JSON.stringify({
    id: "evt_echo_1",
    type: "whatsapp.smb.message.echoes",
    apiVersion: "v2",
    createTime: "2026-11-26T19:01:00.000Z",
    whatsappMessage: {
      id: "echo-1",
      wamid: "wamid.ECHO1",
      wabaId: "24706440769025917",
      from: "+22233713957",
      to: "+22236000000",
      toUserId: "MR.13491208655302741918",
      type: "text",
      text: { body: "مرحبا، معك فريق زينة" },
      status: "sent",
      sendTime: "2026-11-26T19:00:59.000Z",
    },
  });
  const m = onlyMessage(p.parseWebhook(body));
  assert.equal(m.kind, "echo");
  assert.equal(m.direction, "out");
  assert.deepEqual(m.customer, { phone: "22236000000", userId: "MR.13491208655302741918", name: null });
  assert.equal(m.text, "مرحبا، معك فريق زينة");
});

test("delivery statuses, including a failed send with its error", () => {
  const { p } = provider();
  const upd = (msg: Record<string, unknown>) =>
    p.parseWebhook(JSON.stringify({ id: "evt_s", type: "whatsapp.message.updated", whatsappMessage: { id: "m1", wamid: "wamid.M1", ...msg } }));
  assert.deepEqual(upd({ status: "read", readTime: "2026-11-26T19:05:00.000Z" }), [
    { kind: "status", status: { providerMessageId: "m1", wamid: "wamid.M1", status: "read", at: "2026-11-26T19:05:00.000Z", error: null } },
  ]);
  const failed = upd({ status: "failed", errorCode: "131047", errorMessage: "Re-engagement message" });
  assert.equal(failed[0].kind, "status");
  assert.equal((failed[0] as { kind: "status"; status: { error: string } }).status.error, "131047 Re-engagement message");
  assert.equal(upd({ status: "weird" })[0].kind, "ignored");
});

test("history: customer messages, our messages, and progress-only chunks", () => {
  const { p } = provider();
  const inbound = p.parseWebhook(JSON.stringify({
    id: "evt_h1", type: "whatsapp.smb.history", phase: 1, progress: 40,
    whatsappInboundMessage: { id: "h1", wamid: "wamid.H1", from: "22244000002", type: "text", text: { body: "old" }, sendTime: "2026-09-01T10:00:00.000Z" },
  }));
  const im = onlyMessage(inbound);
  assert.equal(im.kind, "history");
  assert.equal(im.direction, "in");
  assert.equal(im.customer.phone, "22244000002");

  const outbound = p.parseWebhook(JSON.stringify({
    id: "evt_h2", type: "whatsapp.smb.history", phase: 1, progress: 60,
    whatsappMessage: { id: "h2", wamid: "wamid.H2", from: "+22233713957", to: "+22244000002", type: "text", text: { body: "reply" }, sendTime: "2026-09-01T10:01:00.000Z" },
  }));
  const om = onlyMessage(outbound);
  assert.equal(om.kind, "history");
  assert.equal(om.direction, "out");
  assert.equal(om.customer.phone, "22244000002");

  const progress = p.parseWebhook(JSON.stringify({ id: "evt_h3", type: "whatsapp.smb.history", phase: 1, progress: 73 }));
  assert.equal(progress[0].kind, "ignored");
});

test("unknown event types and bad bodies are ignored, never thrown", () => {
  const { p } = provider();
  assert.equal(p.parseWebhook(JSON.stringify({ id: "e", type: "whatsapp.template.reviewed" }))[0].kind, "ignored");
  assert.equal(p.parseWebhook("nope")[0].kind, "ignored");
  assert.equal(p.parseWebhook("[]")[0].kind, "ignored");
});

test("phone digits", () => {
  assert.equal(phoneDigits("+222 33 71 39 57"), "22233713957");
  assert.equal(phoneDigits("22233713957"), "22233713957");
  assert.equal(phoneDigits("1234"), null);
  assert.equal(phoneDigits(undefined), null);
});

// --------------------------------------------------------------- sending

function okJson(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("sendText posts to sendDirectly with the API key and returns the ids", async () => {
  const { p, calls } = provider([okJson({ id: "msg1", wamid: "wamid.OUT1", status: "accepted" })]);
  const res = await p.sendText({ phone: "22236000000", userId: null }, "  مرحبا  ", { replyToWamid: "wamid.IN", externalId: "run-1" });
  assert.deepEqual(res, { ok: true, providerMessageId: "msg1", wamid: "wamid.OUT1", status: "accepted" });
  assert.equal(calls[0].url, "https://api.ycloud.com/v2/whatsapp/messages/sendDirectly");
  const headers = new Headers(calls[0].init?.headers);
  assert.equal(headers.get("X-API-Key"), "ycloud-key");
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
    from: "+22233713957",
    to: "+22236000000",
    type: "text",
    text: { body: "مرحبا" },
    context: { message_id: "wamid.IN" },
    externalId: "run-1",
  });
});

test("a customer known only by user id is addressed with recipient", async () => {
  const { p, calls } = provider([okJson({ id: "msg2", status: "accepted" })]);
  await p.sendText({ phone: null, userId: "MR.1" }, "salut");
  const body = JSON.parse(String(calls[0].init?.body));
  assert.equal(body.recipient, "MR.1");
  assert.equal(body.to, undefined);
});

test("image and template request shapes (image header, body params, quick-reply payload)", async () => {
  const { p, calls } = provider([okJson({ id: "i1", status: "accepted" }), okJson({ id: "t1", status: "accepted" }), okJson({ id: "t2", status: "accepted" })]);
  await p.sendImage({ phone: "22236000000", userId: null }, "https://cdn.example/p.jpg", "السعر 1500");
  await p.sendTemplate({ phone: "22236000000", userId: null }, { name: "zeinz_order_no_answer", language: "ar", bodyParams: ["Aicha", "ساعة"] });
  await p.sendTemplate({ phone: "22236000000", userId: null }, {
    name: "zeinz_new_product", language: "ar", bodyParams: ["Aicha", "ساعة", "1500"],
    headerImageUrl: "https://cdn.example/p.jpg", quickReplyPayloads: ["", "ZEINZ_STOP_PROMO"],
  });
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)).image, { link: "https://cdn.example/p.jpg", caption: "السعر 1500" });
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)).template, {
    name: "zeinz_order_no_answer",
    language: { code: "ar", policy: "deterministic" },
    components: [{ type: "body", parameters: [{ type: "text", text: "Aicha" }, { type: "text", text: "ساعة" }] }],
  });
  assert.deepEqual(JSON.parse(String(calls[2].init?.body)).template.components, [
    { type: "header", parameters: [{ type: "image", image: { link: "https://cdn.example/p.jpg" } }] },
    { type: "body", parameters: [{ type: "text", text: "Aicha" }, { type: "text", text: "ساعة" }, { type: "text", text: "1500" }] },
    { type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: "ZEINZ_STOP_PROMO" }] },
  ]);
});

test("template list: approved filter, paging stops on a short page, components normalized", async () => {
  const item = {
    wabaId: "24706440769025917", name: "zeinz_new_product", language: "ar", category: "MARKETING", status: "APPROVED",
    components: [
      { type: "HEADER", format: "IMAGE" },
      { type: "BODY", text: "مرحبا {{1}}، وصلنا {{2}} بسعر {{3}} أوقية. {{1}}" },
      { type: "FOOTER", text: "للتوقف اضغط الزر" },
      { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "إيقاف العروض" }] },
    ],
  };
  const { p, calls } = provider([okJson({ offset: 0, limit: 100, length: 1, items: [item] })]);
  const list = await p.listTemplates(["APPROVED"]);
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/v2/whatsapp/templates");
  assert.equal(url.searchParams.get("filter.status"), "APPROVED");
  assert.equal(new Headers(calls[0].init?.headers).get("X-API-Key"), "ycloud-key");
  assert.deepEqual(list, [{
    name: "zeinz_new_product", language: "ar", category: "MARKETING", status: "APPROVED", headerFormat: "IMAGE",
    body: "مرحبا {{1}}، وصلنا {{2}} بسعر {{3}} أوقية. {{1}}", footer: "للتوقف اضغط الزر",
    buttons: [{ type: "QUICK_REPLY", text: "إيقاف العروض" }], bodyParamCount: 3,
  }]);
});

test("number status: our number is picked from the list", async () => {
  const { p } = provider([okJson({ items: [
    { phoneNumber: "+16315551111", status: "CONNECTED" },
    { phoneNumber: "+22233713957", status: "CONNECTED", qualityRating: "GREEN", messagingLimit: "TIER_1K", verifiedName: "زينة" },
  ] })]);
  assert.deepEqual(await p.getNumberStatus(), {
    phoneNumber: "+22233713957", status: "CONNECTED", qualityRating: "GREEN", messagingLimit: "TIER_1K", verifiedName: "زينة",
  });
});

test("template creation: WABA id from our number, components in YCloud's shape", async () => {
  const { p, calls } = provider([
    okJson({ items: [{ phoneNumber: "+22233713957", wabaId: "24706440769025917" }] }),
    okJson({ wabaId: "24706440769025917", name: "zeinz_new_product", status: "PENDING" }),
  ]);
  const res = await p.createTemplate({
    name: "zeinz_new_product", language: "ar", category: "MARKETING",
    headerImageExampleUrl: "https://cdn.example/p.jpg",
    body: "مرحبا {{1}}، وصلنا {{2}}", bodyExamples: ["عائشة", "ساعة"],
    footer: "للتوقف اضغط الزر أدناه", quickReplies: ["إيقاف العروض"],
  });
  assert.deepEqual(res, { ok: true, status: "PENDING", reason: null });
  assert.equal(calls[1].url, "https://api.ycloud.com/v2/whatsapp/templates");
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)), {
    wabaId: "24706440769025917", name: "zeinz_new_product", language: "ar", category: "MARKETING",
    components: [
      { type: "HEADER", format: "IMAGE", example: { header_url: ["https://cdn.example/p.jpg"] } },
      { type: "BODY", text: "مرحبا {{1}}، وصلنا {{2}}", example: { body_text: [["عائشة", "ساعة"]] } },
      { type: "FOOTER", text: "للتوقف اضغط الزر أدناه" },
      { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "إيقاف العروض" }] },
    ],
  });
});

test("template creation reports YCloud's error", async () => {
  const { p } = provider([
    okJson({ items: [{ phoneNumber: "+22233713957", wabaId: "1" }] }),
    okJson({ error: { status: 400, code: "WHATSAPP_ERROR", message: "Invalid parameter", whatsappApiError: { error_user_msg: "Name already exists" } } }, 400),
  ]);
  assert.deepEqual(await p.createTemplate({ name: "x", language: "ar", category: "UTILITY", body: "hi", bodyExamples: [] }),
    { ok: false, error: "WHATSAPP_ERROR · Invalid parameter · Name already exists" });
});

test("a tapped template button carries its payload", () => {
  const { p } = provider();
  const m = onlyMessage(p.parseWebhook(inboundEvent({ type: "button", button: { payload: "ZEINZ_STOP_PROMO", text: "إيقاف العروض" }, context: { id: "wamid.T" } })));
  assert.equal(m.buttonPayload, "ZEINZ_STOP_PROMO");
  assert.equal(m.text, "إيقاف العروض");
  assert.equal(m.replyToWamid, "wamid.T");
  const t = onlyMessage(p.parseWebhook(inboundEvent({ type: "text", text: { body: "x" } })));
  assert.equal(t.buttonPayload, null);
});

test("a closed 24h window, a rate limit and a network error map to clear failures (network: not retried)", async () => {
  const { p } = provider([
    okJson({ error: { status: 400, code: "WHATSAPP_ERROR", message: "x", whatsappApiError: { code: 131047, message: "Re-engagement message" } } }, 400),
    okJson({ error: { status: 429, code: "TOO_MANY_REQUESTS", message: "slow down" } }, 429),
    new Error("ECONNRESET"),
    okJson({ id: "m", status: "failed", errorCode: "131026", errorMessage: "undeliverable" }),
  ]);
  const to = { phone: "22236000000", userId: null };
  assert.deepEqual(await p.sendText(to, "a"), { ok: false, errorCode: "131047", errorMessage: "Re-engagement message", retryable: false, windowClosed: true });
  const limited = await p.sendText(to, "b");
  assert.equal(limited.ok, false);
  assert.equal(!limited.ok && limited.retryable, true);
  const network = await p.sendText(to, "c");
  // A network error is ambiguous (the message may have gone out), so it is never retried: no duplicate sends.
  assert.equal(network.ok, false);
  assert.equal(!network.ok && network.retryable, false);
  const failed = await p.sendText(to, "d");
  assert.equal(!failed.ok && failed.errorCode, "131026");
});

test("an empty text or a recipient with no identity is refused without calling the API", async () => {
  const { p, calls } = provider();
  assert.equal((await p.sendText({ phone: "22236000000", userId: null }, "   ")).ok, false);
  assert.equal((await p.sendText({ phone: null, userId: null }, "x")).ok, false);
  assert.equal(calls.length, 0);
});

// -------------------------------------------------------------- download

test("media is downloaded from YCloud with the API key", async () => {
  const { p, calls } = provider([new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/jpeg" } })]);
  const file = await p.downloadMedia("https://api.ycloud.com/v2/whatsapp/media/download/1?sig=a");
  assert.deepEqual(Array.from(file.bytes), [1, 2, 3]);
  assert.equal(file.mimeType, "image/jpeg");
  assert.equal(new Headers(calls[0].init?.headers).get("X-API-Key"), "ycloud-key");
});

test("the API key is never sent to another host", async () => {
  const { p, calls } = provider();
  await assert.rejects(p.downloadMedia("https://evil.example/v2/whatsapp/media/download/1"), /refusing/);
  await assert.rejects(p.downloadMedia("http://api.ycloud.com/x"), /refusing/);
  await assert.rejects(p.downloadMedia("not a url"), /not a URL/);
  assert.equal(calls.length, 0);
});

// ------------------------------------------------------------- 107: 131060 placeholder

test("an unsupported message with error 131060 is flagged unavailable; other messages are not", () => {
  const { p } = provider();
  const unavailable = onlyMessage(p.parseWebhook(inboundEvent({
    type: "unsupported",
    unsupported: { type: "unknown" },
    errors: [{ code: "131060", title: "This message is unavailable." }],
  })));
  assert.equal(unavailable.type, "unsupported");
  assert.equal(unavailable.unavailable, true);
  const otherError = onlyMessage(p.parseWebhook(inboundEvent({ type: "unsupported", errors: [{ code: "131051", title: "Unsupported" }] })));
  assert.equal(otherError.unavailable, undefined);
  const textMsg = onlyMessage(p.parseWebhook(inboundEvent({ type: "text", text: { body: "مصباح" }, errors: [] })));
  assert.equal(textMsg.unavailable, undefined);
});
