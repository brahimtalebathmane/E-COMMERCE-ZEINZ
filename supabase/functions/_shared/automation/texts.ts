/**
 * Every automatic text the automation sends to a CUSTOMER, in Arabic and in
 * French (owner brief 2026-12-03, section 1): a chat whose
 * wa_conversations.language is "fr" gets everything in French. No customer
 * text is written inside the logic — only here. Agents' messages stay Arabic
 * (agents.ts). tests/automation-texts.test.ts checks every key has both
 * languages and every button / row title fits WhatsApp's limits.
 */

export type Lang = "ar" | "fr";

/** wa_conversations.language → the language of our automatic messages (Arabic unless clearly French). */
export function langOf(language: string | null | undefined): Lang {
  return (language ?? "").trim().toLowerCase().startsWith("fr") ? "fr" : "ar";
}

export type CustomerTexts = {
  currency: string;
  summaryHeading: string;
  /** 140: the summary sent again after a product was added to the order. */
  summaryUpdated: string;
  /** 140: last line of the updated summary of a confirmed order (no buttons: it stays confirmed). */
  updateConfirmed: string;
  reminder1: string;
  reminder2: string;
  pressConfirm: string;
  /** Interior order summary: where and when it goes (never "1 to 3 days"). */
  interiorDelivery: string;
  /** Nouakchott delivery time, by the time of day (08:00–21:59 / 22:00–23:59 / 00:00–07:59). */
  deliveryDay: string;
  deliveryLateEvening: string;
  deliveryNight: string;
  deliveryFree: (when: string) => string;
  buttons: {
    confirm: string;
    edit: string;
    sayYes: string;
    sayQuestion: string;
    upsellYes: string;
    upsellNo: string;
    cancelYes: string;
    cancelNo: string;
  };
  confirmed: string;
  alreadyConfirmed: string;
  notOpen: string;
  edit: string;
  editAgain: string;
  failed: string;
  upsellDeclined: string;
  upsellAlready: string;
  upsellAdded: (product: string) => string;
  upsellNewTotal: (total: string) => string;
  upsellFreeDelivery: string;
  areaOut: string;
  areaListButton: string;
  areaListSection: string;
  areaListLine: string;
  outsideNouakchott: string;
  districts: string[];
  agentCalling: string;
  cancelQuestion: (code: string, product: string) => string;
  cancelDone: string;
  cancelKept: string;
  cancelAlready: string;
  cancelDelivered: string;
  cancelTeam: string;
  /** Section 12: the usage video's caption. */
  usageVideo: string;
  /** 150: the summary of an order from the customer's location (logic.ts locationSummaryText). */
  locSummaryHeading: string;
  locSummaryUpdated: string;
  locProduct: string;
  locQuantity: string;
  locTotal: string;
  locDelivery: string;
  locFree: string;
  locPlace: string;
  locCity: string;
  locConfirmQuestion: string;
  /** 150: «تعديل الطلب» on a Nouakchott order: a new location or the address in writing. */
  editLocation: string;
  /** 160: the «تعديل الطلب» list (the order keeps its status) and the answer to each row. */
  editMenu: { body: string; button: string; section: string; rows: Record<"place" | "quantity" | "time" | "price" | "mistake", string> };
  editAsk: Record<"place" | "quantity" | "time" | "price" | "mistake", string>;
  /** Section 3: negotiation sentences the tool hands the model word for word. */
  negAskLocation: string;
  /** Nouakchott discount (brief 2026-12-04): the station fee, 100, off; price = the new price with its currency. */
  negDiscount: (discount: string, price: string) => string;
  negInteriorFinal: (price: string) => string;
  negLastPrice: (price: string) => string;
  videoCaption: string;
  /** Interior orders: not paid on delivery (brief 2026-12-04, section 1). Shown on every customer message about one. */
  interiorNotice: string;
  wilaya: string;
  moughataa: string;
  transportCompany: string;
  /** 118: the invoice's caption, the feedback message after it, its two buttons and the two answers. */
  invoiceCaption: (codes: string) => string;
  invoiceFeedback: string;
  feedbackOk: string;
  feedbackProblem: string;
  feedbackThanks: string;
  feedbackAskProblem: string;
};

/** The nine districts, in the order of the list (same order in both languages). */
const DISTRICTS_AR = ["تفرغ زينة", "لكصر", "السبخة", "الميناء", "عرفات", "دار النعيم", "توجنين", "الرياض", "تيارت"];
const DISTRICTS_FR = ["Tevragh Zeina", "Ksar", "Sebkha", "El Mina", "Arafat", "Dar Naim", "Toujounine", "Riyad", "Teyarett"];

export const TEXTS: Record<Lang, CustomerTexts> = {
  ar: {
    currency: "أوقية",
    summaryHeading: "*ملخص طلبك* 📝",
    summaryUpdated: "*ملخص طلبك بعد الإضافة* 📝",
    updateConfirmed: "طلبك ما زال مؤكداً ✅ سيتصل بك المندوب قبل الوصول 📞",
    reminder1: "⏰ *تذكير:* طلبك ينتظر تأكيدك",
    reminder2: "⏰ *تذكير أخير:* طلبك ما زال ينتظر تأكيدك",
    pressConfirm: "اضغط *تأكيد الطلب* ليصلك المندوب",
    interiorDelivery: "سيتم إيصال طلبك إلى محطة النقل خلال ساعات",
    deliveryDay: "خلال ساعة أو ساعتين",
    deliveryLateEvening: "صباح الغد",
    deliveryNight: "صباح اليوم",
    deliveryFree: (when) => `التوصيل مجاني ${when}`,
    buttons: {
      confirm: "تأكيد الطلب ✅",
      edit: "تعديل الطلب",
      sayYes: "نعم، أكّد طلبي",
      sayQuestion: "عندي سؤال",
      upsellYes: "نعم، أضفه لطلبي",
      upsellNo: "لا شكراً",
      cancelYes: "نعم، ألغِ طلبي",
      cancelNo: "لا، أريده",
    },
    confirmed: "تم تأكيد طلبك ✅\nسيتصل بك المندوب قبل الوصول 📞",
    alreadyConfirmed: "طلبك مؤكد بالفعل 👍\nسيتصل بك المندوب قبل الوصول 📞",
    notOpen: "هذا الطلب لم يعد مفتوحاً. لأي سؤال، راسلنا هنا وسيرد عليك فريقنا 🌷",
    edit: "حسناً 👍 سيتواصل معك أحد أعضاء فريقنا لتعديل طلبك.",
    editAgain: "طلب التعديل مسجّل، سيتواصل معك فريقنا قريباً 👍",
    failed: "شكراً لك، سيتواصل معك أحد أعضاء فريقنا لتأكيد طلبك 🌷",
    upsellDeclined: "حسناً، شكراً لك 🌷",
    upsellAlready: "تم تسجيل ردك سابقاً 👍",
    upsellAdded: (p) => `تمت إضافة *${p}* إلى طلبك ✅`,
    upsellNewTotal: (t) => `💰 المجموع الجديد: *${t} أوقية*`,
    upsellFreeDelivery: "🚚 التوصيل مجاني مع طلبك",
    areaOut: "اكتب من فضلك اسم مقاطعتك أو مدينتك 📍",
    areaListButton: "اختر مقاطعتك",
    areaListSection: "المقاطعات",
    areaListLine: "*لتأكيد طلبك، اختر مقاطعتك من القائمة 👇 أو أرسل موقعك 📍*",
    outsideNouakchott: "خارج نواكشوط",
    districts: DISTRICTS_AR,
    agentCalling: "المندوب يحاول الاتصال بك، رد عليه من فضلك 📞",
    cancelQuestion: (code, p) => `هل تريد إلغاء طلبك${code ? ` #${code}` : ""} (${p})؟`,
    cancelDone: "تم إلغاء طلبك ✅\nإذا احتجت أي شيء، راسلنا هنا 🌷",
    cancelKept: "حسناً 👍 طلبك قائم، وسيتصل بك المندوب قبل الوصول 📞",
    cancelAlready: "هذا الطلب ملغى بالفعل 👍",
    cancelDelivered: "طلبك سُلّم بالفعل، سيتواصل معك فريقنا 🌷",
    cancelTeam: "حسناً 👍 سيتواصل معك أحد أعضاء فريقنا بخصوص طلبك.",
    usageVideo: "طريقة الاستخدام",
    locSummaryHeading: "ملخص طلبك 🧾",
    locSummaryUpdated: "ملخص طلبك بعد التعديل 🧾",
    locProduct: "المنتج",
    locQuantity: "الكمية",
    locTotal: "السعر الإجمالي",
    locDelivery: "التوصيل",
    locFree: "مجاني",
    locPlace: "موقع التوصيل",
    locCity: "نواكشوط",
    locConfirmQuestion: "هل تؤكد الطلب؟",
    editLocation:
      "حسناً 👍 لتغيير موقع التوصيل، أرسل موقعك الجديد 📍 مباشرة أو اكتب عنوانك.\nولأي تعديل آخر، اكتبه هنا وسيتواصل معك فريقنا.",
    editMenu: {
      body: "ما الذي تريد تعديله في طلبك؟",
      button: "اختر",
      section: "تعديل الطلب",
      rows: { place: "المكان", quantity: "الكمية", time: "وقت التوصيل", price: "السعر", mistake: "ضغطت بالخطأ" },
    },
    editAsk: {
      place: "حسناً 👍 أرسل موقعك الجديد 📍 مباشرة أو اكتب اسم الحي والعنوان.",
      quantity: "حسناً 👍 كم قطعة تريد؟",
      time: "حسناً 👍 متى يناسبك التوصيل؟ اكتب اليوم والوقت.",
      price: "حسناً 👍 اكتب لنا ما تريد بخصوص السعر.",
      mistake: "لا بأس 👍 طلبك باقٍ كما هو.",
    },
    negAskLocation: "أين أنت؟ في نواكشوط أم في الداخل؟ حتى أعرف هل أستطيع أن أخفض لك السعر",
    negDiscount: (d, p) => `بما أنك في نواكشوط، سنخصم لك رسوم محطة النقل ${d}، فيصبح السعر ${p}`,
    negInteriorFinal: (p) => `التوصيل إليك مجاني، ونحن من يدفع رسوم محطة النقل عنك، لذلك ${p} هو السعر النهائي 🙏`,
    negLastPrice: (p) => `هذا آخر سعر: ${p} 🙏`,
    videoCaption: "طريقة الاستخدام",
    interiorNotice:
      "تنبيه: الدفع ليس عند الاستلام. نرسل طلبك عبر شركة النقل. يتصل بك المندوب عند وصوله للمحطة ويرسل لك وصل شركة النقل، وتدفع عبر التطبيقات والطرد ما زال عند مندوبنا في المحطة.",
    wilaya: "الولاية",
    moughataa: "المقاطعة",
    transportCompany: "شركة النقل",
    invoiceCaption: (codes) => `فاتورة طلبكم ${codes} من متجر زينة`,
    invoiceFeedback:
      "شكراً لثقتكم في متجر زينة 🌿\n" +
      "نتمنى أن يكون طلبكم قد وصلكم بخير، وتجدون فاتورتكم أعلاه.\n" +
      "يهمنا رأيكم في طريقة تعاملنا معكم وفي جودة منتجنا.\n" +
      "وإذا واجهتم أي مشكلة في المنتج فتواصلوا معنا مباشرة على هذا الرقم أو على 33713957، ونحن نضمن لكم حقكم كاملاً.",
    feedbackOk: "راضٍ عن الخدمة 👍",
    feedbackProblem: "عندي مشكلة",
    feedbackThanks: "شكراً لكم 🌿 يسعدنا رضاكم، ونحن في خدمتكم دائماً.",
    feedbackAskProblem:
      "نعتذر عن ذلك 🙏\nاكتبوا لنا المشكلة بالتفصيل هنا، ويمكنكم إرسال صورة أو فيديو للمنتج، وسيتواصل معكم فريقنا قريباً.",
  },
  fr: {
    currency: "MRU",
    summaryHeading: "*Récapitulatif de votre commande* 📝",
    summaryUpdated: "*Votre commande après l'ajout* 📝",
    updateConfirmed: "Votre commande reste confirmée ✅ Le livreur vous appellera avant d'arriver 📞",
    reminder1: "⏰ *Rappel :* votre commande attend votre confirmation",
    reminder2: "⏰ *Dernier rappel :* votre commande attend toujours votre confirmation",
    pressConfirm: "Appuyez sur *Confirmer* pour recevoir le livreur",
    interiorDelivery: "Votre commande sera déposée à la gare de transport dans quelques heures",
    deliveryDay: "dans une à deux heures",
    deliveryLateEvening: "demain matin",
    deliveryNight: "ce matin",
    deliveryFree: (when) => `Livraison gratuite ${when}`,
    buttons: {
      confirm: "Confirmer ✅",
      edit: "Modifier",
      sayYes: "Oui, je confirme",
      sayQuestion: "J'ai une question",
      upsellYes: "Oui, ajoutez-le",
      upsellNo: "Non merci",
      cancelYes: "Oui, annulez",
      cancelNo: "Non, je la garde",
    },
    confirmed: "Votre commande est confirmée ✅\nLe livreur vous appelle avant d'arriver 📞",
    alreadyConfirmed: "Votre commande est déjà confirmée 👍\nLe livreur vous appelle avant d'arriver 📞",
    notOpen: "Cette commande n'est plus ouverte. Pour toute question, écrivez-nous ici, notre équipe vous répondra 🌷",
    edit: "D'accord 👍 Un membre de notre équipe vous contacte pour modifier votre commande.",
    editAgain: "Votre demande de modification est notée, notre équipe vous contacte bientôt 👍",
    failed: "Merci, un membre de notre équipe vous contacte pour confirmer votre commande 🌷",
    upsellDeclined: "D'accord, merci 🌷",
    upsellAlready: "Votre réponse est déjà enregistrée 👍",
    upsellAdded: (p) => `*${p}* est ajouté à votre commande ✅`,
    upsellNewTotal: (t) => `💰 Nouveau total : *${t} MRU*`,
    upsellFreeDelivery: "🚚 Livraison gratuite, avec votre commande",
    areaOut: "Écrivez le nom de votre moughataa ou de votre ville 📍",
    areaListButton: "Votre quartier",
    areaListSection: "Quartiers",
    areaListLine: "*Pour confirmer, choisissez votre quartier dans la liste 👇 ou envoyez votre position 📍*",
    outsideNouakchott: "Hors Nouakchott",
    districts: DISTRICTS_FR,
    agentCalling: "Le livreur essaie de vous appeler, merci de lui répondre 📞",
    cancelQuestion: (code, p) => `Voulez-vous annuler votre commande${code ? ` #${code}` : ""} (${p}) ?`,
    cancelDone: "Votre commande est annulée ✅\nSi vous avez besoin de quoi que ce soit, écrivez-nous ici 🌷",
    cancelKept: "D'accord 👍 Votre commande est maintenue, le livreur vous appelle avant d'arriver 📞",
    cancelAlready: "Cette commande est déjà annulée 👍",
    cancelDelivered: "Votre commande a déjà été livrée, notre équipe vous contacte 🌷",
    cancelTeam: "D'accord 👍 Un membre de notre équipe vous contacte au sujet de votre commande.",
    usageVideo: "Mode d'emploi",
    locSummaryHeading: "Récapitulatif de votre commande 🧾",
    locSummaryUpdated: "Votre commande après modification 🧾",
    locProduct: "Produit",
    locQuantity: "Quantité",
    locTotal: "Prix total",
    locDelivery: "Livraison",
    locFree: "gratuite",
    locPlace: "Lieu de livraison",
    locCity: "Nouakchott",
    locConfirmQuestion: "Confirmez-vous la commande ?",
    editLocation:
      "D'accord 👍 Pour changer le lieu de livraison, envoyez directement votre nouvelle position 📍 ou écrivez votre adresse.\nPour toute autre modification, écrivez-la ici, notre équipe vous contacte.",
    editMenu: {
      body: "Que souhaitez-vous modifier dans votre commande ?",
      button: "Choisir",
      section: "Modifier la commande",
      rows: { place: "Le lieu", quantity: "La quantité", time: "L'heure de livraison", price: "Le prix", mistake: "Appuyé par erreur" },
    },
    editAsk: {
      place: "D'accord 👍 Envoyez directement votre nouvelle position 📍 ou écrivez le quartier et l'adresse.",
      quantity: "D'accord 👍 Combien de pièces souhaitez-vous ?",
      time: "D'accord 👍 Quand la livraison vous convient-elle ? Écrivez le jour et l'heure.",
      price: "D'accord 👍 Écrivez-nous ce que vous souhaitez au sujet du prix.",
      mistake: "Pas de souci 👍 Votre commande reste telle quelle.",
    },
    negAskLocation: "Où êtes-vous ? À Nouakchott ou à l'intérieur du pays ? Pour savoir si je peux vous baisser le prix",
    negDiscount: (d, p) => `Comme vous êtes à Nouakchott, nous vous retirons les frais de la gare de transport, ${d}, le prix devient donc ${p}`,
    negInteriorFinal: (p) => `La livraison chez vous est gratuite et c'est nous qui payons les frais de la gare de transport, donc ${p} est le prix final 🙏`,
    negLastPrice: (p) => `C'est notre dernier prix : ${p} 🙏`,
    videoCaption: "Mode d'emploi",
    interiorNotice:
      "Attention : le paiement ne se fait pas à la livraison. Nous envoyons votre commande par la société de transport. Notre livreur vous appelle à son arrivée à la gare et vous envoie le reçu de la société de transport ; vous payez par les applications pendant que le colis est encore chez notre livreur à la gare.",
    wilaya: "Wilaya",
    moughataa: "Moughataa",
    transportCompany: "Société de transport",
    invoiceCaption: (codes) => `Facture de votre commande ${codes} — boutique Zeina`,
    invoiceFeedback:
      "Merci pour votre confiance en la boutique Zeina 🌿\n" +
      "Nous espérons que votre commande vous est bien parvenue, vous trouverez votre facture ci-dessus.\n" +
      "Votre avis sur notre service et la qualité de notre produit compte beaucoup pour nous.\n" +
      "En cas de problème avec le produit, contactez-nous directement sur ce numéro ou au 33713957 : nous vous garantissons entièrement vos droits.",
    feedbackOk: "Satisfait 👍",
    feedbackProblem: "J'ai un problème",
    feedbackThanks: "Merci beaucoup 🌿 Votre satisfaction nous fait plaisir, nous restons à votre service.",
    feedbackAskProblem:
      "Nous en sommes désolés 🙏\nDécrivez-nous le problème en détail ici (vous pouvez envoyer une photo ou une vidéo du produit). Notre équipe vous contacte très bientôt.",
  },
};

export function t(lang: Lang): CustomerTexts {
  return TEXTS[lang] ?? TEXTS.ar;
}
