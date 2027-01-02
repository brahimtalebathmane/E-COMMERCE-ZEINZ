-- 160_order_statuses_no_answer_auto_cancel.sql (part 1 of 2, see 161)
-- Owner brief 2027-01-02: simpler order statuses and no order lost between
-- «قيد الانتظار» and «مؤكد».
--   * new status no_answer «لا يرد» (before confirmation); after confirmation
--     «لا يرد» / «مؤجل» are marks on a confirmed order (status stays confirmed);
--   * one automatic cancellation path for both (orders.auto_cancel_*):
--     48 h after the first «لا يرد», 48 h after the postponement reminder
--     actually went (customer before confirmation, agent or team after);
--     stopped at once by any customer message, a confirmation, a delivery, a
--     cancellation, a new postponement, a staff move back to pending, a payment;
--   * the old «مغلق: لم يكتمل» close (order_postpone_close_due) is replaced:
--     it closes nothing any more;
--   * cancel_source + auto / staff, cancel_reason + no_reply_after_reminder;
--   * the confirm-tap watchdog (confirm_tap_retries), the typed-confirmation
--     target, order_display_status() for lists and filters.
-- ADDITIVE: requires_human_intervention and closed_incomplete stay allowed
-- here (161 removes them once the new code runs). Constraints are widened
-- only. Functions changed in place keep their signature; every previous body
-- is saved in migration_function_backups (migration '160') before the change.
-- No order changes status here. Timers start from this migration at the
-- earliest (no retroactive cancellation). Service role only for new functions.
-- Down: rollbacks/160_order_statuses_no_answer_auto_cancel.down.sql

-- 0. Helpers (session only) ---------------------------------------------------
create or replace function pg_temp.backup_fn(p_sig text)
returns void language plpgsql as $$
begin
  insert into public.migration_function_backups (migration, signature, definition, saved_at)
  select '160', p.oid::regprocedure::text, pg_get_functiondef(p.oid), now()
    from pg_proc p
   where p.oid = p_sig::regprocedure
     and not exists (select 1 from public.migration_function_backups b where b.migration = '160' and b.signature = p.oid::regprocedure::text);
end $$;

-- Replaces text inside a function body; fails if the text is not there (and
-- does nothing when the new text is already there: re-runnable).
create or replace function pg_temp.patch_fn(p_sig text, p_old text, p_new text)
returns void language plpgsql as $$
declare
  v_def text;
begin
  perform pg_temp.backup_fn(p_sig);
  v_def := pg_get_functiondef(p_sig::regprocedure);
  if position(p_new in v_def) > 0 and position(p_old in p_new) > 0 then
    return; -- applied already (the new text contains the old one)
  end if;
  if position(p_old in v_def) = 0 then
    if position(p_new in v_def) > 0 then return; end if;
    raise exception 'patch_fn %: text not found: %', p_sig, left(p_old, 120);
  end if;
  execute replace(v_def, p_old, p_new);
end $$;

-- Bodies replaced whole below: saved first.
do $$
declare f text;
begin
  foreach f in array array[
    'public.postpone_remind_at(text, timestamptz, timestamptz, integer, timestamptz)',
    'public.order_customer_postpone(uuid, text, text, timestamptz, text, text, uuid)',
    'public.order_postpone_mark(uuid, text, text, uuid, text)',
    'public.order_postpone_close_due(integer)',
    'public.order_postpone_respond(uuid, uuid, text)',
    'public.order_postpone_later_pick(uuid, uuid, integer)',
    'public.order_postpone_customer_wrote(uuid, timestamptz)',
    'public.order_postpone_bot_close(uuid)',
    'public.order_postpone_reopen_for_bot(uuid, uuid[])',
    'public.order_postpone_staff(uuid, text, timestamptz, uuid)',
    'public.postponed_board(uuid)',
    'public.marketing_has_open_order(text, uuid)'
  ] loop
    perform pg_temp.backup_fn(f);
  end loop;
end $$;

-- 1. Constraints (widened only) -------------------------------------------------
alter table public.orders
  drop constraint if exists orders_status_check,
  add constraint orders_status_check check (status = any (array[
    'pending','no_answer','customer_postponed','confirmed','shipped','cancelled','internal_return',
    'requires_human_intervention','closed_incomplete']::text[])) not valid;
alter table public.orders validate constraint orders_status_check;

alter table public.orders
  drop constraint if exists orders_cancel_source_check,
  add constraint orders_cancel_source_check check (cancel_source is null or cancel_source = any (array['customer','agent','auto','staff']::text[])) not valid;
alter table public.orders validate constraint orders_cancel_source_check;

alter table public.orders
  drop constraint if exists orders_cancel_reason_check,
  add constraint orders_cancel_reason_check check (cancel_reason is null or cancel_reason = any (array[
    'refused','price','changed_mind','unreachable','wrong_number','other','no_reply_after_reminder']::text[])) not valid;
alter table public.orders validate constraint orders_cancel_reason_check;

alter table public.order_postponements drop constraint if exists order_postponements_due_kind_check;
alter table public.order_postponements
  add constraint order_postponements_due_kind_check check (due_kind in ('tonight', 'tomorrow', 'in_3_days', 'in_week', 'exact', 'unset')) not valid;
alter table public.order_postponements validate constraint order_postponements_due_kind_check;

-- 2. Columns ----------------------------------------------------------------------
alter table public.orders
  add column if not exists auto_cancel_at timestamptz,
  add column if not exists auto_cancel_kind text,
  add column if not exists auto_cancel_started_at timestamptz,
  add column if not exists auto_cancel_claimed_at timestamptz,
  add column if not exists no_answer_at timestamptz,
  add column if not exists no_answer_by uuid,
  add column if not exists no_answer_notice_at timestamptz,
  add column if not exists last_call_attempt_by uuid;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'orders_auto_cancel_kind_check') then
    alter table public.orders add constraint orders_auto_cancel_kind_check
      check (auto_cancel_kind is null or auto_cancel_kind in ('no_answer', 'postponed')) not valid;
    alter table public.orders validate constraint orders_auto_cancel_kind_check;
  end if;
end $$;

comment on column public.orders.auto_cancel_at is
  '160: when the order is cancelled automatically (no_answer: 48 h after the first «لا يرد»; postponed: 48 h after the reminder went). Null = no timer.';
comment on column public.orders.auto_cancel_started_at is
  '160: when the timer started. A customer message after it stops the timer (order_auto_cancel_resume).';

create index if not exists orders_auto_cancel_due_idx on public.orders (auto_cancel_at)
  where auto_cancel_at is not null and deleted_at is null;

alter table public.order_postponements
  add column if not exists reminder_alerted_at timestamptz;

alter table public.automation_settings
  add column if not exists no_answer_cancel_hours integer not null default 48,
  add column if not exists postpone_cancel_hours integer not null default 48;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'automation_settings_no_answer_cancel_hours_check') then
    alter table public.automation_settings add constraint automation_settings_no_answer_cancel_hours_check check (no_answer_cancel_hours between 1 and 720);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'automation_settings_postpone_cancel_hours_check') then
    alter table public.automation_settings add constraint automation_settings_postpone_cancel_hours_check check (postpone_cancel_hours between 1 and 720);
  end if;
end $$;

-- The confirm-tap watchdog: one row per inbound tap handled again (never twice).
create table if not exists public.confirm_tap_retries (
  message_id uuid primary key,
  order_id uuid not null,
  conversation_id uuid,
  claimed_at timestamptz not null default now(),
  outcome text,
  done_at timestamptz
);
alter table public.confirm_tap_retries enable row level security;
revoke all on public.confirm_tap_retries from public, anon, authenticated;
grant all on public.confirm_tap_retries to service_role;

-- 3. Status transitions (135, observe mode) ----------------------------------------
insert into public.order_status_transitions (from_status, to_status)
select v.f, v.t from (values
  ('pending', 'no_answer'),
  ('customer_postponed', 'no_answer'),
  ('no_answer', 'pending'),
  ('no_answer', 'confirmed'),
  ('no_answer', 'customer_postponed'),
  ('no_answer', 'cancelled'),
  ('customer_postponed', 'cancelled')
) v(f, t)
where not exists (select 1 from public.order_status_transitions x where x.from_status = v.f and x.to_status = v.t);

-- 4. What the team sees -----------------------------------------------------------------
-- The status shown: a confirmed order with a «لا يرد» / «مؤجل» mark shows that
-- mark (and the green «مؤكد» badge next to it in the app).
create or replace function public.order_display_status(
  p_status text, p_postponed_until timestamptz, p_delivery_state text, p_delivery_agent uuid, p_call_outcome text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    when p_status = 'confirmed' and (p_call_outcome = 'no_answer' or p_delivery_state = 'no_answer') then 'no_answer'
    when p_status = 'confirmed' and (p_delivery_state = 'postponed'
         or (p_postponed_until is not null and p_delivery_agent is null and coalesce(p_delivery_state, '') not in ('delivered', 'cancelled')))
      then 'customer_postponed'
    else p_status end
$$;
grant execute on function public.order_display_status(text, timestamptz, text, uuid, text) to authenticated, service_role;

-- 5. The timer guard: what stops a timer at once ------------------------------------------
create or replace function public.orders_auto_cancel_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  -- Confirmed, back to pending, delivered, cancelled, returned: no timer, no «لا يرد» mark.
  if new.status is distinct from old.status and new.status in ('pending', 'confirmed', 'shipped', 'cancelled', 'internal_return') then
    new.auto_cancel_at := null;
    new.auto_cancel_kind := null;
    new.auto_cancel_started_at := null;
    new.auto_cancel_claimed_at := null;
    if new.status in ('pending', 'confirmed') then
      new.call_outcome := null;
    end if;
  end if;
  -- Postponed again (staff or agent): the new date replaces any timer and the «لا يرد» mark.
  if new.postponed_until is distinct from old.postponed_until and new.postponed_until is not null then
    new.auto_cancel_at := null;
    new.auto_cancel_kind := null;
    new.auto_cancel_started_at := null;
    new.auto_cancel_claimed_at := null;
    new.call_outcome := null;
  end if;
  -- Paid.
  if new.payment_state = 'paid' and old.payment_state is distinct from 'paid' then
    new.auto_cancel_at := null;
    new.auto_cancel_kind := null;
    new.auto_cancel_started_at := null;
    new.auto_cancel_claimed_at := null;
  end if;
  return new;
end;
$$;

create or replace trigger trg_orders_auto_cancel_guard
  before update of status, postponed_until, payment_state on public.orders
  for each row
  execute function public.orders_auto_cancel_guard();
revoke all on function public.orders_auto_cancel_guard() from public, anon, authenticated;

-- 6. «لا يرد» (staff button, call list) ----------------------------------------------------
-- Before confirmation: status no_answer. Confirmed: a mark only (status stays
-- confirmed). Every call adds one attempt; the timer starts at the FIRST mark
-- and later attempts never move it.
create or replace function public.order_mark_no_answer(p_order uuid, p_user uuid default null, p_source text default 'staff')
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  o public.orders%rowtype;
  v_hours integer := coalesce((select no_answer_cancel_hours from public.automation_settings where id), 48);
  v_new_timer boolean;
begin
  select * into o from public.orders where id = p_order and deleted_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'order_not_found');
  end if;
  if o.status not in ('pending', 'no_answer', 'customer_postponed', 'confirmed') then
    return jsonb_build_object('ok', false, 'error', 'not_open', 'status', o.status);
  end if;
  v_new_timer := not (o.auto_cancel_kind = 'no_answer' and o.auto_cancel_at is not null);

  update public.orders
     set status = case when o.status in ('pending', 'customer_postponed') then 'no_answer' else status end,
         call_attempts = coalesce(call_attempts, 0) + 1,
         call_outcome = 'no_answer',
         last_call_attempt_at = now(),
         last_call_attempt_by = p_user,
         no_answer_at = coalesce(no_answer_at, now()),
         no_answer_by = coalesce(no_answer_by, p_user),
         auto_cancel_kind = 'no_answer',
         auto_cancel_started_at = case when v_new_timer then now() else auto_cancel_started_at end,
         auto_cancel_at = case when v_new_timer then now() + make_interval(hours => v_hours) else auto_cancel_at end,
         auto_cancel_claimed_at = case when v_new_timer then null else auto_cancel_claimed_at end,
         confirm_state = case when confirm_state in ('awaiting', 'reminded_1', 'reminded_2', 'call_list', 'edit_requested') and o.status <> 'confirmed'
                              then 'call_list' else confirm_state end
   where id = p_order;

  if o.status in ('pending', 'customer_postponed') then
    insert into public.order_status_history (order_id, old_status, new_status, changed_by)
    values (p_order, o.status, 'no_answer', p_user);
  end if;
  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  values (p_order, null, 'call no answer', p_user,
          jsonb_build_object('attempt', coalesce(o.call_attempts, 0) + 1, 'source', p_source, 'confirmed', o.status = 'confirmed'));

  select * into o from public.orders where id = p_order;
  return jsonb_build_object('ok', true, 'status', o.status, 'attempts', o.call_attempts, 'auto_cancel_at', o.auto_cancel_at,
                            'notice_due', o.no_answer_notice_at is null, 'short_code', o.short_code,
                            'wa_conversation_id', o.wa_conversation_id, 'delivery_agent_id', o.delivery_agent_id);
end;
$$;

-- The one «حاولنا الاتصال بكم» message per order: true once.
create or replace function public.order_no_answer_notice_claim(p_order uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare v uuid;
begin
  update public.orders set no_answer_notice_at = now()
   where id = p_order and no_answer_notice_at is null
  returning id into v;
  return v is not null;
end;
$$;

-- The agent's «لم يرد» (automation_set_delivery_state with inc_call): same
-- mark and timer on the confirmed order it holds.
select pg_temp.patch_fn(
  'public.automation_set_delivery_state(uuid, uuid, text[], text, jsonb)',
  $old$         last_call_attempt_at = case when coalesce((p_extra ->> 'inc_call')::boolean, false) then now() else last_call_attempt_at end$old$,
  $new$         last_call_attempt_at = case when coalesce((p_extra ->> 'inc_call')::boolean, false) then now() else last_call_attempt_at end,
         -- 160: the agent's «لم يرد» starts the 48 h timer once (later attempts never move it).
         no_answer_at = case when coalesce((p_extra ->> 'inc_call')::boolean, false) then coalesce(no_answer_at, now()) else no_answer_at end,
         auto_cancel_kind = case when coalesce((p_extra ->> 'inc_call')::boolean, false) and auto_cancel_at is null then 'no_answer' else auto_cancel_kind end,
         auto_cancel_started_at = case when coalesce((p_extra ->> 'inc_call')::boolean, false) and auto_cancel_at is null then now() else auto_cancel_started_at end,
         auto_cancel_claimed_at = case when coalesce((p_extra ->> 'inc_call')::boolean, false) and auto_cancel_at is null then null else auto_cancel_claimed_at end,
         auto_cancel_at = case when coalesce((p_extra ->> 'inc_call')::boolean, false) and auto_cancel_at is null
                               then now() + make_interval(hours => coalesce((select s.no_answer_cancel_hours from public.automation_settings s where s.id), 48))
                               else auto_cancel_at end$new$);

-- 7. The minute tick: customer wrote → timer stopped; due → cancelled -----------------------
-- A customer message (text, voice, a tap) after the timer started stops it.
-- Not confirmed: back to pending with a next step that ends on the call list
-- (confirm_state reminded_2 from now: no more reminders, the call list after
-- confirm_call_list_minutes). Confirmed: stays confirmed, the «لا يرد» mark goes,
-- the agent and the team are told (wa-bot, from the returned rows).
create or replace function public.order_auto_cancel_resume(p_limit integer default 20)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
  v_out jsonb := '[]'::jsonb;
begin
  -- A timer left on an order that is no longer waiting (should not happen): cleared.
  update public.orders
     set auto_cancel_at = null, auto_cancel_kind = null, auto_cancel_started_at = null, auto_cancel_claimed_at = null
   where auto_cancel_at is not null and (deleted_at is not null or status not in ('no_answer', 'customer_postponed', 'confirmed'));

  for r in
    select o.id, o.status, o.short_code, o.auto_cancel_kind, o.delivery_agent_id, o.delivery_state, o.wa_conversation_id, w.last_customer_message_at
      from public.orders o
      join public.wa_conversations w on w.id = o.wa_conversation_id
     where o.auto_cancel_at is not null and o.deleted_at is null
       and o.auto_cancel_started_at is not null
       and w.last_customer_message_at > o.auto_cancel_started_at
     order by o.auto_cancel_at
     limit greatest(least(coalesce(p_limit, 20), 100), 1)
     for update of o skip locked
  loop
    if r.status in ('no_answer', 'customer_postponed') then
      update public.order_postponements
         set response = coalesce(response, 'wrote'), responded_at = coalesce(responded_at, now()), updated_at = now()
       where order_id = r.id and ended_at is null;
      update public.orders
         set status = 'pending', confirm_state = 'reminded_2', confirm_sent_at = now(),
             auto_cancel_at = null, auto_cancel_kind = null, auto_cancel_started_at = null, auto_cancel_claimed_at = null
       where id = r.id;
      insert into public.order_status_history (order_id, old_status, new_status, changed_by)
      values (r.id, r.status, 'pending', null);
    else
      update public.orders
         set auto_cancel_at = null, auto_cancel_kind = null, auto_cancel_started_at = null, auto_cancel_claimed_at = null,
             call_outcome = null,
             delivery_state = case when delivery_state = 'no_answer' then 'accepted' else delivery_state end
       where id = r.id;
    end if;
    insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
    values (r.id, null, 'auto cancel stopped', null,
            jsonb_build_object('why', 'customer_wrote', 'kind', r.auto_cancel_kind, 'from', r.status, 'message_at', r.last_customer_message_at));
    v_out := v_out || jsonb_build_object('id', r.id, 'short_code', r.short_code, 'from', r.status, 'kind', r.auto_cancel_kind,
                                         'confirmed', r.status = 'confirmed', 'delivery_agent_id', r.delivery_agent_id,
                                         'delivery_state', r.delivery_state, 'wa_conversation_id', r.wa_conversation_id);
  end loop;
  return v_out;
end;
$$;

-- Claims the orders whose time came (a 10-minute lease: two ticks in the same
-- minute never cancel the same order twice); every condition is checked again
-- here, under the row lock.
create or replace function public.order_auto_cancel_claim(p_limit integer default 10)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
  v_out jsonb := '[]'::jsonb;
begin
  for r in
    select o.id, o.status, o.short_code, o.auto_cancel_kind, o.delivery_agent_id, o.delivery_state, o.wa_conversation_id,
           exists (select 1 from public.order_status_history h where h.order_id = o.id and h.new_status = 'confirmed') as confirmed_ever
      from public.orders o
      left join public.wa_conversations w on w.id = o.wa_conversation_id
     where o.auto_cancel_at is not null and o.auto_cancel_at <= now() and o.deleted_at is null
       and (o.auto_cancel_claimed_at is null or o.auto_cancel_claimed_at < now() - interval '10 minutes')
       and coalesce(o.payment_state, '') <> 'paid'
       and (w.last_customer_message_at is null or o.auto_cancel_started_at is null or w.last_customer_message_at <= o.auto_cancel_started_at)
       and ((o.auto_cancel_kind = 'no_answer'
             and (o.status = 'no_answer' or (o.status = 'confirmed' and (o.call_outcome = 'no_answer' or o.delivery_state = 'no_answer'))))
         or (o.auto_cancel_kind = 'postponed'
             and (o.status = 'customer_postponed' or (o.status = 'confirmed' and o.postponed_until is not null
                                                     and coalesce(o.delivery_state, '') not in ('delivered', 'cancelled')))))
     order by o.auto_cancel_at
     limit greatest(least(coalesce(p_limit, 10), 50), 1)
     for update of o skip locked
  loop
    update public.orders set auto_cancel_claimed_at = now() where id = r.id;
    v_out := v_out || jsonb_build_object('id', r.id, 'status', r.status, 'short_code', r.short_code, 'kind', r.auto_cancel_kind,
                                         'confirmed_ever', r.confirmed_ever or r.status = 'confirmed',
                                         'delivery_agent_id', r.delivery_agent_id, 'delivery_state', r.delivery_state,
                                         'wa_conversation_id', r.wa_conversation_id,
                                         'cancel_reason', case when r.auto_cancel_kind = 'no_answer' then 'unreachable' else 'no_reply_after_reminder' end);
  end loop;
  return v_out;
end;
$$;

-- The app's check right before it cancels (the claim is still held, nothing changed).
create or replace function public.order_auto_cancel_check(p_order uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'ok', o.auto_cancel_at is not null and o.auto_cancel_at <= now() and o.auto_cancel_claimed_at > now() - interval '10 minutes'
          and o.deleted_at is null and coalesce(o.payment_state, '') <> 'paid'
          and (w.last_customer_message_at is null or w.last_customer_message_at <= o.auto_cancel_started_at),
    'kind', o.auto_cancel_kind,
    'confirmed_ever', o.status = 'confirmed' or exists (select 1 from public.order_status_history h where h.order_id = o.id and h.new_status = 'confirmed'))
  from public.orders o left join public.wa_conversations w on w.id = o.wa_conversation_id
  where o.id = p_order
$$;

-- After the app's cancel: the reason, who, and the history line (or the error).
create or replace function public.order_auto_cancel_done(p_order uuid, p_ok boolean, p_kind text default null, p_error text default null)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_ok then
    update public.orders
       set cancel_source = 'auto',
           cancel_reason = case when p_kind = 'no_answer' then 'unreachable' else 'no_reply_after_reminder' end,
           cancel_note = coalesce(cancel_note, case when p_kind = 'no_answer'
                                                    then 'إلغاء تلقائي: لا يرد منذ 48 ساعة'
                                                    else 'إلغاء تلقائي: لا رد بعد 48 ساعة من التذكير' end),
           auto_cancel_at = null, auto_cancel_kind = null, auto_cancel_started_at = null, auto_cancel_claimed_at = null
     where id = p_order and status = 'cancelled';
    insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
    values (p_order, null, 'auto cancelled', null, jsonb_build_object('kind', p_kind));
  else
    insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
    values (p_order, null, 'auto cancel failed', null, jsonb_build_object('kind', p_kind, 'error', left(coalesce(p_error, ''), 300)));
  end if;
end;
$$;

-- 8. Postponed before confirmation ----------------------------------------------------------
-- The remind time: + «بعد أسبوع» (in_week).
create or replace function public.postpone_remind_at(
  p_kind text, p_due timestamptz, p_last_customer timestamptz, p_auto_hours integer, p_now timestamptz default now())
returns timestamptz
language plpgsql
stable
set search_path = public, pg_temp
as $$
declare
  v_day timestamp := date_trunc('day', p_now at time zone 'Africa/Nouakchott');
  v timestamptz;
begin
  if p_kind = 'tonight' then
    v := (v_day + interval '19 hours') at time zone 'Africa/Nouakchott';
    if v <= p_now then v := p_now + interval '1 hour'; end if;
  elsif p_kind = 'tomorrow' then
    v := p_now + interval '23 hours';
  elsif p_kind = 'in_3_days' then
    v := (v_day + interval '3 days 10 hours') at time zone 'Africa/Nouakchott';
  elsif p_kind = 'in_week' then
    v := (v_day + interval '7 days 10 hours') at time zone 'Africa/Nouakchott';
  elsif p_kind = 'exact' then
    v := greatest(coalesce(p_due, p_now), p_now + interval '5 minutes');
  else
    v := greatest(coalesce(p_last_customer, p_now) + make_interval(hours => greatest(coalesce(p_auto_hours, 20), 1)), p_now + interval '5 minutes');
  end if;
  return public.postpone_fit_hours(v, p_now);
end;
$$;

-- Record a postponement (staff, bot): the reason is optional now («other»), a
-- «لا يرد» order can be postponed, and any running timer stops.
create or replace function public.order_customer_postpone(
  p_order uuid,
  p_reason text,
  p_due_kind text,
  p_due_at timestamptz default null,
  p_note text default null,
  p_source text default 'staff',
  p_user uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  o public.orders%rowtype;
  c record;
  s record;
  v_remind timestamptz;
  v_lang text;
  v_id uuid;
  v_due timestamptz;
  v_reason text := coalesce(nullif(btrim(coalesce(p_reason, '')), ''), 'other');
begin
  if v_reason not in ('call_later', 'money_not_ready', 'traveling', 'consulting', 'other') then
    return jsonb_build_object('ok', false, 'error', 'bad_reason');
  end if;
  if p_due_kind is null or p_due_kind not in ('tonight', 'tomorrow', 'in_3_days', 'in_week', 'exact', 'unset') then
    return jsonb_build_object('ok', false, 'error', 'bad_time');
  end if;
  if p_source not in ('staff', 'bot', 'customer_later') then
    return jsonb_build_object('ok', false, 'error', 'bad_source');
  end if;
  if p_due_kind = 'exact' then
    if p_due_at is null or p_due_at <= now() then
      return jsonb_build_object('ok', false, 'error', 'past');
    end if;
    if p_due_at > now() + interval '60 days' then
      return jsonb_build_object('ok', false, 'error', 'too_far');
    end if;
  end if;

  select * into o from public.orders where id = p_order and deleted_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'order_not_found');
  end if;
  if o.status not in ('pending', 'no_answer', 'customer_postponed', 'requires_human_intervention') then
    return jsonb_build_object('ok', false, 'error', 'not_open', 'status', o.status);
  end if;

  select postpone_auto_hours into s from public.automation_settings where id;
  select w.id, w.last_customer_message_at, w.language into c from public.wa_conversations w where w.id = o.wa_conversation_id;
  v_lang := case when coalesce(c.language, o.customer_language) = 'fr' then 'fr' else 'ar' end;
  v_remind := public.postpone_remind_at(p_due_kind, p_due_at, c.last_customer_message_at, coalesce(s.postpone_auto_hours, 20), now());
  v_due := case when p_due_kind = 'exact' then p_due_at when p_due_kind = 'unset' then null else v_remind end;

  update public.order_postponements
     set ended_at = now(), updated_at = now(), outcome = 'replaced',
         reminder_cancel_reason = case when reminder_status in ('scheduled', 'waiting_template') then 'replaced' else reminder_cancel_reason end,
         reminder_status = case when reminder_status in ('scheduled', 'waiting_template') then 'cancelled' else reminder_status end
   where order_id = p_order and ended_at is null;

  insert into public.order_postponements
    (order_id, conversation_id, source, reason, reason_note, due_kind, due_at, remind_at, customer_last_at, language, created_by)
  values
    (p_order, o.wa_conversation_id, p_source, v_reason, nullif(left(btrim(coalesce(p_note, '')), 300), ''), p_due_kind, v_due, v_remind,
     c.last_customer_message_at, v_lang, p_user)
  returning id into v_id;

  update public.orders
     set status = 'customer_postponed',
         auto_cancel_at = null, auto_cancel_kind = null, auto_cancel_started_at = null, auto_cancel_claimed_at = null,
         call_outcome = null
   where id = p_order;
  if o.status <> 'customer_postponed' then
    insert into public.order_status_history (order_id, old_status, new_status, changed_by)
    values (p_order, o.status, 'customer_postponed', p_user);
  end if;
  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  values (p_order, null, 'customer postponement', p_user,
          jsonb_build_object('postponement_id', v_id, 'reason', v_reason, 'note', nullif(btrim(coalesce(p_note, '')), ''),
                             'due_kind', p_due_kind, 'due_at', v_due, 'remind_at', v_remind, 'source', p_source));

  return jsonb_build_object('ok', true, 'postponement_id', v_id, 'remind_at', v_remind, 'due_at', v_due, 'language', v_lang,
                            'short_code', o.short_code);
end;
$$;

-- The send's result. 'sent' starts the 48 h timer (postpone_cancel_hours).
-- Not sent (failed / skipped / waiting for the template): NO timer, the order
-- stays «مؤجل» with the red «لم يصل التذكير» mark (the panel), the team is told once.
create or replace function public.order_postpone_mark(
  p_postponement uuid, p_status text, p_channel text default null, p_message uuid default null, p_error text default null)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_hours integer := coalesce((select postpone_cancel_hours from public.automation_settings where id), 48);
  p public.order_postponements%rowtype;
begin
  select * into p from public.order_postponements where id = p_postponement for update;
  if not found then return; end if;
  if p_status = 'sent' then
    update public.order_postponements
       set reminder_status = 'sent', reminder_channel = p_channel, reminder_sent_at = now(), reminder_message_id = p_message,
           reminder_error = null, close_at = now() + make_interval(hours => v_hours), updated_at = now()
     where id = p.id;
    update public.order_postpone_sends set state = 'sent', sent_at = now() where postponement_id = p.id;
    update public.orders
       set auto_cancel_kind = 'postponed', auto_cancel_started_at = now(), auto_cancel_claimed_at = null,
           auto_cancel_at = now() + make_interval(hours => v_hours)
     where id = p.order_id and status = 'customer_postponed' and deleted_at is null;
    insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
    values (p.order_id, null, 'postponement reminder sent', p.reminder_by,
            jsonb_build_object('postponement_id', p.id, 'channel', p_channel, 'manual', p.reminder_manual));
  elsif p_status = 'waiting_template' then
    update public.order_postponements
       set reminder_status = case when ended_at is null then 'waiting_template' else reminder_status end,
           reminder_error = p_error, updated_at = now()
     where id = p.id;
    update public.order_postpone_sends set state = 'waiting' where postponement_id = p.id and state = 'claimed';
  elsif p_status in ('failed', 'skipped') then
    update public.order_postponements
       set reminder_status = p_status, reminder_error = p_error, updated_at = now()
     where id = p.id;
    update public.order_postpone_sends set state = p_status where postponement_id = p.id and state = 'claimed';
    insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
    values (p.order_id, null, 'postponement reminder not sent', p.reminder_by,
            jsonb_build_object('postponement_id', p.id, 'status', p_status, 'error', p_error));
  end if;
end;
$$;

-- «لم يصل التذكير»: the team is told once per postponement (true once).
create or replace function public.order_postpone_alert_claim(p_postponement uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare r record;
begin
  update public.order_postponements p set reminder_alerted_at = now()
    from public.orders o
   where p.id = p_postponement and p.reminder_alerted_at is null and p.ended_at is null
     and o.id = p.order_id and o.status = 'customer_postponed'
  returning p.order_id, o.short_code, o.wa_conversation_id, p.reminder_error into r;
  if r.order_id is null then
    return jsonb_build_object('ok', false);
  end if;
  return jsonb_build_object('ok', true, 'order_id', r.order_id, 'short_code', r.short_code, 'conversation_id', r.wa_conversation_id, 'error', r.reminder_error);
end;
$$;

-- The old «مغلق: لم يكتمل» close is replaced by the automatic cancellation: it closes nothing.
create or replace function public.order_postpone_close_due(p_limit integer default 20)
returns integer
language sql
stable
set search_path = public, pg_temp
as $$
  select 0
$$;

-- The customer's answers under the reminder. «اليوم» / «غدًا»: pending with a
-- next step (summary now, then the call list; no more reminders). «لاحقًا»:
-- the day list; the 48 h timer restarts from the tap.
create or replace function public.order_postpone_respond(p_postponement uuid, p_conversation uuid, p_choice text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_hours integer := coalesce((select postpone_cancel_hours from public.automation_settings where id), 48);
  p public.order_postponements%rowtype;
  o public.orders%rowtype;
  v_day date;
  v_line text;
begin
  select * into p from public.order_postponements where id = p_postponement for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  select * into o from public.orders where id = p.order_id and deleted_at is null for update;
  if not found or o.wa_conversation_id is distinct from p_conversation then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if p.ended_at is not null or o.status <> 'customer_postponed' then
    return jsonb_build_object('ok', false, 'error', 'not_open', 'status', o.status, 'language', p.language);
  end if;

  if p_choice in ('today', 'tomorrow') then
    v_day := (now() at time zone 'Africa/Nouakchott')::date + case when p_choice = 'tomorrow' then 1 else 0 end;
    v_line := case when p_choice = 'today' then '🗓️ الزبون اختار التوصيل: اليوم ' else '🗓️ الزبون اختار التوصيل: غدًا ' end
              || to_char(v_day, 'DD/MM');
    update public.order_postponements set response = p_choice, responded_at = now(), updated_at = now() where id = p.id;
    update public.orders
       set status = 'pending', confirm_state = 'reminded_2', confirm_sent_at = now(),
           note = left(concat_ws(' — ', v_line, nullif(btrim(coalesce(note, '')), '')), 1000)
     where id = o.id;
    insert into public.order_status_history (order_id, old_status, new_status, changed_by)
    values (o.id, 'customer_postponed', 'pending', null);
    insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
    values (o.id, null, 'postponement answer', null, jsonb_build_object('postponement_id', p.id, 'answer', p_choice, 'day', v_day));
    return jsonb_build_object('ok', true, 'order_id', o.id, 'language', p.language, 'choice', p_choice);
  elsif p_choice = 'later' then
    if p.later_asked_at is not null then
      return jsonb_build_object('ok', false, 'error', 'already_asked', 'language', p.language);
    end if;
    update public.order_postponements
       set response = 'later', responded_at = now(), later_asked_at = now(), close_at = now() + make_interval(hours => v_hours), updated_at = now()
     where id = p.id;
    update public.orders
       set auto_cancel_kind = 'postponed', auto_cancel_started_at = now(), auto_cancel_claimed_at = null,
           auto_cancel_at = now() + make_interval(hours => v_hours)
     where id = o.id;
    insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
    values (o.id, null, 'postponement answer', null, jsonb_build_object('postponement_id', p.id, 'answer', 'later'));
    return jsonb_build_object('ok', true, 'order_id', o.id, 'language', p.language, 'choice', 'later');
  end if;
  return jsonb_build_object('ok', false, 'error', 'bad_choice');
end;
$$;

-- The day picked after «لاحقًا»: a new postponement with ONE reminder that day
-- (no timer until it goes); «لا أعرف بعد»: the 48 h timer restarts from the tap.
create or replace function public.order_postpone_later_pick(p_postponement uuid, p_conversation uuid, p_days integer)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_hours integer := coalesce((select postpone_cancel_hours from public.automation_settings where id), 48);
  p public.order_postponements%rowtype;
  o public.orders%rowtype;
  v_due timestamptz;
  v_id uuid;
  c record;
begin
  if p_days is null or p_days not in (0, 1, 2, 3, 7) then
    return jsonb_build_object('ok', false, 'error', 'bad_choice');
  end if;
  select * into p from public.order_postponements where id = p_postponement for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  select * into o from public.orders where id = p.order_id and deleted_at is null for update;
  if not found or o.wa_conversation_id is distinct from p_conversation then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if p.ended_at is not null or o.status <> 'customer_postponed' or p.response is distinct from 'later' then
    return jsonb_build_object('ok', false, 'error', 'not_open', 'language', p.language);
  end if;
  if p_days = 0 then
    update public.order_postponements set response = 'later_unknown', responded_at = now(), updated_at = now() where id = p.id;
    update public.orders
       set auto_cancel_kind = 'postponed', auto_cancel_started_at = now(), auto_cancel_claimed_at = null,
           auto_cancel_at = now() + make_interval(hours => v_hours)
     where id = o.id;
    insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
    values (o.id, null, 'postponement answer', null, jsonb_build_object('postponement_id', p.id, 'answer', 'later_unknown'));
    return jsonb_build_object('ok', true, 'order_id', o.id, 'language', p.language, 'days', 0, 'close_at', now() + make_interval(hours => v_hours));
  end if;
  v_due := ((((now() at time zone 'Africa/Nouakchott')::date + p_days)::timestamp + interval '10 hours') at time zone 'Africa/Nouakchott');
  update public.order_postponements
     set response = 'later_date', responded_at = now(), ended_at = now(), outcome = 'replaced', updated_at = now()
   where id = p.id;
  update public.orders
     set auto_cancel_at = null, auto_cancel_kind = null, auto_cancel_started_at = null, auto_cancel_claimed_at = null
   where id = o.id;
  select w.last_customer_message_at into c from public.wa_conversations w where w.id = o.wa_conversation_id;
  insert into public.order_postponements
    (order_id, conversation_id, source, reason, reason_note, due_kind, due_at, remind_at, customer_last_at, language)
  values (o.id, o.wa_conversation_id, 'customer_later', p.reason, p.reason_note, 'exact', v_due, public.postpone_fit_hours(v_due, now()),
          greatest(coalesce(c.last_customer_message_at, now()), now()), p.language)
  returning id into v_id;
  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  values (o.id, null, 'customer postponement', null,
          jsonb_build_object('postponement_id', v_id, 'reason', p.reason, 'due_kind', 'exact', 'due_at', v_due, 'source', 'customer_later'));
  return jsonb_build_object('ok', true, 'order_id', o.id, 'language', p.language, 'days', p_days, 'due_at', v_due);
end;
$$;

-- The customer wrote (bot run start): a postponed or «لا يرد» order resumes the
-- confirmation flow with a next step (reminded_2 from now → the call list).
create or replace function public.order_postpone_customer_wrote(p_conversation uuid, p_message_at timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  o public.orders%rowtype;
  p public.order_postponements%rowtype;
  v_has_p boolean := false;
begin
  select * into o from public.orders
   where wa_conversation_id = p_conversation and deleted_at is null and status in ('customer_postponed', 'no_answer')
   order by created_at desc limit 1 for update;
  if not found then
    return jsonb_build_object('resumed', false);
  end if;
  if o.status = 'customer_postponed' then
    select * into p from public.order_postponements where order_id = o.id and ended_at is null for update;
    v_has_p := found;
    if not found or p.created_at >= p_message_at then
      return jsonb_build_object('resumed', false);
    end if;
    update public.order_postponements set response = coalesce(response, 'wrote'), responded_at = coalesce(responded_at, now()), updated_at = now()
     where id = p.id;
  elsif coalesce(o.auto_cancel_started_at, o.no_answer_at, o.updated_at) >= p_message_at then
    return jsonb_build_object('resumed', false);
  end if;
  update public.orders set status = 'pending', confirm_state = 'reminded_2', confirm_sent_at = now() where id = o.id;
  insert into public.order_status_history (order_id, old_status, new_status, changed_by)
  values (o.id, o.status, 'pending', null);
  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  values (o.id, null, case when o.status = 'no_answer' then 'no answer order resumed' else 'postponed order resumed' end, null,
          jsonb_build_object('postponement_id', case when v_has_p then p.id end, 'why', 'customer_wrote'));
  return jsonb_build_object('resumed', true, 'order_id', o.id, 'short_code', o.short_code, 'from', o.status,
                            'reason', case when v_has_p then p.reason else 'no_answer' end,
                            'later_asked', v_has_p and p.later_asked_at is not null, 'reminded', v_has_p and p.reminder_status = 'sent');
end;
$$;

-- The bot: the customer no longer wants the order they had postponed. The app
-- cancels it (reason, history, stock, Meta rules): this only finds it now.
create or replace function public.order_postpone_bot_close(p_conversation uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  o public.orders%rowtype;
begin
  select * into o from public.orders x
   where x.wa_conversation_id = p_conversation and x.deleted_at is null and x.status in ('customer_postponed', 'no_answer', 'pending')
     and (x.status <> 'pending' or exists (select 1 from public.order_postponements p where p.order_id = x.id and p.created_at > now() - interval '30 days'))
   order by x.created_at desc limit 1;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'no_postponed_order');
  end if;
  update public.order_postponements set response = 'declined', responded_at = now(), updated_at = now()
   where order_id = o.id and ended_at is null;
  return jsonb_build_object('ok', true, 'order_id', o.id, 'short_code', o.short_code, 'status', o.status, 'cancel_by_app', true);
end;
$$;

-- The bot's create_order: a postponed / «لا يرد» order of this chat (30 days)
-- with one of these products comes back instead of a duplicate.
create or replace function public.order_postpone_reopen_for_bot(p_conversation uuid, p_products uuid[])
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  o public.orders%rowtype;
begin
  select * into o from public.orders x
   where x.wa_conversation_id = p_conversation and x.deleted_at is null
     and x.status in ('customer_postponed', 'no_answer')
     and x.created_at > now() - interval '30 days'
     and (x.product_id = any(p_products)
          or exists (select 1 from jsonb_array_elements(case when jsonb_typeof(x.upsell_items) = 'array' then x.upsell_items else '[]'::jsonb end) i
                      where nullif(i ->> 'product_id', '')::uuid = any(p_products)))
   order by x.created_at desc limit 1 for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'none');
  end if;
  update public.orders set status = 'pending', confirm_state = 'reminded_2', confirm_sent_at = now() where id = o.id;
  insert into public.order_status_history (order_id, old_status, new_status, changed_by)
  values (o.id, o.status, 'pending', null);
  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  values (o.id, null, 'order reopened', null, jsonb_build_object('from', o.status, 'source', 'bot'));
  return jsonb_build_object('ok', true, 'order_id', o.id, 'from', o.status);
end;
$$;

-- Staff actions on «المؤجلات»: «إغلاق» is now a cancellation by the app (with
-- its reason): the SQL side answers use_cancel.
create or replace function public.order_postpone_staff(p_postponement uuid, p_action text, p_at timestamptz default null, p_user uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  p public.order_postponements%rowtype;
  v_status text;
  v_sent boolean;
  v_remind timestamptz;
begin
  select * into p from public.order_postponements where id = p_postponement for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  select status into v_status from public.orders where id = p.order_id and deleted_at is null for update;
  if p.ended_at is not null or v_status is distinct from 'customer_postponed' then
    return jsonb_build_object('ok', false, 'error', 'not_postponed');
  end if;
  v_sent := p.reminder_status in ('sent', 'sending')
            or exists (select 1 from public.order_postpone_sends s where s.postponement_id = p.id and s.state in ('claimed', 'sent', 'failed', 'skipped'));

  if p_action = 'reschedule' then
    if p_at is null or p_at <= now() then return jsonb_build_object('ok', false, 'error', 'past'); end if;
    if p_at > now() + interval '60 days' then return jsonb_build_object('ok', false, 'error', 'too_far'); end if;
    -- A new date is a new postponement: one new reminder, the timer waits for it.
    return public.order_customer_postpone(p.order_id, p.reason, 'exact', p_at, p.reason_note, 'staff', p_user)
           || jsonb_build_object('reminder_sent', v_sent);
  elsif p_action = 'stop' then
    if v_sent or p.reminder_status not in ('scheduled', 'waiting_template', 'cancelled') then
      return jsonb_build_object('ok', false, 'error', 'not_scheduled');
    end if;
    update public.order_postponements
       set reminder_status = 'stopped', reminder_cancel_reason = 'staff', updated_at = now()
     where id = p.id;
    insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
    values (p.order_id, null, 'postponement reminder stopped', p_user, jsonb_build_object('postponement_id', p.id));
    return jsonb_build_object('ok', true);
  elsif p_action = 'close' then
    return jsonb_build_object('ok', false, 'error', 'use_cancel', 'order_id', p.order_id);
  end if;
  return jsonb_build_object('ok', false, 'error', 'bad_action');
end;
$$;

-- 9. Postponed after confirmation -----------------------------------------------------------
-- The staff postpone: confirmed orders only (before confirmation: «تأجيل» =
-- order_customer_postpone). An order no agent holds keeps its delivery_state
-- (it is still offered as usual, with the date); the board reads postponed_until.
select pg_temp.patch_fn(
  'public.order_staff_postpone(uuid, timestamp with time zone, uuid)',
  $old$  if v_o.status not in ('pending', 'confirmed', 'requires_human_intervention') then$old$,
  $new$  if v_o.status <> 'confirmed' then$new$);

-- The due moment: the team (and the agent holding it) is told by wa-bot right
-- after this claim; the 48 h timer of a confirmed order starts here.
select pg_temp.patch_fn(
  'public.automation_postponed_due_claim(integer)',
  $old$      and o.status in ('pending', 'confirmed', 'requires_human_intervention') and o.deleted_at is null$old$,
  $new$      and o.status in ('pending', 'confirmed') and o.deleted_at is null$new$);
select pg_temp.patch_fn(
  'public.automation_postponed_due_claim(integer)',
  $old$    update public.orders o set postponed_notified_at = now()$old$,
  $new$    update public.orders o set postponed_notified_at = now(),
           auto_cancel_kind = case when o.status = 'confirmed' then 'postponed' else o.auto_cancel_kind end,
           auto_cancel_started_at = case when o.status = 'confirmed' then now() else o.auto_cancel_started_at end,
           auto_cancel_claimed_at = case when o.status = 'confirmed' then null else o.auto_cancel_claimed_at end,
           auto_cancel_at = case when o.status = 'confirmed'
                                 then now() + make_interval(hours => coalesce((select s.postpone_cancel_hours from public.automation_settings s where s.id), 48))
                                 else o.auto_cancel_at end$new$);

-- 10. Lists, filters, counts, report --------------------------------------------------------
-- The status filter also matches the shown status (a confirmed order marked
-- «مؤجل» / «لا يرد» is found under «مؤجل» / «لا يرد», and still under «مؤكد»).
select pg_temp.patch_fn(
  'public.admin_orders_filtered(uuid, jsonb)',
  $old$      or o.status::text in (select jsonb_array_elements_text(p_filters->'statuses'))$old$,
  $new$      or o.status::text in (select jsonb_array_elements_text(p_filters->'statuses'))
      or public.order_display_status(o.status, o.postponed_until, o.delivery_state, o.delivery_agent_id, o.call_outcome)
         in (select jsonb_array_elements_text(p_filters->'statuses'))$new$);
select pg_temp.patch_fn(
  'public.admin_orders_filtered_lite(uuid, jsonb)',
  $old$      or o.status::text in (select jsonb_array_elements_text(p_filters->'statuses'))$old$,
  $new$      or o.status::text in (select jsonb_array_elements_text(p_filters->'statuses'))
      or public.order_display_status(o.status, o.postponed_until, o.delivery_state, o.delivery_agent_id, o.call_outcome)
         in (select jsonb_array_elements_text(p_filters->'statuses'))$new$);
-- The lite rows carry the shown status (the tabs count it).
select pg_temp.patch_fn(
  'public.admin_orders_summary(uuid, jsonb)',
  $old$    select o.product_id, o.status, o.ordered_at, o.id
    from public.admin_orders_filtered_lite($old$,
  $new$    select o.product_id, o.status, o.ordered_at, o.id,
           (select public.order_display_status(x.status, x.postponed_until, x.delivery_state, x.delivery_agent_id, x.call_outcome)
              from public.orders x where x.id = o.id) as shown
    from public.admin_orders_filtered_lite($new$);
select pg_temp.patch_fn(
  'public.admin_orders_summary(uuid, jsonb)',
  $old$      count(*) filter (where b.status = 'internal_return') as internal_return$old$,
  $new$      count(*) filter (where b.status = 'internal_return') as internal_return,
      count(*) filter (where b.shown = 'no_answer') as no_answer,
      count(*) filter (where b.shown = 'customer_postponed') as postponed$new$);
select pg_temp.patch_fn(
  'public.admin_orders_summary(uuid, jsonb)',
  $old$        'internalReturn', t.internal_return$old$,
  $new$        'internalReturn', t.internal_return,
        'noAnswer', t.no_answer,
        'postponed', t.postponed$new$);

-- Open orders that are not confirmed yet: «لا يرد» and «مؤجل» too.
select pg_temp.patch_fn(
  'public.automation_daily_report(date)',
  $old$(select count(*) from day_orders where status in ('pending', 'requires_human_intervention'))$old$,
  $new$(select count(*) from day_orders where status in ('pending', 'no_answer', 'customer_postponed', 'requires_human_intervention'))$new$);
select pg_temp.patch_fn(
  'public.automation_daily_report_v2(date)',
  $old$    where lo.status in ('pending', 'confirmed', 'requires_human_intervention') and lo.postponed_until < now()$old$,
  $new$    where lo.status in ('pending', 'no_answer', 'customer_postponed', 'confirmed', 'requires_human_intervention') and lo.postponed_until < now()$new$);
select pg_temp.patch_fn(
  'public.automation_daily_report_v2(date)',
  $old$    where lo.status in ('pending', 'confirmed', 'requires_human_intervention')
      and coalesce(lh.at, lo.ordered_at)$old$,
  $new$    where lo.status in ('pending', 'no_answer', 'customer_postponed', 'confirmed', 'requires_human_intervention')
      and coalesce(lh.at, lo.ordered_at)$new$);
-- Two more problem lists: «لا يرد» and «مؤجل» (with the automatic-cancel time).
select pg_temp.patch_fn(
  'public.automation_daily_report_v2(date)',
  $old$  staff_out as ($old$,
  $new$  p_no_answer as (
    select o.id, coalesce('#' || o.short_code, '#' || upper(left(o.id::text, 6))) as code, p.name_ar as product, o.customer_name as customer,
           o.wa_conversation_id as conversation_id, o.no_answer_at as since, o.call_attempts as attempts, o.auto_cancel_at, o.status = 'confirmed' as confirmed
    from public.orders o join public.products p on p.id = o.product_id
    where o.deleted_at is null and public.is_local_operations_country(o.country_id)
      and public.order_display_status(o.status, o.postponed_until, o.delivery_state, o.delivery_agent_id, o.call_outcome) = 'no_answer'
      and o.status in ('no_answer', 'confirmed')
    order by o.no_answer_at nulls last limit 50
  ),
  p_postponed as (
    select o.id, coalesce('#' || o.short_code, '#' || upper(left(o.id::text, 6))) as code, p.name_ar as product, o.customer_name as customer,
           o.wa_conversation_id as conversation_id, o.postponed_until as until, o.auto_cancel_at, o.status = 'confirmed' as confirmed,
           (select pp.remind_at from public.order_postponements pp where pp.order_id = o.id and pp.ended_at is null limit 1) as remind_at,
           (select pp.reminder_status in ('failed', 'skipped') or (pp.reminder_status = 'waiting_template' and pp.remind_at < now())
              from public.order_postponements pp where pp.order_id = o.id and pp.ended_at is null limit 1) as reminder_failed
    from public.orders o join public.products p on p.id = o.product_id
    where o.deleted_at is null and public.is_local_operations_country(o.country_id)
      and public.order_display_status(o.status, o.postponed_until, o.delivery_state, o.delivery_agent_id, o.call_outcome) = 'customer_postponed'
      and o.status in ('customer_postponed', 'confirmed')
    order by coalesce(o.auto_cancel_at, o.postponed_until, o.created_at) limit 50
  ),
  staff_out as ($new$);
select pg_temp.patch_fn(
  'public.automation_daily_report_v2(date)',
  $old$      'old_pending', coalesce((select jsonb_agg(to_jsonb(x)) from p_old_pending x), '[]'::jsonb),$old$,
  $new$      'old_pending', coalesce((select jsonb_agg(to_jsonb(x)) from p_old_pending x), '[]'::jsonb),
      'no_answer', coalesce((select jsonb_agg(to_jsonb(x)) from p_no_answer x), '[]'::jsonb),
      'postponed', coalesce((select jsonb_agg(to_jsonb(x)) from p_postponed x), '[]'::jsonb),$new$);

select pg_temp.patch_fn(
  'public.wa_invoice_claim_due(integer, text[])',
  $old$(g.status in ('pending', 'confirmed', 'requires_human_intervention')$old$,
  $new$(g.status in ('pending', 'no_answer', 'customer_postponed', 'confirmed', 'requires_human_intervention')$new$);
select pg_temp.patch_fn(
  'public.wa_location_to_open_order()',
  $old$     and o.status in ('pending', 'confirmed', 'requires_human_intervention')$old$,
  $new$     and o.status in ('pending', 'no_answer', 'customer_postponed', 'confirmed', 'requires_human_intervention')$new$);

-- A «لا يرد» order is an open order too: no promo campaign reaches it.
create or replace function public.marketing_has_open_order(p_key text, p_product uuid)
returns boolean
language sql
stable security definer
set search_path to 'public', 'pg_temp'
as $function$
  select exists (
    select 1 from public.orders o
    where o.deleted_at is null
      and o.status in ('pending', 'no_answer', 'customer_postponed', 'confirmed')
      and public.marketing_phone_key(o.phone) = p_key
      and (o.product_id = p_product
           or coalesce(o.upsell_items, '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('product_id', p_product::text)))
  )
$function$;

-- Who cancelled: + auto / staff.
select pg_temp.patch_fn(
  'public.automation_mark_cancel_source(uuid, text, text)',
  $old$case when p_source in ('customer', 'agent') then p_source else cancel_source end$old$,
  $new$case when p_source in ('customer', 'agent', 'auto', 'staff') then p_source else cancel_source end$new$);

-- 11. «المؤجلات» ----------------------------------------------------------------------------------
create or replace function public.postponed_board(p_country uuid default null)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with bounds as (
    select ((date_trunc('day', now() at time zone 'Africa/Nouakchott') + interval '1 day') at time zone 'Africa/Nouakchott') as tomorrow0
  ),
  before as (
    select p.id as postponement_id, o.id as order_id, o.short_code, o.customer_name, o.phone, o.wa_conversation_id,
           o.total_price, o.currency, pr.name_ar as product, p.reason, p.reason_note, p.due_kind, p.due_at, p.remind_at,
           p.reminder_status, p.reminder_channel, p.reminder_sent_at, p.reminder_manual, p.reminder_error, p.reminder_cancel_reason,
           p.response, p.responded_at, p.later_asked_at, p.close_at, p.source, p.created_at, p.language,
           o.auto_cancel_at,
           (p.reminder_status in ('failed', 'skipped') or (p.reminder_status = 'waiting_template' and p.remind_at < now())) as reminder_failed,
           coalesce(case when p.reminder_status in ('scheduled', 'waiting_template') then p.remind_at end, o.auto_cancel_at, p.due_at, p.created_at) as key_at
      from public.order_postponements p
      join public.orders o on o.id = p.order_id and o.deleted_at is null and o.status = 'customer_postponed'
      left join public.products pr on pr.id = o.product_id
     where p.ended_at is null and (p_country is null or o.country_id = p_country)
  ),
  ev as (
    select e.order_id, count(*)::int as times,
           min(coalesce(nullif(e.detail ->> 'postponed_until', ''), nullif(e.detail ->> 'until', ''))::timestamptz) as first_until
      from public.order_delivery_events e
     where e.action in ('postponed', 'staff_postponed')
     group by e.order_id
  ),
  after as (
    select o.id as order_id, o.short_code, o.customer_name, o.phone, o.wa_conversation_id, o.total_price, o.currency,
           pr.name_ar as product, o.postponed_until, o.delivery_state, a.name as agent_name, o.delivery_agent_id,
           o.postponed_notified_at, o.auto_cancel_at,
           coalesce(ev.times, 1) as times, coalesce(ev.first_until, o.postponed_until) as first_until,
           (coalesce(ev.times, 1) >= 2 or now() >= coalesce(ev.first_until, o.postponed_until) + interval '3 days') as followup
      from public.orders o
      left join public.products pr on pr.id = o.product_id
      left join public.treasury_parties a on a.id = o.delivery_agent_id
      left join ev on ev.order_id = o.id
     where o.deleted_at is null and o.status = 'confirmed' and o.postponed_until is not null
       and public.order_display_status(o.status, o.postponed_until, o.delivery_state, o.delivery_agent_id, o.call_outcome) = 'customer_postponed'
       and (p_country is null or o.country_id = p_country)
  ),
  no_answer as (
    select o.id as order_id, o.short_code, o.customer_name, o.phone, o.wa_conversation_id, o.total_price, o.currency,
           pr.name_ar as product, o.status, o.call_attempts, o.no_answer_at, o.last_call_attempt_at, o.auto_cancel_at,
           a.name as agent_name
      from public.orders o
      left join public.products pr on pr.id = o.product_id
      left join public.treasury_parties a on a.id = o.delivery_agent_id
     where o.deleted_at is null and o.status in ('no_answer', 'confirmed')
       and public.order_display_status(o.status, o.postponed_until, o.delivery_state, o.delivery_agent_id, o.call_outcome) = 'no_answer'
       and (p_country is null or o.country_id = p_country)
  ),
  closed as (
    select o.id as order_id, o.short_code, o.customer_name, o.phone, pr.name_ar as product, o.updated_at, o.cancel_reason,
           (select p.reason from public.order_postponements p where p.order_id = o.id order by p.created_at desc limit 1) as reason
      from public.orders o
      left join public.products pr on pr.id = o.product_id
     where o.deleted_at is null and o.status = 'cancelled' and o.cancel_source = 'auto' and o.updated_at > now() - interval '14 days'
       and (p_country is null or o.country_id = p_country)
     order by o.updated_at desc
     limit 50
  ),
  firsts as (
    select distinct on (p.order_id) p.order_id, p.reason
      from public.order_postponements p
     where p.created_at > now() - interval '90 days'
     order by p.order_id, p.created_at
  ),
  stat_rows as (
    select f.reason, coalesce(pr.name_ar, '—') as product, o.status
      from firsts f
      join public.orders o on o.id = f.order_id and o.deleted_at is null
      left join public.products pr on pr.id = o.product_id
     where (p_country is null or o.country_id = p_country)
  )
  select jsonb_build_object(
    'before', coalesce((select jsonb_agg(to_jsonb(b) || jsonb_build_object('section', case when b.key_at < (select tomorrow0 from bounds) then 'today' else 'upcoming' end)
                                           order by b.key_at) from before b), '[]'::jsonb),
    'after', coalesce((select jsonb_agg(to_jsonb(x) || jsonb_build_object('section',
                                           case when x.followup then 'followup' when x.postponed_until < (select tomorrow0 from bounds) then 'today' else 'upcoming' end)
                                         order by x.postponed_until) from after x), '[]'::jsonb),
    'no_answer', coalesce((select jsonb_agg(to_jsonb(n) order by n.auto_cancel_at nulls last) from no_answer n), '[]'::jsonb),
    'closed', coalesce((select jsonb_agg(to_jsonb(c) order by c.updated_at desc) from closed c), '[]'::jsonb),
    'by_reason', coalesce((select jsonb_agg(jsonb_build_object('key', s.reason, 'total', s.total, 'sold', s.sold, 'delivered', s.delivered, 'closed', s.closed, 'open', s.open) order by s.total desc)
                             from (select reason, count(*)::int as total,
                                          count(*) filter (where status in ('confirmed', 'shipped'))::int as sold,
                                          count(*) filter (where status = 'shipped')::int as delivered,
                                          count(*) filter (where status in ('cancelled', 'closed_incomplete'))::int as closed,
                                          count(*) filter (where status in ('customer_postponed', 'pending', 'no_answer'))::int as open
                                     from stat_rows group by reason) s), '[]'::jsonb),
    'by_product', coalesce((select jsonb_agg(jsonb_build_object('key', s.product, 'total', s.total, 'sold', s.sold, 'delivered', s.delivered, 'closed', s.closed, 'open', s.open) order by s.total desc)
                             from (select product, count(*)::int as total,
                                          count(*) filter (where status in ('confirmed', 'shipped'))::int as sold,
                                          count(*) filter (where status = 'shipped')::int as delivered,
                                          count(*) filter (where status in ('cancelled', 'closed_incomplete'))::int as closed,
                                          count(*) filter (where status in ('customer_postponed', 'pending', 'no_answer'))::int as open
                                     from stat_rows group by product) s), '[]'::jsonb),
    'settings', (select jsonb_build_object('auto_hours', postpone_auto_hours, 'close_days', postpone_close_days,
                                           'cancel_hours', postpone_cancel_hours, 'no_answer_hours', no_answer_cancel_hours,
                                           'template_status', postpone_template_status, 'template_checked_at', postpone_template_checked_at)
                   from public.automation_settings where id)
  );
$$;

-- 12. Typed confirmation and the confirm-tap watchdog -----------------------------------------
-- The pending order a typed «نعم» confirms: the chat's newest order, pending
-- with an open confirmation step, when OUR last message in the chat is its
-- summary, a reminder, or a bot message asking «هل نؤكد؟».
create or replace function public.order_typed_confirm_target(p_conversation uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with o as (
    select x.id, x.status, x.confirm_state, x.created_at
      from public.orders x
     where x.wa_conversation_id = p_conversation and x.deleted_at is null
     order by x.created_at desc limit 1
  ), last_out as (
    select m.raw ->> 'purpose' as purpose, m.text, m.sent_at
      from public.wa_messages m
     where m.conversation_id = p_conversation and m.direction = 'out' and not m.is_history
     order by m.sent_at desc limit 1
  )
  select jsonb_build_object('order_id', o.id, 'status', o.status, 'confirm_state', o.confirm_state,
                            'last_purpose', l.purpose, 'asks',
                            o.status = 'pending' and coalesce(o.confirm_state, 'awaiting') in ('awaiting', 'reminded_1', 'reminded_2', 'call_list', 'edit_requested')
                            and l.sent_at >= o.created_at - interval '1 minute'
                            and (l.purpose in ('confirm_buttons', 'confirm_buttons_update', 'confirm_buttons_location', 'confirm_reminder_1', 'confirm_reminder_2', 'postpone_answer')
                                 or (l.purpose = 'bot' and (l.text like '%هل نؤكد%' or l.text ilike '%confirm%'))))
    from o left join last_out l on true
$$;

-- Confirm taps whose order is still pending after two minutes (at most 2 hours
-- old), claimed once each: wa-bot handles the tap again, or tells the team.
create or replace function public.confirm_tap_stuck_claim(p_limit integer default 10)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
  v_out jsonb := '[]'::jsonb;
begin
  for r in
    select m.id as message_id, m.conversation_id, w.wa_id, o.id as order_id, m.payload
      from public.orders o
      join public.wa_conversations w on w.id = o.wa_conversation_id
      join lateral (
        select mm.id, mm.conversation_id, mm.sent_at, coalesce(mm.raw -> 'interactive' -> 'button_reply' ->> 'id', mm.raw -> 'button' ->> 'payload') as payload
          from public.wa_messages mm
         where mm.conversation_id = o.wa_conversation_id and mm.direction = 'in'
           and mm.sent_at > now() - interval '2 hours' and mm.sent_at < now() - interval '2 minutes'
      ) m on true
     where o.status = 'pending' and o.deleted_at is null and o.wa_conversation_id is not null
       and m.payload = 'za:c:' || o.id::text || ':ok'
       and not exists (select 1 from public.confirm_tap_retries x where x.message_id = m.id)
     order by m.sent_at
     limit greatest(least(coalesce(p_limit, 10), 50), 1)
  loop
    insert into public.confirm_tap_retries (message_id, order_id, conversation_id)
    values (r.message_id, r.order_id, r.conversation_id)
    on conflict (message_id) do nothing;
    if found then
      v_out := v_out || jsonb_build_object('message_id', r.message_id, 'conversation_id', r.conversation_id, 'wa_id', r.wa_id,
                                           'order_id', r.order_id, 'payload', r.payload);
    end if;
  end loop;
  return v_out;
end;
$$;

create or replace function public.confirm_tap_retry_done(p_message uuid, p_outcome text)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.confirm_tap_retries set outcome = left(p_outcome, 60), done_at = now() where message_id = p_message;
$$;

-- 13. One-time data steps (no status change) ------------------------------------------------
-- «تعديل الطلب» no longer changes the order: confirmed stays confirmed, the rest goes to the call list.
update public.orders set confirm_state = 'confirmed'
 where deleted_at is null and confirm_state = 'edit_requested' and status in ('confirmed', 'shipped');
update public.orders set confirm_state = 'call_list'
 where deleted_at is null and confirm_state = 'edit_requested' and status = 'pending';
-- Orders already postponed or «لا يرد» now: the timer starts from this migration at the earliest.
update public.orders o
   set auto_cancel_kind = 'postponed', auto_cancel_started_at = now(), auto_cancel_claimed_at = null,
       auto_cancel_at = now() + make_interval(hours => coalesce((select s.postpone_cancel_hours from public.automation_settings s where s.id), 48))
 where o.deleted_at is null and o.auto_cancel_at is null and o.status = 'confirmed'
   and o.postponed_until is not null and o.postponed_notified_at is not null
   and coalesce(o.delivery_state, '') not in ('delivered', 'cancelled');
update public.orders o
   set auto_cancel_kind = 'postponed', auto_cancel_started_at = now(), auto_cancel_claimed_at = null,
       auto_cancel_at = now() + make_interval(hours => coalesce((select s.postpone_cancel_hours from public.automation_settings s where s.id), 48))
 where o.deleted_at is null and o.auto_cancel_at is null and o.status = 'customer_postponed'
   and exists (select 1 from public.order_postponements p where p.order_id = o.id and p.ended_at is null and p.reminder_status = 'sent');
update public.orders o
   set no_answer_at = coalesce(o.no_answer_at, o.last_call_attempt_at, now()),
       auto_cancel_kind = 'no_answer', auto_cancel_started_at = now(), auto_cancel_claimed_at = null,
       auto_cancel_at = now() + make_interval(hours => coalesce((select s.no_answer_cancel_hours from public.automation_settings s where s.id), 48))
 where o.deleted_at is null and o.auto_cancel_at is null
   and (o.status = 'no_answer' or (o.status = 'confirmed' and (o.call_outcome = 'no_answer' or o.delivery_state = 'no_answer')));

-- 14. Grants: service role only --------------------------------------------------------------------
do $$
declare
  f text;
begin
  foreach f in array array[
    'public.order_mark_no_answer(uuid, uuid, text)',
    'public.order_no_answer_notice_claim(uuid)',
    'public.order_auto_cancel_resume(integer)',
    'public.order_auto_cancel_claim(integer)',
    'public.order_auto_cancel_check(uuid)',
    'public.order_auto_cancel_done(uuid, boolean, text, text)',
    'public.postpone_remind_at(text, timestamptz, timestamptz, integer, timestamptz)',
    'public.order_customer_postpone(uuid, text, text, timestamptz, text, text, uuid)',
    'public.order_postpone_mark(uuid, text, text, uuid, text)',
    'public.order_postpone_alert_claim(uuid)',
    'public.order_postpone_close_due(integer)',
    'public.order_postpone_respond(uuid, uuid, text)',
    'public.order_postpone_later_pick(uuid, uuid, integer)',
    'public.order_postpone_customer_wrote(uuid, timestamptz)',
    'public.order_postpone_bot_close(uuid)',
    'public.order_postpone_reopen_for_bot(uuid, uuid[])',
    'public.order_postpone_staff(uuid, text, timestamptz, uuid)',
    'public.postponed_board(uuid)',
    'public.marketing_has_open_order(text, uuid)',
    'public.order_typed_confirm_target(uuid)',
    'public.confirm_tap_stuck_claim(integer)',
    'public.confirm_tap_retry_done(uuid, text)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
