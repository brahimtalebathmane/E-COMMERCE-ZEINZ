import type { AffiliateCommissionType, FulfillmentType, OrderStatus } from "@/types";

export type AdminOrderProduct = {
  name_ar: string;
  slug: string;
  price: number;
  discount_price: number | null;
  media_type: "image" | "video";
  media_url: string;
  fulfillment_type: FulfillmentType;
  affiliate_commission_type: AffiliateCommissionType | null;
  affiliate_sku: string | null;
  affiliate_sheet_url: string | null;
} | null;

export type OrderSource = "storefront" | "manual";

export type AdminOrderRow = {
  id: string;
  product_id: string;
  customer_name: string | null;
  phone: string | null;
  total_price: number;
  currency: string;
  status: OrderStatus;
  completion_token: string;
  /** Immutable row-insert timestamp — audit/Meta/dispatch only. Use ordered_at for display and business logic. */
  created_at: string;
  /** Business date of the sale, editable by admins. */
  ordered_at: string;
  /** Short order code (103), searchable in the list. */
  short_code?: string | null;
  /** When the order became shipped (= delivered to the customer); set by the database. */
  shipped_at?: string | null;
  /** Last change of the row (status included). */
  updated_at?: string | null;
  delivery_cost: number | null;
  note: string | null;
  quantity: number;
  source: OrderSource;
  manual_sale_group_id: string | null;
  meta_lead_sent: boolean | null;
  meta_purchase_sent: boolean | null;
  meta_cancel_sent: boolean | null;
  affiliate_address: string | null;
  affiliate_country: string | null;
  affiliate_city: string | null;
  affiliate_other_costs: number | null;
  affiliate_costs_finalized: boolean;
  unit_price: number | null;
  unit_cost_price: number | null;
  /** 140: the order's other products (main product = product_id / quantity / unit_price). */
  upsell_items?: unknown;
  affiliate_commission_type_at_order: AffiliateCommissionType | null;
  affiliate_fixed_commission_at_order: number | null;
  affiliate_sell_price_at_order: number | null;
  /** Automation F (099): delivery agent progress and the agent holding the order. */
  delivery_state?: string | null;
  delivery_agent_id?: string | null;
  /** 160: «مؤجل» / «لا يرد» marks and the automatic-cancel time. */
  postponed_until?: string | null;
  call_outcome?: string | null;
  call_attempts?: number | null;
  auto_cancel_at?: string | null;
  /** 109: ar / fr (null on old rows = ar). */
  customer_language?: string | null;
  /** 118: the customer's answer under the invoice (satisfied / problem). */
  feedback_status?: string | null;
  /** 150: the customer's WhatsApp location (https://maps.google.com/?q=…) or the Maps link they sent. */
  location_url?: string | null;
  location_name?: string | null;
  treasury_parties?: { name: string } | null;
  /** The WhatsApp conversation the order came from (null without one or without view_whatsapp_conversations). */
  wa_conversations?: { wa_id: string | null } | null;
  /** Delivered, and its money is not in the treasury yet (116; set by the orders page, local market only). */
  uncollected?: boolean;
  products: AdminOrderProduct;
};
