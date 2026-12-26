"use server";

import { assertOwnerUser, assertPermission } from "@/lib/auth/admin";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { cleanFilters, loadContacts, type ContactFilters, type ContactRow } from "./data";

export type ContactsPageResult = { ok: true; total: number; rows: ContactRow[] } | { ok: false; error: string };

export async function listContactsAction(search: string, filters: ContactFilters, page: number): Promise<ContactsPageResult> {
  try {
    await assertPermission(PERMISSIONS.marketing_messages);
    const r = await loadContacts(String(search ?? ""), cleanFilters(filters), Math.max(0, Math.floor(Number(page) || 0)));
    return { ok: true, ...r };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر تحميل جهات الاتصال." };
  }
}

const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  // A cell starting with = + - @ would run as a formula in a spreadsheet.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** CSV of the current results — the owner's account only. */
export async function exportContactsCsvAction(search: string, filters: ContactFilters): Promise<{ ok: true; csv: string; count: number } | { ok: false; error: string }> {
  try {
    await assertOwnerUser();
    const f = cleanFilters(filters);
    const size = 5000;
    const rows: ContactRow[] = [];
    for (let page = 0; page < 20; page += 1) {
      const r = await loadContacts(String(search ?? ""), f, page, size);
      rows.push(...r.rows);
      if (r.rows.length < size) break;
    }
    const head = ["الاسم", "الرقم", "اللغة", "أول تواصل", "آخر تواصل", "عدد الطلبات", "آخر منتج", "العروض"];
    const lines = [head.map(csvCell).join(",")];
    for (const c of rows) {
      lines.push(
        [
          c.name ?? "",
          c.phone,
          c.language,
          c.first_at ?? "",
          c.last_at ?? "",
          c.orders_count,
          c.last_product_name ?? "",
          c.stopped ? "موقوف" : "مسموح",
        ]
          .map(csvCell)
          .join(","),
      );
    }
    return { ok: true, csv: "\uFEFF" + lines.join("\r\n"), count: rows.length };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "تعذّر التصدير." };
  }
}
