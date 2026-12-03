/**
 * Automation track 1 — pure logic (no I/O): button payloads, the bot's
 * negotiation rule, the agent's amount and date parsing, interior detection,
 * confirmation reminders, message texts. Runtime-neutral (Deno + Node tests).
 */
import { langOf, t, TEXTS, type Lang } from "./texts.ts";

export { langOf, type Lang } from "./texts.ts";

// ------------------------------------------------------------------ settings

export type AutomationSettings = {
  test_mode: boolean;
  confirm_buttons_enabled: boolean;
  confirm_reminders_enabled: boolean;
  confirm_reminder_1_minutes: number;
  confirm_reminder_2_minutes: number;
  confirm_call_list_minutes: number;
  confirm_voice_clip_id: string | null;
  area_list_enabled: boolean;
  upsell_buttons_enabled: boolean;
  interior_fee_enabled: boolean;
  interior_station_fee: number;
  agents_dispatch_enabled: boolean;
  agents_dispatch_enabled_at: string | null;
  dispatch_timeout_minutes: number;
  no_answer_voice_clip_id: string | null;
  bot_negotiation_enabled: boolean;
  /** C: the alternative rule text and the replacements applied to the shop rules while negotiation is on (100). */
  negotiation_rule_text: string | null;
  negotiation_rule_patches: Array<{ find: string; replace: string }>;
  daily_report_enabled: boolean;
  daily_report_hour: number;
  owner_report_phone: string | null;
  last_report_on: string | null;
  /** From bot_settings (test mode uses the bot whitelist). */
  whitelist_mode: boolean;
  whitelist_numbers: string[];
};

/** Everything off: what the code assumes when the settings cannot be read. */
export const AUTOMATION_OFF: AutomationSettings = {
  test_mode: true,
  confirm_buttons_enabled: false,
  confirm_reminders_enabled: false,
  confirm_reminder_1_minutes: 5,
  confirm_reminder_2_minutes: 30,
  confirm_call_list_minutes: 60,
  confirm_voice_clip_id: null,
  area_list_enabled: false,
  upsell_buttons_enabled: false,
  interior_fee_enabled: false,
  interior_station_fee: 100,
  agents_dispatch_enabled: false,
  agents_dispatch_enabled_at: null,
  dispatch_timeout_minutes: 10,
  no_answer_voice_clip_id: null,
  bot_negotiation_enabled: false,
  negotiation_rule_text: null,
  negotiation_rule_patches: [],
  daily_report_enabled: false,
  daily_report_hour: 22,
  owner_report_phone: null,
  last_report_on: null,
  whitelist_mode: true,
  whitelist_numbers: [],
};

/** Normalizes the automation_settings_get() row; anything missing is "off". */
export function readSettings(raw: unknown): AutomationSettings {
  if (!raw || typeof raw !== "object") return AUTOMATION_OFF;
  const r = raw as Record<string, unknown>;
  const bool = (k: keyof AutomationSettings, d: boolean) => (typeof r[k] === "boolean" ? (r[k] as boolean) : d);
  const num = (k: keyof AutomationSettings, d: number) => (Number.isFinite(Number(r[k])) && r[k] !== null ? Number(r[k]) : d);
  const str = (k: keyof AutomationSettings) => (typeof r[k] === "string" && (r[k] as string).trim() ? (r[k] as string).trim() : null);
  return {
    test_mode: bool("test_mode", true),
    confirm_buttons_enabled: bool("confirm_buttons_enabled", false),
    confirm_reminders_enabled: bool("confirm_reminders_enabled", false),
    confirm_reminder_1_minutes: num("confirm_reminder_1_minutes", 5),
    confirm_reminder_2_minutes: num("confirm_reminder_2_minutes", 30),
    confirm_call_list_minutes: num("confirm_call_list_minutes", 60),
    confirm_voice_clip_id: str("confirm_voice_clip_id"),
    area_list_enabled: bool("area_list_enabled", false),
    upsell_buttons_enabled: bool("upsell_buttons_enabled", false),
    interior_fee_enabled: bool("interior_fee_enabled", false),
    interior_station_fee: num("interior_station_fee", 100),
    agents_dispatch_enabled: bool("agents_dispatch_enabled", false),
    agents_dispatch_enabled_at: str("agents_dispatch_enabled_at"),
    dispatch_timeout_minutes: num("dispatch_timeout_minutes", 10),
    no_answer_voice_clip_id: str("no_answer_voice_clip_id"),
    bot_negotiation_enabled: bool("bot_negotiation_enabled", false),
    negotiation_rule_text: str("negotiation_rule_text"),
    negotiation_rule_patches: Array.isArray(r.negotiation_rule_patches)
      ? (r.negotiation_rule_patches as unknown[]).filter(
          (x): x is { find: string; replace: string } =>
            !!x && typeof x === "object" && typeof (x as { find?: unknown }).find === "string" && typeof (x as { replace?: unknown }).replace === "string",
        )
      : [],
    daily_report_enabled: bool("daily_report_enabled", false),
    daily_report_hour: num("daily_report_hour", 22),
    owner_report_phone: str("owner_report_phone"),
    last_report_on: str("last_report_on"),
    whitelist_mode: bool("whitelist_mode", true),
    whitelist_numbers: Array.isArray(r.whitelist_numbers) ? (r.whitelist_numbers as unknown[]).filter((x): x is string => typeof x === "string") : [],
  };
}

function digitsOnly(s: string): string {
  return s.replace(/\D/g, "");
}

/** "36123456", "+222 36 12 34 56", "22236123456" → "22236123456". Null when not plausible. */
export function phoneKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let d = digitsOnly(toLatinDigits(raw));
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 8) d = `222${d}`;
  return /^[0-9]{8,15}$/.test(d) ? d : null;
}

/**
 * May an automatic message go to this number now? In test mode — and while
 * the bot itself is in whitelist mode — only to the bot whitelist.
 */
export function mayAutoSend(s: Pick<AutomationSettings, "test_mode" | "whitelist_mode" | "whitelist_numbers">, waId: string | null | undefined): boolean {
  const key = phoneKey(waId ?? null);
  if (!key) return false;
  if (!s.test_mode && !s.whitelist_mode) return true;
  return s.whitelist_numbers.some((n) => phoneKey(n) === key);
}

// ------------------------------------------------------------------ payloads

/** Every automation button id starts with this (template quick replies use other payloads). */
export const PAYLOAD_PREFIX = "za:";

export type AgentAction = "acc" | "rej" | "na" | "pp" | "dl" | "cx" | "amt_ok" | "amt_diff" | "status";

export type Payload =
  | { kind: "confirm"; orderId: string; choice: "ok" | "edit" }
  | { kind: "upsell"; eventId: string; accept: boolean }
  | { kind: "say"; what: "yes" | "question" }
  | { kind: "area"; index: number }
  | { kind: "area_out" }
  | { kind: "agent_on" }
  | { kind: "agent_off" }
  | { kind: "agent"; orderId: string; action: AgentAction }
  | { kind: "agent_postpone"; orderId: string; option: number | "other" }
  | { kind: "agent_date"; orderId: string; at: number }
  | { kind: "agent_amount"; orderId: string; amount: number }
  | { kind: "agent_cancel"; orderId: string; reason: CancelReason };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_ACTIONS: AgentAction[] = ["acc", "rej", "na", "pp", "dl", "cx", "amt_ok", "amt_diff", "status"];

export function encodePayload(p: Payload): string {
  switch (p.kind) {
    case "confirm":
      return `za:c:${p.orderId}:${p.choice}`;
    case "upsell":
      return `za:up:${p.eventId}:${p.accept ? "yes" : "no"}`;
    case "say":
      return `za:say:${p.what === "yes" ? "yes" : "q"}`;
    case "area":
      return `za:area:${p.index}`;
    case "area_out":
      return "za:area:out";
    case "agent_on":
      return "za:ag:on";
    case "agent_off":
      return "za:ag:off";
    case "agent":
      return `za:ag:${p.orderId}:${p.action}`;
    case "agent_postpone":
      return `za:ag:${p.orderId}:pp:${p.option === "other" ? "x" : p.option}`;
    case "agent_date":
      return `za:ag:${p.orderId}:date:${Math.round(p.at / 60_000)}`;
    case "agent_amount":
      return `za:ag:${p.orderId}:amt:${p.amount}`;
    case "agent_cancel":
      return `za:ag:${p.orderId}:cxr:${p.reason}`;
  }
}

/** Reads a button id we sent. Null for anything else (never trusted beyond its shape). */
export function parsePayload(raw: string | null | undefined): Payload | null {
  if (!raw || !raw.startsWith(PAYLOAD_PREFIX) || raw.length > 200) return null;
  const parts = raw.split(":");
  const [, kind, a, b, c] = parts;
  if (kind === "c" && UUID.test(a ?? "") && (b === "ok" || b === "edit") && parts.length === 4) return { kind: "confirm", orderId: a, choice: b };
  if (kind === "up" && UUID.test(a ?? "") && (b === "yes" || b === "no") && parts.length === 4) return { kind: "upsell", eventId: a, accept: b === "yes" };
  if (kind === "say" && parts.length === 3 && (a === "yes" || a === "q")) return { kind: "say", what: a === "yes" ? "yes" : "question" };
  if (kind === "area" && parts.length === 3) {
    if (a === "out") return { kind: "area_out" };
    const n = Number(a);
    return Number.isInteger(n) && n >= 1 && n <= NOUAKCHOTT_DISTRICTS.length ? { kind: "area", index: n } : null;
  }
  if (kind === "ag") {
    if (parts.length === 3 && a === "on") return { kind: "agent_on" };
    if (parts.length === 3 && a === "off") return { kind: "agent_off" };
    if (!UUID.test(a ?? "")) return null;
    if (parts.length === 4 && (AGENT_ACTIONS as string[]).includes(b)) return { kind: "agent", orderId: a, action: b as AgentAction };
    if (parts.length === 5 && b === "pp") {
      if (c === "x") return { kind: "agent_postpone", orderId: a, option: "other" };
      const n = Number(c);
      return Number.isInteger(n) && n >= 1 && n <= 4 ? { kind: "agent_postpone", orderId: a, option: n } : null;
    }
    if (parts.length === 5 && b === "date" && /^[0-9]{6,9}$/.test(c ?? "")) return { kind: "agent_date", orderId: a, at: Number(c) * 60_000 };
    if (parts.length === 5 && b === "amt" && /^[0-9]{1,7}$/.test(c ?? "") && Number(c) > 0) return { kind: "agent_amount", orderId: a, amount: Number(c) };
    if (parts.length === 5 && b === "cxr" && (CANCEL_REASONS.map((r) => r.code) as string[]).includes(c)) {
      return { kind: "agent_cancel", orderId: a, reason: c as CancelReason };
    }
  }
  return null;
}

/**
 * Who handles a customer's tap: "bot" = the normal sales bot run (the tap
 * reads like the customer typed its title: district rows, "نعم، أكّد طلبي",
 * "عندي سؤال"); "button" = the automation handler; null = not ours (run the bot).
 */
export function customerRoute(raw: string | null | undefined): "bot" | "button" | null {
  const p = parsePayload(raw);
  if (!p) return null;
  if (p.kind === "say" || p.kind === "area") return "bot";
  if (p.kind === "confirm" || p.kind === "upsell" || p.kind === "area_out") return "button";
  return null; // agent payloads from a customer number: ignored by the handler, the bot runs
}

// ---------------------------------------------------------------- digits/text

const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const PERSIAN_DIGITS = "۰۱۲۳۴۵۶۷۸۹";

export function toLatinDigits(s: string): string {
  return s.replace(/[٠-٩۰-۹]/g, (ch) => {
    const i = ARABIC_DIGITS.indexOf(ch);
    return String(i >= 0 ? i : PERSIAN_DIGITS.indexOf(ch));
  });
}

/** Lowercase, no harakat/tatweel, unified alef / ya / ta marbuta, single spaces. */
export function normalizeArabic(s: string | null | undefined): string {
  return (s ?? "")
    .normalize("NFC")
    .replace(/[ً-ٰٟـ]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function fmtAmount(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

/**
 * The amount an agent typed: Arabic or Latin digits, with or without
 * «أوقية» / MRU / UM, thousands separators allowed ("1,490", "1 490").
 * Null when there is no number, more than one, or it is not positive.
 */
export function parseAmount(text: string | null | undefined): number | null {
  if (!text) return null;
  let s = toLatinDigits(text)
    .replace(/[٬،]/g, ",")
    .replace(/(أوقية|اوقية|أوقيه|اوقيه|أوقيات|اوقيات|mru|um|ouguiya|ouguiyas|جديدة|جديد)/gi, " ");
  // Thousands separators between digit groups of three: 1,490 / 1.490 / 1 490.
  s = s.replace(/(\d)[ ,.](?=\d{3}(?!\d))/g, "$1");
  const numbers = s.match(/\d+(?:[.,]\d{1,2})?/g) ?? [];
  if (numbers.length !== 1) return null;
  const n = Number(numbers[0].replace(",", "."));
  if (!Number.isFinite(n) || n <= 0 || n > 10_000_000) return null;
  return Math.round(n * 100) / 100;
}

// ------------------------------------------------------------------ time

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Nouakchott is UTC+0 all year: midnight of the day of `nowMs`. */
export function dayStart(nowMs: number): number {
  return Math.floor(nowMs / DAY) * DAY;
}

export function dayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

const AR_WEEKDAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];

/** "الاثنين 15/12 الساعة 18:00" (Nouakchott time). */
export function fmtWhen(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${AR_WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()}/${d.getUTCMonth() + 1} الساعة ${hh}:${mm}`;
}

export type PostponeOption = { option: number; title: string; at: number };

/** The four postponement choices; "today evening" only before 18:00. */
export function postponeOptions(nowMs: number): PostponeOption[] {
  const d0 = dayStart(nowMs);
  const all: PostponeOption[] = [
    { option: 1, title: "اليوم مساءً (18:00)", at: d0 + 18 * HOUR },
    { option: 2, title: "غداً صباحاً (09:00)", at: d0 + DAY + 9 * HOUR },
    { option: 3, title: "غداً مساءً (18:00)", at: d0 + DAY + 18 * HOUR },
    { option: 4, title: "بعد غد صباحاً (09:00)", at: d0 + 2 * DAY + 9 * HOUR },
  ];
  return all.filter((o) => o.at > nowMs);
}

/** Which postponement time an option number means now (null: not offered now). */
export function postponeAt(option: number, nowMs: number): number | null {
  return postponeOptions(nowMs).find((o) => o.option === option)?.at ?? null;
}

/**
 * A date and time an agent wrote ("15/12 10:00", "15-12-2026 14:30",
 * "غداً 10", "اليوم 20:00", "بعد غد 9:30", "18:00"). Nouakchott time. No time
 * given = 09:00. Must be in the future and within 60 days; null otherwise.
 */
export function parseAgentDate(text: string | null | undefined, nowMs: number): number | null {
  if (!text) return null;
  const s = toLatinDigits(text).toLowerCase().replace(/[ًٌٍَُِّْ]/g, "");
  let base: number | null = null;
  const d0 = dayStart(nowMs);
  if (/بعد\s*غد|بعد\s*بكر|apr[eè]s[- ]demain/.test(s)) base = d0 + 2 * DAY;
  else if (/غدا|غدوه|غدوة|اغدوه|demain|tomorrow/.test(s)) base = d0 + DAY;
  else if (/اليوم|الليله|الليلة|aujourd|today|ce soir/.test(s)) base = d0;

  let rest = s;
  const date = s.match(/\b(\d{1,2})\s*[/\-.]\s*(\d{1,2})(?:\s*[/\-.]\s*(\d{2,4}))?\b/);
  if (date) {
    const day = Number(date[1]);
    const month = Number(date[2]);
    const now = new Date(nowMs);
    let year = date[3] ? Number(date[3]) : now.getUTCFullYear();
    if (year < 100) year += 2000;
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    let ms = Date.UTC(year, month - 1, day);
    if (new Date(ms).getUTCDate() !== day) return null;
    if (!date[3] && ms + DAY <= d0) ms = Date.UTC(year + 1, month - 1, day);
    base = ms;
    rest = s.replace(date[0], " ");
  }

  const time = rest.match(/\b(\d{1,2})(?:\s*[:h.]\s*(\d{2}))?\b/);
  let hour = 9;
  let minute = 0;
  if (time) {
    hour = Number(time[1]);
    minute = time[2] ? Number(time[2]) : 0;
    if (/مساء|عشية|soir|pm/.test(rest) && hour < 12) hour += 12;
    if (hour > 23 || minute > 59) return null;
  }
  if (base === null) {
    if (!time) return null;
    base = d0;
    if (base + hour * HOUR + minute * MINUTE <= nowMs) base += DAY;
  }
  const at = base + hour * HOUR + minute * MINUTE;
  if (at <= nowMs || at - nowMs > 60 * DAY) return null;
  return at;
}

// ------------------------------------------------------------------ areas

/** The nine districts, in the order of the "اختر مقاطعتك" list. */
export const NOUAKCHOTT_DISTRICTS = TEXTS.ar.districts;
export const OUTSIDE_NOUAKCHOTT = TEXTS.ar.outsideNouakchott;

/** Fallback when the shop rule is not found: the interior wilayas and their towns (rule «أسماء المقاطعات والولايات», part ب). */
const INTERIOR_FALLBACK: Record<string, string[]> = {
  "آدرار": ["أطار", "أوجفت", "شنقيط", "وادان", "Atar", "Adrar"],
  "لعصابة": ["كيفة", "باركيول", "بومديد", "كرو", "كنكوصة", "Kiffa"],
  "لبراكنة": ["ألاك", "بابابي", "بوكي", "امبان", "مقطع لحجار", "Aleg", "Boghe"],
  "داخلت نواذيبو": ["نواذيبو", "الشامي", "Nouadhibou"],
  "كوركول": ["كيهيدي", "لكصيبة", "امبود", "مقامة", "مونكل", "Kaedi"],
  "كيدي ماغا": ["سيلبابي", "غابو", "ولد ينجه", "ونبو", "Selibaby"],
  "الحوض الشرقي": ["النعمة", "عدل بكرو", "أمرج", "باسكنو", "جكني", "انبيكت لحواش", "ولاتة", "تمبدغة", "Nema"],
  "الحوض الغربي": ["العيون", "كوبني", "تامشكط", "الطينطان", "الطويل", "Aioun"],
  "إينشيري": ["أكجوجت", "بنشاب", "Akjoujt"],
  "تكانت": ["تجكجة", "المجرية", "تيشيت", "Tidjikja"],
  "تيرس زمور": ["ازويرات", "أفديرك", "بير أم اكرين", "Zouerate", "Zouerat"],
  "الترارزة": ["روصو", "بوتلميت", "كرمسين", "المذرذرة", "واد الناقة", "اركيز", "تكند", "Rosso", "Boutilimit"],
};

export type InteriorPlaces = Map<string, string>;

/**
 * Interior place names (normalized) → wilaya, read from the shop rule
 * «أسماء المقاطعات والولايات» (part ب, lines "- الولاية: مدينة، مدينة"),
 * merged with the built-in list.
 */
export function interiorPlaces(rules: Array<{ title: string; content: string }> = []): InteriorPlaces {
  const map: InteriorPlaces = new Map();
  const add = (wilaya: string, names: string[]) => {
    for (const n of [wilaya, ...names]) {
      const k = normalizeArabic(n);
      if (k.length >= 3 && !map.has(k)) map.set(k, wilaya);
    }
  };
  for (const [w, towns] of Object.entries(INTERIOR_FALLBACK)) add(w, towns);
  const rule = rules.find((r) => r.title.includes("المقاطعات والولايات"));
  const part = rule?.content.split(/\n\s*ب\)/)[1];
  if (part) {
    for (const line of part.split("\n")) {
      const m = line.match(/^\s*-\s*([^:：]{2,40})[:：](.+)$/);
      if (!m || /افهمها|إذا|الاستثناء/.test(m[1])) continue;
      add(m[1].trim(), m[2].split(/[،,]/).map((t) => t.trim()).filter(Boolean));
    }
  }
  return map;
}

/**
 * The interior wilaya an area names, else null. Any name not on the interior
 * list counts as Nouakchott (the shop rule says so): no station fee unless
 * the place is clearly interior.
 */
export function interiorWilaya(area: string | null | undefined, places: InteriorPlaces): string | null {
  const a = ` ${normalizeArabic(area)} `;
  if (!a.trim() || a.includes(` ${normalizeArabic("نواكشوط")} `) || a.includes(" nouakchott ")) return null;
  let best: { len: number; wilaya: string } | null = null;
  for (const [name, wilaya] of places) {
    if (a.includes(` ${name} `) && (!best || name.length > best.len)) best = { len: name.length, wilaya };
  }
  return best?.wilaya ?? null;
}

// ------------------------------------------------------------- negotiation

export type NegotiationInput = {
  /** Catalog price (per unit). */
  price: number;
  /** products.bot_last_price; null = no negotiation for this product. */
  lastPrice: number | null;
  /** Interior station fee added to every number (0 in Nouakchott). */
  fee: number;
  /** The customer's offer for one unit (station fee included when the customer quotes it so); null = objection without a number. */
  offered: number | null;
  /** Objections without a number already answered in this chat. */
  objections: number;
  /** "آخر سعر لدينا" was already said once in this chat. */
  lastPriceSaid: boolean;
};

export type NegotiationDecision =
  | { action: "no_negotiation"; reply_price: number }
  | { action: "accept"; agreed_price: number; total_shown: number }
  | { action: "say_last_price"; last_price: number }
  | { action: "hold_price"; price: number }
  | { action: "persuade" }
  | { action: "offer_last_price"; last_price: number };

/**
 * The owner's rule (C). original = price, last = bot_last_price, gap =
 * original − last; interior orders add the station fee to every number.
 *   offer ≥ last                        → accept at the offer
 *   last − gap ≤ offer < last           → once: "our last price is {last}" (then hold)
 *   offer < last − gap                  → hold the original price, persuade
 *   objection without a number, 1st     → persuade
 *   objection without a number, 2nd+    → offer the last price
 * Never below last. The agreed price returned is per unit WITHOUT the fee.
 */
export function negotiate(i: NegotiationInput): NegotiationDecision {
  const fee = Math.max(0, i.fee || 0);
  const original = i.price + fee;
  if (i.lastPrice === null || !(i.lastPrice > 0) || i.lastPrice >= i.price) return { action: "no_negotiation", reply_price: original };
  const last = i.lastPrice + fee;
  const gap = i.price - i.lastPrice;
  if (i.offered === null || !Number.isFinite(i.offered)) {
    return i.objections >= 1 ? { action: "offer_last_price", last_price: last } : { action: "persuade" };
  }
  const offer = i.offered;
  if (offer >= original) return { action: "accept", agreed_price: i.price, total_shown: original };
  if (offer >= last) return { action: "accept", agreed_price: Math.round((offer - fee) * 100) / 100, total_shown: offer };
  if (offer >= last - gap) return i.lastPriceSaid ? { action: "hold_price", price: last } : { action: "say_last_price", last_price: last };
  return { action: "hold_price", price: original };
}

// ------------------------------------------------------ confirmation (A)

export type ConfirmStep = "remind_1" | "remind_2" | "call_list" | null;

/** What to do now with an order waiting for the customer's confirmation tap. */
export function planConfirm(
  o: { status: string; confirm_state: string | null; confirm_sent_at: string | null },
  s: Pick<AutomationSettings, "confirm_reminders_enabled" | "confirm_reminder_1_minutes" | "confirm_reminder_2_minutes" | "confirm_call_list_minutes">,
  nowMs: number,
): ConfirmStep {
  if (o.status !== "pending" || !o.confirm_sent_at) return null;
  const elapsed = nowMs - Date.parse(o.confirm_sent_at);
  if (!Number.isFinite(elapsed)) return null;
  const m = elapsed / MINUTE;
  const callAt = Math.max(s.confirm_call_list_minutes, s.confirm_reminder_2_minutes + 1);
  if (!s.confirm_reminders_enabled) {
    // Without reminders the order still reaches the call list.
    return ["awaiting", "reminded_1", "reminded_2"].includes(o.confirm_state ?? "") && m >= callAt ? "call_list" : null;
  }
  if (o.confirm_state === "awaiting" && m >= s.confirm_reminder_1_minutes) return m >= s.confirm_reminder_2_minutes ? "remind_2" : "remind_1";
  if (o.confirm_state === "reminded_1" && m >= s.confirm_reminder_2_minutes) return "remind_2";
  if (o.confirm_state === "reminded_2" && m >= callAt) return "call_list";
  return null;
}

/**
 * The delivery time the customer is told (Nouakchott = UTC+0). Delivery runs
 * 08:00–22:00: within those hours "within one or two hours"; 22:00–23:59
 * "tomorrow morning"; 00:00–07:59 "this morning". Interior: the parcel reaches
 * the transport station within hours (never "1 to 3 days").
 */
export function deliveryTimeText(nowMs: number, interior: boolean, lang: Lang = "ar"): string {
  const x = t(lang);
  if (interior) return x.interiorDelivery;
  const h = new Date(nowMs).getUTCHours();
  if (h >= 8 && h < 22) return x.deliveryDay;
  return h >= 22 ? x.deliveryLateEvening : x.deliveryNight;
}

export type OrderBrief = {
  id: string;
  status: string;
  quantity: number;
  total_price: number;
  unit_price: number | null;
  currency: string;
  delivery_area: string | null;
  delivery_address?: string | null;
  station_fee: number | null;
  is_interior: boolean | null;
  confirm_state: string | null;
  confirm_sent_at: string | null;
  confirm_reminders: number;
  wa_conversation_id: string | null;
  product_id: string;
  product_name: string;
  deleted: boolean;
  meta_purchase_sent?: boolean;
  upsell_items?: Array<{ name_ar?: string; quantity?: number; unit_price?: number }>;
  /** Short order code shown to the customer, agents and the panel (102); null on older orders. */
  short_code?: string | null;
  conversation: {
    id: string;
    wa_id: string | null;
    wa_user_id: string | null;
    language: string | null;
    opted_out: boolean;
    last_customer_message_at: string | null;
  } | null;
};

/**
 * The order summary sent with the two confirmation buttons, in the chat's
 * language. The customer pays the product price only: delivery is free
 * everywhere and the interior station fee is a cost of ours (never shown here).
 */
export function confirmSummaryText(o: OrderBrief, nowMs: number, reminder: 0 | 1 | 2 = 0, lang: Lang = langOf(o.conversation?.language)): string {
  const x = t(lang);
  const lines: string[] = [];
  if (reminder === 1) lines.push(x.reminder1);
  else if (reminder === 2) lines.push(x.reminder2);
  else lines.push(x.summaryHeading);
  const code = o.short_code ? ` (#${o.short_code})` : "";
  lines.push(`📦 ${o.product_name}${o.quantity > 1 ? ` × ${o.quantity}` : ""}${code}`);
  for (const i of o.upsell_items ?? []) if (i.name_ar) lines.push(`➕ ${i.name_ar}${(i.quantity ?? 1) > 1 ? ` × ${i.quantity}` : ""}`);
  lines.push(`💰 *${fmtAmount(Number(o.total_price))} ${x.currency}*`);
  if (o.delivery_area) lines.push(`📍 ${o.delivery_area}`);
  lines.push(o.is_interior ? `🚚 ${x.interiorDelivery}` : `🚚 ${x.deliveryFree(deliveryTimeText(nowMs, false, lang))}`);
  lines.push("", x.pressConfirm);
  return lines.join("\n");
}

export const CONFIRM_BUTTONS = { ok: TEXTS.ar.buttons.confirm, edit: TEXTS.ar.buttons.edit } as const;
export const SAY_BUTTONS = { yes: TEXTS.ar.buttons.sayYes, question: TEXTS.ar.buttons.sayQuestion } as const;
export const UPSELL_BUTTONS = { yes: TEXTS.ar.buttons.upsellYes, no: TEXTS.ar.buttons.upsellNo } as const;

/** The bot asked «هل نؤكد طلبك؟» at the end of its reply (Arabic or French). */
export function endsWithConfirmQuestion(text: string): boolean {
  const t = text.replace(/[*_~\s]+$/u, "").replace(/[*_~]/g, "");
  return /هل نؤكد طلبك\s*[؟?]$/u.test(t) || /on confirme votre commande\s*\?$/iu.test(t);
}

/**
 * A follow-up text whose order line asks for the district: the line is
 * replaced by "اختر مقاطعتك من القائمة 👇" for the list message. Null when the
 * text has no such line (the follow-up goes as plain text).
 */
export function areaListBody(text: string): string | null {
  const re = /\*?لتأكيد طلبك،?\s*أرسل اسم مقاطعتك\*?/u;
  if (re.test(text)) return text.replace(re, TEXTS.ar.areaListLine);
  const fr = /\*?Pour confirmer,?\s*envoyez votre quartier\*?/iu;
  if (fr.test(text)) return text.replace(fr, TEXTS.fr.areaListLine);
  return null;
}

/** «هل نؤكد طلبك؟ اكتب "نعم"» follow-ups → the question alone (the buttons answer it). */
export function confirmQuestionBody(text: string): string | null {
  if (!/هل نؤكد طلبك|on confirme votre commande/iu.test(text)) return null;
  return text
    .replace(/\n?\s*اكتب\s*["«“]?نعم["»”]?\s*(فقط)?\s*$/u, "")
    .replace(/\n?\s*R[ée]pondez\s*["«“]?oui["»”]?\s*$/iu, "")
    .trim();
}

/** The upsell text without its "type yes" ending (buttons answer it). */
export function upsellButtonsBody(text: string): string {
  return text.replace(/\s*اكتب\s*"نعم"\s*$/u, "").replace(/\s*Répondez\s*"oui"\s*$/u, "").trim();
}

// ------------------------------------------------------------ agents (E/F)

export type CancelReason = "refused" | "price" | "changed_mind" | "unreachable" | "wrong_number" | "other";

export const CANCEL_REASONS: Array<{ code: CancelReason; title: string }> = [
  { code: "refused", title: "رفض الاستلام" },
  { code: "price", title: "السعر" },
  { code: "changed_mind", title: "غيّر رأيه" },
  { code: "unreachable", title: "لا يرد نهائياً" },
  { code: "wrong_number", title: "رقم خاطئ" },
  { code: "other", title: "أخرى" },
];

export type DeliveryState = "offered" | "accepted" | "no_answer" | "postponed" | "delivered" | "cancelled";

/** From which delivery states an agent action may run (anything else: a stale or repeated tap). */
export const AGENT_ALLOWED_FROM: Record<"na" | "pp" | "dl" | "cx", DeliveryState[]> = {
  na: ["accepted", "no_answer", "postponed"],
  pp: ["accepted", "no_answer", "postponed"],
  dl: ["accepted", "no_answer", "postponed"],
  cx: ["accepted", "no_answer", "postponed"],
};

export function agentMayAct(action: keyof typeof AGENT_ALLOWED_FROM, state: string | null | undefined): boolean {
  return !!state && (AGENT_ALLOWED_FROM[action] as string[]).includes(state);
}

/** Agent says he starts / stops work. */
export function agentStartWord(text: string | null | undefined): boolean {
  const n = ` ${normalizeArabic(text)} `;
  return /بدء|ابدا | بدا |start/.test(n);
}
export function agentStopWord(text: string | null | undefined): boolean {
  const n = ` ${normalizeArabic(text)} `;
  return /انهاء|نهايه العمل| stop | fin /.test(n);
}

export type AgentOrder = {
  id: string;
  status: string;
  delivery_state: string | null;
  delivery_agent_id: string | null;
  customer_name: string | null;
  phone: string | null;
  delivery_area: string | null;
  delivery_address: string | null;
  product_name: string;
  quantity: number;
  total_price: number;
  station_fee: number | null;
  is_interior: boolean | null;
  note: string | null;
  call_attempts: number;
  postponed_until: string | null;
  upsell_items?: Array<{ name_ar?: string; quantity?: number }>;
};

/** The offer sent to every available agent: product and destination only, never the customer's number. */
export function offerText(o: Pick<AgentOrder, "product_name" | "quantity" | "delivery_area" | "is_interior">): string {
  return [
    "*طلب جديد للتوصيل* 📦",
    `المنتج: ${o.product_name}${o.quantity > 1 ? ` × ${o.quantity}` : ""}`,
    `الوجهة: ${o.delivery_area ?? "غير محددة"}${o.is_interior ? " (داخل البلاد — تسليم للمحطة)" : ""}`,
  ].join("\n");
}

/** Everything the agent needs once he won the order. */
export function detailsText(o: AgentOrder, heading = "*تفاصيل الطلب* ✅"): string {
  const fee = Number(o.station_fee ?? 0);
  const lines = [
    heading,
    `👤 ${o.customer_name ?? "—"}`,
    `📞 ${o.phone ?? "—"}`,
    `📍 ${o.delivery_area ?? "—"}${o.delivery_address && o.delivery_address !== o.delivery_area ? ` — ${o.delivery_address}` : ""}`,
    `📦 ${o.product_name} × ${o.quantity}`,
  ];
  for (const i of o.upsell_items ?? []) if (i.name_ar) lines.push(`➕ ${i.name_ar} × ${i.quantity ?? 1}`);
  lines.push(`💰 ${fmtAmount(Number(o.total_price))} أوقية`);
  if (o.is_interior) {
    lines.push("🚉 داخل البلاد: سلّمه لمحطة النقل. الزبون يدفع مباشرة للمحفظة، لا تستلم المبلغ.");
    if (fee > 0) lines.push(`🧾 رسوم المحطة ${fmtAmount(fee)} أوقية علينا (تُحسب مع تكلفة التوصيل)، لا يدفعها الزبون.`);
  }
  if (o.note?.trim()) lines.push(`📝 ${o.note.trim()}`);
  return lines.join("\n");
}

export const STATUS_ROWS = [
  { action: "na" as const, title: "لم يرد" },
  { action: "pp" as const, title: "مؤجل" },
  { action: "dl" as const, title: "تم التسليم" },
  { action: "cx" as const, title: "ملغي" },
];

/** WhatsApp limits: reply buttons ≤ 3, title ≤ 20; list rows ≤ 10, row title ≤ 24. */
export const LIMITS = { buttons: 3, buttonTitle: 20, rows: 10, rowTitle: 24, body: 1024 } as const;

export function fitsButtons(titles: string[]): boolean {
  return titles.length >= 1 && titles.length <= LIMITS.buttons && titles.every((t) => Array.from(t).length <= LIMITS.buttonTitle);
}
export function fitsRows(titles: string[]): boolean {
  return titles.length >= 1 && titles.length <= LIMITS.rows && titles.every((t) => Array.from(t).length <= LIMITS.rowTitle);
}
