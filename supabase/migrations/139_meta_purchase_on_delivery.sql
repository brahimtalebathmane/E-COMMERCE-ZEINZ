-- 139: Meta Purchase is sent when an order is DELIVERED (status shipped), not
-- when it is confirmed (Brahim, 2026-12-25).
--
-- Most deliveries do not go through the app: record_delivery_collection calls
-- change_order_status inside SQL. So the Purchase starts from the status change
-- itself: an AFTER UPDATE OF status trigger queues one 'meta_purchase' job
-- (migration 134 queue) per order, and /api/cron/meta-purchase (called every
-- minute by netlify/functions/wa-automation-tick-scheduled.mjs) sends it with
-- dispatchMetaEvent(…, "purchase").
--
-- - Only a change INTO shipped from another status, on a live order whose
--   Purchase has not gone out yet (an order whose Purchase went out at
--   confirmation under the old rule is never queued).
-- - dedupe_key 'meta_purchase:<order id>': at most one job per order, ever.
-- - The trigger never fails the status change: any error is a WARNING only.
--   A delivery or a collection must never fail because of Meta.
-- - No existing order is queued (no backfill). record_delivery_collection is
--   untouched.
create or replace function public.orders_enqueue_meta_purchase()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
begin
  begin
    if new.status = 'shipped'
       and old.status is distinct from 'shipped'
       and new.deleted_at is null
       and new.meta_purchase_sent is not true then
      perform public.jobs_enqueue(
        'meta_purchase',
        jsonb_build_object('order_id', new.id),
        'meta_purchase:' || new.id::text,
        0,
        10
      );
    end if;
  exception when others then
    raise warning 'meta purchase: could not queue the Purchase for order %: %', new.id, sqlerrm;
  end;
  return null;
end;
$$;

revoke execute on function public.orders_enqueue_meta_purchase() from public, anon, authenticated;

create trigger trg_orders_zz_meta_purchase_on_delivery
  after update of status on public.orders
  for each row
  when (new.status = 'shipped' and old.status is distinct from new.status)
  execute function public.orders_enqueue_meta_purchase();

comment on function public.orders_enqueue_meta_purchase() is
  '139: queues one meta_purchase job (dedupe meta_purchase:<id>) when an order becomes shipped and its Purchase is not sent. Never raises.';
