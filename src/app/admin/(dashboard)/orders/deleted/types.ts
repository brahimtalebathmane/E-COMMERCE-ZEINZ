import type { OrderStatus } from "@/types";

export type DeletedOrderRow = {
  id: string;
  deleted_at: string;
  ordered_at: string;
  customer_name: string | null;
  phone: string | null;
  total_price: number;
  currency: string;
  status: OrderStatus;
  /** 140: the order's other products (shown as «+N»). */
  upsell_items?: unknown;
  products: { name_ar: string; country_id: string } | { name_ar: string; country_id: string }[] | null;
};
