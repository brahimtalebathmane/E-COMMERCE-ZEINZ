-- Rollback of 111: restore the hand-made trigger body (note line), 110's product_name_fr /
-- automation_order_brief / automation_agent_order (re-run those parts of 110_interior_french_human_resume.sql)
-- and 087's wa_bot_catalog. orders.interior_transport_fee is kept (data); drop it by hand if wanted.
create or replace function public.orders_add_interior_transport_fee()
 returns trigger
 language plpgsql
 set search_path to 'public', 'pg_temp'
as $function$
declare fee numeric;
begin
  if coalesce(new.is_interior, false) or position('شركة النقل:' in coalesce(new.delivery_address, '')) > 0 then
    select interior_transport_fee into fee from public.products where id = new.product_id;
    if coalesce(fee, 0) > 0 then
      new.total_price := coalesce(new.total_price, 0) + fee;
      new.note := concat_ws(E'\n', nullif(new.note, ''), 'رسوم شركة النقل ' || fee::int || ' أوقية مضافة إلى السعر (يدفعها الزبون)');
    end if;
  end if;
  return new;
end $function$;

drop function if exists public.order_interior_transport_fee(numeric, text);
-- then: sections 1 and 2 of 110_interior_french_human_resume.sql, and wa_bot_catalog() from 087_wa_bot.sql.
