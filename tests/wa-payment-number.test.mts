/**
 * send_payment_number: the copy-button template, the rules' «أرقام الدفع»
 * fallback, what is recorded, and the YCloud payloads (send + create).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  PAYMENT_NUMBER,
  PAYMENT_TEMPLATE_NAME,
  paymentRulesText,
  paymentTemplateDefinitions,
  sendPaymentNumber,
} from "../supabase/functions/_shared/bot/payment-number.ts";
import { createYCloudProvider } from "../supabase/functions/_shared/provider/ycloud.ts";
import type { SendResult, TemplateMessage } from "../supabase/functions/_shared/provider/types.ts";

const RULES = [
  {
    title: "القوالب الثابتة بالعربية",
    content:
      "هذه الرسائل...\n\nعنوان: سطر الطلب\n*لتأكيد طلبك*\n\nعنوان: أرقام الدفع\n💳 *ادفع على رقم واحد من أي تطبيق:*\nبنكيلي • السداد\n\n*33713957*\n\n📸 بعد التحويل، أرسل صورة الإيصال هنا\n\nإذا كانت الكمية أكثر من قطعة: ...",
  },
  {
    title: "القوالب الثابتة بالفرنسية",
    content: "Intro\n\nعنوان: أرقام الدفع\n💳 *Payez sur un seul numéro :*\n\n*33713957*\n\n📸 Après le transfert, envoyez la capture du reçu ici\n\nالمحادثة الفرنسية: ...",
  },
];

test("the rules' payment text: block under the heading, up to the 📸 line, in the chat language", () => {
  assert.equal(
    paymentRulesText(RULES, "ar"),
    "💳 *ادفع على رقم واحد من أي تطبيق:*\nبنكيلي • السداد\n\n*33713957*\n\n📸 بعد التحويل، أرسل صورة الإيصال هنا",
  );
  assert.equal(paymentRulesText(RULES, "fr"), "💳 *Payez sur un seul numéro :*\n\n*33713957*\n\n📸 Après le transfert, envoyez la capture du reçu ici");
  assert.equal(paymentRulesText([{ title: "x", content: "nothing" }], "ar"), null);
});

function fakes(templateResult: SendResult) {
  const sent: Array<{ kind: string; payload: unknown }> = [];
  const recorded: Array<Record<string, unknown>> = [];
  const ok = (id: string): SendResult => ({ ok: true, providerMessageId: id, wamid: `w-${id}`, status: "accepted" });
  return {
    sent,
    recorded,
    deps: {
      provider: {
        sendTemplate: async (_to: unknown, t: TemplateMessage) => (sent.push({ kind: "template", payload: t }), templateResult),
        sendText: async (_to: unknown, text: string) => (sent.push({ kind: "text", payload: text }), ok("t1")),
      },
      store: { recordOutbound: async (p: Record<string, unknown>) => (recorded.push(p), "m1") },
      now: () => Date.parse("2026-12-09T10:00:00Z"),
      log: () => undefined,
    },
  };
}

const conv = { id: "c1", wa_id: "22233000000", wa_user_id: null };

test("template accepted: one template message, recorded with purpose payment_number", async () => {
  const f = fakes({ ok: true, providerMessageId: "p1", wamid: "w1", status: "accepted" });
  const r = await sendPaymentNumber(conv, "fr", RULES, "run1", f.deps);
  assert.deepEqual(r, { ok: true, channel: "template", messageId: "m1", error: null });
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0].payload, { name: PAYMENT_TEMPLATE_NAME, language: "fr", bodyParams: [PAYMENT_NUMBER], copyCode: { code: PAYMENT_NUMBER } });
  assert.equal(f.recorded[0].type, "template");
  assert.equal((f.recorded[0].raw as Record<string, unknown>).purpose, "payment_number");
  assert.match(String(f.recorded[0].text), /\*33713957\*/);
});

test("template refused (not approved): the rules' plain text goes instead", async () => {
  const f = fakes({ ok: false, errorCode: "132001", errorMessage: "Template name does not exist in the translation", retryable: false, windowClosed: false });
  const r = await sendPaymentNumber(conv, null, RULES, "run1", f.deps);
  assert.equal(r.ok, true);
  assert.equal(r.channel, "text");
  assert.equal(f.sent[1].kind, "text");
  assert.match(String(f.sent[1].payload), /^💳 \*ادفع/);
  const raw = f.recorded[0].raw as Record<string, unknown>;
  assert.equal(raw.purpose, "payment_number");
  assert.equal(raw.fallback, true);
});

test("YCloud payloads: copy_code button on send, COPY_CODE button on create", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const provider = createYCloudProvider({
    apiKey: "k",
    fromPhone: "+22233713957",
    webhookSecret: "s",
    fetch: async (input, init) => {
      const url = String(input);
      if (url.includes("/phoneNumbers")) {
        return new Response(JSON.stringify({ items: [{ phoneNumber: "+22233713957", wabaId: "waba1" }] }), { status: 200 });
      }
      calls.push({ url, body: JSON.parse(String(init?.body)) });
      if (url.endsWith("/whatsapp/templates")) return new Response(JSON.stringify({ status: "PENDING" }), { status: 200 });
      return new Response(JSON.stringify({ id: "y1", wamid: "w1", status: "accepted" }), { status: 200 });
    },
  } as Parameters<typeof createYCloudProvider>[0]);

  await provider.sendTemplate({ phone: "22233000000", userId: null }, { name: "zeina_payment_number", language: "ar", bodyParams: ["33713957"], copyCode: { code: "33713957" } });
  const template = calls[0].body.template as { components: unknown[] };
  assert.deepEqual(template.components, [
    { type: "body", parameters: [{ type: "text", text: "33713957" }] },
    { type: "button", sub_type: "copy_code", index: "0", parameters: [{ type: "coupon_code", coupon_code: "33713957" }] },
  ]);

  const created = await provider.createTemplate(paymentTemplateDefinitions()[0]);
  assert.deepEqual(created, { ok: true, status: "PENDING", reason: null });
  const def = calls[1].body as { category: string; language: string; components: Array<Record<string, unknown>> };
  assert.equal(def.category, "MARKETING");
  assert.equal(def.language, "ar");
  assert.deepEqual(def.components[0].example, { body_text: [["33713957"]] });
  assert.deepEqual(def.components[1], { type: "BUTTONS", buttons: [{ type: "COPY_CODE", example: ["33713957"] }] });
});
