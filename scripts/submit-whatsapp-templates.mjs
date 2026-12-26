// Submits the app's WhatsApp templates for review through the wa-send Edge
// Function (which holds the provider key). Reads NEXT_PUBLIC_SUPABASE_URL and
// SUPABASE_SERVICE_ROLE_KEY from .env (never printed).
//   node scripts/submit-whatsapp-templates.mjs [envFile] [name ...]
// Prints one line per template: name → status (or the provider's error).
import fs from "node:fs";
import util from "node:util";

//   node scripts/submit-whatsapp-templates.mjs --print [name ...]
// prints the definitions as JSON (no request), e.g. to submit them from SQL with pg_net.
const args = process.argv.slice(2);
const printOnly = args[0] === "--print";
const [envFile = ".env", ...only] = printOnly ? [".env", ...args.slice(1)] : args;

// Sample image for the marketing templates' image header (a product photo from our public bucket).
const SAMPLE_IMAGE =
  "https://ultlrcfsamyekgeerqcv.supabase.co/storage/v1/object/public/public-assets/products/1790311742359-935aa62d-6b4f-4edd-a05d-e99c8ac59ef6.jpg";
const STOP_FOOTER = "للتوقف عن تلقي العروض اضغط الزر أدناه";
const STOP_BUTTON = "إيقاف العروض";

// 141: sample video for the video header (a product's usage video, H.264 MP4 in our public bucket).
const SAMPLE_VIDEO =
  "https://ultlrcfsamyekgeerqcv.supabase.co/storage/v1/object/public/public-assets/usage-videos/598762ef-d605-4ae2-9a75-eea0c2238955/1796817007169.mp4";
// 141: promo templates — QUICK_REPLY «اطلب الآن» then «لست مهتمًا» (the order matters: the app finds them by text).
const PROMO_FOOTER_AR = "متجر زينة - نواكشوط";
const PROMO_FOOTER_FR = "Boutique Zeina - Nouakchott";
const PROMO_BUTTONS_AR = ["اطلب الآن", "لست مهتمًا"];
const PROMO_BUTTONS_FR = ["Commander", "Pas intéressé"];
const PROMO_EXAMPLES_AR = ["عائشة", "جهاز المساج", "يريح العضلات بعد يوم طويل", "950"];
const PROMO_EXAMPLES_FR = ["Aïcha", "Pistolet de massage", "Détend les muscles après une longue journée", "950"];

/*
 * 142: free-text offers. The team writes the whole offer (1 to 3 paragraphs, its own price
 * inside) and the program picks the template with that many paragraphs. No customer name.
 * Meta refuses a body that starts or ends with a variable, so one fixed line opens it and
 * one fixed line closes it; the buttons are the promo buttons.
 */
const OFFER_EXAMPLES_AR = [
  "جهاز المساج الجديد يريح العضلات بعد يوم طويل، بست سرعات وبطارية تدوم أسبوعاً كاملاً.",
  "السعر اليوم 950 أوقية فقط بدل 1200 أوقية، والتوصيل مجاني داخل نواكشوط.",
  "الكمية محدودة، والدفع عند الاستلام مع ضمان الاسترجاع.",
];
const OFFER_EXAMPLES_FR = [
  "Le nouveau pistolet de massage détend les muscles après une longue journée, avec six vitesses et une batterie d'une semaine.",
  "Aujourd'hui seulement 950 MRU au lieu de 1200 MRU, livraison gratuite à Nouakchott.",
  "Quantité limitée, paiement à la livraison avec garantie de retour.",
];
const OFFER_OPEN = { ar: "🎁 عرض خاص من متجر زينة", fr: "🎁 Offre spéciale de la Boutique Zeina" };
const OFFER_CLOSE = {
  ar: "للطلب اضغط «اطلب الآن» وسنكمل معك طلبك هنا في المحادثة.",
  fr: "Pour commander, appuyez sur « Commander » et nous finalisons votre commande ici.",
};

function offerTemplate(kind, paragraphs, language) {
  const examples = language === "fr" ? OFFER_EXAMPLES_FR : OFFER_EXAMPLES_AR;
  const vars = Array.from({ length: paragraphs }, (_, i) => `{{${i + 1}}}`);
  return {
    name: `zeinz_offer_${kind}_${paragraphs}`,
    language,
    category: "MARKETING",
    ...(kind === "video" ? { headerVideoExampleUrl: SAMPLE_VIDEO } : { headerImageExampleUrl: SAMPLE_IMAGE }),
    body: [OFFER_OPEN[language], ...vars, OFFER_CLOSE[language]].join("\n\n"),
    // One paragraph: the whole sample in it.
    bodyExamples: paragraphs === 1 ? [examples.join(" ")] : paragraphs === 2 ? [examples[0], `${examples[1]} ${examples[2]}`] : examples,
    footer: language === "fr" ? PROMO_FOOTER_FR : PROMO_FOOTER_AR,
    quickReplies: language === "fr" ? PROMO_BUTTONS_FR : PROMO_BUTTONS_AR,
  };
}

const OFFER_TEMPLATES = ["video", "image"].flatMap((kind) =>
  [1, 2, 3].flatMap((n) => ["ar", "fr"].map((language) => offerTemplate(kind, n, language))),
);

/*
 * 146: image header + three buttons «اطلب الآن» / «شاهد الفيديو» / «لست مهتمًا». The offer
 * text shortened: the price and cash on delivery in the first two lines, then the team's
 * text ({{2}}, one paragraph). «شاهد الفيديو» makes the bot send the campaign video.
 */
const IMGVID_BUTTONS = { ar: ["اطلب الآن", "شاهد الفيديو", "لست مهتمًا"], fr: ["Commander", "Voir la vidéo", "Pas intéressé"] };
const IMGVID_BODY = {
  ar: "💰 السعر: *{{1}}*\n🚚 الدفع عند الاستلام\n\n{{2}}\n\nللطلب اضغط «اطلب الآن»، ولمشاهدة المنتج اضغط «شاهد الفيديو».",
  fr: "💰 Prix : *{{1}}*\n🚚 Paiement à la livraison\n\n{{2}}\n\nPour commander, appuyez sur « Commander ». Pour voir le produit, appuyez sur « Voir la vidéo ».",
};
const IMGVID_EXAMPLES = {
  ar: ["950 أوقية", "جهاز المساج الجديد يريح العضلات بعد يوم طويل، بست سرعات وبطارية تدوم أسبوعاً. الكمية محدودة."],
  fr: ["950 MRU", "Le nouveau pistolet de massage détend les muscles après une longue journée, six vitesses, batterie d'une semaine. Quantité limitée."],
};
const IMGVID_TEMPLATES = ["ar", "fr"].map((language) => ({
  name: "zeinz_offer_imgvid",
  language,
  category: "MARKETING",
  headerImageExampleUrl: SAMPLE_IMAGE,
  body: IMGVID_BODY[language],
  bodyExamples: IMGVID_EXAMPLES[language],
  footer: language === "fr" ? PROMO_FOOTER_FR : PROMO_FOOTER_AR,
  quickReplies: IMGVID_BUTTONS[language],
}));

export const TEMPLATES = [
  ...IMGVID_TEMPLATES,
  ...OFFER_TEMPLATES,
  {
    name: "zeinz_promo_video",
    language: "ar",
    category: "MARKETING",
    headerVideoExampleUrl: SAMPLE_VIDEO,
    body:
      "مرحبًا {{1}} 👋\n\nشاهد في هذا الفيديو *{{2}}* كما هو على الحقيقة.\n\n✅ {{3}}\n💰 السعر: *{{4}} أوقية*\n🚚 التوصيل مجاني داخل نواكشوط\n\nاضغط «اطلب الآن» وسنكمل معك الطلب هنا في المحادثة.",
    bodyExamples: PROMO_EXAMPLES_AR,
    footer: PROMO_FOOTER_AR,
    quickReplies: PROMO_BUTTONS_AR,
  },
  {
    name: "zeinz_promo_video",
    language: "fr",
    category: "MARKETING",
    headerVideoExampleUrl: SAMPLE_VIDEO,
    body:
      "Bonjour {{1}} 👋\n\nDécouvrez *{{2}}* en vidéo, tel qu'il est vraiment.\n\n✅ {{3}}\n💰 Prix : *{{4}} MRU*\n🚚 Livraison gratuite à Nouakchott\n\nAppuyez sur « Commander » et nous finalisons votre commande ici.",
    bodyExamples: PROMO_EXAMPLES_FR,
    footer: PROMO_FOOTER_FR,
    quickReplies: PROMO_BUTTONS_FR,
  },
  {
    name: "zeinz_promo_image",
    language: "ar",
    category: "MARKETING",
    headerImageExampleUrl: SAMPLE_IMAGE,
    body:
      "مرحبًا {{1}} 👋\n\nاخترنا لك من متجر زينة: *{{2}}*\n\n✅ {{3}}\n💰 السعر: *{{4}} أوقية*\n🚚 التوصيل مجاني داخل نواكشوط\n\nهل تريده؟ اضغط «اطلب الآن» وسنكمل معك الطلب هنا في المحادثة.",
    bodyExamples: PROMO_EXAMPLES_AR,
    footer: PROMO_FOOTER_AR,
    quickReplies: PROMO_BUTTONS_AR,
  },
  {
    name: "zeinz_promo_image",
    language: "fr",
    category: "MARKETING",
    headerImageExampleUrl: SAMPLE_IMAGE,
    body:
      "Bonjour {{1}} 👋\n\nNotre sélection pour vous chez Zeina : *{{2}}*\n\n✅ {{3}}\n💰 Prix : *{{4}} MRU*\n🚚 Livraison gratuite à Nouakchott\n\nIl vous plaît ? Appuyez sur « Commander » et nous finalisons votre commande ici.",
    bodyExamples: PROMO_EXAMPLES_FR,
    footer: PROMO_FOOTER_FR,
    quickReplies: PROMO_BUTTONS_FR,
  },
  {
    name: "zeinz_order_received",
    language: "ar",
    category: "UTILITY",
    body:
      "مرحبا {{1}}،\nشكرا لطلبك من زينة. لقد استلمنا طلبك:\n{{2}}\nالمبلغ عند الاستلام: {{3}} أوقية.\nسيتصل بك أحد أفراد فريقنا قريبا لتأكيد الطلب وموعد التوصيل. التوصيل مجاني.",
    bodyExamples: ["عائشة", "ساعة ذكية × 1", "1500"],
  },
  {
    name: "zeinz_order_no_answer",
    language: "ar",
    category: "UTILITY",
    body:
      "مرحبا {{1}}،\nحاولنا الاتصال بك لتأكيد طلبك ({{2}}) ولم نتمكن من الوصول إليك.\nيرجى الرد على هذه الرسالة أو إخبارنا بالوقت المناسب للاتصال بك.",
    bodyExamples: ["عائشة", "ساعة ذكية"],
  },
  {
    name: "zeinz_new_product",
    language: "ar",
    category: "MARKETING",
    headerImageExampleUrl: SAMPLE_IMAGE,
    body:
      "مرحبا {{1}}،\nوصلنا منتج جديد في زينة: {{2}}\nالسعر: {{3}} أوقية، والتوصيل مجاني.\nللطلب أرسل لنا كلمة «أريد» في هذه المحادثة.",
    bodyExamples: ["عائشة", "ساعة ذكية", "1500"],
    footer: STOP_FOOTER,
    quickReplies: [STOP_BUTTON],
  },
  {
    name: "zeinz_special_offer",
    language: "ar",
    category: "MARKETING",
    headerImageExampleUrl: SAMPLE_IMAGE,
    body:
      "مرحبا {{1}}،\nعرض خاص لفترة محدودة على {{2}}:\nبدلا من {{3}} أوقية، الآن {{4}} أوقية فقط، مع توصيل مجاني.\nللطلب رد على هذه الرسالة.",
    bodyExamples: ["عائشة", "ساعة ذكية", "2000", "1500"],
    footer: STOP_FOOTER,
    quickReplies: [STOP_BUTTON],
  },
];

const selected = TEMPLATES.filter((t) => !only.length || only.includes(t.name));
if (printOnly) {
  console.log(JSON.stringify(selected));
  process.exit(0);
}
const env = util.parseEnv(fs.readFileSync(envFile, "utf8"));
const base = (env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/$/, "");
const key = env.SUPABASE_SERVICE_ROLE_KEY || "";
if (!base || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing in " + envFile);

for (const template of selected) {
  const res = await fetch(`${base}/functions/v1/wa-send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "template_create", template }),
  });
  const json = await res.json().catch(() => ({}));
  const r = json.result;
  console.log(
    `${template.name} [${template.language}] (${template.category}) → ` +
      (res.ok && r?.ok ? `${r.status}${r.reason ? ` (${r.reason})` : ""}` : `ERROR ${res.status} ${r?.error ?? json.error ?? ""}`),
  );
}
