-- 143: all_contacts audience filtered by the answer to an earlier campaign
-- (owner 2026-12-26, «ابنِ الفلتر»): the second step of a marketing sequence.
--
-- audience_filters gains two keys, read by marketing_contacts_filtered (so the
-- marketing page count, the campaign INSERT and the contacts list all agree):
--   prev_campaign_id  uuid of an earlier campaign
--   prev_response     what that number did after the message was SENT to it:
--     received         the message was sent (any answer)
--     no_reply         no button, no message from them, no order since
--     tapped_no_order  tapped «اطلب الآن» and has no order since
--     ordered          has an order (not cancelled) since the message
--     declined         tapped «لست مهتمًا»
-- Without prev_campaign_id the function behaves exactly as before.
-- Every other rule (opted out, team numbers, 7 days, decline of the product,
-- open order) still applies on top, in marketing_contacts_audience and at send.
--
-- Replaced in place (create or replace, same signature): marketing_contacts_filtered.
-- Its previous body is saved in migration_function_backups (migration '143').

insert into public.migration_function_backups (migration, signature, definition)
select '143', p.oid::regprocedure::text, pg_get_functiondef(p.oid)
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname = 'marketing_contacts_filtered'
on conflict (migration, signature) do nothing;

create or replace function public.marketing_contacts_filtered(p_search text, p_filters jsonb)
returns table(phone text, name text, wa_name text, language text, first_at timestamp with time zone, last_at timestamp with time zone, orders_count integer, last_product_id uuid, last_product_name text, asked_product_id uuid, stopped boolean, conversation_id uuid)
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  f jsonb := coalesce(p_filters, '{}'::jsonb);
  v_ordered text := nullif(f->>'ordered', '');
  v_lang text := nullif(f->>'language', '');
  v_promo text := nullif(f->>'promo', '');
  v_days integer := case when coalesce(f->>'last_days', '') ~ '^[0-9]{1,4}$' then (f->>'last_days')::integer end;
  v_product uuid := case when coalesce(f->>'product_id', '') ~* '^[0-9a-f-]{36}$' then (f->>'product_id')::uuid end;
  v_search text := nullif(btrim(coalesce(p_search, '')), '');
  v_digits text := nullif(regexp_replace(coalesce(p_search, ''), '\D', '', 'g'), '');
  -- 143
  v_prev uuid := case when coalesce(f->>'prev_campaign_id', '') ~* '^[0-9a-f-]{36}$' then (f->>'prev_campaign_id')::uuid end;
  v_answer text := case when f->>'prev_response' in ('received', 'no_reply', 'tapped_no_order', 'ordered', 'declined')
                        then f->>'prev_response' else 'received' end;
begin
  return query
  with prev as (
    -- 143: what each number did after the earlier campaign's message (sent ones only).
    select r.phone_key as k,
           r.response,
           exists (
             select 1 from public.orders o
             where o.deleted_at is null and o.status <> 'cancelled'
               and public.marketing_phone_key(o.phone) = r.phone_key
               and o.created_at >= r.sent_at
           ) as has_order,
           exists (
             select 1 from public.wa_conversations c
             join public.wa_messages m on m.conversation_id = c.id
             where c.wa_id = r.phone_key and m.direction = 'in' and m.sent_at >= r.sent_at
           ) as wrote
    from public.marketing_campaign_recipients r
    where v_prev is not null
      and r.campaign_id = v_prev
      and r.status = 'sent'
      and r.sent_at is not null
      and r.phone_key is not null
  ),
  picked as (
    select distinct p.k from prev p
    where v_answer = 'received'
       or (v_answer = 'declined' and p.response = 'declined')
       or (v_answer = 'ordered' and p.has_order)
       or (v_answer = 'tapped_no_order' and p.response = 'ordered' and not p.has_order)
       or (v_answer = 'no_reply' and p.response is null and not p.has_order and not p.wrote)
  )
  select b.*
  from public.marketing_contacts_base() b
  where (v_ordered is null or (v_ordered = 'yes' and b.orders_count > 0) or (v_ordered = 'no' and b.orders_count = 0))
    and (v_lang is null or b.language = v_lang)
    and (v_promo is null or (v_promo = 'stopped' and b.stopped) or (v_promo = 'allowed' and not b.stopped))
    and (v_days is null or b.last_at >= now() - make_interval(days => v_days))
    and (v_product is null or b.asked_product_id = v_product or exists (
          select 1 from public.orders o
          where o.deleted_at is null and public.marketing_phone_key(o.phone) = b.phone
            and (o.product_id = v_product
                 or coalesce(o.upsell_items, '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('product_id', v_product::text)))))
    and (v_prev is null or exists (select 1 from picked where picked.k = b.phone))
    and (v_search is null
         or b.name ilike '%' || v_search || '%'
         or b.wa_name ilike '%' || v_search || '%'
         or (v_digits is not null and length(v_digits) >= 3 and b.phone like '%' || v_digits || '%'));
end;
$function$;

revoke all on function public.marketing_contacts_filtered(text, jsonb) from public, anon, authenticated;
grant execute on function public.marketing_contacts_filtered(text, jsonb) to service_role;
