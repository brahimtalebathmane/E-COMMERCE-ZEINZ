// Submits the app's WhatsApp templates for review through the wa-send Edge
// Function (which holds the provider key). Reads NEXT_PUBLIC_SUPABASE_URL and
// SUPABASE_SERVICE_ROLE_KEY from .env (never printed).
//   node scripts/submit-whatsapp-templates.mjs [envFile] [name ...]
// Prints one line per template: name → status (or the provider's error).
import fs from "node:fs";
import util from "node:util";

const [envFile = ".env", ...only] = process.argv.slice(2);
const env = util.parseEnv(fs.readFileSync(envFile, "utf8"));
const base = (env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/$/, "");
const key = env.SUPABASE_SERVICE_ROLE_KEY || "";
if (!base || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing in " + envFile);

// Sample image for the marketing templates' image header (a product photo from our public bucket).
const SAMPLE_IMAGE =
  "https://ultlrcfsamyekgeerqcv.supabase.co/storage/v1/object/public/public-assets/products/1790311742359-935aa62d-6b4f-4edd-a05d-e99c8ac59ef6.jpg";
const STOP_FOOTER = "للتوقف عن تلقي العروض اضغط الزر أدناه";
const STOP_BUTTON = "إيقاف العروض";

export const TEMPLATES = [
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

for (const template of TEMPLATES.filter((t) => !only.length || only.includes(t.name))) {
  const res = await fetch(`${base}/functions/v1/wa-send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "template_create", template }),
  });
  const json = await res.json().catch(() => ({}));
  const r = json.result;
  console.log(
    `${template.name} (${template.category}) → ` +
      (res.ok && r?.ok ? `${r.status}${r.reason ? ` (${r.reason})` : ""}` : `ERROR ${res.status} ${r?.error ?? json.error ?? ""}`),
  );
}
