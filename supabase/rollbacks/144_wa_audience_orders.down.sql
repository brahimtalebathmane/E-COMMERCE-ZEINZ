-- Down for 144: campaigns saved with audience_filters.kind = orders fall back to
-- their audience_type (all_confirmed / by_product) once the app code is reverted.
drop function if exists public.marketing_audience_orders(uuid[], text[], uuid);
