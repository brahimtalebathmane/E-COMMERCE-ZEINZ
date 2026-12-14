/**
 * 118: the customer's invoice (A4 PDF, Arabic or French), black / white / green.
 *
 * pdf-lib places glyphs but knows nothing about Arabic: the letters are joined
 * by fontkit (the font's own shaping tables), and the right-to-left order is
 * done here — a line is cut into runs of one direction (bidiRuns), each run is
 * drawn at its place from the right. Numbers, phones and Latin words stay
 * left-to-right inside an Arabic line.
 *
 * Loaded only when an invoice is built (dynamic import in invoice.ts): the bot's
 * ordinary runs never pay for it.
 */
import fontkit from "npm:@pdf-lib/fontkit@1.1.1";
import { PDFDocument, rgb, type PDFFont, type PDFPage, type RGB } from "npm:pdf-lib@1.17.1";
import { FONT_BOLD_B64, FONT_REGULAR_B64, LOGO_PNG_B64 } from "./invoice-assets.ts";
import type { InvoiceData } from "./invoice.ts";

const BLACK = rgb(0.07, 0.07, 0.07);
const GREY = rgb(0.42, 0.44, 0.43);
const LINE = rgb(0.86, 0.88, 0.87);
const SOFT = rgb(0.945, 0.975, 0.95);
const WHITE = rgb(1, 1, 1);
/** BRAND_COLOR (#006B0C) and the green of the logo. */
const GREEN = rgb(0, 0x6b / 255, 0x0c / 255);
const LOGO_GREEN = rgb(0.016, 0.73, 0.008);

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const M = 42;
const RIGHT = PAGE_W - M;
const CONTENT = PAGE_W - 2 * M;

const L = {
  ar: {
    title: "فاتورة",
    number: "رقم الفاتورة",
    order: "رقم الطلب",
    orders: "أرقام الطلبات",
    date: "تاريخ التسليم",
    billedTo: "الزبون",
    delivery: "التوصيل",
    area: "المنطقة",
    wilaya: "الولاية",
    moughataa: "المقاطعة",
    company: "شركة النقل",
    product: "المنتج",
    qty: "الكمية",
    unit: "سعر الوحدة",
    amount: "المبلغ",
    total: "المجموع الكلي",
    payment: "طريقة الدفع",
    cash: "الدفع عند الاستلام",
    wallet: "محفظة إلكترونية",
    contact: "للتواصل والاستفسار (واتساب واتصال)",
    thanks: "شكراً لثقتكم في متجر زينة",
    warranty: "إذا واجهتم أي مشكلة في المنتج فتواصلوا معنا، ونحن نضمن لكم حقكم كاملاً.",
    currency: "أوقية",
  },
  fr: {
    title: "FACTURE",
    number: "N° de facture",
    order: "N° de commande",
    orders: "N° des commandes",
    date: "Date de livraison",
    billedTo: "Client",
    delivery: "Livraison",
    area: "Zone",
    wilaya: "Wilaya",
    moughataa: "Moughataa",
    company: "Transporteur",
    product: "Produit",
    qty: "Qté",
    unit: "Prix unitaire",
    amount: "Montant",
    total: "Total",
    payment: "Mode de paiement",
    cash: "Paiement à la livraison",
    wallet: "Portefeuille mobile",
    contact: "Contact (WhatsApp et appel)",
    thanks: "Merci pour votre confiance en la boutique Zeina",
    warranty: "En cas de problème avec le produit, contactez-nous : nous vous garantissons entièrement vos droits.",
    currency: "MRU",
  },
} as const;

function bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

// --------------------------------------------------------------------- bidi

type Run = { text: string; rtl: boolean };

const ARABIC = /[؀-ٟ٪-ۯۺ-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/;
const LTR = /[A-Za-z0-9À-ɏ٠-٩۰-۹]/;
const MIRROR: Record<string, string> = { "(": ")", ")": "(", "[": "]", "]": "[", "«": "»", "»": "«", "<": ">", ">": "<" };

/**
 * A line as runs of one direction, in reading order of `base`. Neutral signs go
 * with their two neighbours when these agree, else with the line; a sign glued
 * to a number or a Latin word ("#A17", "+222", "5%") stays with it.
 */
export function bidiRuns(line: string, base: "rtl" | "ltr"): Run[] {
  const chars = Array.from(line);
  const dir: Array<boolean | null> = chars.map((c) => (ARABIC.test(c) ? true : LTR.test(c) ? false : null));
  chars.forEach((c, i) => {
    if (dir[i] === null && /[#+\-@]/.test(c) && dir[i + 1] === false && dir[i - 1] !== true) dir[i] = false;
    else if (dir[i] === null && c === "%" && dir[i - 1] === false) dir[i] = false;
  });
  const strong = [...dir];
  for (let i = 0; i < chars.length; i += 1) {
    if (dir[i] !== null) continue;
    let a = i - 1;
    while (a >= 0 && strong[a] === null) a -= 1;
    let b = i + 1;
    while (b < chars.length && strong[b] === null) b += 1;
    const before = a >= 0 ? strong[a] : base === "rtl";
    const after = b < chars.length ? strong[b] : base === "rtl";
    dir[i] = before === after ? before : base === "rtl";
  }
  const runs: Run[] = [];
  chars.forEach((c, i) => {
    const rtl = dir[i] === true;
    const last = runs[runs.length - 1];
    const ch = rtl ? MIRROR[c] ?? c : c;
    if (last && last.rtl === rtl) last.text += ch;
    else runs.push({ text: ch, rtl });
  });
  return runs;
}

// ------------------------------------------------------------------- drawing

type Fonts = { regular: PDFFont; bold: PDFFont; chars: Set<number> };

/** Emoji, control signs and letters the font has no shape for are dropped (a WhatsApp name often has some). */
function clean(text: string, fonts: Fonts): string {
  return Array.from(text.normalize("NFC").replace(/[​-‏‪-‮⁠-⁩️]/g, "").replace(/\s+/g, " "))
    .filter((c) => c === " " || fonts.chars.has(c.codePointAt(0)!))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

class Pen {
  constructor(
    readonly doc: PDFDocument,
    readonly fonts: Fonts,
    readonly rtl: boolean,
    public page: PDFPage,
  ) {}

  private runs(text: string): Run[] {
    return bidiRuns(text, this.rtl ? "rtl" : "ltr");
  }

  width(text: string, size: number, bold = false): number {
    const f = bold ? this.fonts.bold : this.fonts.regular;
    return this.runs(clean(text, this.fonts)).reduce((w, r) => w + f.widthOfTextAtSize(r.text, size), 0);
  }

  /** Draws one line; `x` is its left edge, right edge or centre. */
  text(raw: string, x: number, y: number, o: { size?: number; bold?: boolean; color?: RGB; align?: "left" | "right" | "center" } = {}): void {
    const text = clean(raw, this.fonts);
    if (!text) return;
    const size = o.size ?? 10.5;
    const font = o.bold ? this.fonts.bold : this.fonts.regular;
    const width = this.width(text, size, o.bold);
    const left = o.align === "right" ? x - width : o.align === "center" ? x - width / 2 : x;
    let cursor = this.rtl ? left + width : left;
    for (const r of this.runs(text)) {
      const w = font.widthOfTextAtSize(r.text, size);
      if (this.rtl) cursor -= w;
      this.page.drawText(r.text, { x: cursor, y, size, font, color: o.color ?? BLACK });
      if (!this.rtl) cursor += w;
    }
  }

  wrap(raw: string, size: number, max: number, bold = false): string[] {
    const words = clean(raw, this.fonts).split(" ").filter(Boolean);
    const lines: string[] = [];
    let line = "";
    for (const w of words) {
      const next = line ? `${line} ${w}` : w;
      if (line && this.width(next, size, bold) > max) {
        lines.push(line);
        line = w;
      } else line = next;
    }
    if (line) lines.push(line);
    return lines.length ? lines : ["—"];
  }
}

const money = (n: number): string => {
  const [i, d] = (Math.round(n * 100) / 100).toFixed(2).split(".");
  return `${i.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${d === "00" ? "" : `.${d}`}`;
};

/** 2026-12-14T… → "14/12/2026" (Nouakchott = UTC). */
const day = (iso: string | null): string => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? "");
  return m ? `${m[3]}/${m[2]}/${m[1]}` : "—";
};

/** "+22236123456" → "+222 36 12 34 56". */
const phone = (raw: string | null): string => {
  const d = (raw ?? "").replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("222")) return `+222 ${d.slice(3).replace(/(\d{2})(?=\d)/g, "$1 ")}`;
  return d ? `+${d}` : "—";
};

export async function buildInvoicePdf(data: InvoiceData): Promise<Uint8Array> {
  const t = L[data.lang];
  const rtl = data.lang === "ar";
  const currency = data.currency === "MRU" ? t.currency : data.currency;

  const doc = await PDFDocument.create();
  // deno-lint-ignore no-explicit-any
  doc.registerFontkit(fontkit as any);
  const regular = await doc.embedFont(bytes(FONT_REGULAR_B64), { subset: false });
  const bold = await doc.embedFont(bytes(FONT_BOLD_B64), { subset: false });
  const fonts: Fonts = { regular, bold, chars: new Set(regular.getCharacterSet()) };
  const logo = await doc.embedPng(bytes(LOGO_PNG_B64));
  doc.setTitle(`Facture ${data.number}`);
  doc.setAuthor("Zeina");
  doc.setCreationDate(new Date());

  const pen = new Pen(doc, fonts, rtl, doc.addPage([PAGE_W, PAGE_H]));
  /** The reading-start edge of the page, and its other edge. */
  const start = rtl ? RIGHT : M;
  const startAlign = rtl ? ("right" as const) : ("left" as const);
  const endAlign = rtl ? ("left" as const) : ("right" as const);
  const end = rtl ? M : RIGHT;
  /** A position measured from the reading-start edge. */
  const at = (d: number) => (rtl ? RIGHT - d : M + d);

  const band = (p: PDFPage) => {
    p.drawRectangle({ x: 0, y: PAGE_H - 10, width: PAGE_W, height: 10, color: BLACK });
    p.drawRectangle({ x: 0, y: PAGE_H - 13, width: PAGE_W, height: 3, color: LOGO_GREEN });
  };
  band(pen.page);

  // ---------------------------------------------------------------- header
  const logoW = 118;
  const logoH = (logo.height / logo.width) * logoW;
  pen.page.drawImage(logo, { x: rtl ? RIGHT - logoW : M, y: PAGE_H - 42 - logoH, width: logoW, height: logoH });
  pen.text(t.title, end, PAGE_H - 66, { size: 30, bold: true, align: endAlign });
  pen.text(data.number, end, PAGE_H - 88, { size: 13, bold: true, color: GREEN, align: endAlign });

  // ------------------------------------------------------- number / order / date
  let y = PAGE_H - 152;
  const codes = data.codes.map((c) => `#${c}`).join(rtl ? "، " : ", ");
  const cells: Array<[string, string]> = [
    [t.number, data.number],
    [data.codes.length > 1 ? t.orders : t.order, codes || "—"],
    [t.date, day(data.deliveredAt)],
  ];
  pen.page.drawRectangle({ x: M, y: y - 30, width: CONTENT, height: 50, color: SOFT });
  pen.page.drawRectangle({ x: rtl ? RIGHT - 3 : M, y: y - 30, width: 3, height: 50, color: GREEN });
  cells.forEach(([label, value], i) => {
    const x = at(18 + i * (CONTENT / 3));
    pen.text(label, x, y, { size: 9.5, color: GREY, align: startAlign });
    const one = pen.wrap(value, 12, CONTENT / 3 - 22, true);
    pen.text(one.length > 1 ? `${one[0]} …` : one[0], x, y - 18, { size: 12, bold: true, align: startAlign });
  });

  // ------------------------------------------------------ customer / delivery
  y -= 66;
  const half = CONTENT / 2;
  const column = (heading: string, rows: Array<[string | null, string]>, offset: number): number => {
    let cy = y;
    pen.text(heading, at(offset), cy, { size: 11, bold: true, color: GREEN, align: startAlign });
    cy -= 19;
    for (const [label, value] of rows) {
      const prefix = label ? `${label}: ` : "";
      pen.wrap(`${prefix}${value}`, 11, half - 16).forEach((line) => {
        pen.text(line, at(offset), cy, { size: 11, align: startAlign });
        cy -= 16;
      });
    }
    return cy;
  };
  const customer: Array<[string | null, string]> = [];
  if (data.customerName && clean(data.customerName, fonts)) customer.push([null, data.customerName]);
  customer.push([null, phone(data.phone)]);
  const delivery: Array<[string | null, string]> = [];
  if (data.area) delivery.push([t.area, data.area]);
  if (data.wilaya) delivery.push([t.wilaya, data.wilaya]);
  if (data.moughataa) delivery.push([t.moughataa, data.moughataa]);
  if (data.transportCompany) delivery.push([t.company, data.transportCompany]);
  const c1 = column(t.billedTo, customer, 0);
  const c2 = delivery.length ? column(t.delivery, delivery, half) : y;
  y = Math.min(c1, c2) - 28;

  // ------------------------------------------------------------------ lines
  const col = { qty: CONTENT - 222, unit: CONTENT - 122, amount: CONTENT - 12 };
  const nameW = CONTENT - 272;
  const head = () => {
    pen.page.drawRectangle({ x: M, y: y - 9, width: CONTENT, height: 27, color: BLACK });
    const o = { size: 10.5, bold: true, color: WHITE };
    pen.text(t.product, at(12), y, { ...o, align: startAlign });
    pen.text(t.qty, at(col.qty), y, { ...o, align: "center" });
    pen.text(t.unit, at(col.unit), y, { ...o, align: "center" });
    pen.text(t.amount, at(col.amount), y, { ...o, align: endAlign });
    y -= 30;
  };
  const newPage = () => {
    pen.page = doc.addPage([PAGE_W, PAGE_H]);
    band(pen.page);
    y = PAGE_H - 60;
  };
  head();
  for (const l of data.lines) {
    const name = pen.wrap(l.name, 11, nameW);
    if (y - name.length * 15 < 90) {
      newPage();
      head();
    }
    name.forEach((line, i) => pen.text(line, at(12), y - i * 15, { size: 11, align: startAlign }));
    if (l.quantity !== null) pen.text(String(l.quantity), at(col.qty), y, { size: 11, align: "center" });
    if (l.unitPrice !== null) pen.text(money(l.unitPrice), at(col.unit), y, { size: 11, align: "center" });
    pen.text(l.amount < 0 ? `-${money(-l.amount)}` : money(l.amount), at(col.amount), y, { size: 11, align: endAlign });
    y -= (name.length - 1) * 15 + 11;
    pen.page.drawLine({ start: { x: M, y }, end: { x: RIGHT, y }, thickness: 0.7, color: LINE });
    y -= 19;
  }

  // ------------------------------------------------------------------ total
  if (y < 210) newPage();
  y -= 24;
  const boxW = 262;
  const boxX = rtl ? M : RIGHT - boxW;
  pen.page.drawRectangle({ x: boxX, y: y - 16, width: boxW, height: 42, color: GREEN });
  pen.text(t.total, rtl ? boxX + boxW - 14 : boxX + 14, y, { size: 12.5, bold: true, color: WHITE, align: startAlign });
  pen.text(`${money(data.total)} ${currency}`, rtl ? boxX + 14 : boxX + boxW - 14, y - 1, { size: 16, bold: true, color: WHITE, align: endAlign });

  pen.text(t.payment, start, y + 8, { size: 9.5, color: GREY, align: startAlign });
  pen.text(data.interior ? t.wallet : t.cash, start, y - 9, { size: 12, bold: true, align: startAlign });

  // ----------------------------------------------------------------- footer
  const fy = 96;
  pen.page.drawLine({ start: { x: M, y: fy + 22 }, end: { x: RIGHT, y: fy + 22 }, thickness: 1.4, color: LOGO_GREEN });
  pen.text(t.thanks, PAGE_W / 2, fy, { size: 13, bold: true, align: "center" });
  pen.text(t.warranty, PAGE_W / 2, fy - 19, { size: 10, color: GREY, align: "center" });
  pen.text(`${t.contact}: ${data.contact}`, PAGE_W / 2, fy - 38, { size: 11, bold: true, color: GREEN, align: "center" });
  return doc.save();
}
