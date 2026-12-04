-- 109_agent_languages.sql
-- Owner brief 2026-12-04: route orders to delivery agents by language. A
-- French-speaking customer's order is offered only to agents who speak French,
-- an Arabic one only to agents who speak Arabic.
--
-- ADDITIVE ONLY: two new columns (with their own CHECKs), one new BEFORE INSERT
-- trigger that only fills the new column, new functions, and three existing
-- functions replaced with the same signature and the same behaviour plus the
-- language (automation_agent_json, automation_agent_order: one more key each;
-- automation_reoffer_log: one more allowed label). The only data written is the
-- backfill of the NEW column (null rows of confirmed, undelivered orders).
-- No DROP, no RENAME, no type change, no existing constraint touched.
--
-- Down: rollbacks/109_agent_languages.down.sql

-- 1. Columns ------------------------------------------------------------------
alter table public.treasury_parties
  add column if not exists delivery_languages text[] not null default '{ar}';
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'treasury_parties_delivery_languages_check') then
    alter table public.treasury_parties add constraint treasury_parties_delivery_languages_check
      check (delivery_languages <@ array['ar', 'fr']::text[] and cardinality(delivery_languages) >= 1);
  end if;
end;
$$;
comment on column public.treasury_parties.delivery_languages is
  'Languages a delivery agent speaks (ar / fr, at least one). Orders are offered only to agents who speak the order''s customer_language. 109.';

alter table public.orders
  add column if not exists customer_language text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'orders_customer_language_check') then
    alter table public.orders add constraint orders_customer_language_check
      check (customer_language is null or customer_language in ('ar', 'fr'));
  end if;
end;
$$;
comment on column public.orders.customer_language is
  'Language of the customer (ar / fr): set on insert from the WhatsApp conversation, else ar; staff may change it (logged in order_status_history). Null = ar. 109.';

-- 2. Set on creation ----------------------------------------------------------
create or replace function public.orders_fill_customer_language()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.customer_language is null then
    new.customer_language := coalesce(
      (select case when c.language = 'fr' then 'fr' else 'ar' end
         from public.wa_conversations c where c.id = new.wa_conversation_id),
      'ar');
  end if;
  return new;
end;
$$;
revoke all on function public.orders_fill_customer_language() from public, anon, authenticated;

drop trigger if exists trg_orders_customer_language on public.orders;
create trigger trg_orders_customer_language before insert on public.orders
  for each row execute function public.orders_fill_customer_language();

-- 3. Backfill: only null rows of orders still confirmed and not delivered ----
update public.orders o
   set customer_language = coalesce(
     (select case when c.language = 'fr' then 'fr' else 'ar' end
        from public.wa_conversations c where c.id = o.wa_conversation_id),
     'ar')
 where o.customer_language is null
   and o.status = 'confirmed'
   and o.delivery_state is distinct from 'delivered';

-- 4. The agent and order JSON carry the language ------------------------------
create or replace function public.automation_agent_json(p public.treasury_parties)
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $$
  select jsonb_build_object('id', p.id, 'name', p.name, 'whatsapp_phone', p.whatsapp_phone,
    'default_delivery_fee', p.default_delivery_fee, 'is_available', p.is_available,
    'dispatch_enabled', p.dispatch_enabled, 'is_active', p.is_active,
    'delivery_languages', to_jsonb(coalesce(p.delivery_languages, array['ar']::text[])))
$$;

-- 103's agent order + customer_language (null → ar).
create or replace function public.automation_agent_order(p_order uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'id', o.id, 'status', o.status, 'delivery_state', o.delivery_state, 'delivery_agent_id', o.delivery_agent_id,
    'customer_name', o.customer_name, 'phone', o.phone, 'delivery_area', o.delivery_area,
    'delivery_address', o.delivery_address, 'product_name', p.name_ar, 'quantity', o.quantity,
    'total_price', o.total_price, 'station_fee', o.station_fee, 'is_interior', o.is_interior, 'note', o.note,
    'call_attempts', o.call_attempts, 'postponed_until', o.postponed_until, 'upsell_items', o.upsell_items,
    'wa_conversation_id', o.wa_conversation_id, 'payment_state', o.payment_state, 'short_code', o.short_code,
    'customer_language', coalesce(o.customer_language, 'ar'),
    'conversation', (select jsonb_build_object('id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id,
                       'opted_out', c.opted_out, 'last_customer_message_at', c.last_customer_message_at, 'language', c.language)
                     from public.wa_conversations c where c.id = o.wa_conversation_id))
  from public.orders o join public.products p on p.id = o.product_id
  where o.id = p_order and o.deleted_at is null
$$;

-- 5. Auto re-offer on «بدء العمل»: only orders in a language he speaks -------
-- 108's candidates + the language filter (new name: no overload ambiguity).
create or replace function public.automation_reoffer_candidates_lang(p_agent uuid, p_limit integer, p_languages text[])
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(x.id order by x.created_at), '[]'::jsonb) from (
    select o.id, o.created_at from public.orders o
    where o.status = 'confirmed' and o.deleted_at is null and o.delivery_agent_id is null and o.delivery_state = 'offered'
      and coalesce(o.customer_language, 'ar') = any(coalesce(p_languages, array['ar']::text[]))
      and not exists (select 1 from public.order_dispatch_offers d
                       where d.order_id = o.id and d.agent_id = p_agent and d.withdrawn_at > now() - interval '1 hour')
    order by o.created_at
    limit greatest(0, least(coalesce(p_limit, 10), 50))
  ) x
$$;

-- 6. History labels: 108's two + the staff language override ----------------
create or replace function public.automation_reoffer_log(p_order uuid, p_user uuid, p_label text, p_detail jsonb default '{}'::jsonb)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  select o.id, o.status, p_label, p_user, coalesce(p_detail, '{}'::jsonb)
  from public.orders o where o.id = p_order
    and p_label in ('re-offered', 'auto re-offered on availability', 'language override')
$$;

-- 7. Staff changes the order's language (order modal) ------------------------
-- Under the row lock; unchanged → ok without a history row; otherwise one
-- order_status_history row «customer language changed» (status unchanged,
-- detail {from, to}) with the staff member.
create or replace function public.order_set_customer_language(p_order uuid, p_language text, p_user uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_old text;
begin
  if p_language is null or p_language not in ('ar', 'fr') then
    return jsonb_build_object('ok', false, 'error', 'invalid_language');
  end if;
  select status, coalesce(customer_language, 'ar') into v_status, v_old
    from public.orders where id = p_order and deleted_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if v_old = p_language then
    update public.orders set customer_language = p_language where id = p_order and customer_language is null;
    return jsonb_build_object('ok', true, 'changed', false, 'language', p_language);
  end if;
  update public.orders set customer_language = p_language where id = p_order;
  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  values (p_order, v_status, 'customer language changed', p_user, jsonb_build_object('from', v_old, 'to', p_language));
  return jsonb_build_object('ok', true, 'changed', true, 'language', p_language, 'from', v_old);
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.automation_agent_order(uuid)',
    'public.automation_reoffer_candidates_lang(uuid, integer, text[])',
    'public.automation_reoffer_log(uuid, uuid, text, jsonb)',
    'public.order_set_customer_language(uuid, text, uuid)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;
