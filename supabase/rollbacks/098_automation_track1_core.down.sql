-- Down for 098_automation_track1_core.sql. Destructive for the automation
-- data only (settings row, price-change log, the new order columns). Restores
-- treasury_unsettled_orders exactly as 073 defined it.
drop function if exists public.automation_flag_order(uuid, text);
drop function if exists public.automation_confirm_due(integer);
drop function if exists public.automation_set_confirm_state(uuid, text[], text, boolean);
drop function if exists public.automation_order_brief(uuid);
drop function if exists public.automation_settings_get();
drop function if exists public.order_confirm_wallet_payment(uuid, uuid, uuid);
drop function if exists public.order_set_price(uuid, numeric, uuid, uuid, text);

drop view if exists public.treasury_agent_holdings;
drop view if exists public.treasury_unsettled_orders;
create view public.treasury_unsettled_orders
with (security_invoker = true) as
select o.id as order_id,
       o.country_id,
       o.delivery_agent_id,
       case when o.status = 'shipped' then 'sale' else 'return_fee' end as kind,
       o.total_price,
       o.delivery_cost,
       o.quantity,
       o.customer_name,
       o.phone,
       o.ordered_at,
       o.shipped_at,
       o.returned_at,
       p.name_ar as product_name,
       (co.order_id is not null) as carried_over
  from public.orders o
  join public.products p on p.id = o.product_id
  join public.treasury_settings s on s.country_id = o.country_id
  left join public.treasury_carried_over_orders co on co.order_id = o.id
 where o.deleted_at is null
   and p.fulfillment_type = 'owned'
   and (o.status = 'shipped' or (o.status = 'internal_return' and o.returned_at is not null))
   and (co.order_id is not null or (o.shipped_at is not null and o.shipped_at >= s.go_live_at))
   and not exists (
     select 1 from public.treasury_settlement_orders so
      where so.order_id = o.id and not so.voided
   );

create view public.treasury_agent_holdings
with (security_invoker = true) as
select u.country_id,
       u.delivery_agent_id as party_id,
       count(*) filter (where u.kind = 'sale')::integer as unsettled_orders,
       coalesce(sum(u.total_price) filter (where u.kind = 'sale'), 0)::numeric(14, 2) as cash_held,
       count(*) filter (where u.kind = 'return_fee')::integer as returns_awaiting_fee
  from public.treasury_unsettled_orders u
 group by u.country_id, u.delivery_agent_id;

drop table if exists public.order_price_changes;
drop index if exists public.order_price_changes_payment_account_idx;
drop index if exists public.orders_confirm_state_idx;
drop index if exists public.orders_payment_awaiting_idx;
alter table public.orders drop constraint if exists orders_confirm_state_check;
alter table public.orders drop constraint if exists orders_payment_state_check;
alter table public.orders drop constraint if exists orders_station_fee_check;
alter table public.orders
  drop column if exists confirm_state,
  drop column if exists confirm_sent_at,
  drop column if exists confirm_reminders,
  drop column if exists confirm_last_at,
  drop column if exists is_interior,
  drop column if exists station_fee,
  drop column if exists payment_state,
  drop column if exists payment_account_id,
  drop column if exists payment_confirmed_at,
  drop column if exists payment_confirmed_by,
  drop column if exists automation_alert,
  drop column if exists automation_alert_at;
drop table if exists public.automation_settings;
