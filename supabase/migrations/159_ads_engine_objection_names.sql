-- 159: ads engine — objection samples also return the customer's saved name,
-- used only to remove it from the texts before any of them goes to the
-- Claude API (never sent). Replaces the 158 function in place, same signature.
-- Rollback: rollbacks/159_ads_engine_objection_names.down.sql (re-run 158's definition).
create or replace function public.ads_engine_objection_samples(p_product uuid, p_since timestamptz, p_limit integer default 40)
returns jsonb
language sql
stable
security definer
set search_path to 'public'
as $$
  with convs as (
    select c.id, c.customer_name, c.area, o.cancel_reason
    from public.wa_conversations c
    left join lateral (
      select o2.status, o2.cancel_reason, o2.confirm_state from public.orders o2
      where o2.wa_conversation_id = c.id and o2.deleted_at is null order by o2.created_at desc limit 1
    ) o on true
    where c.product_id = p_product and c.created_at >= p_since and c.ad_source is not null
      and (o.status is null or o.status in ('cancelled', 'closed_incomplete'))
      and coalesce(o.confirm_state, '') <> 'confirmed'
    order by c.created_at desc
    limit least(greatest(p_limit, 1), 80)
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'reason', cv.cancel_reason,
    'name', cv.customer_name,
    'area', cv.area,
    'texts', (select coalesce(jsonb_agg(m.body order by m.created_at), '[]'::jsonb) from (
       select left(coalesce(wm.text, ''), 300) as body, wm.created_at from public.wa_messages wm
       where wm.conversation_id = cv.id and wm.direction = 'in' and coalesce(wm.text, '') <> ''
       order by wm.created_at limit 8) m)
  )), '[]'::jsonb)
  from convs cv;
$$;
revoke execute on function public.ads_engine_objection_samples(uuid, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.ads_engine_objection_samples(uuid, timestamptz, integer) to service_role;
