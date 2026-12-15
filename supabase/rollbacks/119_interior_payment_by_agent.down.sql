-- Rollback of 119 (interior payment confirmed by the agent).
-- record_delivery_collection: re-run its body from 116_delivery_collection_owner_only.sql.
-- Columns are kept (harmless); the re-ask functions are dropped.

create or replace view public.treasury_agent_holdings
with (security_invoker = true) as
 select country_id, delivery_agent_id as party_id,
    (count(*) filter (where kind = 'sale'))::integer as unsettled_orders,
    (coalesce(sum(total_price) filter (where kind = 'sale'), 0))::numeric(14,2) as cash_held,
    (count(*) filter (where kind = 'return_fee'))::integer as returns_awaiting_fee,
    (count(*) filter (where kind = 'interior_payment'))::integer as interior_awaiting_orders,
    (coalesce(sum(total_price) filter (where kind = 'interior_payment'), 0))::numeric(14,2) as interior_awaiting_amount
   from treasury_unsettled_orders u
  group by country_id, delivery_agent_id;
-- (a view cannot lose columns with create or replace: drop and recreate the
--  holdings view without the two interior columns if they must go.)

-- treasury_unsettled_orders before 119: kind = case when status = 'shipped' and
-- payment_state is null and not collected then 'sale' else 'return_fee' end
-- (rest of the definition unchanged).

create or replace function public.order_confirm_wallet_payment(p_order uuid, p_account uuid, p_user uuid default null::uuid)
 returns jsonb language plpgsql security definer set search_path to 'public', 'pg_temp'
as $function$
declare
  v_o public.orders%rowtype;
  v_cat uuid;
  v_tx uuid;
begin
  select * into v_o from public.orders where id = p_order and deleted_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'order_not_found');
  end if;
  if v_o.payment_state is distinct from 'awaiting_payment' then
    return jsonb_build_object('ok', false, 'error', 'not_awaiting_payment');
  end if;
  if not exists (select 1 from public.treasury_accounts a where a.id = p_account and a.country_id = v_o.country_id and a.is_active) then
    return jsonb_build_object('ok', false, 'error', 'unknown_account');
  end if;
  perform public.treasury_require_live(v_o.country_id);
  v_cat := public.treasury_category_id(v_o.country_id, 'sales');
  insert into public.treasury_transactions
    (country_id, account_id, amount, category_id, occurred_on, note, kind, order_id, order_role, created_by)
  values (v_o.country_id, p_account, v_o.total_price, v_cat, public.treasury_today(),
          'دفع محفظة — طلب داخل', 'normal', p_order, 'sale', p_user)
  returning id into v_tx;
  update public.orders
     set payment_state = 'paid', payment_account_id = p_account, payment_confirmed_at = now(), payment_confirmed_by = p_user
   where id = p_order;
  return jsonb_build_object('ok', true, 'transaction_id', v_tx, 'amount', v_o.total_price);
end;
$function$;

drop function if exists public.automation_interior_pay_due_claim(integer, integer, integer);
drop function if exists public.automation_interior_pay_schedule(uuid, integer, boolean);
