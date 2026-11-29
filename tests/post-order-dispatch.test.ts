/**
 * Post-order WhatsApp confirmation through wa-send (Railway retired). The
 * Edge Function is faked at the fetch level; every assertion reads the
 * request actually made and the rows written.
 */
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { dispatchPostOrderWhatsApp } from "../src/lib/whatsapp/post-order-dispatch.ts";
import { FakeDb } from "./support/fake-supabase.ts";

const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };
let requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
let respond: () => Response | Promise<Response>;

const MR = "country-mr";
const SA = "country-sa";

function seed(db: FakeDb, opts: { country?: string; productText?: string | null } = {}) {
  db.seed("countries", [
    { id: MR, iso_code: "MR", has_local_operations: true },
    { id: SA, iso_code: "SA", has_local_operations: false },
  ]);
  db.seed("products", [{ id: "p1", name_ar: "ساعة ذكية", whatsapp_message_template: opts.productText ?? null }]);
  db.seed("orders", [{
    id: "o1", phone: "+22236000000", product_id: "p1", customer_name: "عائشة", quantity: 2, total_price: 3000,
    country_id: opts.country ?? MR, whatsapp_post_order_sent_at: null,
  }]);
}

function waSendReply(result: Record<string, unknown>, status = 200) {
  return () => new Response(JSON.stringify(status === 200 ? { result } : result), { status, headers: { "Content-Type": "application/json" } });
}

const events = (db: FakeDb) => db.rows("order_communication_logs").map((r) => `${r.event}${r.detail ? `:${r.detail}` : ""}`);

beforeEach(() => {
  requests = [];
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body ?? "{}")) });
    return respond();
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  process.env = { ...savedEnv };
});

test("MR order: wa-send gets the template (name, product × qty, total) and the product text for an open window", async () => {
  const db = new FakeDb();
  seed(db, { productText: "سنتصل بك قريبا" });
  respond = waSendReply({ ok: true, channel: "template", providerMessageId: "m1", wamid: "wamid.1", status: "accepted", windowOpen: false, recorded: true });

  const res = await dispatchPostOrderWhatsApp(db.client(), "o1");

  assert.deepEqual(res, { handled: true, sent: true });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://proj.supabase.co/functions/v1/wa-send");
  assert.equal(requests[0].headers.get("Authorization"), "Bearer service-key");
  assert.deepEqual(requests[0].body, {
    action: "send",
    purpose: "order_confirmation",
    to: { phone: "22236000000" },
    text: "مرحبا عائشة\nسنتصل بك قريبا",
    template: { name: "zeinz_order_received", language: "ar", bodyParams: ["عائشة", "ساعة ذكية × 2", "3000"] },
    ref: "o1",
  });
  assert.ok(db.find("orders", "o1")?.whatsapp_post_order_sent_at);
  assert.equal(db.rows("order_whatsapp_dispatches")[0].status, "sent");
  assert.deepEqual(events(db), ["whatsapp_triggered", "whatsapp_sent:channel=template"]);
});

test("a product without its own text still gets the template confirmation (no free text)", async () => {
  const db = new FakeDb();
  seed(db, { productText: null });
  respond = waSendReply({ ok: true, channel: "template", providerMessageId: "m1", wamid: null, status: "accepted", windowOpen: false, recorded: true });
  await dispatchPostOrderWhatsApp(db.client(), "o1");
  assert.equal(requests[0].body.text, null);
});

test("affiliate (non-local) countries are never messaged", async () => {
  const db = new FakeDb();
  seed(db, { country: SA, productText: "x" });
  respond = waSendReply({});
  const res = await dispatchPostOrderWhatsApp(db.client(), "o1");
  assert.deepEqual(res, { handled: true, sent: false, skipReason: "not_local_operations" });
  assert.equal(requests.length, 0);
  assert.equal(db.rows("order_whatsapp_dispatches").length, 0);
});

test("a template rejected by WhatsApp is logged as failed, not retryable, and the claim is released", async () => {
  const db = new FakeDb();
  seed(db);
  respond = waSendReply({ ok: false, channel: "template", errorCode: "132001", errorMessage: "Template name does not exist", retryable: false, windowClosed: false });
  const res = await dispatchPostOrderWhatsApp(db.client(), "o1");
  assert.deepEqual(res, { handled: false, sent: false, error: "132001: Template name does not exist", retryable: false });
  assert.equal(db.rows("order_whatsapp_dispatches").length, 0);
  assert.deepEqual(events(db), ["whatsapp_triggered", "whatsapp_failed:template 132001: Template name does not exist"]);
  assert.equal(db.find("orders", "o1")?.whatsapp_post_order_sent_at, null);
});

test("wa-send down (network or 5xx) is retryable", async () => {
  const db = new FakeDb();
  seed(db);
  respond = () => new Response(JSON.stringify({ error: "boom" }), { status: 502 });
  const res = await dispatchPostOrderWhatsApp(db.client(), "o1");
  assert.equal(res.handled, false);
  assert.equal(!res.handled && res.retryable, true);
});

test("an order already confirmed by WhatsApp is not sent twice", async () => {
  const db = new FakeDb();
  seed(db);
  respond = waSendReply({ ok: true, channel: "text", providerMessageId: "m1", wamid: "w", status: "accepted", windowOpen: true, recorded: true });
  await dispatchPostOrderWhatsApp(db.client(), "o1");
  const again = await dispatchPostOrderWhatsApp(db.client(), "o1");
  assert.deepEqual(again, { handled: true, sent: false, skipReason: "already_sent" });
  assert.equal(requests.length, 1);
});
