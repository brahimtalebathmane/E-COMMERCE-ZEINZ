import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllRows } from "@/lib/supabase/fetch-all";

/**
 * Treasury reads (Phase C). Callers pass the service-role client after
 * checking view_treasury / manage_treasury and the local-operations scope.
 */

export type AccountType = "cash" | "bank" | "mobile_wallet" | "person_custody";
export type CategoryDirection = "income" | "expense" | "adjustment";
export type CountedInProfitBy = "orders" | "opex" | "none";
export type PartyType = "delivery_agent" | "supplier" | "employee" | "other";
export type TransactionKind = "normal" | "opening" | "transfer" | "reversal" | "adjustment" | "settlement" | "collection";

export type TreasuryAccount = {
  id: string;
  name: string;
  type: AccountType;
  isActive: boolean;
  balance: number;
  transactions: number;
};

export type TreasuryCategory = {
  id: string;
  parentId: string | null;
  name: string;
  direction: CategoryDirection;
  countedInProfitBy: CountedInProfitBy;
  systemKey: string | null;
  /** 126: delivery-agent account category. */
  agentKind: AgentEntryKind | null;
  isActive: boolean;
};

export type AgentEntryKind = "payout" | "advance" | "charge" | "repayment";

export type TreasuryParty = {
  id: string;
  name: string;
  type: PartyType;
  phone: string | null;
  isDefaultAgent: boolean;
  isActive: boolean;
};

export type AgentHolding = {
  partyId: string | null;
  unsettledOrders: number;
  cashHeld: number;
  returnsAwaitingFee: number;
  /** 119: interior orders left at the station whose wallet payment is not confirmed — never cash the agent holds. */
  interiorAwaitingOrders: number;
  interiorAwaitingAmount: number;
};

/** 119: "interior_payment" = interior order awaiting the wallet payment (not owed by the agent, not settleable). */
export type UnsettledKind = "sale" | "return_fee" | "interior_payment";

export type UnsettledOrder = {
  orderId: string;
  kind: UnsettledKind;
  deliveryAgentId: string | null;
  totalPrice: number;
  deliveryCost: number | null;
  /** Part of deliveryCost (interior orders), never on top of it. */
  stationFee: number;
  quantity: number;
  customerName: string | null;
  phone: string | null;
  orderedAt: string;
  shippedAt: string | null;
  returnedAt: string | null;
  productName: string;
  carriedOver: boolean;
};

export type TreasuryTransaction = {
  id: string;
  accountId: string;
  accountName: string;
  amount: number;
  categoryId: string;
  categoryName: string;
  partyId: string | null;
  partyName: string | null;
  occurredOn: string;
  note: string | null;
  receiptPath: string | null;
  receiptUrl: string | null;
  kind: TransactionKind;
  orderId: string | null;
  orderRole: "sale" | "delivery_fee" | null;
  settlementId: string | null;
  transferGroupId: string | null;
  reversesId: string | null;
  isReversed: boolean;
  stockPurchaseId: string | null;
  createdAt: string;
  /** Soft-deleted by the owner (shown only with the "show deleted" filter). */
  deletedAt: string | null;
  /** Last owner edit, if any. */
  editedAt: string | null;
  /** Products of the linked order (or of the stock purchase). */
  items: TransactionItem[];
  orderCode: string | null;
  customerName: string | null;
};

export type TransactionItem = { name: string; quantity: number };

export type TransactionType = "income" | "expense" | "settlement" | "collection" | "transfer" | "adjustment";

export type TransactionFilters = {
  from?: string | null;
  to?: string | null;
  accountId?: string | null;
  categoryId?: string | null;
  partyId?: string | null;
  /** Free text: product, order number, customer, phone, party, account, category, note, amount. */
  q?: string | null;
  type?: TransactionType | null;
  settlementId?: string | null;
  /** Owner only: list soft-deleted rows instead of live ones. */
  showDeleted?: boolean;
};

/** One page of rows; count and sums cover every matching transaction. */
export type TransactionPage = {
  rows: TreasuryTransaction[];
  count: number;
  sum: number;
  sumIn: number;
  sumOut: number;
};

/**
 * A delivery agent's running account (126): one balance, all periods.
 * balance = fees earned − everything paid to him or recorded on him + what he paid back.
 * Positive: we owe him. Negative: he owes us. cashHeld (sales cash not handed over) is apart.
 */
export type AgentBalance = {
  partyId: string;
  name: string;
  isActive: boolean;
  isDefault: boolean;
  defaultFee: number | null;
  balance: number;
  earned: number;
  taken: number;
  repaid: number;
  /** Same three for the chosen month (all periods when none). */
  periodEarned: number;
  periodTaken: number;
  periodRepaid: number;
  periodOrders: number;
  /** Delivered, unsettled orders with no agent fee on them. */
  missingFeeOrders: number;
  cashHeld: number;
  cashOrders: number;
  interiorAwaitingOrders: number;
  interiorAwaitingAmount: number;
};

/** One line of an agent's statement, newest first (126). effect > 0 is for him, < 0 on him. */
export type AgentStatementLine = {
  entryType: "order" | "transaction";
  entryOn: string;
  entryAt: string;
  orderId: string | null;
  transactionId: string | null;
  effect: number;
  balanceAfter: number;
  part: "earned" | "taken" | "repaid";
  orderCode: string | null;
  orderStatus: string | null;
  productName: string | null;
  quantity: number | null;
  customerName: string | null;
  stationFee: number;
  feeMissing: boolean;
  settled: boolean;
  categoryName: string | null;
  agentKind: string | null;
  txKind: TransactionKind | null;
  note: string | null;
  accountName: string | null;
  settlementId: string | null;
};

export type LinkedTransaction = { id: string; amount: number; occurred_on: string; account_name: string };

/** treasury_transaction_details() as returned by the database, plus the signed receipt URL. */
export type TransactionDetails = {
  id: string;
  amount: number;
  kind: TransactionKind;
  order_role: "sale" | "delivery_fee" | null;
  note: string | null;
  direction: CategoryDirection;
  category_name: string;
  account_name: string;
  party_id: string | null;
  party_name: string | null;
  party_type: PartyType | null;
  occurred_on: string;
  receipt_path: string | null;
  receiptUrl: string | null;
  created_at: string;
  created_by: string | null;
  edited_at: string | null;
  edited_by: string | null;
  deleted_at: string | null;
  deleted_by: string | null;
  order: {
    id: string;
    code: string;
    items: TransactionItem[];
    total_price: number;
    unit_price: number | null;
    currency: string;
    delivery_cost: number | null;
    station_fee: number | null;
    customer_name: string | null;
    area: string | null;
    agent_name: string | null;
    status: string;
    deleted: boolean;
  } | null;
  settlement: {
    id: string;
    settled_on: string;
    party_name: string;
    collected: number;
    fees: number;
    received: number;
    voided: boolean;
  } | null;
  purchase: {
    id: string;
    supplier: string | null;
    purchased_on: string;
    extra_costs: number;
    lines: { name: string; quantity: number; unit_cost: number }[];
  } | null;
  reverses: LinkedTransaction | null;
  reversed_by: LinkedTransaction | null;
  transfer: LinkedTransaction | null;
  audit: {
    at: string;
    action: string;
    by: string | null;
    reason: string | null;
    changes: { field: string; from: string | null; to: string | null }[] | null;
  }[];
};

export type SettlementRow = {
  id: string;
  partyId: string;
  accountName: string;
  settledOn: string;
  collected: number;
  fees: number;
  agentKeptFees: boolean;
  expectedNet: number;
  received: number;
  difference: number;
  reason: string | null;
  orders: number;
  voidedAt: string | null;
  voidedReason: string | null;
};

const RECEIPT_BUCKET = "user-assets";
const RECEIPT_URL_TTL_SECONDS = 60 * 60;

export async function getTreasuryGoLive(
  service: SupabaseClient,
  countryId: string,
): Promise<{ goLiveOn: string; goLiveAt: string } | null> {
  const { data, error } = await service
    .from("treasury_settings")
    .select("go_live_on, go_live_at")
    .eq("country_id", countryId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? { goLiveOn: String(data.go_live_on), goLiveAt: String(data.go_live_at) } : null;
}

export async function loadAccounts(service: SupabaseClient, countryId: string): Promise<TreasuryAccount[]> {
  const { data, error } = await service
    .from("treasury_account_balances")
    .select("account_id, name, type, is_active, balance, transactions")
    .eq("country_id", countryId)
    .order("name");
  if (error) throw new Error(error.message);
  return (data ?? []).map((a) => ({
    id: String(a.account_id),
    name: String(a.name),
    type: a.type as AccountType,
    isActive: Boolean(a.is_active),
    balance: Number(a.balance) || 0,
    transactions: Number(a.transactions) || 0,
  }));
}

export async function loadCategories(service: SupabaseClient, countryId: string): Promise<TreasuryCategory[]> {
  const { data, error } = await service
    .from("treasury_categories")
    .select("id, parent_id, name_ar, direction, counted_in_profit_by, system_key, agent_kind, is_active")
    .eq("country_id", countryId)
    .order("name_ar");
  if (error) throw new Error(error.message);
  return (data ?? []).map((c) => ({
    id: String(c.id),
    parentId: (c.parent_id as string | null) ?? null,
    name: String(c.name_ar),
    direction: c.direction as CategoryDirection,
    countedInProfitBy: c.counted_in_profit_by as CountedInProfitBy,
    systemKey: (c.system_key as string | null) ?? null,
    agentKind: (c.agent_kind as AgentEntryKind | null) ?? null,
    isActive: Boolean(c.is_active),
  }));
}

export async function loadParties(service: SupabaseClient, countryId: string): Promise<TreasuryParty[]> {
  const { data, error } = await service
    .from("treasury_parties")
    .select("id, name, type, phone, is_default_delivery_agent, is_active")
    .eq("country_id", countryId)
    .order("name");
  if (error) throw new Error(error.message);
  return (data ?? []).map((p) => ({
    id: String(p.id),
    name: String(p.name),
    type: p.type as PartyType,
    phone: (p.phone as string | null) ?? null,
    isDefaultAgent: Boolean(p.is_default_delivery_agent),
    isActive: Boolean(p.is_active),
  }));
}

export async function loadAgentHoldings(service: SupabaseClient, countryId: string): Promise<AgentHolding[]> {
  const { data, error } = await service
    .from("treasury_agent_holdings")
    .select("party_id, unsettled_orders, cash_held, returns_awaiting_fee, interior_awaiting_orders, interior_awaiting_amount")
    .eq("country_id", countryId);
  if (error) throw new Error(error.message);
  return (data ?? []).map((h) => ({
    partyId: (h.party_id as string | null) ?? null,
    unsettledOrders: Number(h.unsettled_orders) || 0,
    cashHeld: Number(h.cash_held) || 0,
    returnsAwaitingFee: Number(h.returns_awaiting_fee) || 0,
    interiorAwaitingOrders: Number(h.interior_awaiting_orders) || 0,
    interiorAwaitingAmount: Number(h.interior_awaiting_amount) || 0,
  }));
}

export async function loadUnsettledOrders(service: SupabaseClient, countryId: string): Promise<UnsettledOrder[]> {
  const { rows, error } = await fetchAllRows<{
    order_id: string;
    kind: UnsettledKind;
    delivery_agent_id: string | null;
    total_price: number;
    delivery_cost: number | null;
    station_fee: number | null;
    quantity: number;
    customer_name: string | null;
    phone: string | null;
    ordered_at: string;
    shipped_at: string | null;
    returned_at: string | null;
    product_name: string | null;
    carried_over: boolean;
  }>(
    () =>
      service
        .from("treasury_unsettled_orders")
        .select("order_id, kind, delivery_agent_id, total_price, delivery_cost, station_fee, quantity, customer_name, phone, ordered_at, shipped_at, returned_at, product_name, carried_over")
        .eq("country_id", countryId) as never,
    "order_id",
  );
  if (error) throw new Error(error);
  return rows
    .map((o) => ({
      orderId: String(o.order_id),
      kind: o.kind,
      deliveryAgentId: o.delivery_agent_id,
      totalPrice: Number(o.total_price) || 0,
      deliveryCost: o.delivery_cost == null ? null : Number(o.delivery_cost),
      stationFee: Number(o.station_fee) || 0,
      quantity: Number(o.quantity) || 1,
      customerName: o.customer_name,
      phone: o.phone,
      orderedAt: String(o.ordered_at),
      shippedAt: o.shipped_at,
      returnedAt: o.returned_at,
      productName: String(o.product_name ?? "—"),
      carriedOver: Boolean(o.carried_over),
    }))
    .sort((a, b) => (a.shippedAt ?? a.orderedAt).localeCompare(b.shippedAt ?? b.orderedAt));
}

/**
 * Shipped owned orders of the last `days` days before the treasury exists —
 * the go-live screen lets the owner tick the ones the agent still owes.
 */
export async function loadRecentlyShippedForGoLive(
  service: SupabaseClient,
  countryId: string,
  days = 60,
): Promise<UnsettledOrder[]> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const { rows, error } = await fetchAllRows<{
    id: string;
    total_price: number;
    delivery_cost: number | null;
    quantity: number;
    customer_name: string | null;
    phone: string | null;
    ordered_at: string;
    shipped_at: string | null;
    products: { name_ar: string | null; fulfillment_type: string } | { name_ar: string | null; fulfillment_type: string }[] | null;
  }>(
    () =>
      service
        .from("orders")
        .select("id, total_price, delivery_cost, quantity, customer_name, phone, ordered_at, shipped_at, products!inner(name_ar, fulfillment_type)")
        .eq("country_id", countryId)
        .eq("status", "shipped")
        .is("deleted_at", null)
        .eq("products.fulfillment_type", "owned")
        .gte("ordered_at", since) as never,
    "id",
  );
  if (error) throw new Error(error);
  return rows
    .map((o) => {
      const product = Array.isArray(o.products) ? o.products[0] : o.products;
      return {
        orderId: String(o.id),
        kind: "sale" as const,
        deliveryAgentId: null,
        totalPrice: Number(o.total_price) || 0,
        deliveryCost: o.delivery_cost == null ? null : Number(o.delivery_cost),
        stationFee: 0,
        quantity: Number(o.quantity) || 1,
        customerName: o.customer_name,
        phone: o.phone,
        orderedAt: String(o.ordered_at),
        shippedAt: o.shipped_at,
        returnedAt: null,
        productName: String(product?.name_ar ?? "—"),
        carriedOver: false,
      };
    })
    .sort((a, b) => b.orderedAt.localeCompare(a.orderedAt));
}

type SearchRow = {
  id: string;
  account_id: string;
  account_name: string;
  amount: number;
  category_id: string;
  category_name: string;
  party_id: string | null;
  party_name: string | null;
  occurred_on: string;
  note: string | null;
  receipt_path: string | null;
  kind: TransactionKind;
  order_id: string | null;
  order_role: "sale" | "delivery_fee" | null;
  settlement_id: string | null;
  transfer_group_id: string | null;
  reverses_id: string | null;
  stock_purchase_id: string | null;
  created_at: string;
  deleted_at: string | null;
  edited_at: string | null;
  is_reversed: boolean;
  order_code: string | null;
  customer_name: string | null;
  items: TransactionItem[] | null;
};

async function signReceipts(service: SupabaseClient, paths: string[]): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  if (paths.length === 0) return urls;
  const { data } = await service.storage.from(RECEIPT_BUCKET).createSignedUrls(paths, RECEIPT_URL_TTL_SECONDS);
  for (const s of data ?? []) if (s.path && s.signedUrl) urls.set(s.path, s.signedUrl);
  return urls;
}

/** Search + filters over every transaction (120); the database does the matching and the totals. */
export async function loadTransactions(
  service: SupabaseClient,
  countryId: string,
  filters: TransactionFilters = {},
  limit = 50,
  offset = 0,
): Promise<TransactionPage> {
  const { data, error } = await service.rpc("treasury_search_transactions", {
    p_country_id: countryId,
    p_q: filters.q ?? null,
    p_from: filters.from ?? null,
    p_to: filters.to ?? null,
    p_account: filters.accountId ?? null,
    p_party: filters.partyId ?? null,
    p_category: filters.categoryId ?? null,
    p_type: filters.type ?? null,
    p_settlement: filters.settlementId ?? null,
    p_deleted: Boolean(filters.showDeleted),
    p_limit: limit,
    p_offset: offset,
  });
  if (error) throw new Error(error.message);
  const page = data as { count: number; sum: number; sum_in: number; sum_out: number; rows: SearchRow[] };
  const receiptUrls = await signReceipts(
    service,
    page.rows.map((t) => t.receipt_path).filter((p): p is string => Boolean(p)),
  );
  return {
    count: Number(page.count) || 0,
    sum: Number(page.sum) || 0,
    sumIn: Number(page.sum_in) || 0,
    sumOut: Number(page.sum_out) || 0,
    rows: page.rows.map((t) => ({
      id: t.id,
      accountId: t.account_id,
      accountName: t.account_name,
      amount: Number(t.amount) || 0,
      categoryId: t.category_id,
      categoryName: t.category_name,
      partyId: t.party_id,
      partyName: t.party_name,
      occurredOn: t.occurred_on,
      note: t.note,
      receiptPath: t.receipt_path,
      receiptUrl: t.receipt_path ? receiptUrls.get(t.receipt_path) ?? null : null,
      kind: t.kind,
      orderId: t.order_id,
      orderRole: t.order_role,
      settlementId: t.settlement_id,
      transferGroupId: t.transfer_group_id,
      reversesId: t.reverses_id,
      isReversed: t.is_reversed,
      stockPurchaseId: t.stock_purchase_id,
      createdAt: t.created_at,
      deletedAt: t.deleted_at,
      editedAt: t.edited_at,
      items: t.items ?? [],
      orderCode: t.order_code,
      customerName: t.customer_name,
    })),
  };
}

export async function loadTransactionDetails(
  service: SupabaseClient,
  countryId: string,
  id: string,
): Promise<TransactionDetails | null> {
  const { data, error } = await service.rpc("treasury_transaction_details", { p_country_id: countryId, p_id: id });
  if (error) throw new Error(error.message);
  if (!data) return null;
  const details = data as Omit<TransactionDetails, "receiptUrl">;
  const urls = await signReceipts(service, details.receipt_path ? [details.receipt_path] : []);
  return { ...details, receiptUrl: details.receipt_path ? urls.get(details.receipt_path) ?? null : null };
}

export async function loadAgentBalances(
  service: SupabaseClient,
  countryId: string,
  period: { from?: string | null; to?: string | null } = {},
): Promise<AgentBalance[]> {
  const { data, error } = await service.rpc("treasury_agent_accounts", {
    p_country_id: countryId,
    p_from: period.from ?? null,
    p_to: period.to ?? null,
  });
  if (error) throw new Error(error.message);
  const n = (v: unknown) => Number(v) || 0;
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    partyId: String(r.party_id),
    name: String(r.name),
    isActive: Boolean(r.is_active),
    isDefault: Boolean(r.is_default),
    defaultFee: r.default_fee == null ? null : Number(r.default_fee),
    balance: n(r.balance),
    earned: n(r.earned),
    taken: n(r.taken),
    repaid: n(r.repaid),
    periodEarned: n(r.period_earned),
    periodTaken: n(r.period_taken),
    periodRepaid: n(r.period_repaid),
    periodOrders: n(r.period_orders),
    missingFeeOrders: n(r.missing_fee_orders),
    cashHeld: n(r.cash_held),
    cashOrders: n(r.cash_orders),
    interiorAwaitingOrders: n(r.interior_awaiting_orders),
    interiorAwaitingAmount: n(r.interior_awaiting_amount),
  }));
}

export async function loadAgentStatement(
  service: SupabaseClient,
  countryId: string,
  partyId: string,
  period: { from?: string | null; to?: string | null } = {},
  limit = 300,
): Promise<AgentStatementLine[]> {
  const { data, error } = await service.rpc("treasury_agent_statement", {
    p_country_id: countryId,
    p_party_id: partyId,
    p_from: period.from ?? null,
    p_to: period.to ?? null,
    p_limit: limit,
  });
  if (error) throw new Error(error.message);
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    entryType: r.entry_type === "order" ? "order" : "transaction",
    entryOn: String(r.entry_on),
    entryAt: String(r.entry_at),
    orderId: (r.order_id as string | null) ?? null,
    transactionId: (r.transaction_id as string | null) ?? null,
    effect: Number(r.effect) || 0,
    balanceAfter: Number(r.balance_after) || 0,
    part: (r.part as AgentStatementLine["part"]) ?? "taken",
    orderCode: (r.order_code as string | null) ?? null,
    orderStatus: (r.order_status as string | null) ?? null,
    productName: (r.product_name as string | null) ?? null,
    quantity: r.quantity == null ? null : Number(r.quantity),
    customerName: (r.customer_name as string | null) ?? null,
    stationFee: Number(r.station_fee) || 0,
    feeMissing: Boolean(r.fee_missing),
    settled: Boolean(r.settled),
    categoryName: (r.category_name as string | null) ?? null,
    agentKind: (r.agent_kind as string | null) ?? null,
    txKind: (r.tx_kind as TransactionKind | null) ?? null,
    note: (r.note as string | null) ?? null,
    accountName: (r.account_name as string | null) ?? null,
    settlementId: (r.settlement_id as string | null) ?? null,
  }));
}

export async function loadSettlements(
  service: SupabaseClient,
  countryId: string,
  partyId?: string,
  limit = 50,
): Promise<SettlementRow[]> {
  let query = service
    .from("treasury_settlements")
    .select("id, party_id, settled_on, collected, fees, agent_kept_fees, expected_net, received, difference, reason, voided_at, voided_reason, created_at, treasury_accounts(name), treasury_settlement_orders(order_id)")
    .eq("country_id", countryId);
  if (partyId) query = query.eq("party_id", partyId);
  const { data, error } = await query.order("settled_on", { ascending: false }).order("created_at", { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []).map((s) => {
    const account = Array.isArray(s.treasury_accounts) ? s.treasury_accounts[0] : s.treasury_accounts;
    const orders = Array.isArray(s.treasury_settlement_orders) ? s.treasury_settlement_orders.length : 0;
    return {
      id: String(s.id),
      partyId: String(s.party_id),
      accountName: String((account as { name?: string } | null)?.name ?? "—"),
      settledOn: String(s.settled_on),
      collected: Number(s.collected) || 0,
      fees: Number(s.fees) || 0,
      agentKeptFees: Boolean(s.agent_kept_fees),
      expectedNet: Number(s.expected_net) || 0,
      received: Number(s.received) || 0,
      difference: Number(s.difference) || 0,
      reason: (s.reason as string | null) ?? null,
      orders,
      voidedAt: (s.voided_at as string | null) ?? null,
      voidedReason: (s.voided_reason as string | null) ?? null,
    };
  });
}
