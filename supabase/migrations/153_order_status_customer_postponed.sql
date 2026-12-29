-- 153_order_status_customer_postponed.sql (part 1 of 2, see 153b)
-- Owner brief 2026-12-29: orders the customer postpones before confirming, with
-- one WhatsApp reminder only. Two new order statuses:
--   customer_postponed  «مؤجل من الزبون»: before confirmation, no stock held,
--                       not sent to agents, no LeadSubmitted / CancelledLead;
--   closed_incomplete   «مغلق: لم يكتمل»: not «ملغي», not in agents' cancel rate,
--                       can be reopened.
-- Widening the CHECK only (no row changes). Applied 2026-12-29 ~03:25 UTC.
alter table public.orders
  drop constraint orders_status_check,
  add constraint orders_status_check check (status = any (array['pending','confirmed','shipped','cancelled','requires_human_intervention','internal_return','customer_postponed','closed_incomplete']::text[])) not valid;
alter table public.orders validate constraint orders_status_check;
