import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * 155: staff balance. A staff member earns the commission the owner set for every
 * order they confirmed (last «مؤكد» in the order's history in their name) once it is
 * «تم التسليم». Paid out from the treasury under «الرواتب» › «عمولة موظف».
 */

export type CommissionSettings = { defaultAmount: number; startsOn: string } | null;

export type StaffCommissionBalance = {
  profileId: string;
  name: string;
  isActive: boolean;
  /** Commission that applies to the next delivered order. */
  rate: number;
  /** Own amount (null = the default). */
  rateAmount: number | null;
  rateEnabled: boolean;
  partyId: string | null;
  partyName: string | null;
  earned: number;
  earnedOrders: number;
  reversedOrders: number;
  paid: number;
  balance: number;
  awaitingOrders: number;
  lastEarnedAt: string | null;
};

export type CommissionStatementLine = {
  occurredAt: string;
  entryType: "commission" | "payout" | "payout_reversal";
  orderId: string | null;
  orderCode: string | null;
  productName: string | null;
  amount: number;
  counted: boolean;
  reverseStatus: string | null;
  transactionId: string | null;
  note: string | null;
  accountName: string | null;
};

export type EmployeeParty = { id: string; name: string; profileId: string | null };

export async function loadCommissionSettings(service: SupabaseClient, countryId: string): Promise<CommissionSettings> {
  const { data, error } = await service
    .from("staff_commission_settings")
    .select("default_amount, starts_on")
    .eq("country_id", countryId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? { defaultAmount: Number(data.default_amount) || 0, startsOn: String(data.starts_on) } : null;
}

export async function loadCommissionBalances(service: SupabaseClient, countryId: string): Promise<StaffCommissionBalance[]> {
  const { data, error } = await service.rpc("staff_commission_balances", { p_country_id: countryId });
  if (error) throw new Error(error.message);
  return ((data ?? []) as Array<Record<string, unknown>>).map((r) => ({
    profileId: String(r.profile_id),
    name: String(r.display_name || r.email || "موظف"),
    isActive: Boolean(r.is_active),
    rate: Number(r.rate) || 0,
    rateAmount: r.rate_amount == null ? null : Number(r.rate_amount),
    rateEnabled: r.rate_enabled !== false,
    partyId: r.party_id ? String(r.party_id) : null,
    partyName: r.party_name ? String(r.party_name) : null,
    earned: Number(r.earned) || 0,
    earnedOrders: Number(r.earned_orders) || 0,
    reversedOrders: Number(r.reversed_orders) || 0,
    paid: Number(r.paid) || 0,
    balance: Number(r.balance) || 0,
    awaitingOrders: Number(r.awaiting_orders) || 0,
    lastEarnedAt: r.last_earned_at ? String(r.last_earned_at) : null,
  }));
}

export async function loadCommissionStatement(
  service: SupabaseClient,
  countryId: string,
  profileId: string,
  period: { from?: string; to?: string } = {},
): Promise<CommissionStatementLine[]> {
  const { data, error } = await service.rpc("staff_commission_statement", {
    p_country_id: countryId,
    p_profile_id: profileId,
    p_from: period.from ?? null,
    p_to: period.to ?? null,
  });
  if (error) throw new Error(error.message);
  return ((data ?? []) as Array<Record<string, unknown>>).map((r) => ({
    occurredAt: String(r.occurred_at),
    entryType: r.entry_type as CommissionStatementLine["entryType"],
    orderId: r.order_id ? String(r.order_id) : null,
    orderCode: r.order_code ? String(r.order_code) : null,
    productName: r.product_name ? String(r.product_name) : null,
    amount: Number(r.amount) || 0,
    counted: r.counted !== false,
    reverseStatus: r.reverse_status ? String(r.reverse_status) : null,
    transactionId: r.transaction_id ? String(r.transaction_id) : null,
    note: r.note ? String(r.note) : null,
    accountName: r.account_name ? String(r.account_name) : null,
  }));
}

export async function loadEmployeeParties(service: SupabaseClient, countryId: string): Promise<EmployeeParty[]> {
  const { data, error } = await service
    .from("treasury_parties")
    .select("id, name, profile_id")
    .eq("country_id", countryId)
    .eq("type", "employee")
    .eq("is_active", true)
    .order("name");
  if (error) throw new Error(error.message);
  return (data ?? []).map((p) => ({
    id: String(p.id),
    name: String(p.name),
    profileId: p.profile_id ? String(p.profile_id) : null,
  }));
}
