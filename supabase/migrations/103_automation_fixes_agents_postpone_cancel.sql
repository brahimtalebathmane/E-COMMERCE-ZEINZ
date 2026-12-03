-- 103_automation_fixes_agents_postpone_cancel.sql
-- Automation track 1 fixes, phase 2 (owner brief 2026-12-03): sections 6
-- (agents: short order code, «طلباتي», a reply tied to its order, open-order
-- limit), 7 (postponement typed by the agent, staff postponement, the due
-- reminder claimed once), 8 (cancellation note) and 5 (the customer cancels
-- from WhatsApp).
--
-- ADDITIVE ONLY: new nullable / defaulted columns, two new tables, one
-- sequence, one trigger (it can never block an order insert: any error
-- leaves short_code empty), new functions, and three functions replaced with
-- the same signature and the same fields plus new ones (order brief, agent
-- order). Existing orders are NOT updated (no backfill: they keep no code).
-- No DROP, no RENAME, no type change, no existing check touched, no DELETE.
-- New behaviour stays behind switches: customer_cancel_enabled (new, false)
-- and agents_dispatch_enabled (existing, false). The staff postponement and
-- the due reminder to the team work without a switch (owner's brief).
-- Down: rollbacks/103_automation_fixes_agents_postpone_cancel.down.sql

-- 1. Settings ---------------------------------------------------------------
alter table public.automation_settings
  add column if not exists customer_cancel_enabled boolean not null default false,
  add column if not exists max_open_orders_per_agent integer default 5,
  -- Rule replacements applied to the shop rules only while a switch is on: { "<switch>": [{find, replace}] }.
  add column if not exists switch_rule_patches jsonb not null default '{}'::jsonb;

alter table public.automation_settings drop constraint if exists automation_settings_max_open_orders_check;
alter table public.automation_settings add constraint automation_settings_max_open_orders_check
  check (max_open_orders_per_agent is null or max_open_orders_per_agent between 1 and 50);

comment on column public.automation_settings.max_open_orders_per_agent is
  'An agent holding this many open orders (accepted / no answer / postponed) gets no new offer. Null = no limit.';

-- Section 5.4: while customer_cancel_enabled is on, a cancellation before delivery is not handed to the team.
update public.automation_settings
   set switch_rule_patches = switch_rule_patches || jsonb_build_object('customer_cancel_enabled', jsonb_build_array(
     jsonb_build_object('find', '- إلغاء طلب بعد «التأكيد»، أو سؤال عن موعد وصول طلب سابق.',
                        'replace', '- إلغاء طلب سُلّم بالفعل، أو سؤال عن موعد وصول طلب سابق. (إلغاء طلب لم يُسلَّم ليس تحويلاً: استدعِ request_order_cancellation.)'),
     jsonb_build_object('find', 'الإلغاء والشكوى فقط: handoff_to_human.',
                        'replace', 'الشكوى فقط: handoff_to_human. الإلغاء قبل التسليم: request_order_cancellation.'),
     jsonb_build_object('find', '- إلغاء، أو سؤال عن موعد وصول الطلب: handoff_to_human.',
                        'replace', '- إلغاء قبل التسليم: request_order_cancellation. سؤال عن موعد وصول الطلب: handoff_to_human.')))
 where id and not (switch_rule_patches ? 'customer_cancel_enabled');

-- 2. Orders -----------------------------------------------------------------
alter table public.orders
  add column if not exists short_code text,
  add column if not exists cancel_note text,
  add column if not exists cancel_source text,
  add column if not exists postponed_by uuid,
  add column if not exists postponed_at timestamptz;

alter table public.orders drop constraint if exists orders_cancel_source_check;
alter table public.orders add constraint orders_cancel_source_check
  check (cancel_source is null or cancel_source in ('customer', 'agent'));
alter table public.orders drop constraint if exists orders_cancel_note_check;
alter table public.orders add constraint orders_cancel_note_check check (cancel_note is null or length(cancel_note) <= 500);

create unique index if not exists orders_short_code_key on public.orders (short_code) where short_code is not null;
create index if not exists orders_postponed_until_idx on public.orders (postponed_until)
  where postponed_until is not null and deleted_at is null;

comment on column public.orders.short_code is
  'Short order code (A17, B3, …) shown to the customer, the agents and the panel (brief 2026-12-03). New orders only.';
comment on column public.orders.cancel_note is 'Free note on a cancellation (the agent''s note, or «ألغاه الزبون عبر واتساب»).';
comment on column public.orders.cancel_source is 'Who cancelled from WhatsApp: customer (button) or agent. Null = the panel.';

create sequence if not exists public.order_short_code_seq;

-- n → A1 … A999, B1 … Z999, AA1 …
create or replace function public.order_short_code_for(n bigint)
returns text
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_block bigint := (n - 1) / 999;
  v_letters text := '';
begin
  loop
    v_letters := chr(65 + (v_block % 26)::int) || v_letters;
    v_block := v_block / 26 - 1;
    exit when v_block < 0;
  end loop;
  return v_letters || (((n - 1) % 999) + 1)::text;
end;
$$;

create or replace function public.orders_set_short_code()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_code text;
  v_try integer := 0;
begin
  if new.short_code is not null then
    return new;
  end if;
  begin
    loop
      v_code := public.order_short_code_for(nextval('public.order_short_code_seq'));
      v_try := v_try + 1;
      exit when not exists (select 1 from public.orders where short_code = v_code) or v_try >= 5;
    end loop;
    new.short_code := v_code;
  exception when others then
    -- Never block an order: no code is better than no order.
    new.short_code := null;
  end;
  return new;
end;
$$;

drop trigger if exists trg_orders_short_code on public.orders;
create trigger trg_orders_short_code before insert on public.orders
  for each row execute function public.orders_set_short_code();

-- 3. Agents: which message is about which order, and the cancellation note ---
create table if not exists public.agent_message_links (
  wamid text primary key,
  agent_id uuid not null references public.treasury_parties (id) on delete cascade,
  order_id uuid not null references public.orders (id) on delete cascade,
  created_at timestamptz not null default now()
);
create index if not exists agent_message_links_order_idx on public.agent_message_links (order_id);
create index if not exists agent_message_links_agent_idx on public.agent_message_links (agent_id);

create table if not exists public.agent_pending_notes (
  agent_id uuid primary key references public.treasury_parties (id) on delete cascade,
  order_id uuid not null references public.orders (id) on delete cascade,
  requested_at timestamptz not null default now()
);
create index if not exists agent_pending_notes_order_idx on public.agent_pending_notes (order_id);

alter table public.agent_message_links enable row level security;
alter table public.agent_pending_notes enable row level security;
-- Service role only (like agent_sessions): no policy on purpose.
revoke all on public.agent_message_links, public.agent_pending_notes from anon, authenticated;
grant all on public.agent_message_links, public.agent_pending_notes to service_role;

-- 4. Functions (service role only) ------------------------------------------

-- 098's brief + the short code.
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
    'upsell_items', o.upsell_items, 'short_code', o.short_code, 'delivery_state', o.delivery_state,
    'delivery_agent_id', o.delivery_agent_id,
    'conversation', (select jsonb_build_object('id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id,
                       'language', c.language, 'opted_out', c.opted_out, 'last_customer_message_at', c.last_customer_message_at)
                     from public.wa_conversations c where c.id = o.wa_conversation_id))
  from public.orders o join public.products p on p.id = o.product_id
  where o.id = p_order
$$;

-- 099's agent order + the short code and the chat's language.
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
    'conversation', (select jsonb_build_object('id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id,
                       'opted_out', c.opted_out, 'last_customer_message_at', c.last_customer_message_at, 'language', c.language)
                     from public.wa_conversations c where c.id = o.wa_conversation_id))
  from public.orders o join public.products p on p.id = o.product_id
  where o.id = p_order and o.deleted_at is null
$$;

-- «طلباتي»: the agent's open orders (at most 10), postponed ones by their time.
create or replace function public.automation_agent_open_orders(p_agent uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(x order by x ->> 'sort'), '[]'::jsonb) from (
    select jsonb_build_object('id', o.id, 'short_code', o.short_code, 'product_name', p.name_ar,
             'customer_name', o.customer_name, 'delivery_area', o.delivery_area, 'delivery_state', o.delivery_state,
             'postponed_until', o.postponed_until,
             'sort', coalesce(to_char(o.postponed_until, 'YYYYMMDDHH24MI'), to_char(o.accepted_at, 'YYYYMMDDHH24MI'))) x
    from public.orders o join public.products p on p.id = o.product_id
    where o.delivery_agent_id = p_agent and o.deleted_at is null and o.status = 'confirmed'
      and o.delivery_state in ('accepted', 'no_answer', 'postponed')
    order by o.accepted_at
    limit 10
  ) s
$$;

-- Available agents under their open-order limit (the ones who get new offers).
create or replace function public.automation_dispatchable_agents()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(public.automation_agent_json(p) || jsonb_build_object('open_orders', n.open_orders) order by p.available_since), '[]'::jsonb)
  from public.treasury_parties p
  cross join lateral (
    select count(*)::int as open_orders from public.orders o
    where o.delivery_agent_id = p.id and o.deleted_at is null and o.status = 'confirmed'
      and o.delivery_state in ('accepted', 'no_answer', 'postponed')) n
  left join public.automation_settings s on s.id
  where p.type = 'delivery_agent' and p.is_active and p.dispatch_enabled and p.is_available and p.whatsapp_phone is not null
    and (s.max_open_orders_per_agent is null or n.open_orders < s.max_open_orders_per_agent)
$$;

create or replace function public.automation_agent_link(p_wamid text, p_agent uuid, p_order uuid)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  insert into public.agent_message_links (wamid, agent_id, order_id) values (p_wamid, p_agent, p_order)
  on conflict (wamid) do nothing
$$;

-- An agent's inbound message: its text, and the order of the message it replies to (only one of HIS messages).
create or replace function public.automation_agent_inbound(p_message uuid, p_agent uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object('text', m.text, 'reply_to_wamid', m.reply_to_wamid,
    'reply_order_id', (select l.order_id from public.agent_message_links l
                        where l.wamid = m.reply_to_wamid and l.agent_id = p_agent))
  from public.wa_messages m where m.id = p_message
$$;

create or replace function public.automation_agent_note_request(p_agent uuid, p_order uuid)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  insert into public.agent_pending_notes (agent_id, order_id, requested_at) values (p_agent, p_order, now())
  on conflict (agent_id) do update set order_id = excluded.order_id, requested_at = now()
$$;

-- The pending note request (10 minutes, then the cancellation stays without a note).
create or replace function public.automation_agent_note_get(p_agent uuid)
returns uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select n.order_id from public.agent_pending_notes n
  where n.agent_id = p_agent and n.requested_at > now() - interval '10 minutes'
$$;

create or replace function public.automation_agent_note_save(p_agent uuid, p_order uuid, p_note text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  delete from public.agent_pending_notes where agent_id = p_agent and order_id = p_order;
  if not found then
    return false;
  end if;
  update public.orders set cancel_note = left(btrim(p_note), 500)
   where id = p_order and delivery_agent_id = p_agent and status = 'cancelled' and cancel_note is null
  returning id into v_id;
  if v_id is not null then
    insert into public.order_delivery_events (order_id, agent_id, action, from_state, to_state, detail)
    values (p_order, p_agent, 'cancel_note', 'cancelled', 'cancelled', jsonb_build_object('note', left(btrim(p_note), 500)));
  end if;
  return v_id is not null;
end;
$$;

-- After an agent cancelled (the app path): who cancelled.
create or replace function public.automation_mark_cancel_source(p_order uuid, p_source text, p_note text default null)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.orders
     set cancel_source = case when p_source in ('customer', 'agent') then p_source else cancel_source end,
         cancel_note = coalesce(cancel_note, nullif(left(btrim(coalesce(p_note, '')), 500), ''))
   where id = p_order and status = 'cancelled'
$$;

-- Section 5: the customer cancelled from WhatsApp (after the app's cancel path).
-- Open offers are answered by the status check (an accept on a cancelled order
-- is refused); the agent holding it is returned so he can be told.
create or replace function public.automation_after_customer_cancel(p_order uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_o public.orders%rowtype;
begin
  select * into v_o from public.orders where id = p_order for update;
  if not found or v_o.status <> 'cancelled' then
    return jsonb_build_object('ok', false);
  end if;
  update public.orders
     set cancel_source = 'customer',
         cancel_note = coalesce(cancel_note, 'ألغاه الزبون عبر واتساب'),
         delivery_state = case when delivery_state is not null then 'cancelled' else delivery_state end
   where id = p_order;
  update public.order_dispatch_offers set response = 'rejected', responded_at = now()
   where order_id = p_order and response is null;
  if v_o.delivery_state is not null then
    insert into public.order_delivery_events (order_id, agent_id, action, from_state, to_state, detail)
    values (p_order, v_o.delivery_agent_id, 'customer_cancelled', v_o.delivery_state, 'cancelled', '{}'::jsonb);
  end if;
  return jsonb_build_object('ok', true, 'agent_id', v_o.delivery_agent_id, 'delivery_state', v_o.delivery_state);
end;
$$;

-- The chat's order the customer may cancel (the latest one that is not cancelled).
create or replace function public.automation_customer_order(p_conversation uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object('id', o.id, 'status', o.status, 'short_code', o.short_code, 'product_name', p.name_ar,
                            'delivery_state', o.delivery_state)
  from public.orders o join public.products p on p.id = o.product_id
  where o.wa_conversation_id = p_conversation and o.deleted_at is null and o.status <> 'cancelled'
  order by o.created_at desc
  limit 1
$$;

-- Section 7b: a staff member postpones an order (any order still open) to a date and time.
create or replace function public.order_staff_postpone(p_order uuid, p_until timestamptz, p_user uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_o public.orders%rowtype;
begin
  if p_until is null or p_until <= now() then
    return jsonb_build_object('ok', false, 'error', 'past');
  end if;
  if p_until > now() + interval '60 days' then
    return jsonb_build_object('ok', false, 'error', 'too_far');
  end if;
  select * into v_o from public.orders where id = p_order and deleted_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'order_not_found');
  end if;
  if v_o.status not in ('pending', 'confirmed', 'requires_human_intervention') then
    return jsonb_build_object('ok', false, 'error', 'not_open');
  end if;
  update public.orders
     set postponed_until = p_until, postponed_notified_at = null, postponed_by = p_user, postponed_at = now(),
         delivery_state = case when delivery_state in ('accepted', 'no_answer', 'postponed') then 'postponed' else delivery_state end
   where id = p_order;
  insert into public.order_delivery_events (order_id, agent_id, action, from_state, to_state, detail)
  values (p_order, null, 'staff_postponed', v_o.delivery_state,
          case when v_o.delivery_state in ('accepted', 'no_answer', 'postponed') then 'postponed' else v_o.delivery_state end,
          jsonb_build_object('until', p_until, 'by', p_user));
  return jsonb_build_object('ok', true, 'delivery_agent_id', v_o.delivery_agent_id);
end;
$$;

-- The due reminder: claimed BEFORE anything is sent (compare-and-set), so
-- overlapping minute ticks never send it twice. Works for staff and agent
-- postponements alike.
create or replace function public.automation_postponed_due_claim(p_limit integer default 20)
returns jsonb
language sql
security definer
set search_path = public, pg_temp
as $$
  with due as (
    select o.id from public.orders o
    where o.postponed_until is not null and o.postponed_until <= now() and o.postponed_notified_at is null
      and o.status in ('pending', 'confirmed', 'requires_human_intervention') and o.deleted_at is null
    order by o.postponed_until
    limit greatest(1, least(p_limit, 100))
    for update skip locked
  ), claimed as (
    update public.orders o set postponed_notified_at = now()
      from due where o.id = due.id and o.postponed_notified_at is null
    returning o.id, o.short_code, o.delivery_agent_id, o.delivery_state, o.wa_conversation_id
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'short_code', c.short_code, 'delivery_agent_id', c.delivery_agent_id,
                                               'delivery_state', c.delivery_state, 'product_name', p.name_ar,
                                               'wa_conversation_id', c.wa_conversation_id)), '[]'::jsonb)
  from claimed c join public.orders o on o.id = c.id join public.products p on p.id = o.product_id
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.order_short_code_for(bigint)',
    'public.orders_set_short_code()',
    'public.automation_order_brief(uuid)',
    'public.automation_agent_order(uuid)',
    'public.automation_agent_open_orders(uuid)',
    'public.automation_dispatchable_agents()',
    'public.automation_agent_link(text, uuid, uuid)',
    'public.automation_agent_inbound(uuid, uuid)',
    'public.automation_agent_note_request(uuid, uuid)',
    'public.automation_agent_note_get(uuid)',
    'public.automation_agent_note_save(uuid, uuid, text)',
    'public.automation_mark_cancel_source(uuid, text, text)',
    'public.automation_after_customer_cancel(uuid)',
    'public.automation_customer_order(uuid)',
    'public.order_staff_postpone(uuid, timestamptz, uuid)',
    'public.automation_postponed_due_claim(integer)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;
revoke all on sequence public.order_short_code_seq from anon, authenticated;
grant usage, select on sequence public.order_short_code_seq to service_role;
