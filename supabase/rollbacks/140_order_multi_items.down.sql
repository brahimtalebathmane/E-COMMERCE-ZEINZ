-- Down for 140 (one order, several products). Restores every function body saved in
-- migration_function_backups (migration '140'), the old order_items_v and the old
-- trg_orders_sync_stock columns, then drops what 140 added. The backfilled
-- unit_cost / kind keys stay in orders.upsell_items (harmless for the old code).
-- Stock movements already written for extra lines stay (inventory_movements is append-only).
do $down$
declare
  r record;
begin
  for r in select signature, definition from public.migration_function_backups
            where migration = '140' and signature not like 'view %' and signature not like 'trigger %'
  loop
    execute r.definition;
  end loop;
end
$down$;

drop function if exists public.automation_usage_videos_order(uuid);
drop function if exists public.order_add_item(uuid, uuid, integer, numeric, text, text, uuid);
drop function if exists public.order_clean_items(jsonb, jsonb, uuid);
drop function if exists public.order_set_price_core(uuid, numeric, uuid, uuid, text, boolean);
drop function if exists public.order_lines(uuid);
drop function if exists public.order_extra_cost(jsonb);
drop table if exists public.order_item_requests;

create or replace trigger trg_orders_sync_stock
  after update of status, quantity, deleted_at, return_disposition, product_id, shipped_at, returned_at
  on public.orders
  for each row execute function public.orders_sync_stock();

drop view if exists public.order_items_v;
create view public.order_items_v with (security_invoker = true) as
select o.id as order_id, 0 as line_no, 'main'::text as kind, o.product_id, o.quantity,
       coalesce(o.unit_price, o.total_price / nullif(o.quantity, 0)) as unit_price,
       o.unit_cost_price as unit_cost, null::uuid as offer_id
from public.orders o
union all
select o.id, u.ord::int, 'upsell', nullif(u.item->>'product_id', '')::uuid,
       coalesce((u.item->>'quantity')::int, 1), (u.item->>'unit_price')::numeric, null::numeric,
       nullif(u.item->>'offer_id', '')::uuid
from public.orders o
cross join lateral jsonb_array_elements(case when jsonb_typeof(o.upsell_items) = 'array' then o.upsell_items else '[]'::jsonb end) with ordinality as u(item, ord);
grant select on public.order_items_v to authenticated;
revoke all on public.order_items_v from anon;

drop table if exists public.order_lines_settings;
-- migration_function_backups is kept (other migrations may use it).
