import { test } from "node:test";
import assert from "node:assert/strict";

import {
  defaultSalesChannel,
  isProductPagePublished,
  isProductSalesChannel,
  parseProductSalesChannel,
  productPageOutcome,
  productWhatsAppMessage,
  productWhatsAppUrl,
  resolveSalesChannel,
} from "../src/lib/product-sales-channel.ts";
import { isLandingPageComplete, missingLandingParts } from "../src/lib/landing-completeness.ts";
import { STORE_WHATSAPP_E164, storeWhatsAppUrl } from "../src/lib/site-branding.ts";

const COMPLETE = {
  name_ar: "مظلة السيارات",
  hero_subtitle_ar: "حماية من الشمس",
  cta_text_ar: "اطلب الآن",
  features_title_ar: "المميزات",
  testimonials_title_ar: "آراء العملاء",
  media_caption_ar: "صورة",
  faq_title_ar: "أسئلة",
  contact_title_ar: "تواصل",
  description_ar: "وصف",
  media_url: "https://example.com/a.jpg",
  price: 1200,
  features_ar: ["1", "2", "3", "4"],
  testimonials_ar: [1, 2, 3, 4].map((i) => ({ name: `n${i}`, quote: `q${i}` })),
  faqs_ar: [1, 2, 3, 4].map((i) => ({ q: `q${i}`, a: `a${i}` })),
  stats_ar: ["1", "2", "3"],
  contact_lines_ar: ["1", "2", "3"],
};
const EMPTY = { name_ar: "جهاز المساج", media_url: "https://example.com/b.jpg", price: 900 };

test("two channels; anything else reads as landing_page", () => {
  assert.equal(isProductSalesChannel("landing_page"), true);
  assert.equal(isProductSalesChannel("whatsapp"), true);
  assert.equal(isProductSalesChannel("whatsapp_only"), false);
  assert.equal(parseProductSalesChannel(undefined), "landing_page");
  assert.equal(parseProductSalesChannel("whatsapp"), "whatsapp");
});

test("affiliate products always keep their landing page", () => {
  assert.equal(resolveSalesChannel("whatsapp", "affiliate"), "landing_page");
  assert.equal(resolveSalesChannel("whatsapp", "owned"), "whatsapp");
  assert.equal(resolveSalesChannel("nonsense", "owned"), "landing_page");
});

test("default: WhatsApp for owned products in the local-operations market", () => {
  assert.equal(defaultSalesChannel({ hasLocalOperations: true, fulfillmentType: "owned" }), "whatsapp");
  assert.equal(defaultSalesChannel({ hasLocalOperations: false, fulfillmentType: "owned" }), "landing_page");
  assert.equal(defaultSalesChannel({ hasLocalOperations: true, fulfillmentType: "affiliate" }), "landing_page");
});

test("store WhatsApp number is the one the footer always used", () => {
  assert.equal(STORE_WHATSAPP_E164, "22233713957");
  assert.equal(storeWhatsAppUrl(), "https://wa.me/22233713957");
});

test("product WhatsApp link: store number, product name prefilled and encoded", () => {
  assert.equal(productWhatsAppMessage("  مظلة السيارات "), "السلام عليكم، أريد طلب مظلة السيارات");
  const url = new URL(productWhatsAppUrl("مظلة السيارات"));
  assert.equal(url.origin + url.pathname, "https://wa.me/22233713957");
  assert.equal(url.searchParams.get("text"), "السلام عليكم، أريد طلب مظلة السيارات");
});

test("completeness: the old form's rules, reported in Arabic", () => {
  assert.equal(isLandingPageComplete(COMPLETE), true);
  assert.deepEqual(missingLandingParts(COMPLETE), []);
  assert.equal(isLandingPageComplete(EMPTY), false);
  assert.ok(missingLandingParts(EMPTY).includes("4 مميزات"));
  // Blank lines do not count.
  assert.equal(isLandingPageComplete({ ...COMPLETE, features_ar: ["1", "2", "3", "  "] }), false);
  assert.equal(isLandingPageComplete({ ...COMPLETE, testimonials_ar: null }), false);
});

test("product URL: failed -> 404, WhatsApp or incomplete page -> home, otherwise the page", () => {
  const p = (
    test_status: "research" | "winner" | "failed",
    sales_channel: "landing_page" | "whatsapp",
    content: typeof COMPLETE | typeof EMPTY = COMPLETE,
  ) => ({ ...content, test_status, sales_channel });
  assert.deepEqual(productPageOutcome(p("winner", "landing_page")), { kind: "render" });
  assert.deepEqual(productPageOutcome(p("research", "landing_page")), { kind: "render" });
  assert.deepEqual(productPageOutcome(p("failed", "landing_page")), { kind: "not_found" });
  assert.deepEqual(productPageOutcome(p("failed", "whatsapp")), { kind: "not_found" });
  // 156: a WhatsApp-only product's URL opens its WhatsApp link with the product's name.
  assert.deepEqual(productPageOutcome(p("winner", "whatsapp")), { kind: "whatsapp", url: productWhatsAppUrl(COMPLETE.name_ar) });
  // Never publish an incomplete page.
  assert.deepEqual(productPageOutcome(p("winner", "landing_page", EMPTY)), { kind: "home" });
  assert.equal(isProductPagePublished(p("winner", "landing_page", EMPTY)), false);
});

test("switching landing_page -> whatsapp -> landing_page keeps the page as it was", () => {
  // The channel is the only thing that changes; content is never cleared.
  const product = { ...COMPLETE, test_status: "winner" as const, sales_channel: "landing_page" as const };
  const toWhatsApp = { ...product, sales_channel: "whatsapp" as const };
  assert.equal(isProductPagePublished(toWhatsApp), false);
  const back = { ...toWhatsApp, sales_channel: "landing_page" as const };
  assert.deepEqual(back, product);
  assert.equal(isProductPagePublished(back), true);
});
