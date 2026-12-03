/**
 * Brief 2026-12-03 — section 1 (every automatic customer text has a French
 * version, French buttons fit WhatsApp's limits), section 2 (no station fee
 * and no "1 to 3 days" in the summary) and section 4 (delivery time).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { TEXTS, langOf, type CustomerTexts } from "../supabase/functions/_shared/automation/texts.ts";
import { confirmSummaryText, deliveryTimeText, fitsButtons, fitsRows, type OrderBrief } from "../supabase/functions/_shared/automation/logic.ts";
import { areaRows } from "../supabase/functions/_shared/automation/customer.ts";

const at = (h: number, m = 0) => Date.UTC(2026, 11, 3, h, m);

test("every customer text exists in Arabic and French, and they differ", () => {
  const keys = Object.keys(TEXTS.ar) as Array<keyof CustomerTexts>;
  assert.deepEqual(Object.keys(TEXTS.fr).sort(), [...keys].sort());
  for (const k of keys) {
    const ar = TEXTS.ar[k];
    const fr = TEXTS.fr[k];
    assert.equal(typeof ar, typeof fr, k);
    if (typeof ar === "string" && k !== "currency") assert.ok((fr as string).trim() && fr !== ar, `fr ${k}`);
    if (typeof ar === "function") assert.ok(!/[؀-ۿ]/.test((fr as (x: string, y?: string) => string)("X", "Y")), `fr ${k} has no Arabic`);
  }
  for (const s of Object.values(TEXTS.fr).filter((v): v is string => typeof v === "string")) assert.ok(!/[؀-ۿ]/.test(s), s);
});

test("buttons fit (≤ 3, ≤ 20 characters) and the district list fits (≤ 10 rows, ≤ 24) in both languages", () => {
  for (const lang of ["ar", "fr"] as const) {
    const b = TEXTS[lang].buttons;
    assert.ok(fitsButtons([b.confirm, b.edit]), `${lang} confirm`);
    assert.ok(fitsButtons([b.sayYes, b.sayQuestion]), `${lang} say`);
    assert.ok(fitsButtons([b.upsellYes, b.upsellNo]), `${lang} upsell`);
    assert.ok(fitsButtons([b.cancelYes, b.cancelNo]), `${lang} cancel`);
    assert.ok(fitsRows(areaRows(lang).map((r) => r.title)), `${lang} rows`);
    assert.equal(areaRows(lang).length, 10);
    assert.ok(Array.from(TEXTS[lang].areaListButton).length <= 20);
  }
  assert.equal(areaRows("fr")[0].title, "Tevragh Zeina");
  assert.equal(areaRows("fr")[0].id, areaRows("ar")[0].id, "same payloads");
});

test("langOf: French only when the chat is French", () => {
  assert.equal(langOf("fr"), "fr");
  assert.equal(langOf("FR"), "fr");
  assert.equal(langOf("ar"), "ar");
  assert.equal(langOf(null), "ar");
});

test("delivery time: 08:00–21:59 one or two hours; 22:00 tomorrow morning; night this morning", () => {
  assert.equal(deliveryTimeText(at(8), false), "خلال ساعة أو ساعتين");
  assert.equal(deliveryTimeText(at(21, 59), false), "خلال ساعة أو ساعتين");
  assert.equal(deliveryTimeText(at(22), false), "صباح الغد");
  assert.equal(deliveryTimeText(at(3), false), "صباح اليوم");
  assert.equal(deliveryTimeText(at(10), false, "fr"), "dans une à deux heures");
  assert.equal(deliveryTimeText(at(10), true), "سيتم إيصال طلبك إلى محطة النقل خلال ساعات");
  assert.equal(deliveryTimeText(at(23), true, "fr"), "Votre commande sera déposée à la gare de transport dans quelques heures");
});

const brief = (over: Partial<OrderBrief> = {}): OrderBrief => ({
  id: "o",
  status: "pending",
  quantity: 1,
  total_price: 1150,
  unit_price: 1150,
  currency: "MRU",
  delivery_area: "كيفة",
  station_fee: 100,
  is_interior: true,
  confirm_state: null,
  confirm_sent_at: null,
  confirm_reminders: 0,
  wa_conversation_id: "c",
  product_id: "p",
  product_name: "مكنسة",
  deleted: false,
  short_code: "A17",
  conversation: null,
  ...over,
});

test("interior summary: the product price only, no fee, no days, the station within hours", () => {
  const s = confirmSummaryText(brief(), at(10));
  assert.match(s, /\*1150 أوقية\*/);
  assert.ok(!/رسوم|1 إلى 3|أيام/.test(s), s);
  assert.match(s, /محطة النقل خلال ساعات/);
  assert.match(s, /#A17/);
});

test("a French chat gets a French summary", () => {
  const s = confirmSummaryText(brief({ is_interior: false, delivery_area: "Tevragh Zeina", station_fee: null, conversation: { id: "c", wa_id: "1", wa_user_id: null, language: "fr", opted_out: false, last_customer_message_at: null } }), at(10), 1);
  assert.match(s, /Rappel/);
  assert.match(s, /1150 MRU/);
  assert.match(s, /Livraison gratuite dans une à deux heures/);
  assert.ok(!/[؀-ۿ]/.test(s.replace("مكنسة", "")), s);
});
