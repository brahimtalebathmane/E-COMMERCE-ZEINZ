/**
 * Fixed Arabic wording of every rule: the short action and a template
 * sentence built only from the record's own numbers. Used as is when the
 * Claude phrasing is off, fails, or writes a number the record does not hold.
 */

type Reason = Record<string, number | string | null>;

const fmt = (v: unknown): string => {
  if (typeof v === "number") return Number.isInteger(v) ? v.toLocaleString("en-US") : String(v);
  return v == null ? "—" : String(v);
};

export const RULE_LABELS: Record<string, string> = {
  health_red: "بيانات غير سليمة",
  health_red_product: "خلل محتمل في بيانات المنتج",
  stop_loss: "إيقاف إعلان (حد الخسارة)",
  freeze_wait: "نافذة التجميد",
  product_stop: "إيقاف المنتج",
  product_winner: "منتج رابح",
  product_price_test: "اختبار سعر أو عرض",
  product_review_promises: "مراجعة الوعود والتوصيل",
  product_reprice: "إعادة التسعير",
  product_fair_test_needed: "اختبار غير مكتمل",
  creative_weak_hook: "بداية إعلان ضعيفة",
  creative_weak_cta: "دعوة تواصل ضعيفة",
  creative_fatigue: "إرهاق الإعلان",
  settings_saturation: "تشبع الجمهور",
  settings_broaden_cpm: "توسيع الجمهور",
  settings_underdelivery_cap: "رفع حد التكلفة",
  settings_underdelivery_broaden: "توسيع الجمهور (صرف ناقص)",
  settings_switch_purchase: "التحسين على الشراء",
  settings_consolidate_test: "اختبار دمج المجموعات (اختياري)",
  scale_up: "رفع الميزانية",
  keep: "أبقِ كما هو",
};

export const FAMILY_LABELS: Record<string, string> = {
  health: "صحة البيانات",
  stop_loss: "حد الخسارة",
  freeze: "التجميد",
  product_verdict: "الحكم على المنتج",
  creative: "الإعلانات",
  settings: "الإعدادات",
  scaling: "التوسع",
  keep: "إبقاء",
};

export const HEALTH_LABELS: Record<string, string> = {
  insights_freshness: "حداثة بيانات Meta",
  spend_reconciliation: "مطابقة الصرف",
  attribution_coverage: "تغطية نسب المحادثات",
  order_coverage: "تغطية نسب الطلبات",
  product_mapping: "ربط الإعلانات بالمنتجات",
  capi_health: "أحداث Meta (CAPI)",
  temporal_order: "ترتيب الطلب والنقرة",
  sudden_collapse: "انهيار مفاجئ للطلبات",
  treasury_gap: "الصرف مقابل دفعات الخزينة",
};

const STATUS_AR: Record<string, string> = { research: "قيد الاختبار", winner: "رابح", failed: "فاشل" };

export function recText(rule: string, r: Reason, transition: { from: string; to: string } | null): { action: string; text: string } {
  const p = fmt(r.product);
  switch (rule) {
    case "health_red":
      return { action: "أوقف القرارات حتى تُصلح البيانات", text: `فحوص البيانات حمراء (${fmt(r.checks)})، فلا توصية على الإعلانات حتى تعود سليمة.` };
    case "health_red_product":
      return { action: `افحص تسجيل طلبات ${p}`, text: `${p}: ${fmt(r.conversations_3d)} محادثة في 3 أيام دون أي طلب مسجل، وهذا يشبه خللًا لا ضعفًا في المنتج.` };
    case "stop_loss":
      return { action: `أوقف الإعلان «${fmt(r.ad)}»`, text: `صرف ${fmt(r.spend_without_order)} أوقية دون أي طلب، وهذا أكثر من ${fmt(r.multiple)} أضعاف أقصى تكلفة للطلب (${fmt(r.cpa_max)} أوقية).` };
    case "freeze_wait":
      return { action: `اترك «${fmt(r.adset)}» دون تعديل حتى ${fmt(r.until)}`, text: `المجموعة أُنشئت أو عُدلت تعديلًا مهمًا خلال آخر ${fmt(r.freeze_days)} أيام، فالحكم عليها الآن سابق لأوانه.` };
    case "product_stop":
      return {
        action: `أوقف المنتج ${p}${transition ? ` (من «${STATUS_AR[transition.from] ?? transition.from}» إلى «${STATUS_AR[transition.to] ?? transition.to}»)` : ""}`,
        text: `احتمال ربح ${p} ${fmt(r.prob_profit)}٪ بعد اختبار ${fmt(r.concepts_tested)} مفاهيم، والربح اليومي المتوقع ${fmt(r.expected_daily_profit)} أوقية.`,
      };
    case "product_winner":
      return { action: `انقل ${p} إلى «رابح»`, text: `احتمال ربح ${p} ${fmt(r.prob_profit)}٪، والربح اليومي المتوقع ${fmt(r.expected_daily_profit)} أوقية.` };
    case "product_price_test":
      return { action: `جرّب سعرًا أو عرضًا آخر لـ${p} قبل إيقافه`, text: `المحادثات موجودة لكن التأكيد ${fmt(r.confirm_rate)}٪ فقط، واحتمال الربح ${fmt(r.prob_profit)}٪.` };
    case "product_review_promises":
      return { action: `راجع وعود إعلان ${p} والتوصيل`, text: `التأكيد جيد لكن التسليم ${fmt(r.deliver_rate)}٪ فقط من الطلبات المؤكدة، واحتمال الربح ${fmt(r.prob_profit)}٪.` };
    case "product_reprice":
      return { action: `أعد تسعير ${p} أو أوقفه`, text: `حتى بأفضل معدلات الحساب لا يغطي هامش ${p} تكلفة الإعلان؛ احتمال الربح ${fmt(r.prob_profit)}٪.` };
    case "product_fair_test_needed":
      return { action: `أكمل اختبار ${p} بـ${fmt(r.concepts_needed)} مفهوم إضافي قبل الحكم`, text: `احتمال الربح ${fmt(r.prob_profit)}٪ لكن المنتج جُرب بـ${fmt(r.concepts_tested)} مفهوم فقط.` };
    case "creative_weak_hook":
      return r.hook_rate != null
        ? { action: `غيّر أول 3 ثوانٍ في «${fmt(r.ad)}»`, text: `${fmt(r.hook_rate)}٪ فقط يشاهدون 3 ثوانٍ، والربع الأدنى للحساب ${fmt(r.hook_p25)}٪.` }
        : { action: `غيّر صورة «${fmt(r.ad)}»`, text: `${fmt(r.conversation_rate)} محادثة لكل 10000 ظهور، والربع الأدنى للحساب ${fmt(r.conversation_rate_p25)}.` };
    case "creative_weak_cta":
      return { action: `قوِّ الدعوة للتواصل في «${fmt(r.ad)}»`, text: `الناس يشاهدون البداية لكن ${fmt(r.conversation_rate)} محادثة فقط لكل 10000 ظهور (الربع الأدنى ${fmt(r.conversation_rate_p25)}).` };
    case "creative_fatigue":
      return { action: `أضف مفهومًا جديدًا بجانب «${fmt(r.ad)}»`, text: `احتمال ${fmt(r.fatigue_prob)}٪ أن معدل المحادثات نزل تحت ${fmt(r.ratio)}٪ من مستواه الأول، مع ارتفاع التكرار.` };
    case "settings_saturation":
      return { action: `لا ترفع ميزانية ${p}، أضف مفهومًا جديدًا أو منطقة جديدة`, text: `${fmt(r.declining_ads)} من ${fmt(r.active_ads)} إعلانات تتراجع مع ارتفاع التكرار، بينما التأكيد ثابت عند ${fmt(r.confirm_rate)}٪.` };
    case "settings_broaden_cpm":
      return { action: `وسّع جمهور ومواضع «${fmt(r.adset)}»`, text: `تكلفة ألف ظهور ${fmt(r.cpm)} أوقية مقابل ${fmt(r.cpm_median)} في الحساب، وتكلفة المحادثة صعدت من ${fmt(r.cost_per_conversation_before)} إلى ${fmt(r.cost_per_conversation)}.` };
    case "settings_underdelivery_cap":
      return { action: `ارفع حد التكلفة في «${fmt(r.adset)}»`, text: `تصرف ${fmt(r.daily_spend)} أوقية يوميًا من ميزانية ${fmt(r.daily_budget)} (${fmt(r.share)}٪) بسبب الحد المضبوط.` };
    case "settings_underdelivery_broaden":
      return { action: `وسّع جمهور «${fmt(r.adset)}»`, text: `تصرف ${fmt(r.daily_spend)} أوقية يوميًا من ميزانية ${fmt(r.daily_budget)} (${fmt(r.share)}٪).` };
    case "settings_switch_purchase":
      return { action: `حوّل تحسين «${fmt(r.adset)}» إلى الشراء (Purchase)`, text: `الحملة تحسن على المحادثات والتأكيد ${fmt(r.confirm_rate)}٪، تحت الربع الأدنى للحساب ${fmt(r.confirm_rate_p25)}٪.` };
    case "settings_consolidate_test":
      return { action: `اختبار اختياري: ادمج مجموعات ${p} الصغيرة`, text: `${fmt(r.small_adsets)} مجموعات تصرف كل منها أقل من أقصى تكلفة للطلب (${fmt(r.cpa_max)} أوقية) يوميًا.` };
    case "scale_up":
      return { action: `ارفع ميزانية «${fmt(r.adset)}» ${fmt(r.step)}٪`, text: `احتمال الربح ${fmt(r.prob_profit)}٪ والربح اليومي المتوقع ${fmt(r.expected_daily_profit)} أوقية على صرف ${fmt(r.daily_spend)} أوقية.` };
    case "keep":
    default:
      return { action: `أبقِ ${p} كما هو`, text: `احتمال الربح ${fmt(r.prob_profit)}٪ والربح اليومي المتوقع ${fmt(r.expected_daily_profit)} أوقية.` };
  }
}
