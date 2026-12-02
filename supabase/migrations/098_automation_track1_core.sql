-- 098_automation_track1_core.sql
-- Automation track 1, phase 1 (owner brief 2026-12-02): A (order confirmation
-- buttons + reminders + call list), B (sale price edits with a silent log),
-- D (interior station fee + wallet payment).
--
-- ADDITIVE ONLY. New table, new nullable / defaulted columns, new functions.
-- No DROP, no RENAME, no type change, no change to an existing check, no
-- UPDATE/DELETE of existing rows. Every switch starts false and test_mode
-- starts true: with all switches off the system behaves exactly as before.
--
-- The one replaced object is the view treasury_unsettled_orders (create or
-- replace, same columns, so re-running 073 stays clean). Its rows only change for
-- orders whose new column payment_state is set, which nothing sets while
-- interior_fee_enabled is false.
--
-- Down: rollbacks/098_automation_track1_core.down.sql

-- 1. Switches and numbers (one row) ---------------------------------------
create table if not exists public.automation_settings (
  id boolean primary key default true check (id),
  -- While true, nothing new is sent except to bot_settings.whitelist_numbers.
  test_mode boolean not null default true,
  -- A. confirmation buttons after the bot records an order
  confirm_buttons_enabled boolean not null default false,
  confirm_reminders_enabled boolean not null default false,
  confirm_reminder_1_minutes integer not null default 5 check (confirm_reminder_1_minutes between 1 and 720),
  confirm_reminder_2_minutes integer not null default 30 check (confirm_reminder_2_minutes between 2 and 1440),
  confirm_call_list_minutes integer not null default 60 check (confirm_call_list_minutes between 3 and 2880),
  -- Optional voice clip for the second reminder (empty for now).
  confirm_voice_clip_id text,
  area_list_enabled boolean not null default false,
  upsell_buttons_enabled boolean not null default false,
  -- D. interior orders
  interior_fee_enabled boolean not null default false,
  interior_station_fee numeric(12, 2) not null default 100 check (interior_station_fee >= 0),
  -- E/F. delivery agents (phase 2 uses these)
  agents_dispatch_enabled boolean not null default false,
  agents_dispatch_enabled_at timestamptz,
  dispatch_timeout_minutes integer not null default 10 check (dispatch_timeout_minutes between 1 and 240),
  no_answer_voice_clip_id text,
  -- C. bot price negotiation (phase 3)
  bot_negotiation_enabled boolean not null default false,
  -- G. daily report (phase 4)
  daily_report_enabled boolean not null default false,
  daily_report_hour integer not null default 22 check (daily_report_hour between 0 and 23),
  owner_report_phone text,
  last_report_on date,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

comment on table public.automation_settings is
  'Automation track 1 switches (single row). Every *_enabled starts false; test_mode (default true) limits every new automatic message to bot_settings.whitelist_numbers. Setting a switch back to false stops that behaviour at once.';

insert into public.automation_settings (id) values (true) on conflict (id) do nothing;

alter table public.automation_settings enable row level security;
drop policy if exists "automation_settings_select" on public.automation_settings;
create policy "automation_settings_select" on public.automation_settings for select to authenticated
  using ((select public.has_panel_permission('manage_whatsapp_bot')));
revoke all on public.automation_settings from anon, authenticated;
grant select on public.automation_settings to authenticated;
grant all on public.automation_settings to service_role;

-- 2. Order columns ----------------------------------------------------------
alter table public.orders
  add column if not exists confirm_state text,
  add column if not exists confirm_sent_at timestamptz,
  add column if not exists confirm_reminders integer not null default 0,
  add column if not exists confirm_last_at timestamptz,
  add column if not exists is_interior boolean,
  add column if not exists station_fee numeric(12, 2),
  add column if not exists payment_state text,
  add column if not exists payment_account_id uuid references public.treasury_accounts (id),
  add column if not exists payment_confirmed_at timestamptz,
  add column if not exists payment_confirmed_by uuid,
  add column if not exists automation_alert text,
  add column if not exists automation_alert_at timestamptz;

alter table public.orders drop constraint if exists orders_confirm_state_check;
alter table public.orders add constraint orders_confirm_state_check check (
  confirm_state is null or confirm_state in ('awaiting', 'reminded_1', 'reminded_2', 'call_list', 'confirmed', 'edit_requested'));
alter table public.orders drop constraint if exists orders_payment_state_check;
alter table public.orders add constraint orders_payment_state_check check (
  payment_state is null or payment_state in ('awaiting_payment', 'paid'));
alter table public.orders drop constraint if exists orders_station_fee_check;
alter table public.orders add constraint orders_station_fee_check check (station_fee is null or station_fee >= 0);

comment on column public.orders.confirm_state is
  'WhatsApp confirmation buttons (automation A): awaiting → reminded_1 → reminded_2 → call_list, or confirmed / edit_requested. Null = not sent.';
comment on column public.orders.payment_state is
  'Interior order paid by the customer straight into a wallet (automation D): awaiting_payment until staff confirms it into a treasury account (paid). The agent never owes its cash.';
comment on column public.orders.station_fee is
  'Interior station fee included in total_price (automation D).';

create index if not exists orders_confirm_state_idx on public.orders (confirm_state, confirm_sent_at)
  where confirm_state in ('awaiting', 'reminded_1', 'reminded_2') and deleted_at is null;
create index if not exists orders_payment_awaiting_idx on public.orders (payment_state)
  where payment_state = 'awaiting_payment' and deleted_at is null;

-- 3. Price changes (silent log, B) -----------------------------------------
create table if not exists public.order_price_changes (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  old_total numeric(12, 2) not null,
  new_total numeric(12, 2) not null,
  old_unit_price numeric(12, 2),
  new_unit_price numeric(12, 2),
  changed_by uuid,
  changed_by_agent_id uuid references public.treasury_parties (id),
  source text not null check (source in ('admin', 'agent', 'bot')),
  purchase_already_sent boolean not null default false,
  settled_before boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists order_price_changes_order_idx on public.order_price_changes (order_id, created_at desc);
create index if not exists order_price_changes_agent_idx on public.order_price_changes (changed_by_agent_id) where changed_by_agent_id is not null;
create index if not exists order_price_changes_payment_account_idx on public.orders (payment_account_id) where payment_account_id is not null;

drop trigger if exists trg_order_price_changes_append_only on public.order_price_changes;
create trigger trg_order_price_changes_append_only
  before update or delete on public.order_price_changes
  for each row execute function public.forbid_update_delete();

alter table public.order_price_changes enable row level security;
drop policy if exists "order_price_changes_select" on public.order_price_changes;
create policy "order_price_changes_select" on public.order_price_changes for select to authenticated
  using ((select public.has_panel_permission('view_orders')));
revoke all on public.order_price_changes from anon, authenticated;
grant select on public.order_price_changes to authenticated;
grant all on public.order_price_changes to service_role;

-- Sets the final sale price of an order (any order, any amount > 0, no
-- conditions — owner rule B). total_price is what the customer pays (station
-- fee and accepted add-ons included); unit_price is recomputed from it. The
-- Purchase event uses total_price when it is sent, so an unsent Purchase
-- carries the new value. A Purchase already sent is never re-sent (Meta does
-- not de-duplicate business_messaging): the difference is logged in
-- meta_event_log only.
create or replace function public.order_set_price(
  p_order uuid,
  p_new_total numeric,
  p_user uuid default null,
  p_agent uuid default null,
  p_source text default 'admin'
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_o public.orders%rowtype;
  v_new numeric := round(p_new_total, 2);
  v_addons numeric;
  v_unit numeric;
  v_settled boolean;
begin
  if p_new_total is null or p_new_total <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_amount');
  end if;
  if p_source not in ('admin', 'agent', 'bot') then
    return jsonb_build_object('ok', false, 'error', 'invalid_source');
  end if;
  select * into v_o from public.orders where id = p_order and deleted_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'order_not_found');
  end if;
  if v_o.total_price = v_new then
    return jsonb_build_object('ok', true, 'unchanged', true, 'old_total', v_o.total_price, 'new_total', v_new);
  end if;

  select coalesce(sum((i ->> 'unit_price')::numeric * coalesce((i ->> 'quantity')::numeric, 1)), 0)
    into v_addons from jsonb_array_elements(coalesce(v_o.upsell_items, '[]'::jsonb)) i;
  v_unit := round(greatest(v_new - coalesce(v_o.station_fee, 0) - v_addons, 0) / greatest(v_o.quantity, 1), 2);
  v_settled := exists (select 1 from public.treasury_settlement_orders so where so.order_id = p_order and not so.voided)
            or coalesce(v_o.payment_state = 'paid', false);

  update public.orders set total_price = v_new, unit_price = v_unit where id = p_order;

  insert into public.order_price_changes
    (order_id, old_total, new_total, old_unit_price, new_unit_price, changed_by, changed_by_agent_id, source,
     purchase_already_sent, settled_before)
  values (p_order, v_o.total_price, v_new, v_o.unit_price, v_unit, p_user, p_agent, p_source,
          coalesce(v_o.meta_purchase_sent, false), v_settled);

  if coalesce(v_o.meta_purchase_sent, false) then
    insert into public.meta_event_log (event_type, order_id, product_id, event_id, state, reason, detail)
    values ('purchase', p_order, v_o.product_id, coalesce(v_o.meta_event_id, 'price-change-' || p_order::text), 'skipped',
            'price_changed_after_purchase',
            jsonb_build_object('old_total', v_o.total_price, 'new_total', v_new, 'difference', v_new - v_o.total_price)::text);
  end if;

  return jsonb_build_object('ok', true, 'unchanged', false, 'old_total', v_o.total_price, 'new_total', v_new,
    'unit_price', v_unit, 'purchase_already_sent', coalesce(v_o.meta_purchase_sent, false), 'settled', v_settled,
    'delivery_agent_id', v_o.delivery_agent_id, 'status', v_o.status, 'currency', v_o.currency);
end;
$$;

-- 4. Interior wallet payment (D) --------------------------------------------
-- Staff confirms the customer's wallet payment into a treasury account: one
-- sales entry for the order (outside any agent settlement).
create or replace function public.order_confirm_wallet_payment(p_order uuid, p_account uuid, p_user uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
$$;

-- The agent never owes the cash of a wallet-paid order: it is listed as a
-- fee-only line (kind return_fee: collected 0, his fee counted), exactly
-- like before for every other order.
create or replace view public.treasury_unsettled_orders
with (security_invoker = true) as
select o.id as order_id,
       o.country_id,
       o.delivery_agent_id,
       case when o.status = 'shipped' and o.payment_state is null then 'sale' else 'return_fee' end as kind,
       o.total_price,
       o.delivery_cost,
       o.quantity,
       o.customer_name,
       o.phone,
       o.ordered_at,
       o.shipped_at,
       o.returned_at,
       p.name_ar as product_name,
       (co.order_id is not null) as carried_over
  from public.orders o
  join public.products p on p.id = o.product_id
  join public.treasury_settings s on s.country_id = o.country_id
  left join public.treasury_carried_over_orders co on co.order_id = o.id
 where o.deleted_at is null
   and p.fulfillment_type = 'owned'
   and (o.status = 'shipped' or (o.status = 'internal_return' and o.returned_at is not null))
   and (co.order_id is not null or (o.shipped_at is not null and o.shipped_at >= s.go_live_at))
   and not exists (
     select 1 from public.treasury_settlement_orders so
      where so.order_id = o.id and not so.voided
   );

-- 5. Functions for the wa-bot Edge Function (service role only) -------------

-- Settings + the bot whitelist (test mode) in one read.
create or replace function public.automation_settings_get()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select to_jsonb(a) || jsonb_build_object(
    'whitelist_mode', coalesce(b.whitelist_mode, true),
    'whitelist_numbers', coalesce(to_jsonb(b.whitelist_numbers), '[]'::jsonb))
  from public.automation_settings a
  left join public.bot_settings b on true
  where a.id
$$;

-- What the confirmation message needs about an order.
create or replace function public.automation_order_brief(p_order uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'id', o.id, 'status', o.status, 'quantity', o.quantity, 'total_price', o.total_price, 'unit_price', o.unit_price,
    'currency', o.currency, 'delivery_area', o.delivery_area, 'delivery_address', o.delivery_address,
    'station_fee', o.station_fee, 'is_interior', o.is_interior, 'confirm_state', o.confirm_state,
    'confirm_sent_at', o.confirm_sent_at, 'confirm_reminders', o.confirm_reminders,
    'wa_conversation_id', o.wa_conversation_id, 'product_id', o.product_id, 'product_name', p.name_ar,
    'deleted', o.deleted_at is not null, 'meta_purchase_sent', coalesce(o.meta_purchase_sent, false),
    'upsell_items', o.upsell_items,
    'conversation', (select jsonb_build_object('id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id,
                       'language', c.language, 'opted_out', c.opted_out, 'last_customer_message_at', c.last_customer_message_at)
                     from public.wa_conversations c where c.id = o.wa_conversation_id))
  from public.orders o join public.products p on p.id = o.product_id
  where o.id = p_order
$$;

-- Compare-and-set on confirm_state. Returns true when it changed.
create or replace function public.automation_set_confirm_state(
  p_order uuid, p_from text[], p_to text, p_count_reminder boolean default false)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  update public.orders
     set confirm_state = p_to,
         confirm_sent_at = case when p_to = 'awaiting' and confirm_sent_at is null then now() else confirm_sent_at end,
         confirm_reminders = confirm_reminders + case when p_count_reminder then 1 else 0 end,
         confirm_last_at = now()
   where id = p_order
     and deleted_at is null
     and ((p_from is null and confirm_state is null) or confirm_state = any(p_from))
  returning id into v_id;
  return v_id is not null;
end;
$$;

-- Orders whose confirmation is waiting (reminders and the call list).
create or replace function public.automation_confirm_due(p_limit integer default 50)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(x order by x ->> 'confirm_sent_at'), '[]'::jsonb) from (
    select jsonb_build_object('id', o.id, 'status', o.status, 'confirm_state', o.confirm_state,
             'confirm_sent_at', o.confirm_sent_at, 'confirm_reminders', o.confirm_reminders) x
    from public.orders o
    where o.confirm_state in ('awaiting', 'reminded_1', 'reminded_2') and o.deleted_at is null
    order by o.confirm_sent_at
    limit greatest(1, least(p_limit, 200))
  ) s
$$;

-- An automation alert on the order (and its chat, when it has one), shown to the team.
create or replace function public.automation_flag_order(p_order uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_conv uuid;
begin
  update public.orders set automation_alert = left(p_reason, 300), automation_alert_at = now()
   where id = p_order returning wa_conversation_id into v_conv;
  if v_conv is not null then
    update public.wa_conversations
       set needs_attention = true, attention_reason = left('أتمتة: ' || p_reason, 300), attention_at = now()
     where id = v_conv;
  end if;
end;
$$;

revoke all on function public.order_set_price(uuid, numeric, uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.order_confirm_wallet_payment(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.automation_settings_get() from public, anon, authenticated;
revoke all on function public.automation_order_brief(uuid) from public, anon, authenticated;
revoke all on function public.automation_set_confirm_state(uuid, text[], text, boolean) from public, anon, authenticated;
revoke all on function public.automation_confirm_due(integer) from public, anon, authenticated;
revoke all on function public.automation_flag_order(uuid, text) from public, anon, authenticated;
grant execute on function public.order_set_price(uuid, numeric, uuid, uuid, text) to service_role;
grant execute on function public.order_confirm_wallet_payment(uuid, uuid, uuid) to service_role;
grant execute on function public.automation_settings_get() to service_role;
grant execute on function public.automation_order_brief(uuid) to service_role;
grant execute on function public.automation_set_confirm_state(uuid, text[], text, boolean) to service_role;
grant execute on function public.automation_confirm_due(integer) to service_role;
grant execute on function public.automation_flag_order(uuid, text) to service_role;
