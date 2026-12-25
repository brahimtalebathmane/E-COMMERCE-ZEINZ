import { test } from "node:test";
import assert from "node:assert/strict";
import { upsellStats, validateUpsellOffer } from "../src/lib/whatsapp/upsell-admin.ts";

const A = "11111111-1111-1111-1111-111111111111";
const B = "22222222-2222-2222-2222-222222222222";
const base = { name: " حزام ", imageUrl: "", message: "أضف حزاماً", offerProductId: B, specialPrice: "400", triggerProductIds: [A, A], isActive: true };

test("upsell offer validation: trims, dedupes triggers, checks product and price", () => {
  const sellable = new Set([A, B]);
  assert.deepEqual(validateUpsellOffer(base, sellable), {
    name: "حزام", image_url: null, message: "أضف حزاماً", offer_product_id: B, special_price: 400, trigger_product_ids: [A], is_active: true,
  });
  assert.equal(validateUpsellOffer({ ...base, specialPrice: "" }, sellable).toString().length > 0, true);
  assert.equal((validateUpsellOffer({ ...base, specialPrice: "" }, sellable) as { special_price: null }).special_price, null);
  assert.equal(typeof validateUpsellOffer({ ...base, specialPrice: "-1" }, sellable), "string");
  assert.equal(typeof validateUpsellOffer({ ...base, triggerProductIds: [] }, sellable), "string");
  // 117: the offered product may trigger its own offer ("one more piece").
  assert.deepEqual((validateUpsellOffer({ ...base, triggerProductIds: [B] }, sellable) as { trigger_product_ids: string[] }).trigger_product_ids, [B]);
  assert.equal(typeof validateUpsellOffer(base, new Set([A])), "string");
  assert.equal(typeof validateUpsellOffer({ ...base, imageUrl: "http://x" }, sellable), "string");
});

test("upsell stats: conversion = accepted / sent, revenue from acceptances", () => {
  const s = upsellStats([
    { offer_id: "o", status: "sent", added_revenue: 0 },
    { offer_id: "o", status: "accepted", added_revenue: "400" },
    { offer_id: "o", status: "declined", added_revenue: 0 },
  ]).get("o");
  assert.deepEqual(s, { sent: 3, accepted: 1, declined: 1, conversionPct: 33.3, addedRevenue: 400 });
});
