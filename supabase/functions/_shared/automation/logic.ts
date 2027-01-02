/**
 * Automation track 1 — pure logic (no I/O): button payloads, the bot's
 * negotiation rule, the agent's amount and date parsing, interior detection,
 * confirmation reminders, message texts. Runtime-neutral (Deno + Node tests).
 */
import { langOf, t, TEXTS, type Lang } from "./texts.ts";
import { linesLabel, linesOf, linesText, type OrderLine, type UpsellItemLike } from "./lines.ts";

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
  /** Section 5 (103): the customer may cancel by WhatsApp (two buttons). */
  customer_cancel_enabled: boolean;
  /** Section 12 (106): the product's usage video before the order summary, and on request. */
  usage_video_enabled: boolean;
  /** Section 6.4 (103): an agent holding this many open orders gets no new offer (null = no limit). */
  max_open_orders_per_agent: number | null;
  /** 108: an agent pressing «بدء العمل» is offered every confirmed order nobody holds (default on). */
  auto_reoffer_on_available: boolean;
  /** Rule sentences replaced while a switch is on: { customer_cancel: [{find, replace}], … } (103). */
  switch_rule_patches: Record<string, Array<{ find: string; replace: string }>>;
  daily_report_enabled: boolean;
  daily_report_hour: number;
  owner_report_phone: string | null;
  last_report_on: string | null;
  /** 118: the invoice (PDF) and the feedback message after «تم التسليم». */
  invoice_feedback_enabled: boolean;
  /** 118: zeinz_order_invoice per language, e.g. { ar: "APPROVED", fr: "PENDING" }, and when it was last read. */
  invoice_template_status: Record<string, string>;
  invoice_template_checked_at: string | null;
  /** 153b: zeinz_postponed_reminder per language and when it was last read (the postponed orders' one reminder). */
  postpone_template_status: Record<string, string>;
  postpone_template_checked_at: string | null;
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
  customer_cancel_enabled: false,
  usage_video_enabled: false,
  max_open_orders_per_agent: null,
  auto_reoffer_on_available: false,
  switch_rule_patches: {},
  daily_report_enabled: false,
  daily_report_hour: 22,
  owner_report_phone: null,
  last_report_on: null,
  invoice_feedback_enabled: false,
  invoice_template_status: {},
  invoice_template_checked_at: null,
  postpone_template_status: {},
  postpone_template_checked_at: null,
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
    customer_cancel_enabled: bool("customer_cancel_enabled", false),
    usage_video_enabled: bool("usage_video_enabled", false),
    // 128: missing or empty = no limit; a number is an optional limit.
    max_open_orders_per_agent:
      r.max_open_orders_per_agent === null || r.max_open_orders_per_agent === undefined || String(r.max_open_orders_per_agent).trim() === "" || !Number.isFinite(Number(r.max_open_orders_per_agent))
        ? null
        : Number(r.max_open_orders_per_agent),
    auto_reoffer_on_available: bool("auto_reoffer_on_available", true),
    switch_rule_patches: readPatchMap(r.switch_rule_patches),
    daily_report_enabled: bool("daily_report_enabled", false),
    daily_report_hour: num("daily_report_hour", 22),
    owner_report_phone: str("owner_report_phone"),
    last_report_on: str("last_report_on"),
    invoice_feedback_enabled: bool("invoice_feedback_enabled", false),
    invoice_template_status:
      r.invoice_template_status && typeof r.invoice_template_status === "object" && !Array.isArray(r.invoice_template_status)
        ? (r.invoice_template_status as Record<string, string>)
        : {},
    invoice_template_checked_at: str("invoice_template_checked_at"),
    postpone_template_status:
      r.postpone_template_status && typeof r.postpone_template_status === "object" && !Array.isArray(r.postpone_template_status)
        ? (r.postpone_template_status as Record<string, string>)
        : {},
    postpone_template_checked_at: str("postpone_template_checked_at"),
    whitelist_mode: bool("whitelist_mode", true),
    whitelist_numbers: Array.isArray(r.whitelist_numbers) ? (r.whitelist_numbers as unknown[]).filter((x): x is string => typeof x === "string") : [],
  };
}

function isPatch(x: unknown): x is { find: string; replace: string } {
  return !!x && typeof x === "object" && typeof (x as { find?: unknown }).find === "string" && typeof (x as { replace?: unknown }).replace === "string";
}

function readPatchMap(raw: unknown): Record<string, Array<{ find: string; replace: string }>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, Array<{ find: string; replace: string }>> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (Array.isArray(v)) out[k] = v.filter(isPatch);
  return out;
}

/** The rule replacements of the switches that are on, keyed by the switch column (103: customer_cancel_enabled; later usage_video_enabled). Negotiation keeps its own (patchRules). */
export function switchRulePatches(s: AutomationSettings): Array<{ find: string; replace: string }> {
  const out: Array<{ find: string; replace: string }> = [];
  const flags = s as unknown as Record<string, unknown>;
  for (const [k, list] of Object.entries(s.switch_rule_patches)) if (flags[k] === true) out.push(...list);
  return out;
}

/** Applies the replacements to the rule texts (exact sentences; a rule edited by hand is left as it is). */
export function applyRulePatches<R extends { content: string }>(rules: R[], patches: Array<{ find: string; replace: string }>): R[] {
  if (!patches.length) return rules;
  return rules.map((r) => {
    let content = r.content;
    for (const p of patches) if (p.find) content = content.split(p.find).join(p.replace);
    return content === r.content ? r : { ...r, content };
  });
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

export type AgentAction = "acc" | "rej" | "na" | "pp" | "dl" | "cx" | "amt_ok" | "amt_diff" | "status" | "no" | "inp";

export type Payload =
  | { kind: "confirm"; orderId: string; choice: "ok" | "edit" }
  | { kind: "upsell"; eventId: string; accept: boolean }
  | { kind: "say"; what: "yes" | "question" }
  | { kind: "area"; index: number }
  | { kind: "area_out" }
  /** 150: «داخل نواكشوط» under «Nouakchott or the interior?» (a far location): the bot runs on it. */
  | { kind: "loc_nkc" }
  | { kind: "agent_on" }
  | { kind: "agent_off" }
  | { kind: "agent"; orderId: string; action: AgentAction }
  | { kind: "agent_postpone"; orderId: string; option: number | "other" }
  | { kind: "agent_date"; orderId: string; at: number }
  | { kind: "agent_amount"; orderId: string; amount: number }
  /** 116: the treasury account the customer's money went to; «المزيد» pages of the list. */
  | { kind: "agent_pay"; orderId: string; accountId: string }
  | { kind: "agent_pay_page"; orderId: string; page: number }
  /** 119: interior order left at the station — the account the wallet payment reached; «المزيد» pages. «لم يدفع بعد» is action "inp". */
  | { kind: "agent_ipay"; orderId: string; accountId: string }
  | { kind: "agent_ipay_page"; orderId: string; page: number }
  | { kind: "agent_cancel"; orderId: string; reason: CancelReason }
  /** «طلباتي»: the agent's open orders (also «ليس هذا الطلب»). 128: page (0-based) of «المزيد…»; none = the first. */
  | { kind: "agent_mine"; page?: number }
  /** 118: «راضٍ عن الخدمة» / «عندي مشكلة» under the invoice. */
  | { kind: "feedback"; orderId: string; satisfied: boolean }
  /** The customer answers «هل تريد إلغاء طلبك؟» (section 5). */
  | { kind: "cancel"; orderId: string; confirm: boolean }
  /** 141: «اطلب الآن» (yes) / «لست مهتمًا» (no) under a promo campaign template; the id is the campaign recipient. */
  | { kind: "promo"; recipientId: string; answer: "yes" | "no" | "video" }
  /** 149: the reason picked in «ما السبب؟» after «لست مهتمًا» (the stop row is STOP_PROMO_PAYLOAD). */
  | { kind: "promo_reason"; recipientId: string; reason: PromoDeclineReason }
  /** 153b: the one reminder of a postponed order: «اليوم» / «غدًا» / «لاحقًا»; the id is the postponement. */
  | { kind: "postpone"; postponementId: string; choice: "today" | "tomorrow" | "later" }
  /** 153b: the day picked after «لاحقًا» (1, 2, 3, 7 days; 0 = «لا أعرف بعد»). */
  | { kind: "postpone_day"; postponementId: string; days: number }
  /** 160: the row picked in the «تعديل الطلب» list (the order keeps its status). */
  | { kind: "edit_field"; orderId: string; field: EditField };

/** 160: what the customer wants to change after «تعديل الطلب». */
export type EditField = "place" | "quantity" | "time" | "price" | "mistake";
const EDIT_FIELDS: EditField[] = ["place", "quantity", "time", "price", "mistake"];

/** 149: the reasons of «لست مهتمًا» that get their own payload. */
export type PromoDeclineReason = "price" | "later" | "question";
const PROMO_REASON_CODES: Record<PromoDeclineReason, string> = { price: "p", later: "l", question: "q" };

/** 141: payload of the stop-promotions buttons (templates and «إيقاف كل العروض»); wa_ingest_message sets marketing_opt_out on it. */
export const STOP_PROMO_PAYLOAD = "ZEINZ_STOP_PROMO";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_ACTIONS: AgentAction[] = ["acc", "rej", "na", "pp", "dl", "cx", "amt_ok", "amt_diff", "status", "no", "inp"];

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
    case "loc_nkc":
      return "za:loc:nkc";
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
    case "agent_pay":
      return `za:ag:${p.orderId}:pay:${p.accountId}`;
    case "agent_pay_page":
      return `za:ag:${p.orderId}:payp:${p.page}`;
    case "agent_ipay":
      return `za:ag:${p.orderId}:ipay:${p.accountId}`;
    case "agent_ipay_page":
      return `za:ag:${p.orderId}:ipayp:${p.page}`;
    case "agent_cancel":
      return `za:ag:${p.orderId}:cxr:${p.reason}`;
    case "agent_mine":
      return p.page === undefined ? "za:ag:mine" : `za:ag:mine:${p.page}`;
    case "feedback":
      return `za:fb:${p.orderId}:${p.satisfied ? "ok" : "problem"}`;
    case "cancel":
      return `za:cx:${p.orderId}:${p.confirm ? "yes" : "no"}`;
    case "promo":
      return `za:promo:${p.recipientId}:${p.answer}`;
    case "promo_reason":
      return `za:pr:${p.recipientId}:${PROMO_REASON_CODES[p.reason]}`;
    case "postpone":
      return `za:pp:${p.postponementId}:${p.choice === "today" ? "t" : p.choice === "tomorrow" ? "m" : "l"}`;
    case "postpone_day":
      return `za:ppd:${p.postponementId}:${p.days}`;
    case "edit_field":
      return `za:ed:${p.orderId}:${p.field}`;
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
  if (kind === "loc" && parts.length === 3 && a === "nkc") return { kind: "loc_nkc" };
  if (kind === "fb" && UUID.test(a ?? "") && (b === "ok" || b === "problem") && parts.length === 4) return { kind: "feedback", orderId: a, satisfied: b === "ok" };
  if (kind === "cx" && UUID.test(a ?? "") && (b === "yes" || b === "no") && parts.length === 4) return { kind: "cancel", orderId: a, confirm: b === "yes" };
  if (kind === "promo" && UUID.test(a ?? "") && (b === "yes" || b === "no" || b === "video") && parts.length === 4) return { kind: "promo", recipientId: a, answer: b };
  if (kind === "pp" && UUID.test(a ?? "") && parts.length === 4 && (b === "t" || b === "m" || b === "l")) {
    return { kind: "postpone", postponementId: a, choice: b === "t" ? "today" : b === "m" ? "tomorrow" : "later" };
  }
  if (kind === "ppd" && UUID.test(a ?? "") && parts.length === 4 && ["0", "1", "2", "3", "7"].includes(b ?? "")) {
    return { kind: "postpone_day", postponementId: a, days: Number(b) };
  }
  if (kind === "ed" && UUID.test(a ?? "") && parts.length === 4 && (EDIT_FIELDS as string[]).includes(b ?? "")) {
    return { kind: "edit_field", orderId: a, field: b as EditField };
  }
  if (kind === "pr" && UUID.test(a ?? "") && parts.length === 4) {
    const reason = (Object.keys(PROMO_REASON_CODES) as PromoDeclineReason[]).find((r) => PROMO_REASON_CODES[r] === b);
    if (reason) return { kind: "promo_reason", recipientId: a, reason };
  }
  if (kind === "ag") {
    if (parts.length === 3 && a === "mine") return { kind: "agent_mine" };
    if (parts.length === 4 && a === "mine" && /^[0-9]{1,3}$/.test(b ?? "")) return { kind: "agent_mine", page: Number(b) };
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
    if (parts.length === 5 && b === "pay" && UUID.test(c ?? "")) return { kind: "agent_pay", orderId: a, accountId: c };
    if (parts.length === 5 && b === "payp" && /^[0-9]{1,2}$/.test(c ?? "")) return { kind: "agent_pay_page", orderId: a, page: Number(c) };
    if (parts.length === 5 && b === "ipay" && UUID.test(c ?? "")) return { kind: "agent_ipay", orderId: a, accountId: c };
    if (parts.length === 5 && b === "ipayp" && /^[0-9]{1,2}$/.test(c ?? "")) return { kind: "agent_ipay_page", orderId: a, page: Number(c) };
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
  // 141: the stop-promotions tap gets a short confirmation, never a bot run.
  if (raw === STOP_PROMO_PAYLOAD) return "button";
  const p = parsePayload(raw);
  if (!p) return null;
  if (p.kind === "say" || p.kind === "area" || p.kind === "loc_nkc") return "bot";
  if (p.kind === "confirm" || p.kind === "upsell" || p.kind === "area_out" || p.kind === "cancel" || p.kind === "feedback" || p.kind === "promo" || p.kind === "promo_reason" || p.kind === "postpone" || p.kind === "postpone_day" || p.kind === "edit_field") return "button";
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

// ------------------------------------------------------------ 160: typed «yes»

const CONFIRM_WORDS = ["نعم", "ايه", "ايوه", "اكد", "اكدلي", "اكدو", "اكده", "تمام", "موافق", "ok", "okay", "oui", "confirmer", "confirme", "confirm", "accord"];
/** Words that may sit next to the «yes» without changing it. */
const CONFIRM_FILLER = ["d", "الطلب", "طلبي", "الطلبيه", "اخي", "شكرا", "من", "فضلك", "لو", "سمحت", "merci", "la", "ma", "commande", "svp", "s", "il", "vous", "plait", "و", "يا", "اخ"];
/** Any of these makes it not a plain «yes» (a negation, a delay, a doubt). */
const CONFIRM_STOP = ["لا", "ما", "مش", "ليس", "لست", "ماني", "non", "pas", "no", "not", "بعدين", "لاحقا", "غدا", "باكر", "demain", "plus", "tard", "لكن", "بس", "mais", "كم", "متى", "وين", "اين", "هل", "combien", "quand", "où", "ou"];

function closeTo(word: string, target: string): boolean {
  if (word === target) return true;
  if (target.length < 4 || Math.abs(word.length - target.length) > 1) return false;
  // One letter missing, added or changed (a typo), never for short words.
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < word.length && j < target.length) {
    if (word[i] === target[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (word.length > target.length) i += 1;
    else if (word.length < target.length) j += 1;
    else {
      i += 1;
      j += 1;
    }
  }
  return edits + (word.length - i) + (target.length - j) <= 1;
}

/**
 * 160: «نعم / ايه / أكد / تمام / موافق / ok / oui / confirmer» (and near typos)
 * typed as the answer to our summary: "yes" (confirm like the button),
 * "maybe" (a confirm word with a question, an objection, a negation or a
 * delay: answer, then ask «هل نؤكد طلبك؟»), or null.
 */
export function typedConfirm(raw: string | null | undefined): "yes" | "maybe" | null {
  const text = (raw ?? "").trim();
  if (!text || text.length > 80) return null;
  const words = normalizeArabic(toLatinDigits(text)).replace(/['’]/g, " ").split(" ").filter(Boolean);
  if (!words.length || words.length > 8) return null;
  const isConfirm = (w: string) => CONFIRM_WORDS.some((c) => closeTo(w, c));
  if (!words.some(isConfirm)) return null;
  const question = /[?؟]/.test(text);
  const stop = words.some((w) => CONFIRM_STOP.includes(w));
  const other = words.some((w) => !isConfirm(w) && !CONFIRM_FILLER.includes(w) && !/^\p{N}+$/u.test(w));
  return question || stop || other ? "maybe" : "yes";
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
  "الترارزة": ["روصو", "بوتلميت", "كرمسين", "المذرذرة", "واد الناقة", "اركيز", "تكند", "تيكان", "Rosso", "Boutilimit"],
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

/** Where the customer is, for the negotiation (section 3 of the brief, 2026-12-03). */
export type NegotiationPlace = { kind: "nouakchott"; district: string } | { kind: "interior"; wilaya: string | null } | null;

/** Extra spellings of the Nouakchott districts (Hassaniya, French, short forms). */
const DISTRICT_ALIASES: Array<[string, string]> = [
  ["تفرغ زينه", "تفرغ زينة"], ["تفرغ", "تفرغ زينة"], ["tevragh zeina", "تفرغ زينة"], ["tevragh", "تفرغ زينة"],
  ["لكصر", "لكصر"], ["الكصر", "لكصر"], ["ksar", "لكصر"],
  ["السبخه", "السبخة"], ["سبخه", "السبخة"], ["sebkha", "السبخة"],
  ["الميناء", "الميناء"], ["ميناء", "الميناء"], ["el mina", "الميناء"], ["mina", "الميناء"],
  ["عرفات", "عرفات"], ["arafat", "عرفات"],
  ["دار النعيم", "دار النعيم"], ["dar naim", "دار النعيم"],
  ["توجنين", "توجنين"], ["toujounine", "توجنين"],
  ["الرياض", "الرياض"], ["riyad", "الرياض"], ["riadh", "الرياض"],
  ["تيارت", "تيارت"], ["teyarett", "تيارت"], ["teyaret", "تيارت"],
];

// ------------------------------------------------------ place names, ar ⇄ fr

/** The interior wilayas in French (keys = INTERIOR_FALLBACK). */
const WILAYA_FR: Record<string, string> = {
  "آدرار": "Adrar",
  "لعصابة": "Assaba",
  "لبراكنة": "Brakna",
  "داخلت نواذيبو": "Dakhlet Nouadhibou",
  "كوركول": "Gorgol",
  "كيدي ماغا": "Guidimakha",
  "الحوض الشرقي": "Hodh Ech Chargui",
  "الحوض الغربي": "Hodh El Gharbi",
  "إينشيري": "Inchiri",
  "تكانت": "Tagant",
  "تيرس زمور": "Tiris Zemmour",
  "الترارزة": "Trarza",
  "نواكشوط": "Nouakchott",
};

/** Interior towns (moughataas) in French (Arabic spellings of INTERIOR_FALLBACK). */
const TOWN_FR: Record<string, string> = {
  "أطار": "Atar", "أوجفت": "Aoujeft", "شنقيط": "Chinguetti", "وادان": "Ouadane",
  "كيفة": "Kiffa", "باركيول": "Barkéol", "بومديد": "Boumdeid", "كرو": "Guérou", "كنكوصة": "Kankossa",
  "ألاك": "Aleg", "بابابي": "Bababé", "بوكي": "Boghé", "امبان": "M'Bagne", "مقطع لحجار": "Magta-Lahjar",
  "نواذيبو": "Nouadhibou", "الشامي": "Chami",
  "كيهيدي": "Kaédi", "لكصيبة": "Lexeiba", "امبود": "M'Bout", "مقامة": "Maghama", "مونكل": "Monguel",
  "سيلبابي": "Sélibaby", "غابو": "Ghabou", "ولد ينجه": "Ould Yengé", "ونبو": "Wompou",
  "النعمة": "Néma", "عدل بكرو": "Adel Bagrou", "أمرج": "Amourj", "باسكنو": "Bassikounou", "جكني": "Djiguenni",
  "انبيكت لحواش": "Nbeiket Lahwach", "ولاتة": "Oualata", "تمبدغة": "Timbédra",
  "العيون": "Aïoun", "كوبني": "Kobenni", "تامشكط": "Tamchekett", "الطينطان": "Tintane", "الطويل": "Touil",
  "أكجوجت": "Akjoujt", "بنشاب": "Bennichab",
  "تجكجة": "Tidjikja", "المجرية": "Moudjeria", "تيشيت": "Tichit",
  "ازويرات": "Zouérate", "أفديرك": "F'Dérik", "بير أم اكرين": "Bir Moghrein",
  "روصو": "Rosso", "بوتلميت": "Boutilimit", "كرمسين": "Keur Macène", "المذرذرة": "Méderdra",
  "واد الناقة": "Ouad Naga", "اركيز": "R'Kiz", "تكند": "Tiguent", "تيكان": "Tékane",
};

/**
 * Transport companies in French when the row has no name_fr (table
 * transport_companies). The owner can set the official name in name_fr.
 */
export const TRANSPORT_FR: Record<string, string> = {
  "الأمانة للنقل": "Amana Transport",
  "التيسير للنقل": "Taysir Transport",
  "ساليمة فوياج": "Salima Voyages",
  "سونف": "SONEF",
  "STM": "STM",
  "طيبة للنقل": "Taiba Transport",
  "الفلاح للنقل": "El Fellah Transport",
  "قرطبة للنقل": "Cordoue Transport",
  "الهجرة للنقل": "El Hijra Transport",
  "بريمير كلاس": "Premier Class",
  "المسافر للنقل": "El Moussafir Transport",
  "السلامة للنقل": "Es Salama Transport",
  "الموريتانية للنقل": "Mauritanienne Transport",
  "28 نوفمبر": "28 Novembre",
};

/** Every known place / company: normalized Arabic or French spelling → [ar, fr]. */
const PLACE_PAIRS: Map<string, [string, string]> = (() => {
  const map = new Map<string, [string, string]>();
  const add = (ar: string, fr: string, extra: string[] = []) => {
    for (const n of [ar, fr, ...extra]) {
      const k = normalizeArabic(n);
      if (k && !map.has(k)) map.set(k, [ar, fr]);
    }
  };
  TEXTS.ar.districts.forEach((ar, i) => add(ar, TEXTS.fr.districts[i]));
  for (const [alias, ar] of DISTRICT_ALIASES) {
    const i = TEXTS.ar.districts.indexOf(ar);
    if (i >= 0) add(ar, TEXTS.fr.districts[i], [alias]);
  }
  // Hassaniya / short spellings: «اترارزة», «ترارزة», «العصابة», «البراكنة», «نواذيبو».
  const article = (w: string) =>
    w.startsWith("ال") ? [w.slice(2), `ا${w.slice(2)}`] : w.startsWith("ل") ? [`ا${w}`, `ال${w.slice(1)}`] : [];
  for (const [ar, fr] of Object.entries(WILAYA_FR)) add(ar, fr, ar === "داخلت نواذيبو" ? [] : article(ar));
  for (const [ar, fr] of Object.entries(TOWN_FR)) add(ar, fr);
  for (const [ar, fr] of Object.entries(TRANSPORT_FR)) add(ar, fr);
  // Latin spellings already on the interior list (Kaedi, Nema, Zouerat…).
  for (const towns of Object.values(INTERIOR_FALLBACK)) {
    for (const t of towns) if (/^[a-z]/i.test(t)) {
      const hit = map.get(normalizeArabic(t)) ?? [...map.values()].find(([, fr]) => normalizeArabic(fr.normalize("NFD").replace(/\p{M}/gu, "")) === normalizeArabic(t));
      if (hit) add(hit[0], hit[1], [t]);
    }
  }
  return map;
})();

/** A known place / company name in the given language, else the name unchanged. */
export function placeNameFor(name: string | null | undefined, lang: Lang): string {
  const raw = (name ?? "").trim();
  const hit = PLACE_PAIRS.get(normalizeArabic(raw));
  return hit ? hit[lang === "fr" ? 1 : 0] : raw;
}

/**
 * An area text with its known place names in the given language: each part
 * («تفرغ زينة - قرب المسجد», «الترارزة - روصو»…) is translated when it is, or
 * starts with, a known name; the rest stays as the customer wrote it.
 */
export function localizeArea(text: string | null | undefined, lang: Lang): string {
  const s = (text ?? "").trim();
  if (!s) return s;
  return s
    .split(/(\s*[-–،,|/]\s*)/)
    .map((part) => {
      if (/^\s*[-–،,|/]\s*$/.test(part) || !part.trim()) return part;
      const whole = PLACE_PAIRS.get(normalizeArabic(part));
      if (whole) return whole[lang === "fr" ? 1 : 0];
      // A known name followed by more words: the longest known prefix.
      const words = part.trim().split(/\s+/);
      for (let n = Math.min(words.length - 1, 4); n >= 1; n--) {
        const hit = PLACE_PAIRS.get(normalizeArabic(words.slice(0, n).join(" ")));
        if (hit) return [hit[lang === "fr" ? 1 : 0], ...words.slice(n)].join(" ");
      }
      return part;
    })
    .join("");
}

/**
 * The customer's place from what they said: a Nouakchott district (or
 * «نواكشوط»), an interior wilaya / town (or «الداخل»), else null (unknown:
 * the bot asks).
 */
export function negotiationPlace(area: string | null | undefined, places: InteriorPlaces = interiorPlaces([])): NegotiationPlace {
  const a = ` ${normalizeArabic(area)} `;
  if (!a.trim()) return null;
  let district: string | null = null;
  let len = 0;
  for (const [alias, name] of DISTRICT_ALIASES) {
    const k = normalizeArabic(alias);
    if (k && a.includes(` ${k} `) && k.length > len) {
      district = name;
      len = k.length;
    }
  }
  if (district) return { kind: "nouakchott", district };
  if (a.includes(` ${normalizeArabic("نواكشوط")} `) || a.includes(" nouakchott ") || a.includes(" انواكشوط ")) return { kind: "nouakchott", district: "نواكشوط" };
  const wilaya = interiorWilaya(area, places);
  if (wilaya) return { kind: "interior", wilaya };
  if (/ (ال)?داخل |interieur|intérieur/.test(a)) return { kind: "interior", wilaya: null };
  return null;
}

export type NegotiationInput = {
  /** Catalog price (per unit). */
  price: number;
  /** products.bot_last_price; null = no negotiation for this product. */
  lastPrice: number | null;
  /** Where the customer is (null = unknown). */
  place: NegotiationPlace;
  /** The customer's offer for one unit; null = an objection without a number. */
  offered: number | null;
  /** The discount this chat already got (agreed price), or null. One discount per chat. */
  agreedPrice: number | null;
};

export type NegotiationDecision =
  | { action: "no_negotiation"; price: number }
  | { action: "ask_location" }
  | { action: "interior_no_discount"; price: number }
  | { action: "give_discount_with_reason"; price: number; district: string }
  | { action: "accept_offer_with_reason"; price: number; district: string }
  | { action: "already_discounted"; price: number };

/**
 * The owner's rule (brief 2026-12-03, section 3). Never a sudden discount,
 * never below bot_last_price, never more than one discount per chat:
 *   no last price / offer ≥ catalog price → the catalog price, no discount
 *   interior                              → no discount (delivery is free, we pay the station)
 *   a discount already given              → «هذا آخر سعر» at that price
 *   place unknown                         → ask «نواكشوط أم الداخل؟»
 *   Nouakchott, offer ≥ last              → the customer's number, with the reason
 *   Nouakchott, otherwise                 → the last price, with the reason
 */
export function negotiate(i: NegotiationInput): NegotiationDecision {
  const price = i.price;
  const last = i.lastPrice;
  if (last === null || !(last > 0) || last >= price) return { action: "no_negotiation", price };
  if (i.offered !== null && Number.isFinite(i.offered) && i.offered >= price) return { action: "no_negotiation", price };
  // Brief 2026-12-04 §3: never a lower price before the customer's area is known.
  if (!i.place) return { action: "ask_location" };
  if (i.place.kind === "interior") return { action: "interior_no_discount", price };
  // Nouakchott: exactly the station fee off (NOUAKCHOTT_DISCOUNT = 100), never more, once per chat.
  const discounted = Math.max(last, price - NOUAKCHOTT_DISCOUNT);
  if (i.agreedPrice !== null && i.agreedPrice >= last) return { action: "already_discounted", price: Math.max(i.agreedPrice, discounted) };
  return { action: "give_discount_with_reason", price: discounted, district: i.place.district };
}

/** The Nouakchott discount: the transport station fee we do not pay for a Nouakchott order. */
export const NOUAKCHOTT_DISCOUNT = 100;

// ------------------------------------------------------ confirmation (A)

export type ConfirmStep = "remind_1" | "remind_2" | "call_list" | null;

/** What to do now with an order waiting for the customer's confirmation tap. */
/**
 * 160: a summary sent at night (22:00–07:59 Nouakchott = UTC) keeps its first
 * reminder after 5 minutes; the last reminder waits for 08:30 and the call
 * list for 09:30 (never at night). Null for a summary sent in the day.
 */
export function nightMorningAt(sentMs: number): number | null {
  const d = new Date(sentMs);
  const h = d.getUTCHours();
  if (h >= 8 && h < 22) return null;
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + (h >= 22 ? 1 : 0), 8, 30);
  return day;
}

export function planConfirm(
  o: { status: string; confirm_state: string | null; confirm_sent_at: string | null },
  s: Pick<AutomationSettings, "confirm_reminders_enabled" | "confirm_reminder_1_minutes" | "confirm_reminder_2_minutes" | "confirm_call_list_minutes">,
  nowMs: number,
): ConfirmStep {
  if (o.status !== "pending" || !o.confirm_sent_at) return null;
  const sent = Date.parse(o.confirm_sent_at);
  const elapsed = nowMs - sent;
  if (!Number.isFinite(elapsed)) return null;
  const m = elapsed / MINUTE;
  const morning = nightMorningAt(sent);
  // In minutes after the summary: the second reminder and the call list.
  const r2 = morning === null ? s.confirm_reminder_2_minutes : Math.max(s.confirm_reminder_1_minutes + 1, (morning - sent) / MINUTE);
  const callAt = morning === null ? Math.max(s.confirm_call_list_minutes, s.confirm_reminder_2_minutes + 1) : r2 + 60;
  if (!s.confirm_reminders_enabled) {
    // Without reminders the order still reaches the call list.
    return ["awaiting", "reminded_1", "reminded_2"].includes(o.confirm_state ?? "") && m >= callAt ? "call_list" : null;
  }
  if (o.confirm_state === "awaiting" && m >= s.confirm_reminder_1_minutes) return m >= r2 ? "remind_2" : "remind_1";
  if (o.confirm_state === "reminded_1" && m >= r2) return "remind_2";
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
  upsell_items?: Array<{ product_id?: string | null; name_ar?: string; quantity?: number; unit_price?: number }>;
  /** 140: every line of the order (public.order_lines), main first. */
  items?: OrderLine[] | null;
  /** Short order code shown to the customer, agents and the panel (102); null on older orders. */
  short_code?: string | null;
  /** 110: the product name for French chats (rule «ملاحظات بيع المنتجات» line «الاسم بالفرنسية:», else products.name_fr). */
  product_name_fr?: string | null;
  /** Interior orders: parsed from «الولاية - المقاطعة - شركة النقل: X» by trg_orders_parse_interior. */
  delivery_wilaya?: string | null;
  delivery_moughataa?: string | null;
  transport_company?: string | null;
  /** 150: the customer's WhatsApp location (or Google Maps link). */
  location_lat?: number | null;
  location_lng?: number | null;
  location_name?: string | null;
  location_url?: string | null;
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
export function confirmSummaryText(
  o: OrderBrief,
  nowMs: number,
  reminder: 0 | 1 | 2 = 0,
  lang: Lang = langOf(o.conversation?.language),
  opts: { update?: boolean; buttons?: boolean } = {},
): string {
  const x = t(lang);
  // 150: an order from the customer's location: the location summary (Brahim's wording).
  if (o.location_url?.trim() && !isInteriorOrder(o)) return locationSummaryText(o, reminder, lang, opts);
  const lines: string[] = [];
  if (opts.update) lines.push(x.summaryUpdated);
  else if (reminder === 1) lines.push(x.reminder1);
  else if (reminder === 2) lines.push(x.reminder2);
  else lines.push(x.summaryHeading);
  const code = o.short_code ? ` (#${o.short_code})` : "";
  const items = orderLinesOf(o);
  if (items.length > 1) {
    // 140: every product with its quantity and price, then the total.
    const rows = linesText(items, lang, { prices: true, alwaysQuantity: true });
    rows[0] += code;
    lines.push(...rows);
  } else {
    lines.push(`📦 ${productNameFor(o, lang)}${o.quantity > 1 ? ` × ${o.quantity}` : ""}${code}`);
  }
  lines.push(`💰 *${fmtAmount(Number(o.total_price))} ${x.currency}*`);
  if (isInteriorOrder(o)) {
    lines.push(...interiorLines(o, lang));
    lines.push(`🚚 ${x.interiorDelivery}`, "", `⚠️ ${x.interiorNotice}`);
  } else {
    if (o.delivery_area) lines.push(`📍 ${localizeArea(o.delivery_area, lang)}`);
    lines.push(`🚚 ${x.deliveryFree(deliveryTimeText(nowMs, false, lang))}`);
  }
  // A confirmed order's update has no buttons: it stays confirmed.
  lines.push("", opts.buttons === false ? x.updateConfirmed : x.pressConfirm);
  return lines.join("\n");
}

/**
 * 150: the summary of an order whose location the customer sent:
 *   ملخص طلبك 🧾 / المنتج / الكمية / السعر الإجمالي / التوصيل: مجاني /
 *   📍 موقع التوصيل: نواكشوط {name} / {link} / هل تؤكد الطلب؟
 * (French in a French chat). A reminder or an update keeps its first line; a
 * confirmed order's update ends with «still confirmed» (no buttons).
 */
export function locationSummaryText(
  o: OrderBrief,
  reminder: 0 | 1 | 2 = 0,
  lang: Lang = langOf(o.conversation?.language),
  opts: { update?: boolean; buttons?: boolean } = {},
): string {
  const x = t(lang);
  const items = orderLinesOf(o);
  const product = items.length > 1
    ? items.map((i) => `${lang === "fr" && i.name_fr?.trim() ? i.name_fr.trim() : (i.name_ar ?? "")}${i.quantity > 1 ? ` × ${i.quantity}` : ""}`).join(lang === "fr" ? ", " : "، ")
    : productNameFor(o, lang);
  const quantity = items.length > 1 ? piecesOfLines(items) : o.quantity;
  const lines: string[] = [];
  if (opts.update) lines.push(x.locSummaryUpdated);
  else if (reminder === 1) lines.push(x.reminder1);
  else if (reminder === 2) lines.push(x.reminder2);
  if (!opts.update) lines.push(x.locSummaryHeading);
  lines.push(
    `${x.locProduct}: ${product}`,
    `${x.locQuantity}: ${quantity}`,
    `${x.locTotal}: ${fmtAmount(Number(o.total_price))} ${x.currency}`,
    `${x.locDelivery}: ${x.locFree}`,
    `📍 ${x.locPlace}: ${x.locCity}${o.location_name?.trim() ? ` ${o.location_name.trim()}` : ""}`,
    (o.location_url ?? "").trim(),
    "",
    opts.buttons === false ? x.updateConfirmed : x.locConfirmQuestion,
  );
  return lines.join("\n");
}

function piecesOfLines(items: OrderLine[]): number {
  return items.reduce((n, i) => n + (Number(i.quantity) || 1), 0);
}

type LinedOrder = {
  product_id?: string | null;
  product_name: string;
  product_name_fr?: string | null;
  quantity?: number | null;
  unit_price?: number | null;
  total_price?: number | null;
  upsell_items?: UpsellItemLike[] | null;
  items?: OrderLine[] | null;
};

/** 140: the lines of an order brief (the database's `items`, else rebuilt from the old fields). */
export function orderLinesOf(o: LinedOrder): OrderLine[] {
  return linesOf({ ...o, quantity: Number(o.quantity ?? 1) || 1, product_name_fr: o.product_name_fr ?? null });
}

/** "المنتج" for a one-product order (as before), "المنتج +2" for an order of three products. */
export function productLabel(o: LinedOrder, lang: Lang = "ar"): string {
  const items = orderLinesOf(o);
  return items.length > 1 ? linesLabel(items, lang) : lang === "ar" ? o.product_name : productNameFor(o, lang);
}

/**
 * Agents (Arabic): one line per product with its quantity (and price) for an
 * order of several products; nothing for a one-product order (its text stays as before).
 */
export function agentLinesBlock(o: LinedOrder, prices = true): string[] {
  const items = orderLinesOf(o);
  return items.length > 1 ? linesText(items, "ar", { prices, alwaysQuantity: true }) : [];
}

/** An interior order: flagged, or its address names a wilaya / transport company (110). */
export function isInteriorOrder(o: { is_interior?: boolean | null; delivery_wilaya?: string | null; transport_company?: string | null }): boolean {
  return o.is_interior === true || !!o.delivery_wilaya?.trim() || !!o.transport_company?.trim();
}

/** Wilaya, moughataa and transport company lines (the delivery area when none was parsed). */
export function interiorLines(
  o: { delivery_area?: string | null; delivery_wilaya?: string | null; delivery_moughataa?: string | null; transport_company?: string | null },
  lang: Lang = "ar",
): string[] {
  const x = t(lang);
  const out: string[] = [];
  // Place and company names in the reader's language (a French chat sees «Trarza», an agent «الترارزة»).
  if (o.delivery_wilaya?.trim()) out.push(`🗺️ ${x.wilaya}: ${placeNameFor(o.delivery_wilaya, lang)}`);
  if (o.delivery_moughataa?.trim()) out.push(`📍 ${x.moughataa}: ${localizeArea(o.delivery_moughataa, lang)}`);
  if (!out.length && o.delivery_area?.trim()) out.push(`📍 ${localizeArea(o.delivery_area, lang)}`);
  if (o.transport_company?.trim()) out.push(`🚌 ${x.transportCompany}: ${placeNameFor(o.transport_company, lang)}`);
  return out;
}

/** The product name in the chat language (French chats: the French name when known). */
export function productNameFor(o: { product_name: string; product_name_fr?: string | null }, lang: Lang): string {
  return lang === "fr" && o.product_name_fr?.trim() ? o.product_name_fr.trim() : o.product_name;
}

/** A customer text about an interior order ends with the «not paid on delivery» notice (once). */
export function withInteriorNotice(
  text: string,
  o: { is_interior?: boolean | null; delivery_wilaya?: string | null; transport_company?: string | null } | null | undefined,
  lang: Lang,
): string {
  if (!o || !isInteriorOrder(o)) return text;
  const n = t(lang).interiorNotice;
  return text.includes(n) ? text : `${text}\n\n⚠️ ${n}`;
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
  // 150: the line may also offer the location («… أو موقعك 📍»).
  const re = /\*?لتأكيد طلبك،?\s*أرسل اسم مقاطعتك(?:\s*أو\s*(?:أرسل\s*)?موقعك)?\s*(?:📍)?\*?/u;
  if (re.test(text)) return text.replace(re, TEXTS.ar.areaListLine);
  const fr = /\*?Pour confirmer,?\s*envoyez votre quartier(?:\s*ou\s*votre\s*position)?\s*(?:📍)?\*?/iu;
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

// ------------------------------------------------------------------ languages (109)

/** The languages an agent delivers in / a customer speaks. */
export type DeliveryLanguage = "ar" | "fr";
export const DELIVERY_LANGUAGES: DeliveryLanguage[] = ["ar", "fr"];
export const LANGUAGE_LABEL: Record<DeliveryLanguage, string> = { ar: "العربية", fr: "Français" };
const LANGUAGE_WORDS: Record<DeliveryLanguage, { in: string; name: string }> = {
  ar: { in: "بالعربية", name: "العربية" },
  fr: { in: "بالفرنسية", name: "الفرنسية" },
};

/** An order's customer_language: 'fr' only when stored so; anything else (null, old rows) is Arabic. */
export function orderLanguage(o: { customer_language?: string | null } | null | undefined): DeliveryLanguage {
  return o?.customer_language === "fr" ? "fr" : "ar";
}

/** An agent's delivery_languages (unknown values dropped; none → Arabic, the column default). */
export function agentLanguages(a: { delivery_languages?: readonly string[] | null } | null | undefined): DeliveryLanguage[] {
  const list = DELIVERY_LANGUAGES.filter((l) => a?.delivery_languages?.includes(l));
  return list.length ? list : ["ar"];
}

export function agentSpeaks(a: { delivery_languages?: readonly string[] | null }, lang: DeliveryLanguage): boolean {
  return agentLanguages(a).includes(lang);
}

/** Team alert when no available agent speaks the order's language. */
export function noLanguageAgentText(lang: DeliveryLanguage, code: string): string {
  const w = LANGUAGE_WORDS[lang];
  return `طلب ${w.in} ولا يوجد مندوب متاح يتحدث ${w.name} ${code}`;
}

/** 108: «إعادة الإرسال للمندوبين» is offered for every confirmed order not yet delivered or cancelled. */
export function canResendToAgents(status: string, deliveryState: string | null | undefined): boolean {
  return status === "confirmed" && deliveryState !== "delivered" && deliveryState !== "cancelled";
}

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
  /** Interior: 'awaiting_payment' until the wallet payment is confirmed (agent 119 or team). */
  payment_state?: string | null;
  note: string | null;
  call_attempts: number;
  postponed_until: string | null;
  upsell_items?: Array<{ product_id?: string | null; name_ar?: string; quantity?: number; unit_price?: number }>;
  /** 140: every line of the order (public.order_lines), main first. */
  items?: OrderLine[] | null;
  short_code?: string | null;
  wa_conversation_id?: string | null;
  /** 109: ar / fr (null on old rows = ar). */
  customer_language?: string | null;
  /** 110: interior orders (trg_orders_parse_interior). */
  delivery_wilaya?: string | null;
  delivery_moughataa?: string | null;
  transport_company?: string | null;
  /** 150: the customer's location link (WhatsApp location or Google Maps link). */
  location_url?: string | null;
  location_name?: string | null;
  conversation?: { wa_id: string | null; wa_user_id: string | null; opted_out: boolean; language?: string | null } | null;
};

/** 150: «🗺️ الموقع: …» for the agents (nothing when the customer sent no location). */
export function agentLocationLine(o: { location_url?: string | null; location_name?: string | null }): string[] {
  const url = o.location_url?.trim();
  if (!url) return [];
  return [`🗺️ الموقع${o.location_name?.trim() ? ` (${o.location_name.trim()})` : ""}: ${url}`];
}

/**
 * The offer sent to every available agent: product and destination only, never the customer's number.
 * 140: an order of several products lists each with its quantity and the amount to collect.
 */
export function offerText(
  o: Pick<AgentOrder, "id" | "short_code" | "product_name" | "quantity" | "delivery_area" | "is_interior" | "delivery_wilaya" | "delivery_moughataa" | "transport_company"> &
    Partial<Pick<AgentOrder, "total_price" | "upsell_items" | "items" | "location_url" | "location_name">>,
): string {
  const interior = isInteriorOrder(o);
  const many = agentLinesBlock(o, false);
  return [
    agentHeader(o, false),
    "*طلب جديد للتوصيل* 📦",
    ...(many.length
      ? ["المنتجات:", ...many, ...(o.total_price !== undefined ? [`💰 المبلغ: ${fmtAmount(Number(o.total_price))} أوقية`] : [])]
      : [`المنتج: ${o.product_name}${o.quantity > 1 ? ` × ${o.quantity}` : ""}`]),
    `الوجهة: ${localizeArea(withoutInteriorPrefix(o.delivery_area), "ar") || "غير محددة"}${interior ? " (داخل البلاد — تسليم للمحطة)" : ""}`,
    ...(interior ? interiorLines({ ...o, delivery_area: null }) : []),
    ...(interior ? [] : agentLocationLine(o)),
  ].join("\n");
}

/** Everything the agent needs once he won the order. */
export function detailsText(o: AgentOrder, heading = "*تفاصيل الطلب* ✅"): string {
  const fee = Number(o.station_fee ?? 0);
  const interior = isInteriorOrder(o);
  const many = agentLinesBlock(o);
  const lines = [
    agentHeader(o),
    heading,
    `👤 ${o.customer_name ?? "—"}`,
    `📞 ${o.phone ?? "—"}`,
    // Interior orders: wilaya / moughataa / company lines below replace the raw area and address.
    ...(interior
      ? []
      : [`📍 ${localizeArea(o.delivery_area, "ar") || "—"}${o.delivery_address && o.delivery_address !== o.delivery_area && !o.location_url ? ` — ${o.delivery_address}` : ""}`]),
    ...(interior ? [] : agentLocationLine(o)),
  ];
  // 140: every product with its quantity and price; a one-product order (and old free-text extras) as before.
  if (many.length) lines.push(...many);
  else {
    lines.push(`📦 ${o.product_name} × ${o.quantity}`);
    for (const i of o.upsell_items ?? []) if (i.name_ar) lines.push(`➕ ${i.name_ar} × ${i.quantity ?? 1}`);
  }
  lines.push(`💰 ${fmtAmount(Number(o.total_price))} أوقية`);
  if (interior) {
    lines.push(...interiorLines({ ...o, delivery_area: null }));
    const company = o.transport_company?.trim() ? placeNameFor(o.transport_company, "ar") : "";
    if (!company) lines.push("🚌 شركة النقل: غير محددة، اتصل بالزبون لتحديدها");
    lines.push(
      "⚠️ طلب داخل البلاد، الدفع ليس عند الاستلام:",
      `1) سلّم الطرد لمحطة ${company || "شركة النقل"} وخذ الوصل`,
      "2) اتصل بالزبون وأرسل له صورة الوصل",
      "3) انتظر في المحطة حتى يدفع الزبون عبر التطبيقات للمحفظة (لا تستلم المبلغ)",
      "4) لا تغادر المحطة قبل تأكيد الدفع",
    );
    if (fee > 0) lines.push(`🧾 رسوم المحطة ${fmtAmount(fee)} أوقية علينا (تُحسب مع تكلفة التوصيل)، لا يدفعها الزبون.`);
  }
  if (o.note?.trim()) lines.push(`📝 ${o.note.trim()}`);
  return lines.join("\n");
}

/** The kinds of team notification (brief 2026-12-03, section 9); each one has an on/off switch in automation_settings.notify_kinds. */
export const NOTIFY_KINDS = [
  { kind: "call_list", label: "طلب يحتاج مكالمة (قائمة الاتصال، أو «لم يرد» مرتين)", on: true },
  { kind: "needs_attention", label: "محادثة تحتاج رداً بشرياً (تحويل، شكوى، استرجاع)", on: true },
  { kind: "voice", label: "رسالة صوتية من زبون", on: true },
  { kind: "bot_notice", label: "تنبيه من البوت (تغيير مكان أو وقت أو رقم)", on: true },
  { kind: "dispatch", label: "طلب مؤكد لم يقبله أي مندوب / لا يوجد مندوب متاح", on: true },
  { kind: "postponed_due", label: "حان موعد طلب مؤجل", on: true },
  { kind: "parse_failed", label: "فشل فهم مبلغ أو موعد من المندوب مرتين", on: true },
  { kind: "customer_cancel", label: "إلغاء من الزبون", on: true },
  { kind: "customer_problem", label: "شكوى زبون بعد التسليم («عندي مشكلة» تحت الفاتورة)", on: true },
  { kind: "wallet_payment", label: "دفع داخلي بانتظار التأكيد", on: true },
  { kind: "delivered", label: "✅ تسليم طلب", on: true },
  { kind: "automation_error", label: "تعذّر تنفيذ خطوة آلية (تأكيد، تسليم، إلغاء)", on: true },
  { kind: "bot_model_down", label: "البوت متوقف: رصيد Claude نفد أو المفتاح مرفوض (فشل مرتين متتاليتين)", on: true },
  { kind: "new_order", label: "كل طلب جديد عادي", on: false },
  { kind: "meta_failure", label: "فشل إرسال حدث إلى Meta", on: false },
  { kind: "marketing_quality", label: "توقف الحملات: جودة رقم واتساب صفراء أو حمراء", on: true },
] as const;

export type NotifyKind = (typeof NOTIFY_KINDS)[number]["kind"];

/** Is this kind of notification on? Unknown kinds stay on (a new alert is never silenced by accident). */
export function notifyOn(kinds: Record<string, unknown> | null | undefined, kind: string | null | undefined): boolean {
  const def = NOTIFY_KINDS.find((k) => k.kind === kind);
  const v = kinds && kind ? kinds[kind] : undefined;
  if (typeof v === "boolean") return v;
  return def ? def.on : true;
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

// ------------------------------------------- delivery payment method (116)

export type PaymentAccount = { id: string; name: string };

const cut = (s: string, n: number) => {
  const c = Array.from(s.trim());
  return c.length <= n ? c.join("") : `${c.slice(0, n - 1).join("")}…`;
};

/**
 * The payment methods (active treasury accounts, never a fixed list) and
 * «مبلغ مختلف», inside WhatsApp's limits: three reply buttons when all fit,
 * else a list of at most ten rows, with «المزيد» when there are more accounts.
 */
export function paymentChoices(orderId: string, accounts: PaymentAccount[], page = 0, interior = false) {
  // 119: interior (left at the station): the account the wallet payment reached, or «لم يدفع بعد».
  const other = interior
    ? { id: encodePayload({ kind: "agent", orderId, action: "inp" }), title: "لم يدفع بعد" }
    : { id: encodePayload({ kind: "agent", orderId, action: "amt_diff" }), title: "مبلغ مختلف" };
  const choice = (a: PaymentAccount, n: number) => ({
    id: encodePayload(interior ? { kind: "agent_ipay", orderId, accountId: a.id } : { kind: "agent_pay", orderId, accountId: a.id }),
    title: cut(a.name, n),
  });
  if (fitsButtons([...accounts.map((a) => a.name.trim()), other.title])) {
    return { type: "buttons" as const, buttons: [...accounts.map((a) => choice(a, LIMITS.buttonTitle)), other] };
  }
  const oneList = accounts.length < LIMITS.rows;
  const size = oneList ? LIMITS.rows - 1 : LIMITS.rows - 2;
  const pages = Math.max(1, Math.ceil(accounts.length / size));
  const at = Math.min(Math.max(page, 0), pages - 1);
  const rows = accounts.slice(at * size, (at + 1) * size).map((a) => choice(a, LIMITS.rowTitle));
  if (pages > 1) {
    const next = (at + 1) % pages;
    rows.push({ id: encodePayload(interior ? { kind: "agent_ipay_page", orderId, page: next } : { kind: "agent_pay_page", orderId, page: next }), title: "المزيد…" });
  }
  return { type: "list" as const, button: "طريقة الدفع", sectionTitle: "طرق الدفع", rows: [...rows, other] };
}

// ------------------------------------------------- agents, brief 2026-12-03

/** "#A17، {المنتج}، {الاسم}، {المنطقة}": the first line of every agent message about an order (offers: no name). */
export function agentHeader(
  o: { id: string; short_code?: string | null; product_name: string; customer_name?: string | null; delivery_area?: string | null } &
    Partial<Pick<LinedOrder, "items" | "upsell_items" | "quantity" | "unit_price" | "total_price">>,
  withName = true,
): string {
  const code = o.short_code ? `#${o.short_code}` : `#${o.id.slice(0, 6).toUpperCase()}`;
  // 140: "المنتج +2" for an order of several products.
  const parts = [code, productLabel(o)];
  if (withName) parts.push(o.customer_name?.trim() || "—");
  parts.push(withoutInteriorPrefix(o.delivery_area) || "—");
  return parts.join("، ");
}

/** "داخلت آدرار - أطار" → "آدرار - أطار": "داخلت" is an internal marker, never shown to agents. */
export function withoutInteriorPrefix(area: string | null | undefined): string {
  return (area ?? "").trim().replace(/^داخلت\s+/, "").trim();
}

/** «طلباتي» / «طلبات» / «mes commandes». */
export function myOrdersWord(text: string | null | undefined): boolean {
  const n = normalizeArabic(text);
  return /^(طلباتي|طلبات|طلبياتي|mes commandes|commandes)$/.test(n);
}

export const AR_MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];

/** "الخميس 4 ديسمبر، 19:00" (Nouakchott time). */
export function fmtWhenLong(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${AR_WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${AR_MONTHS[d.getUTCMonth()]}، ${hh}:${mm}`;
}

export const POSTPONE_LIMITS = { minMs: HOUR, maxMs: 7 * DAY, workStart: 8, workEnd: 22 } as const;

export type WhenResult = { ok: true; at: number } | { ok: false; reason: "unparsed" | "too_soon" | "too_far" };

const WEEKDAY_WORDS: Array<[RegExp, number]> = [
  [/(^| )(ال)?احد( |$)|dimanche/, 0],
  [/(^| )(ال)?(اثنين|اتنين|ثنين)( |$)|lundi/, 1],
  [/(^| )(ال)?(ثلاثاء|ثلاثا|تلاتا|ثلاث)( |$)|mardi/, 2],
  [/(^| )(ال)?(اربعاء|اربعا|ربعاء|ربعا)( |$)|mercredi/, 3],
  [/(^| )(ال)?خميس( |$)|jeudi/, 4],
  [/(^| )(ال)?جمع[هة]( |$)|vendredi/, 5],
  [/(^| )(ال)?سبت( |$)|samedi/, 6],
];

/**
 * The date and time an agent typed for a postponement (Arabic, French,
 * Hassaniya; Arabic or Latin digits). Nouakchott = UTC.
 *   days:  الخميس… / jeudi… (the next one; today if the time is still ahead),
 *          اليوم، غداً / غدوة / غدوه، بعد غد / بعد غدوه، «يوم 24» / «24» / «le 24»
 *          (this month, else next month)
 *   time:  19:00, 7h, 7h30, «7 مساءً / 7 العشية / 7 الليل», «9 صباحاً / 9 الصبح»,
 *          «7 ونص»; «بعد ساعة / ساعتين / 3 ساعات», «dans 2 heures»
 *   defaults: a day without time = 09:00; a time without day = today if still
 *          ahead, else tomorrow; morning/evening not said = the nearest choice
 *          inside working hours (08:00–22:00).
 *   limits: at least one hour from now, at most 7 days.
 */
export function parseAgentWhen(text: string | null | undefined, nowMs: number): WhenResult {
  if (!text?.trim()) return { ok: false, reason: "unparsed" };
  let s = normalizeArabic(toLatinDigits(text)).replace(/ـ/g, "");
  // Keep the time separators normalizeArabic turned into spaces: read them from the raw text.
  const raw = toLatinDigits(text).toLowerCase();
  const d0 = dayStart(nowMs);
  const check = (at: number): WhenResult => {
    if (at < nowMs + POSTPONE_LIMITS.minMs - MINUTE) return { ok: false, reason: "too_soon" };
    if (at > nowMs + POSTPONE_LIMITS.maxMs) return { ok: false, reason: "too_far" };
    return { ok: true, at };
  };

  // «بعد ساعة / ساعتين / N ساعات», «dans une heure / N heures».
  const rel = s.match(/بعد (\d{1,3} )?(ساعه|ساعتين|ساعات)|dans (\d{1,3}|une) heures?/);
  if (rel) {
    const n = rel[2] === "ساعتين" ? 2 : rel[1] ? Number(rel[1]) : rel[3] && rel[3] !== "une" ? Number(rel[3]) : 1;
    return check(nowMs + n * HOUR);
  }

  // Day.
  let day: number | null = null;
  let weekday: number | null = null;
  if (/بعد (غدا|غد|غدوه|بكره)|apres demain|après demain/.test(s) || /apr[eè]s-demain/.test(raw)) day = d0 + 2 * DAY;
  else if (/(^| )(غدا|غد|غدوه|اغدوه|بكره|بكرا)( |$)|demain/.test(s)) day = d0 + DAY;
  else if (/(^| )(اليوم|الليله|العشيه اليوم)( |$)|aujourd|ce soir/.test(s)) day = d0;
  else {
    for (const [re, wd] of WEEKDAY_WORDS) if (re.test(s)) weekday = wd;
  }

  // Time: hh:mm / hh.mm / 7h / 7h30 (from the raw text), else a number with morning / evening words.
  let hour: number | null = null;
  let minute = 0;
  let ampm: "am" | "pm" | null = null;
  if (/مساء|العشيه|عشيه|الليل|ليلا|soir|pm|après-midi|apres midi|الظهر|بعد الظهر/.test(s)) ampm = "pm";
  else if (/صباح|الصبح|صبح|matin|am( |$)/.test(s)) ampm = "am";
  const hm = raw.match(/(\d{1,2})\s*(?::|h)\s*(\d{2})?(?!\d)/);
  let dayOfMonth: number | null = null;
  if (hm) {
    hour = Number(hm[1]);
    minute = hm[2] ? Number(hm[2]) : 0;
    s = s.replace(new RegExp(`(^| )${hm[1]}( |$)`), " ");
  }
  const dom = s.match(/(?:^| )(?:يوم|le) (\d{1,2})(?!\d)/);
  if (dom) {
    dayOfMonth = Number(dom[1]);
    s = s.replace(dom[0], " ");
  }
  const nums = (s.match(/\d{1,2}(?!\d)/g) ?? []).map(Number);
  if (hour === null && nums.length) {
    if (day === null && weekday === null && dayOfMonth === null && ampm === null && nums.length === 1 && !/ونص|و نص|et demi/.test(s)) {
      dayOfMonth = nums[0]; // «24» alone: a day of this month
    } else {
      hour = nums[dayOfMonth === null && nums.length > 1 ? 1 : 0] ?? nums[0];
      if (dayOfMonth === null && nums.length > 1) dayOfMonth = nums[0];
    }
  }
  if (/ونص|و نص|et demie?/.test(s)) minute = 30;
  if (hour !== null && (hour > 23 || minute > 59)) return { ok: false, reason: "unparsed" };

  if (dayOfMonth !== null) {
    if (dayOfMonth < 1 || dayOfMonth > 31) return { ok: false, reason: "unparsed" };
    const now = new Date(nowMs);
    let y = now.getUTCFullYear();
    let m = now.getUTCMonth();
    if (dayOfMonth < now.getUTCDate()) m += 1;
    if (m > 11) {
      m = 0;
      y += 1;
    }
    const ms = Date.UTC(y, m, dayOfMonth);
    if (new Date(ms).getUTCDate() !== dayOfMonth) return { ok: false, reason: "unparsed" };
    day = ms;
  }

  const candidates = (h: number): number[] => {
    if (ampm === "pm") return [h < 12 ? h + 12 : h];
    if (ampm === "am") return [h === 12 ? 0 : h];
    if (h >= 13) return [h];
    // Not said: the choices inside working hours, earliest first.
    const opts = [h, h + 12].filter((x) => x >= POSTPONE_LIMITS.workStart && x <= POSTPONE_LIMITS.workEnd);
    return opts.length ? opts : [h];
  };

  const days: number[] = [];
  if (day !== null) days.push(day);
  else if (weekday !== null) {
    const diff = (weekday - new Date(nowMs).getUTCDay() + 7) % 7;
    days.push(d0 + diff * DAY);
    if (diff === 0) days.push(d0 + 7 * DAY);
  } else if (hour !== null) days.push(d0, d0 + DAY);
  else return { ok: false, reason: "unparsed" };

  const hours = hour === null ? [9] : candidates(hour);
  let firstTooSoon = false;
  for (const dd of days) {
    for (const h of hours) {
      const at = dd + h * HOUR + minute * MINUTE;
      const r = check(at);
      if (r.ok) return r;
      if (r.reason === "too_soon") firstTooSoon = true;
    }
  }
  // Nothing fits: say why (the first candidate decides).
  const first = days[0] + hours[0] * HOUR + minute * MINUTE;
  if (first < nowMs + POSTPONE_LIMITS.minMs - MINUTE && (day !== null || dayOfMonth !== null || firstTooSoon)) return { ok: false, reason: "too_soon" };
  return check(first);
}
