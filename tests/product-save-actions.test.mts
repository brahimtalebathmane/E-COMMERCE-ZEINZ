/**
 * Product save never depends on the landing page (migration 094). Runs the
 * real server actions against the in-memory FakeDb:
 *  (a) price edit of a WhatsApp product with an empty landing page saves;
 *  (b) name edit of a landing_page product with an incomplete page saves;
 *  (c) landing_page -> whatsapp -> landing_page keeps every landing field.
 * Requires `--experimental-test-module-mocks` (set in the npm test script).
 */
import { before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { FakeDb } from "./support/fake-supabase.ts";

const src = (path: string) => new URL(`../src/${path}`, import.meta.url).href;

let db = new FakeDb();

type Actions = typeof import("../src/app/admin/(dashboard)/products/actions.ts");
type Payload = import("../src/app/admin/(dashboard)/products/actions.ts").ProductPayload;
let actions: Actions;

before(async () => {
  mock.module("next/cache", { namedExports: { revalidatePath: () => {} } });
  mock.module(src("lib/auth/admin.ts"), {
    namedExports: {
      assertPermission: async () => ({ supabase: db.client() }),
      isAuthError: () => false,
    },
  });
  mock.module(src("lib/supabase/service.ts"), { namedExports: { createServiceClient: () => db.client() } });
  mock.module(src("lib/media-url-validation.ts"), {
    namedExports: { validateProductMediaUrls: async () => ({ ok: true, warnings: [] }) },
  });
  mock.module(src("lib/product-slug.ts"), {
    namedExports: {
      allocateUniqueSlug: async () => "new-slug",
      resolveProductSlugFields: async (_s: unknown, _slug: unknown, _name: unknown, existing?: { slug: string; old_slugs: string[] }) => ({
        slug: existing?.slug ?? "new-slug",
        old_slugs: existing?.old_slugs ?? [],
      }),
    },
  });
  actions = await import("../src/app/admin/(dashboard)/products/actions.ts");
});

const MR = "mr-country";
const WA_ID = "11111111-0000-4000-8000-000000000001";
const LP_ID = "11111111-0000-4000-8000-000000000002";

const LANDING = {
  hero_subtitle_ar: "حماية كاملة",
  cta_text_ar: "اطلب الآن",
  description_ar: "وصف المنتج",
  features_ar: ["ميزة 1", "ميزة 2"],
  testimonials_ar: [{ name: "أحمد", quote: "ممتاز" }],
  faqs_ar: [{ q: "سؤال", a: "جواب" }],
  stats_ar: ["1"],
  contact_lines_ar: ["سطر"],
};

beforeEach(() => {
  db = new FakeDb();
  db.seed("countries_public", [{ id: MR, has_local_operations: true }]);
  db.seed("products", [
    { id: WA_ID, slug: "massage", old_slugs: [], country_id: MR, test_status: "winner", sales_channel: "whatsapp", name_ar: "جهاز المساج", price: 900 },
    { id: LP_ID, slug: "umbrella", old_slugs: [], country_id: MR, test_status: "winner", sales_channel: "landing_page", name_ar: "مظلة", price: 1500, ...LANDING },
  ]);
});

/** A form payload: every text field empty unless given, like a fresh form. */
function payload(over: Partial<Payload>): Payload {
  const base: Record<string, unknown> = {
    default_language: "ar",
    media_type: "image",
    media_url: "https://example.com/a.jpg",
    price: 1000,
    discount_price: null,
    cost_price: 400,
    test_status: "winner",
    sales_channel: "whatsapp",
    sourcing_type: null,
    fulfillment_type: "owned",
    country_id: null,
    affiliate_commission_type: null,
    affiliate_fixed_commission: null,
    affiliate_sell_price: null,
    sticky_footer_offer_ends_at: null,
    sticky_footer_show_timer: true,
    cta_banner_image_overlay: true,
    features_ar: [], features_fr: [], testimonials_ar: [], testimonials_fr: [],
    faqs_ar: [], faqs_fr: [], specs_ar: [], specs_fr: [], stats_ar: [], stats_fr: [],
    contact_lines_ar: [], contact_lines_fr: [], gallery: [], old_slugs: [],
    ...over,
  };
  return new Proxy(base, { get: (t, k) => (k in t ? t[k as string] : "") }) as unknown as Payload;
}

const row = (id: string) => db.find("products", id)!;

test("(a) price edit of a WhatsApp product with no landing page saves", async () => {
  const res = await actions.updateProductAction(WA_ID, payload({ name_ar: "جهاز المساج", price: 950 }));
  assert.deepEqual(res, { ok: true });
  assert.equal(row(WA_ID).price, 950);
  assert.equal(row(WA_ID).sales_channel, "whatsapp");
});

test("(b) name edit of a landing_page product with an incomplete page saves", async () => {
  const res = await actions.updateProductAction(
    LP_ID,
    payload({ name_ar: "مظلة السيارات", price: 1500, sales_channel: "landing_page", ...LANDING }),
  );
  assert.deepEqual(res, { ok: true });
  assert.equal(row(LP_ID).name_ar, "مظلة السيارات");
  assert.equal(row(LP_ID).sales_channel, "landing_page");
});

test("(c) landing_page -> whatsapp -> landing_page keeps the landing content", async () => {
  // The edit form keeps the hidden landing fields and sends them back unchanged.
  const form = { name_ar: "مظلة", price: 1500, ...LANDING };
  assert.deepEqual(await actions.updateProductAction(LP_ID, payload({ ...form, sales_channel: "whatsapp" })), { ok: true });
  assert.equal(row(LP_ID).sales_channel, "whatsapp");
  assert.deepEqual(await actions.updateProductAction(LP_ID, payload({ ...form, sales_channel: "landing_page" })), { ok: true });
  const r = row(LP_ID);
  assert.equal(r.sales_channel, "landing_page");
  for (const [k, v] of Object.entries(LANDING)) assert.deepEqual(r[k], v, k);
});

test("only core fields are required: name, main media, price", async () => {
  assert.deepEqual(await actions.updateProductAction(WA_ID, payload({ name_ar: "  " })), { ok: false, error: "اسم المنتج مطلوب." });
  assert.deepEqual(await actions.updateProductAction(WA_ID, payload({ name_ar: "x", media_url: "" })), {
    ok: false,
    error: "الصورة أو الفيديو الرئيسي مطلوب.",
  });
  assert.deepEqual(await actions.updateProductAction(WA_ID, payload({ name_ar: "x", price: 0 })), {
    ok: false,
    error: "السعر يجب أن يكون أكبر من صفر.",
  });
});

test("create returns the Arabic validation error instead of throwing it", async () => {
  // A thrown server-action message is hidden in production; a returned one reaches the form.
  assert.deepEqual(await actions.createProductAction(payload({ name_ar: "  " })), { ok: false, error: "اسم المنتج مطلوب." });
  assert.deepEqual(await actions.createProductAction(payload({ name_ar: "x", price: 0 })), {
    ok: false,
    error: "السعر يجب أن يكون أكبر من صفر.",
  });
});

test("an affiliate product is saved as landing_page whatever the form sends", async () => {
  db.seed("products", [{ id: "aff", slug: "aff", old_slugs: [], country_id: "sa", test_status: "research", sales_channel: "landing_page" }]);
  const res = await actions.updateProductAction(
    "aff",
    payload({
      name_ar: "منتج شريك",
      test_status: "research",
      fulfillment_type: "affiliate",
      country_id: "sa",
      sales_channel: "whatsapp",
      affiliate_commission_type: "fixed",
      affiliate_fixed_commission: 10,
      affiliate_sku: "SKU1",
      affiliate_country: "Saudi Arabia",
      affiliate_currency: "SAR",
      affiliate_sheet_url: "https://example.com/sheet",
    }),
  );
  assert.deepEqual(res, { ok: true });
  assert.equal(row("aff").sales_channel, "landing_page");
});
