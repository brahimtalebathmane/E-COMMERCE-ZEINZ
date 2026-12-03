-- Down for 104_automation_fixes_negotiation.sql: the old negotiation rule text
-- comes back (only where the 104 text is still there, unedited), and the
-- quote without the language.
update public.automation_settings a
   set negotiation_rule_text = e.find, updated_at = now()
  from public.automation_rule_edits e
 where a.id and e.migration = '104' and e.rule_title = 'automation_settings.negotiation_rule_text'
   and e.applied_at is not null and a.negotiation_rule_text = e.replace;
delete from public.automation_rule_edits where migration = '104';

create or replace function public.wa_negotiation_quote(p_conversation uuid, p_product uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'product_id', p.id, 'name_ar', p.name_ar, 'currency', p.currency,
    'price', coalesce(p.discount_price, p.price), 'last_price', p.bot_last_price,
    'objections', coalesce(n.objections, 0), 'last_price_said', coalesce(n.last_price_said, false),
    'agreed_price', n.agreed_price,
    'area', c.area)
  from public.products p
  left join public.wa_conversations c on c.id = p_conversation
  left join public.wa_negotiations n on n.conversation_id = p_conversation and n.product_id = p.id
  where p.id = p_product and p.deleted_at is null and p.bot_enabled
$$;
revoke all on function public.wa_negotiation_quote(uuid, uuid) from public, anon, authenticated;
grant execute on function public.wa_negotiation_quote(uuid, uuid) to service_role;
