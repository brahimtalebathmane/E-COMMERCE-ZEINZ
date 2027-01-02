/**
 * Section 7b of the owner brief (2026-12-03): two always-on lists above the
 * orders: «المؤكدة» (confirmed, not delivered, not cancelled) and «المؤجلة»
 * (by time, the overdue ones first and marked). The shaping is pure so it is
 * unit-tested; the loader reads with the service role, scoped to the country.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export type QueueOrder = {
  id: string;
  shortCode: string | null;
  customerName: string | null;
  productName: string;
  area: string | null;
  deliveryState: string | null;
  agentName: string | null;
  /** When it was confirmed (last «confirmed» in the status history), ISO. */
  confirmedAt: string | null;
  postponedUntil: string | null;
};

export type DeliveryQueues = { confirmed: QueueOrder[]; postponed: QueueOrder[] };

export const EMPTY_QUEUES: DeliveryQueues = { confirmed: [], postponed: [] };

const OPEN_STATUSES = ["pending", "no_answer", "customer_postponed", "confirmed"];

/** "منذ 45 د" / "منذ 3 س" / "منذ 2 ي". */
export function ageLabel(fromIso: string | null, nowMs: number): string {
  if (!fromIso) return "—";
  const ms = Math.max(0, nowMs - Date.parse(fromIso));
  if (!Number.isFinite(ms)) return "—";
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `منذ ${min} د`;
  const h = Math.floor(min / 60);
  if (h < 48) return `منذ ${h} س`;
  return `منذ ${Math.floor(h / 24)} ي`;
}

export function isOverdue(o: Pick<QueueOrder, "postponedUntil">, nowMs: number): boolean {
  return !!o.postponedUntil && Date.parse(o.postponedUntil) <= nowMs;
}

/** Postponed: by time, the earliest (overdue) first. Confirmed: the oldest confirmation first. */
export function sortQueues(q: DeliveryQueues): DeliveryQueues {
  const t = (s: string | null) => (s ? Date.parse(s) : Number.POSITIVE_INFINITY);
  return {
    confirmed: [...q.confirmed].sort((a, b) => t(a.confirmedAt) - t(b.confirmedAt)),
    postponed: [...q.postponed].sort((a, b) => t(a.postponedUntil) - t(b.postponedUntil)),
  };
}

type Row = {
  id: string;
  short_code: string | null;
  customer_name: string | null;
  delivery_area: string | null;
  delivery_state: string | null;
  postponed_until: string | null;
  ordered_at: string;
  treasury_parties: { name: string } | null;
  products: { name_ar: string } | null;
};

const SELECT =
  "id, short_code, customer_name, delivery_area, delivery_state, postponed_until, ordered_at, treasury_parties!orders_delivery_agent_id_fkey ( name ), products!inner ( name_ar, country_id )";

function toQueue(r: Row, confirmedAt: string | null): QueueOrder {
  return {
    id: r.id,
    shortCode: r.short_code,
    customerName: r.customer_name,
    productName: r.products?.name_ar ?? "—",
    area: r.delivery_area,
    deliveryState: r.delivery_state,
    agentName: r.treasury_parties?.name ?? null,
    confirmedAt,
    postponedUntil: r.postponed_until,
  };
}

/** Reads both lists (≤ 200 each). Any error → empty lists (the orders page never fails for them). */
export async function loadDeliveryQueues(supabase: SupabaseClient, countryId: string): Promise<DeliveryQueues> {
  try {
    const [confirmed, postponed] = await Promise.all([
      supabase
        .from("orders")
        .select(SELECT)
        .eq("products.country_id", countryId)
        .eq("status", "confirmed")
        .is("deleted_at", null)
        .order("ordered_at", { ascending: true })
        .limit(200),
      supabase
        .from("orders")
        .select(SELECT)
        .eq("products.country_id", countryId)
        .in("status", OPEN_STATUSES)
        .not("postponed_until", "is", null)
        .is("deleted_at", null)
        .order("postponed_until", { ascending: true })
        .limit(200),
    ]);
    if (confirmed.error || postponed.error) return EMPTY_QUEUES;
    const cRows = (confirmed.data ?? []) as unknown as Row[];
    const pRows = ((postponed.data ?? []) as unknown as Row[]).filter((r) => r.delivery_state !== "delivered" && r.delivery_state !== "cancelled");
    const ids = cRows.map((r) => r.id);
    const confirmedAt = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 100) {
      const { data } = await supabase
        .from("order_status_history")
        .select("order_id, created_at")
        .in("order_id", ids.slice(i, i + 100))
        .eq("new_status", "confirmed")
        .order("created_at", { ascending: false });
      for (const h of (data ?? []) as Array<{ order_id: string; created_at: string }>) {
        if (!confirmedAt.has(h.order_id)) confirmedAt.set(h.order_id, h.created_at);
      }
    }
    return sortQueues({
      confirmed: cRows.map((r) => toQueue(r, confirmedAt.get(r.id) ?? r.ordered_at)),
      postponed: pRows.map((r) => toQueue(r, null)),
    });
  } catch {
    return EMPTY_QUEUES;
  }
}

/** "2026-12-04T19:00" (the date picker, Nouakchott = UTC) → ISO, or null. */
export function pickerToIso(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const ms = Date.parse(`${value}:00Z`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
