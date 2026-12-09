/**
 * French chats see place and transport company names in French (owner report
 * 2026-12-09: the «Choisir la compagnie» list showed «الأمانة للنقل»…), while
 * agents keep reading them in Arabic.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { companyName, transportListSpec } from "../supabase/functions/_shared/bot/transport.ts";
import {
  confirmSummaryText,
  detailsText,
  localizeArea,
  placeNameFor,
} from "../supabase/functions/_shared/automation/logic.ts";

const COMPANIES = [
  { wilaya: "الترارزة", name_ar: "الأمانة للنقل", sort_order: 1 },
  { wilaya: "الترارزة", name_ar: "التيسير للنقل", sort_order: 2 },
  { wilaya: "الترارزة", name_ar: "ساليمة فوياج", sort_order: 3 },
  { wilaya: "الترارزة", name_ar: "STM", sort_order: 4 },
  { wilaya: "الترارزة", name_ar: "سونف", sort_order: 5 },
  { wilaya: "الترارزة", name_ar: "شركة جديدة", name_fr: "Nouvelle Cie", sort_order: 6 },
];

const hasArabic = (s: string) => /[؀-ۿ]/.test(s);

test("French transport list: no Arabic row", () => {
  const spec = transportListSpec(COMPANIES, "fr");
  assert.equal(spec.type, "list");
  const titles = (spec as { rows: Array<{ title: string }> }).rows.map((r) => r.title);
  assert.deepEqual(titles, ["Amana Transport", "Taysir Transport", "Salima Voyages", "STM", "SONEF", "Nouvelle Cie", "Autre compagnie"]);
  assert.ok(titles.every((t) => !hasArabic(t)));
});

test("Arabic transport list keeps the Arabic names", () => {
  const titles = (transportListSpec(COMPANIES, "ar") as { rows: Array<{ title: string }> }).rows.map((r) => r.title);
  assert.equal(titles[0], "الأمانة للنقل");
  assert.equal(titles.at(-1), "شركة نقل مختلفة");
});

test("name_fr wins over the built-in spelling; unknown company without name_fr stays as is", () => {
  assert.equal(companyName({ name_ar: "سونف", name_fr: "SONEF Voyages" }, "fr"), "SONEF Voyages");
  assert.equal(companyName({ name_ar: "شركة مجهولة" }, "fr"), "شركة مجهولة");
});

test("districts, wilayas and towns both ways", () => {
  assert.equal(placeNameFor("تفرغ زينة", "fr"), "Tevragh Zeina");
  assert.equal(placeNameFor("دار النعيم", "fr"), "Dar Naim");
  assert.equal(placeNameFor("الترارزة", "fr"), "Trarza");
  assert.equal(placeNameFor("اترارزة", "fr"), "Trarza");
  assert.equal(placeNameFor("الحوض الشرقي", "fr"), "Hodh Ech Chargui");
  assert.equal(placeNameFor("روصو", "fr"), "Rosso");
  assert.equal(placeNameFor("Rosso", "ar"), "روصو");
  assert.equal(placeNameFor("Tevragh Zeina", "ar"), "تفرغ زينة");
  assert.equal(placeNameFor("Salima Voyages", "ar"), "ساليمة فوياج");
  assert.equal(placeNameFor("مكان غير معروف", "fr"), "مكان غير معروف");
});

test("an area text keeps the customer's extra words", () => {
  assert.equal(localizeArea("تفرغ زينة قرب المسجد", "fr"), "Tevragh Zeina قرب المسجد");
  assert.equal(localizeArea("الترارزة - روصو", "fr"), "Trarza - Rosso");
  assert.equal(localizeArea("Arafat", "ar"), "عرفات");
});

const order = {
  id: "o1",
  status: "pending",
  quantity: 1,
  total_price: 450,
  currency: "MRU",
  product_id: "p1",
  product_name: "مصباح",
  product_name_fr: "Lampe",
  deleted: false,
  short_code: "A1",
  customer_name: "Ali",
  phone: "22233333333",
  delivery_area: "الترارزة - روصو",
  delivery_address: null,
  delivery_wilaya: "الترارزة",
  delivery_moughataa: "روصو",
  transport_company: "ساليمة فوياج",
  is_interior: true,
  conversation: { id: "c1", wa_id: "1", wa_user_id: null, language: "fr", opted_out: false, last_customer_message_at: null },
};

test("French order summary: interior lines in French", () => {
  const text = confirmSummaryText(order as never, Date.UTC(2026, 11, 9, 12), 0, "fr");
  assert.match(text, /Wilaya: Trarza/);
  assert.match(text, /Moughataa: Rosso/);
  assert.match(text, /Société de transport: Salima Voyages/);
  assert.ok(!/الترارزة|روصو|ساليمة/.test(text), text);
});

test("French order summary: Nouakchott district in French", () => {
  const nkc = { ...order, delivery_area: "تفرغ زينة", delivery_wilaya: null, delivery_moughataa: null, transport_company: null, is_interior: false };
  const text = confirmSummaryText(nkc as never, Date.UTC(2026, 11, 9, 12), 0, "fr");
  assert.match(text, /📍 Tevragh Zeina/);
});

test("agent message stays Arabic even when the customer picked French names", () => {
  const fr = { ...order, delivery_wilaya: "Trarza", delivery_moughataa: "Rosso", transport_company: "Salima Voyages", station_fee: 0, note: null };
  const text = detailsText(fr as never);
  assert.match(text, /الترارزة/);
  assert.match(text, /روصو/);
  assert.match(text, /ساليمة فوياج/);
});
