/**
 * Pure helpers for the bot admin pages (validated in tests, used by the
 * server actions): whitelist parsing, settings and rule validation.
 */

export const BOT_MODELS = ["claude-haiku-5-5", "claude-sonnet-5-5"] as const;
export const BOT_EFFORTS = ["low", "medium", "high"] as const;
export type BotModelId = (typeof BOT_MODELS)[number];
export type BotEffortLevel = (typeof BOT_EFFORTS)[number];

/**
 * One number per line (or comma-separated): "+222 36 12 34 56", "36123456",
 * "22236123456". Returns E.164 digits without "+"; 8-digit local numbers get 222.
 */
export function parseWhitelist(raw: string): { numbers: string[]; invalid: string[] } {
  const numbers: string[] = [];
  const invalid: string[] = [];
  for (const part of raw.split(/[\n,;]+/)) {
    const t = part.trim();
    if (!t) continue;
    let d = t.replace(/\D/g, "");
    if (d.startsWith("00")) d = d.slice(2);
    if (/^[234][0-9]{7}$/.test(d)) d = `222${d}`;
    if (/^[1-9][0-9]{7,14}$/.test(d)) {
      if (!numbers.includes(d)) numbers.push(d);
    } else invalid.push(t);
  }
  return { numbers, invalid };
}

export type BotSettingsInput = {
  enabled: boolean;
  whitelistMode: boolean;
  whitelist: string;
  model: string;
  effort: string;
  humanTakeoverHours: number;
  debounceSeconds: number;
  maxHistoryMessages: number;
  handoffAr: string;
  handoffFr: string;
  fallbackAr: string;
  fallbackFr: string;
  voiceAr: string;
  voiceFr: string;
  // 089: night handoff texts and the follow-up switch.
  nightAr?: string;
  nightFr?: string;
  followupsEnabled?: boolean;
};

export type BotSettingsRow = {
  enabled: boolean;
  whitelist_mode: boolean;
  whitelist_numbers: string[];
  model: BotModelId;
  effort: BotEffortLevel;
  human_takeover_hours: number;
  debounce_seconds: number;
  max_history_messages: number;
  handoff_message_ar: string;
  handoff_message_fr: string;
  fallback_message_ar: string;
  fallback_message_fr: string;
  voice_note_message_ar: string;
  voice_note_message_fr: string;
  handoff_message_night_ar?: string;
  handoff_message_night_fr?: string;
  followups_enabled?: boolean;
};

function intIn(v: unknown, min: number, max: number): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function message(v: unknown): string | null {
  const t = typeof v === "string" ? v.trim() : "";
  return t && t.length <= 1000 ? t : null;
}

export function validateBotSettings(input: BotSettingsInput): BotSettingsRow | string {
  if (!(BOT_MODELS as readonly string[]).includes(input.model)) return "نموذج غير معروف.";
  if (!(BOT_EFFORTS as readonly string[]).includes(input.effort)) return "مستوى تفكير غير معروف.";
  const hours = intIn(input.humanTakeoverHours, 0, 168);
  const debounce = intIn(input.debounceSeconds, 0, 60);
  const history = intIn(input.maxHistoryMessages, 4, 60);
  if (hours == null) return "مدة تولي الموظف بين 0 و168 ساعة.";
  if (debounce == null) return "مدة الانتظار بين 0 و60 ثانية.";
  if (history == null) return "عدد الرسائل بين 4 و60.";
  const { numbers, invalid } = parseWhitelist(input.whitelist ?? "");
  if (invalid.length) return `أرقام غير صالحة: ${invalid.join("، ")}`;
  const texts = [input.handoffAr, input.handoffFr, input.fallbackAr, input.fallbackFr, input.voiceAr, input.voiceFr].map(message);
  if (texts.some((t) => t == null)) return "كل الرسائل الثابتة مطلوبة (1000 حرف كحد أقصى).";
  const [handoffAr, handoffFr, fallbackAr, fallbackFr, voiceAr, voiceFr] = texts as string[];
  // Night texts and the follow-up switch only when the form sends them (089 applied).
  const night = [input.nightAr, input.nightFr].map((t) => (t === undefined ? undefined : message(t)));
  if (night.some((t) => t === null)) return "رسائل التحويل الليلية مطلوبة (1000 حرف كحد أقصى).";
  const extra = {
    ...(night[0] ? { handoff_message_night_ar: night[0] } : {}),
    ...(night[1] ? { handoff_message_night_fr: night[1] } : {}),
    ...(input.followupsEnabled === undefined ? {} : { followups_enabled: input.followupsEnabled === true }),
  };
  return {
    enabled: input.enabled === true,
    whitelist_mode: input.whitelistMode !== false,
    whitelist_numbers: numbers,
    model: input.model as BotModelId,
    effort: input.effort as BotEffortLevel,
    human_takeover_hours: hours,
    debounce_seconds: debounce,
    max_history_messages: history,
    handoff_message_ar: handoffAr,
    handoff_message_fr: handoffFr,
    fallback_message_ar: fallbackAr,
    fallback_message_fr: fallbackFr,
    voice_note_message_ar: voiceAr,
    voice_note_message_fr: voiceFr,
    ...extra,
  };
}

export type BotRuleInput = { title: string; content: string; category: string; sortOrder: number; isActive: boolean };

export function validateBotRule(input: BotRuleInput):
  | { title: string; content: string; category: string | null; sort_order: number; is_active: boolean }
  | string {
  const title = (input.title ?? "").trim();
  const content = (input.content ?? "").trim();
  if (!title || title.length > 200) return "العنوان مطلوب (200 حرف كحد أقصى).";
  if (!content || content.length > 8000) return "نص القاعدة مطلوب (8000 حرف كحد أقصى).";
  const sort = intIn(input.sortOrder, -100000, 100000);
  if (sort == null) return "الترتيب يجب أن يكون رقماً صحيحاً.";
  const category = (input.category ?? "").trim().slice(0, 60) || null;
  return { title, content, category, sort_order: sort, is_active: input.isActive !== false };
}

export type BotProductInput = { botEnabled: boolean; botNotes: string; botImageUrl: string; botSortOrder: number };

export function validateBotProduct(input: BotProductInput):
  | { bot_enabled: boolean; bot_notes: string | null; bot_image_url: string | null; bot_sort_order: number }
  | string {
  const notes = (input.botNotes ?? "").trim();
  if (notes.length > 4000) return "الملاحظات طويلة جداً (4000 حرف كحد أقصى).";
  const url = (input.botImageUrl ?? "").trim();
  if (url) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return "رابط الصورة غير صالح.";
    }
    if (parsed.protocol !== "https:") return "رابط الصورة يجب أن يبدأ بـ https://";
  }
  const sort = intIn(input.botSortOrder, -100000, 100000);
  if (sort == null) return "الترتيب يجب أن يكون رقماً صحيحاً.";
  return { bot_enabled: input.botEnabled === true, bot_notes: notes || null, bot_image_url: url || null, bot_sort_order: sort };
}
