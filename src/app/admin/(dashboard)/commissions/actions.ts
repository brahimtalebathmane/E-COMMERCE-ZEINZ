"use server";

import { revalidatePath } from "next/cache";
import { assertOwnerUser, AuthError } from "@/lib/auth/admin";
import { requireLocalOperationsScope } from "@/lib/auth/country-scope";
import { createServiceClient } from "@/lib/supabase/service";

/** 155: staff commission — every write is the owner's. */

type ActionError = { ok: false; error: string };

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function message(raw: string): string {
  const map: Array<[string, string]> = [
    ["commission must be 0 or more", "العمولة يجب أن تكون 0 أو أكثر."],
    ["start date is required", "تاريخ البدء مطلوب."],
    ["not a staff account", "هذا الحساب ليس حساب موظف."],
    ["not an employee of this country", "اختر حساب موظف من الخزينة."],
    ["no employee party", "اربط الموظف بحسابه في الخزينة أولاً."],
    ["unknown or archived account", "الحساب غير موجود أو مؤرشف."],
    ["amount must be above 0", "المبلغ يجب أن يكون أكبر من 0."],
    ["in the future", "التاريخ لا يمكن أن يكون في المستقبل."],
    ["treasury_not_live", "فعّل الخزينة أولاً."],
    ["treasury_parties_profile_unique", "هذا الحساب مربوط بموظف آخر."],
  ];
  for (const [needle, text] of map) if (raw.includes(needle)) return text;
  return raw;
}

function failure(error: unknown, fallback: string): ActionError {
  if (error instanceof AuthError) return { ok: false, error: error.status === 403 ? "هذه العملية للمالك فقط." : error.message };
  if (error instanceof Error) return { ok: false, error: message(error.message) };
  return { ok: false, error: fallback };
}

async function requireOwner() {
  const session = await assertOwnerUser();
  const scope = await requireLocalOperationsScope();
  return { userId: session.access.userId, countryId: scope.countryId, service: createServiceClient() };
}

function revalidate() {
  revalidatePath("/admin/commissions");
  revalidatePath("/admin/treasury", "layout");
}

const money = (n: number) => Math.round(n * 100) / 100;

export async function saveCommissionSettingsAction(input: {
  defaultAmount: number;
  startsOn: string;
  rates: Array<{ profileId: string; amount: number | null; enabled: boolean }>;
}): Promise<{ ok: true; added: number } | ActionError> {
  try {
    const { userId, countryId, service } = await requireOwner();
    if (!Number.isFinite(input.defaultAmount) || input.defaultAmount < 0) {
      return { ok: false, error: "العمولة يجب أن تكون 0 أو أكثر." };
    }
    if (!ISO_DATE_RE.test(input.startsOn ?? "")) return { ok: false, error: "تاريخ البدء غير صالح." };
    const rates = [];
    for (const r of input.rates ?? []) {
      if (!UUID_RE.test(r.profileId)) continue;
      if (r.amount != null && (!Number.isFinite(r.amount) || r.amount < 0)) {
        return { ok: false, error: "العمولة يجب أن تكون 0 أو أكثر." };
      }
      rates.push({ profile_id: r.profileId, amount: r.amount == null ? null : money(r.amount), enabled: r.enabled !== false });
    }
    const { data, error } = await service.rpc("staff_commission_save_settings", {
      p_country_id: countryId,
      p_default_amount: money(input.defaultAmount),
      p_starts_on: input.startsOn,
      p_rates: rates,
      p_user: userId,
    });
    if (error) throw new Error(error.message);
    revalidate();
    return { ok: true, added: Number(data) || 0 };
  } catch (error) {
    return failure(error, "تعذّر حفظ العمولة.");
  }
}

export async function linkCommissionPartyAction(input: {
  profileId: string;
  partyId: string | null;
  create: boolean;
}): Promise<{ ok: true } | ActionError> {
  try {
    const { userId, countryId, service } = await requireOwner();
    if (!UUID_RE.test(input.profileId)) return { ok: false, error: "موظف غير صالح." };
    if (input.partyId && !UUID_RE.test(input.partyId)) return { ok: false, error: "حساب غير صالح." };
    const { error } = await service.rpc("staff_commission_link_party", {
      p_country_id: countryId,
      p_profile_id: input.profileId,
      p_party_id: input.partyId || null,
      p_create: Boolean(input.create && !input.partyId),
      p_user: userId,
    });
    if (error) throw new Error(error.message);
    revalidate();
    return { ok: true };
  } catch (error) {
    return failure(error, "تعذّر ربط الحساب.");
  }
}

export async function payCommissionAction(input: {
  profileId: string;
  accountId: string;
  amount: number;
  occurredOn: string;
  note: string;
  requestId: string;
}): Promise<{ ok: true } | ActionError> {
  try {
    const { userId, countryId, service } = await requireOwner();
    if (!UUID_RE.test(input.profileId) || !UUID_RE.test(input.accountId)) return { ok: false, error: "اختر الحساب." };
    if (!Number.isFinite(input.amount) || input.amount <= 0) return { ok: false, error: "المبلغ يجب أن يكون أكبر من 0." };
    if (!ISO_DATE_RE.test(input.occurredOn ?? "")) return { ok: false, error: "التاريخ غير صالح." };
    if (!UUID_RE.test(input.requestId ?? "")) return { ok: false, error: "حدّث الصفحة وأعد المحاولة." };
    const { error } = await service.rpc("staff_commission_payout", {
      p_country_id: countryId,
      p_profile_id: input.profileId,
      p_account_id: input.accountId,
      p_amount: money(input.amount),
      p_occurred_on: input.occurredOn,
      p_note: input.note ?? "",
      p_request_id: input.requestId,
      p_user: userId,
    });
    if (error) throw new Error(error.message);
    revalidate();
    return { ok: true };
  } catch (error) {
    return failure(error, "تعذّر تسجيل الدفع.");
  }
}
