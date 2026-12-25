-- Undo 139. Queued meta_purchase jobs are left in public.jobs (harmless once
-- nothing claims them); the app must go back to sending Purchase on confirm.
drop trigger if exists trg_orders_zz_meta_purchase_on_delivery on public.orders;
drop function if exists public.orders_enqueue_meta_purchase();
