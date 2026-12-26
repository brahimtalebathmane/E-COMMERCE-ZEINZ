import "server-only";
import { createServiceClient } from "@/lib/supabase/service";

/**
 * 141: everyone who ever wrote to the official number (whatsapp_contacts),
 * with what the contacts page shows. Read through service-role RPCs
 * (whatsapp_contacts_list / whatsapp_contacts_summary): the numbers never
 * reach the browser except through a permission-checked server action.
 */
export type ContactFilters = {
  ordered?: "yes" | "no" | "";
  product_id?: string;
  language?: "ar" | "fr" | "";
  last_days?: number | null;
  promo?: "allowed" | "stopped" | "";
};

export type ContactRow = {
  phone: string;
  name: string | null;
  wa_name: string | null;
  language: "ar" | "fr";
  first_at: string | null;
  last_at: string | null;
  orders_count: number;
  last_product_id: string | null;
  last_product_name: string | null;
  asked_product_id: string | null;
  stopped: boolean;
  conversation_id: string | null;
};

export type ContactsSummary = { total: number; today: number; month: number };

export const CONTACTS_PAGE_SIZE = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Only known keys and values go to SQL. */
export function cleanFilters(raw: Partial<Record<keyof ContactFilters, unknown>> | null | undefined): ContactFilters {
  const f: ContactFilters = {};
  if (raw?.ordered === "yes" || raw?.ordered === "no") f.ordered = raw.ordered;
  if (typeof raw?.product_id === "string" && UUID.test(raw.product_id)) f.product_id = raw.product_id;
  if (raw?.language === "ar" || raw?.language === "fr") f.language = raw.language;
  const days = Number(raw?.last_days);
  if ([7, 30, 90].includes(days)) f.last_days = days;
  if (raw?.promo === "allowed" || raw?.promo === "stopped") f.promo = raw.promo;
  return f;
}

export async function loadContacts(search: string, filters: ContactFilters, page: number, pageSize = CONTACTS_PAGE_SIZE): Promise<{ total: number; rows: ContactRow[] }> {
  const { data, error } = await createServiceClient().rpc("whatsapp_contacts_list", {
    p_search: search.trim().slice(0, 80) || null,
    p_filters: filters,
    p_limit: pageSize,
    p_offset: Math.max(0, page) * pageSize,
  });
  if (error) throw new Error(error.message);
  const r = (data ?? {}) as { total?: number; rows?: ContactRow[] };
  return { total: Number(r.total ?? 0), rows: (r.rows ?? []) as ContactRow[] };
}

export async function loadContactsSummary(): Promise<ContactsSummary> {
  const { data, error } = await createServiceClient().rpc("whatsapp_contacts_summary");
  if (error) throw new Error(error.message);
  const r = (data ?? {}) as Partial<ContactsSummary>;
  return { total: Number(r.total ?? 0), today: Number(r.today ?? 0), month: Number(r.month ?? 0) };
}
