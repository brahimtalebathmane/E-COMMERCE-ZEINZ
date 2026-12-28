/**
 * 150 (Brahim, 2026-12-28): the customer sends their location on WhatsApp
 * (a location message, or a Google Maps link in a text) → the order is
 * recorded at once, in code (no model call), and the summary with the
 * location goes for confirmation (usage video first, summary last, with the
 * usual «تأكيد الطلب» / «تعديل الطلب» buttons).
 *
 *   - A location means Nouakchott: no «Nouakchott or the interior?», no
 *     district question. Exception: more than 40 km from the centre of
 *     Nouakchott → nothing recorded, the customer is asked «inside Nouakchott
 *     or to the interior?» (the location is kept in
 *     wa_conversations.pending_location until they answer).
 *   - Product: the last product we showed in the chat, else the chat's
 *     product, else one the customer named, else the ad's. Unknown → the
 *     location is kept and the customer is asked which product only; the
 *     order is recorded as soon as they answer (never asking the location again).
 *   - Quantity: the one the customer wrote, else 1. Price: create_order's own
 *     (negotiated price, offer price, quantity offer, else the catalog). Free delivery.
 *   - The same WhatsApp message is handled once (wa_location_claims).
 *   - An unconfirmed order of the same product: its location is updated and the
 *     summary goes again (no second order). A confirmed order not yet delivered:
 *     its location is updated, the agent holding it is told, the customer gets a line.
 *
 * LeadSubmitted and the dispatch to the agents stay on the confirmation only.
 */
import type { InteractiveSpec } from "../provider/types.ts";
import { encodePayload } from "../automation/logic.ts";
import { DEFAULT_CUSTOMER_NAME, normalizeMauritanianPhone } from "./tools.ts";
import { adProductId, isProductNameOnly, normalizeForMatch, productMentioned, productMessageNames } from "./rules-text.ts";
import type { AppClient, BotContext, BotLanguage, BotMessage, BotProduct, BotRule, BotStore, PendingLocation, SharedLocation } from "./types.ts";

export type { PendingLocation, SharedLocation };

/** The centre of Nouakchott and the radius a location may be from it. */
export const NOUAKCHOTT_CENTER = { lat: 18.0858, lng: -15.9785 } as const;
export const NOUAKCHOTT_RADIUS_KM = 40;
/** A kept location is used for this long (the product or the Nouakchott answer). */
export const PENDING_LOCATION_MS = 48 * 60 * 60 * 1000;
/** Orders this recent count as "already ordered" (same as create_order's dedup window). */
const RECENT_ORDER_MS = 48 * 60 * 60 * 1000;
const CONFIRMED_OPEN_MS = 7 * 24 * 60 * 60 * 1000;
export const NOUAKCHOTT_AREA = "نواكشوط";

export const LOCATION_TEXTS = {
  ar: {
    askProduct: "شكراً، وصلنا موقعك 📍\nأي منتج تريد أن تطلب؟",
    askWhere: "شكراً، وصلنا موقعك 📍\nهل التوصيل داخل نواكشوط أم إلى الداخل؟",
    insideNouakchott: "داخل نواكشوط",
    toInterior: "إلى الداخل",
    updated: "تم تحديث موقع التوصيل 📍✅\nسيتصل بك المندوب قبل الوصول 📞",
  },
  fr: {
    askProduct: "Merci, nous avons bien reçu votre position 📍\nQuel produit souhaitez-vous commander ?",
    askWhere: "Merci, nous avons bien reçu votre position 📍\nLa livraison est-elle à Nouakchott ou à l'intérieur du pays ?",
    insideNouakchott: "À Nouakchott",
    toInterior: "À l'intérieur",
    updated: "Votre lieu de livraison est mis à jour 📍✅\nLe livreur vous appelle avant d'arriver 📞",
  },
} as const;

// ------------------------------------------------------------------ parsing

const COORDS_AT_END = /(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/u;
const MAPS_LINK =
  /https?:\/\/(?:www\.)?(?:maps\.google\.[a-z.]+|google\.[a-z.]+\/maps|maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/kgs|maps\.apple\.com)[^\s<>"'»«]*/iu;

function validCoords(lat: number, lng: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** https://maps.google.com/?q=LAT,LNG */
export function mapsUrl(lat: number, lng: number): string {
  return `https://maps.google.com/?q=${round6(lat)},${round6(lng)}`;
}

/** Coordinates written in a Google Maps (or Apple Maps) address, else null. */
export function coordsFromUrl(url: string): { lat: number; lng: number } | null {
  let u = url;
  try {
    u = decodeURIComponent(url);
  } catch {
    // keep it as it is
  }
  const patterns = [
    /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/u,
    /[?&](?:q|query|ll|sll|destination|daddr|center|saddr)=(?:loc:)?\s*(-?\d+(?:\.\d+)?)\s*,\s*\+?\s*(-?\d+(?:\.\d+)?)/u,
    /\/(?:place|search|dir)\/(?:[^/]*\/)?\+?(-?\d+(?:\.\d+)?)\s*,\s*\+?(-?\d+(?:\.\d+)?)/u,
    /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/u,
  ];
  for (const re of patterns) {
    const m = u.match(re);
    if (m) {
      const lat = Number(m[1]);
      const lng = Number(m[2]);
      if (validCoords(lat, lng)) return { lat, lng };
    }
  }
  return null;
}

/** The first Google Maps link in a text, else null. */
export function mapsLinkIn(text: string | null | undefined): string | null {
  const m = (text ?? "").match(MAPS_LINK);
  return m ? m[0].replace(/[.,;:!?)\]]+$/u, "") : null;
}

/**
 * A location in one customer message: a WhatsApp location (ycloud.ts renders
 * it as «name — address lat,lng»), or a Google Maps link in a text. The link's
 * coordinates are read when the link carries them (short links are resolved
 * later, see resolveLocation). Null for anything else.
 */
export function locationOf(m: Pick<BotMessage, "type" | "text" | "direction">): SharedLocation | null {
  if (m.direction !== "in") return null;
  const text = (m.text ?? "").trim();
  if (m.type === "location") {
    const c = text.match(COORDS_AT_END);
    if (!c) return null;
    const lat = Number(c[1]);
    const lng = Number(c[2]);
    if (!validCoords(lat, lng)) return null;
    const label = text.slice(0, c.index).trim();
    const [name, address] = label ? label.split(/\s+—\s+/u) : [];
    return {
      lat,
      lng,
      name: (name || address || "").trim().slice(0, 120) || null,
      url: mapsUrl(lat, lng),
      source: "location",
    };
  }
  if (m.type !== "text") return null;
  const link = mapsLinkIn(text);
  if (!link) return null;
  const c = coordsFromUrl(link);
  return c
    ? { lat: c.lat, lng: c.lng, name: null, url: mapsUrl(c.lat, c.lng), source: "link", link: link.slice(0, 500) }
    : { lat: null, lng: null, name: null, url: link.slice(0, 500), source: "link", link: link.slice(0, 500) };
}

/** Short links (maps.app.goo.gl, goo.gl/maps): follow the redirects (3 at most, 4 s) to read the coordinates. */
export async function resolveLocation(
  loc: SharedLocation,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<SharedLocation> {
  if (loc.lat !== null || !loc.link) return loc;
  let url = loc.link;
  for (let hop = 0; hop < 3; hop += 1) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4_000);
    try {
      const r = await fetcher(url, { method: "GET", redirect: "manual", signal: ctrl.signal });
      const next = r.headers.get("location");
      await r.body?.cancel().catch(() => undefined);
      if (!next) break;
      url = new URL(next, url).toString();
      const c = coordsFromUrl(url);
      if (c) return { ...loc, lat: c.lat, lng: c.lng, url: mapsUrl(c.lat, c.lng) };
    } catch {
      break;
    } finally {
      clearTimeout(timer);
    }
  }
  return loc;
}

/** Kilometres between a point and the centre of Nouakchott (haversine). */
export function distanceFromNouakchottKm(lat: number, lng: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat - NOUAKCHOTT_CENTER.lat);
  const dLng = rad(lng - NOUAKCHOTT_CENTER.lng);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(NOUAKCHOTT_CENTER.lat)) * Math.cos(rad(lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** A location we can place more than 40 km from Nouakchott (a link without coordinates counts as Nouakchott). */
export function isFar(loc: SharedLocation): boolean {
  return loc.lat !== null && loc.lng !== null && distanceFromNouakchottKm(loc.lat, loc.lng) > NOUAKCHOTT_RADIUS_KM;
}

/** The newest location among the messages to answer. */
export function newestLocation(pending: BotMessage[]): { message: BotMessage; location: SharedLocation } | null {
  for (let i = pending.length - 1; i >= 0; i -= 1) {
    const location = locationOf(pending[i]);
    if (location) return { message: pending[i], location };
  }
  return null;
}

// ------------------------------------------------------------------ quantity / product

const WORD_QUANTITY: Array<[RegExp, number]> = [
  [/(?:^|[^\p{L}])(?:حبتين|حبتان|قطعتين|قطعتان|زوج|جوج|اثنين|اثنتين|ثنتين|deux)(?=$|[^\p{L}])/u, 2],
  [/(?:^|[^\p{L}])(?:ثلاث|ثلاثة|ثلاثه|trois)(?=$|[^\p{L}])/u, 3],
  [/(?:^|[^\p{L}])(?:أربع|اربع|أربعة|اربعة|quatre)(?=$|[^\p{L}])/u, 4],
  [/(?:^|[^\p{L}])(?:خمس|خمسة|cinq)(?=$|[^\p{L}])/u, 5],
];

function latinDigits(s: string): string {
  return s.replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d))).replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)));
}

/** The quantity in one customer text («2 حبات», «×3», «زوج», «deux»…), else null. */
export function quantityIn(text: string | null | undefined): number | null {
  const t = latinDigits(normalizeForMatch(text).toLowerCase());
  if (!t) return null;
  const n =
    t.match(/[×x*]\s*(\d{1,2})(?!\d)/u)?.[1] ??
    t.match(/(?<![\d.,])(\d{1,2})\s*(?:حبات|حبة|حبه|حبا|قطع|قطعة|قطعه|نسخ|علب|علبة|pi[eè]ces?|pcs|unit[eé]s?)/u)?.[1] ??
    t.match(/(?:اريد|أريد|بغيت|ابغي|نبغي|نحتاج|اعطني|عطني|je veux|j'en veux)\s+(\d{1,2})(?!\d)/u)?.[1];
  if (n) {
    const q = Number(n);
    return Number.isInteger(q) && q >= 1 && q <= 20 ? q : null;
  }
  for (const [re, q] of WORD_QUANTITY) if (re.test(t)) return q;
  return null;
}

/** The newest quantity the customer wrote in the chat's last messages (never in our messages), else 1. */
export function conversationQuantity(messages: BotMessage[]): number {
  const recent = messages.slice(-20);
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const m = recent[i];
    if (m.direction !== "in" || m.type === "location") continue;
    const q = quantityIn(m.text);
    if (q) return q;
  }
  return 1;
}

/** A product the customer named in their own messages (newest first), else null. */
export function productInCustomerMessages(messages: BotMessage[], rules: BotRule[], products: BotProduct[], last = 10): string | null {
  const names = productMessageNames(rules, products);
  const customer = messages.filter((m) => m.direction === "in" && m.type !== "location").slice(-last);
  for (let i = customer.length - 1; i >= 0; i -= 1) {
    const text = customer[i].text ?? "";
    const id = productMentioned(text, products, names);
    if (id) return id;
    if (isProductNameOnly(text, products, names)) {
      const hit = adProductId([text], products, names);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * The product of a location order: the last product we showed (photo, offer
 * message: wa_messages.raw.product_id), the chat's product, one the customer
 * named, the ad's. Only a product of the bot's catalog. Null when unknown.
 */
export function locationProductId(ctx: BotContext, lastShown: string | null): string | null {
  const inCatalog = (id: string | null | undefined) => (id && ctx.products.some((p) => p.id === id) ? id : null);
  const conv = ctx.conversation;
  return (
    inCatalog(lastShown) ??
    inCatalog(conv.product_id) ??
    productInCustomerMessages(ctx.messages, ctx.rules, ctx.products) ??
    adProductId([conv.ad_welcome, conv.ad_headline, conv.ad_body], ctx.products, productMessageNames(ctx.rules, ctx.products))
  );
}

/** Is this text the customer's answer «inside Nouakchott» to the far-location question? */
export function saysNouakchott(text: string | null | undefined): boolean {
  const t = normalizeForMatch(text).toLowerCase();
  if (!t) return false;
  if (/خارج|الداخل|interieur|intérieur|hors/u.test(t) && !/داخل\s*(?:ا)?نواكشوط/u.test(t)) return false;
  return /نواكشوط|انواكشوط|nouakchott|nktt|nkc/u.test(t);
}

/** «Nouakchott or the interior?» buttons: «inside» reads as the customer's text (the bot runs), «interior» = area_out. */
export function whereButtons(lang: BotLanguage): InteractiveSpec {
  const x = LOCATION_TEXTS[lang];
  return {
    type: "buttons",
    buttons: [
      { id: encodePayload({ kind: "loc_nkc" }), title: x.insideNouakchott },
      { id: encodePayload({ kind: "area_out" }), title: x.toInterior },
    ],
  } as InteractiveSpec;
}

// ------------------------------------------------------------------ orders

type OrderRef = NonNullable<BotContext["orders"]>[number];

function orderHas(o: OrderRef, productId: string): boolean {
  if (o.product_id === productId) return true;
  return (o.upsell_items ?? []).some((i) => i?.product_id === productId);
}

/**
 * The chat's open order this location is about: the newest pending (48 h) or
 * confirmed (7 days, not delivered) order holding the product (any open one when the
 * product is unknown). Null: a new order.
 */
export function openOrderFor(orders: OrderRef[], productId: string | null, nowMs: number): OrderRef | null {
  const age = (o: OrderRef) => nowMs - Date.parse(o.created_at);
  // Pending: the dedup window of create_order; confirmed (not delivered yet): a week.
  const open = orders
    .filter((o) => (o.status === "pending" && age(o) < RECENT_ORDER_MS) || (o.status === "confirmed" && age(o) < CONFIRMED_OPEN_MS))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  if (!open.length) return null;
  if (!productId) return open[0];
  return open.find((o) => orderHas(o, productId)) ?? null;
}

export type LocationOrderInput = {
  ctx: BotContext;
  productId: string;
  quantity: number;
  location: SharedLocation;
  app: AppClient;
};

/** create_order's own path (prices, dedup, interior parsing): area Nouakchott, the WhatsApp number, no name needed. */
export async function createLocationOrder(input: LocationOrderInput): Promise<{ ok: true; orderId: string; duplicate: boolean } | { ok: false; error: string; orderId?: string }> {
  const conv = input.ctx.conversation;
  const phone = normalizeMauritanianPhone(conv.wa_id ?? null);
  if (!phone) return { ok: false, error: "no_local_phone" };
  const profile = (conv.customer_name ?? "").replace(/\s+/g, " ").trim().slice(0, 100);
  const customerName = profile.length >= 2 ? profile : DEFAULT_CUSTOMER_NAME;
  const place = input.location.name ? ` — ${input.location.name}` : "";
  const r = await input.app.createOrder({
    conversationId: conv.id,
    productId: input.productId,
    quantity: input.quantity,
    customerName,
    area: NOUAKCHOTT_AREA,
    address: `${NOUAKCHOTT_AREA}${place} — 📍 ${input.location.url}`.slice(0, 300),
    phone,
  });
  if (!r.ok) return { ok: false, error: r.error, ...(r.orderId ? { orderId: r.orderId } : {}) };
  return { ok: true, orderId: r.orderId, duplicate: r.duplicate === true };
}

export type LocationStore = Required<Pick<BotStore, "claimLocation" | "pendingLocation" | "setPendingLocation" | "setOrderLocation" | "lastShownProduct">>;

export function locationStore(store: BotStore): LocationStore | null {
  if (!store.claimLocation || !store.pendingLocation || !store.setPendingLocation || !store.setOrderLocation || !store.lastShownProduct) return null;
  return store as unknown as LocationStore;
}

/** A kept location still usable now. */
export function usablePending(p: PendingLocation | null, nowMs: number): PendingLocation | null {
  if (!p || !p.url) return null;
  const at = Date.parse(p.at);
  return Number.isFinite(at) && nowMs - at < PENDING_LOCATION_MS ? p : null;
}
