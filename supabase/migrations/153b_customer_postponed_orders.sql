-- 153b_customer_postponed_orders.sql (part 2 of 2, after 153)
-- Owner brief 2026-12-29: postponed orders without bothering the customer.
--   * before confirmation: status customer_postponed (153), a reason and a time,
--     exactly ONE WhatsApp reminder (session message with 3 buttons inside the
--     24 h window, approved template outside it), no staff call, then
--     «مغلق: لم يكتمل» (closed_incomplete) after N days without an answer;
--   * after confirmation: unchanged agent flow (delivery_state postponed); this
--     file only reads it for «يحتاج متابعة».
-- ADDITIVE: two new tables, new columns with defaults, new functions, one new
-- trigger, rows added to order_status_transitions, and ONE function replaced in
-- place with the same signature (marketing_has_open_order: a postponed order is
-- an open order, so no promo reaches that customer; old body saved in
-- migration_function_backups, migration '153b'). No DELETE, no DROP of data.
-- Nothing is backfilled: only orders postponed after this file have a row, so
-- no old order ever gets a reminder.
-- Service role only. Down: rollbacks/153b_customer_postponed_orders.down.sql

-- 0. Backup of the replaced body ---------------------------------------------
insert into public.migration_function_backups (migration, signature, definition, saved_at)
select '153b', p.oid::regprocedure::text, pg_get_functiondef(p.oid), now()
  from pg_proc p
 where p.oid = 'public.marketing_has_open_order(text, uuid)'::regprocedure
   and not exists (select 1 from public.migration_function_backups b where b.migration = '153b' and b.signature = p.oid::regprocedure::text);

-- 1. Settings (owner edits them on «المؤجلات») ---------------------------------
alter table public.automation_settings
  add column if not exists postpone_auto_hours integer not null default 20,
  add column if not exists postpone_close_days integer not null default 3,
  add column if not exists postpone_template_status jsonb not null default '{}'::jsonb,
  add column if not exists postpone_template_checked_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'automation_settings_postpone_auto_hours_check') then
    alter table public.automation_settings add constraint automation_settings_postpone_auto_hours_check check (postpone_auto_hours between 1 and 72);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'automation_settings_postpone_close_days_check') then
    alter table public.automation_settings add constraint automation_settings_postpone_close_days_check check (postpone_close_days between 1 and 30);
  end if;
end $$;

comment on column public.automation_settings.postpone_auto_hours is
  '153b: a postponement with no time: the one reminder goes this many hours after the customer''s last message (or after the postponement).';
comment on column public.automation_settings.postpone_close_days is
  '153b: days after the reminder (or after the stopped reminder''s time) before the order becomes «مغلق: لم يكتمل».';

-- 2. Tables --------------------------------------------------------------------
create table if not exists public.order_postponements (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  conversation_id uuid,
  source text not null check (source in ('staff', 'bot', 'customer_later')),
  reason text not null check (reason in ('call_later', 'money_not_ready', 'traveling', 'consulting', 'other')),
  reason_note text check (reason_note is null or length(reason_note) <= 300),
  due_kind text not null check (due_kind in ('tonight', 'tomorrow', 'in_3_days', 'exact', 'unset')),
  due_at timestamptz,
  remind_at timestamptz,
  reminder_status text not null default 'scheduled'
    check (reminder_status in ('scheduled', 'sending', 'sent', 'waiting_template', 'stopped', 'cancelled', 'skipped', 'failed', 'none')),
  reminder_channel text check (reminder_channel is null or reminder_channel in ('session', 'template')),
  reminder_manual boolean not null default false,
  reminder_by uuid,
  reminder_sent_at timestamptz,
  reminder_message_id uuid,
  reminder_error text,
  reminder_cancel_reason text,
  -- wa_conversations.last_customer_message_at when the postponement was recorded
  customer_last_at timestamptz,
  language text not null default 'ar' check (language in ('ar', 'fr')),
  response text check (response is null or response in ('today', 'tomorrow', 'later', 'later_date', 'later_unknown', 'declined', 'wrote')),
  responded_at timestamptz,
  later_asked_at timestamptz,
  close_at timestamptz,
  ended_at timestamptz,
  outcome text check (outcome is null or outcome in ('resumed', 'converted', 'closed', 'cancelled', 'replaced', 'other')),
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.order_postponements is
  '153b: one row per postponement of an order before confirmation (status customer_postponed). At most one active row (ended_at null) per order; exactly one reminder per row (order_postpone_sends).';

create unique index if not exists order_postponements_one_active on public.order_postponements (order_id) where ended_at is null;
create index if not exists order_postponements_due_idx on public.order_postponements (remind_at)
  where ended_at is null and reminder_status in ('scheduled', 'waiting_template');
create index if not exists order_postponements_close_idx on public.order_postponements (close_at) where ended_at is null;
create index if not exists order_postponements_created_idx on public.order_postponements (created_at);
create index if not exists order_postponements_order_idx on public.order_postponements (order_id, created_at desc);

-- The double-send guard: one row per postponement, never deleted; a reminder is
-- sent only by the call that turned this row into 'claimed' (insert, or
-- 'waiting' -> 'claimed'). 'sent' / 'failed' / 'skipped' / a stuck 'claimed'
-- are never claimed again, even if the minute tick runs twice.
create table if not exists public.order_postpone_sends (
  postponement_id uuid primary key references public.order_postponements(id) on delete cascade,
  order_id uuid not null,
  state text not null check (state in ('claimed', 'waiting', 'sent', 'failed', 'skipped')),
  manual boolean not null default false,
  claimed_at timestamptz not null default now(),
  sent_at timestamptz
);

alter table public.order_postponements enable row level security;
alter table public.order_postpone_sends enable row level security;
revoke all on public.order_postponements from public, anon, authenticated;
revoke all on public.order_postpone_sends from public, anon, authenticated;
grant all on public.order_postponements to service_role;
grant all on public.order_postpone_sends to service_role;

-- 3. Status transitions (135, observe mode) -----------------------------------
insert into public.order_status_transitions (from_status, to_status)
select v.f, v.t from (values
  ('pending', 'customer_postponed'),
  ('requires_human_intervention', 'customer_postponed'),
  ('customer_postponed', 'pending'),
  ('customer_postponed', 'confirmed'),
  ('customer_postponed', 'closed_incomplete'),
  ('pending', 'closed_incomplete'),
  ('closed_incomplete', 'pending')
) v(f, t)
where not exists (select 1 from public.order_status_transitions x where x.from_status = v.f and x.to_status = v.t);

-- 4. Times ---------------------------------------------------------------------
-- Sending hours 08:00-22:00 Nouakchott. A time after 22:00 moves back to 21:55
-- of the same day when that is still ahead, else to 08:00 the next morning; a
-- time before 08:00 moves back to 21:55 of the evening before when still ahead,
-- else to 08:00 that morning. A past time counts as now.
create or replace function public.postpone_fit_hours(p_at timestamptz, p_now timestamptz default now())
returns timestamptz
language plpgsql
stable
set search_path = public, pg_temp
as $$
declare
  v_at timestamptz := greatest(p_at, p_now);
  v_local timestamp;
  v_day timestamp;
  v_h int;
  v_try timestamptz;
begin
  if p_at is null then
    return null;
  end if;
  v_local := v_at at time zone 'Africa/Nouakchott';
  v_day := date_trunc('day', v_local);
  v_h := extract(hour from v_local)::int;
  if v_h >= 8 and v_h < 22 then
    return v_at;
  end if;
  if v_h >= 22 then
    v_try := (v_day + interval '21 hours 55 minutes') at time zone 'Africa/Nouakchott';
    if v_try > p_now then return v_try; end if;
    return (v_day + interval '1 day 8 hours') at time zone 'Africa/Nouakchott';
  end if;
  v_try := (v_day - interval '1 day' + interval '21 hours 55 minutes') at time zone 'Africa/Nouakchott';
  if v_try > p_now then return v_try; end if;
  return (v_day + interval '8 hours') at time zone 'Africa/Nouakchott';
end;
$$;

-- When the one reminder goes, from the customer's answer.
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
  elsif p_kind = 'exact' then
    v := greatest(coalesce(p_due, p_now), p_now + interval '5 minutes');
  else
    v := greatest(coalesce(p_last_customer, p_now) + make_interval(hours => greatest(coalesce(p_auto_hours, 20), 1)), p_now + interval '5 minutes');
  end if;
  return public.postpone_fit_hours(v, p_now);
end;
$$;

-- 5. Record a postponement (staff panel, bot tool) -------------------------------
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
begin
  if p_reason is null or p_reason not in ('call_later', 'money_not_ready', 'traveling', 'consulting', 'other') then
    return jsonb_build_object('ok', false, 'error', 'bad_reason');
  end if;
  if p_due_kind is null or p_due_kind not in ('tonight', 'tomorrow', 'in_3_days', 'exact', 'unset') then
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
  if o.status not in ('pending', 'requires_human_intervention', 'customer_postponed') then
    return jsonb_build_object('ok', false, 'error', 'not_open', 'status', o.status);
  end if;

  select postpone_auto_hours, postpone_close_days into s from public.automation_settings where id;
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
    (p_order, o.wa_conversation_id, p_source, p_reason, nullif(left(btrim(coalesce(p_note, '')), 300), ''), p_due_kind, v_due, v_remind,
     c.last_customer_message_at, v_lang, p_user)
  returning id into v_id;

  if o.status <> 'customer_postponed' then
    update public.orders set status = 'customer_postponed' where id = p_order;
    insert into public.order_status_history (order_id, old_status, new_status, changed_by)
    values (p_order, o.status, 'customer_postponed', p_user);
  end if;
  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  values (p_order, null, 'customer postponement', p_user,
          jsonb_build_object('postponement_id', v_id, 'reason', p_reason, 'note', nullif(btrim(coalesce(p_note, '')), ''),
                             'due_kind', p_due_kind, 'due_at', v_due, 'remind_at', v_remind, 'source', p_source));

  return jsonb_build_object('ok', true, 'postponement_id', v_id, 'remind_at', v_remind, 'due_at', v_due, 'language', v_lang,
                            'short_code', o.short_code);
end;
$$;

-- 6. Leaving customer_postponed ends the active row ------------------------------
create or replace function public.orders_postpone_on_status()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if old.status = 'customer_postponed' and new.status is distinct from old.status then
    update public.order_postponements
       set ended_at = now(), updated_at = now(),
           outcome = case new.status
                       when 'confirmed' then 'converted' when 'shipped' then 'converted'
                       when 'closed_incomplete' then 'closed' when 'cancelled' then 'cancelled'
                       when 'pending' then 'resumed' else 'other' end,
           reminder_cancel_reason = case when reminder_status in ('scheduled', 'waiting_template')
                                         then coalesce(reminder_cancel_reason, 'status_changed') else reminder_cancel_reason end,
           reminder_status = case when reminder_status in ('scheduled', 'waiting_template') then 'cancelled' else reminder_status end
     where order_id = new.id and ended_at is null;
  end if;
  return null;
exception when others then
  raise warning 'orders_postpone_on_status: %', sqlerrm;
  return null;
end;
$$;

create or replace trigger trg_orders_postpone_on_status
  after update of status on public.orders
  for each row
  when (old.status = 'customer_postponed' and new.status is distinct from old.status)
  execute function public.orders_postpone_on_status();

-- 7. The minute tick ---------------------------------------------------------------
-- Claims the due reminders (at most once each). Before that: a customer who
-- wrote after the postponement cancels its reminder (the bot resumes the order,
-- or the team answers); a send stuck for 15 minutes is counted failed (never
-- sent again: it may have gone).
create or replace function public.order_postpone_claim_due(p_limit integer default 5, p_ready_languages text[] default '{}')
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_close integer := coalesce((select postpone_close_days from public.automation_settings where id), 3);
  v_h integer := extract(hour from now() at time zone 'Africa/Nouakchott')::int;
  r record;
  v_ids uuid[] := '{}';
  v_claimed uuid;
begin
  update public.order_postponements p
     set reminder_status = 'cancelled', reminder_cancel_reason = 'customer_wrote', updated_at = now(),
         close_at = coalesce(p.close_at, now() + make_interval(days => v_close))
    from public.orders o, public.wa_conversations w
   where p.ended_at is null and p.reminder_status in ('scheduled', 'waiting_template')
     and o.id = p.order_id and o.status = 'customer_postponed'
     and w.id = o.wa_conversation_id
     and w.last_customer_message_at > coalesce(p.customer_last_at, p.created_at)
     and w.last_customer_message_at > p.created_at;

  update public.order_postponements p
     set reminder_status = 'failed', reminder_error = coalesce(p.reminder_error, 'لم يكتمل الإرسال خلال 15 دقيقة'), updated_at = now(),
         close_at = coalesce(p.close_at, now() + make_interval(days => v_close))
   where p.ended_at is null and p.reminder_status = 'sending' and p.updated_at < now() - interval '15 minutes';
  update public.order_postpone_sends s
     set state = 'failed'
    from public.order_postponements p
   where p.id = s.postponement_id and p.reminder_status = 'failed' and s.state = 'claimed';

  if v_h < 8 or v_h >= 22 then
    return '[]'::jsonb;
  end if;

  for r in
    select p.id, p.order_id
      from public.order_postponements p
      join public.orders o on o.id = p.order_id and o.deleted_at is null and o.status = 'customer_postponed'
     where p.ended_at is null
       and p.remind_at <= now()
       and (p.reminder_status = 'scheduled'
            or (p.reminder_status = 'waiting_template' and p.language = any(coalesce(p_ready_languages, '{}'))))
     order by p.remind_at
     limit greatest(least(coalesce(p_limit, 5), 20), 1)
     for update of p skip locked
  loop
    v_claimed := null;
    insert into public.order_postpone_sends (postponement_id, order_id, state, manual)
    values (r.id, r.order_id, 'claimed', false)
    on conflict (postponement_id) do update set state = 'claimed', claimed_at = now(), manual = false
      where public.order_postpone_sends.state = 'waiting'
    returning postponement_id into v_claimed;
    if v_claimed is null then
      -- Already claimed or sent once: never again.
      update public.order_postponements set reminder_status = 'skipped', reminder_error = 'سبق إرساله', updated_at = now()
       where id = r.id and reminder_status in ('scheduled', 'waiting_template');
      continue;
    end if;
    update public.order_postponements set reminder_status = 'sending', updated_at = now() where id = r.id;
    v_ids := v_ids || r.id;
  end loop;
  return to_jsonb(v_ids);
end;
$$;

-- The panel's «إرسال التذكير الآن»: the manual send IS the one reminder.
create or replace function public.order_postpone_claim_one(p_postponement uuid, p_user uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  p public.order_postponements%rowtype;
  v_status text;
  v_claimed uuid;
begin
  select * into p from public.order_postponements where id = p_postponement for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  select status into v_status from public.orders where id = p.order_id and deleted_at is null;
  if p.ended_at is not null or v_status is distinct from 'customer_postponed' then
    return jsonb_build_object('ok', false, 'error', 'not_postponed');
  end if;
  if p.reminder_status in ('sent', 'sending') then
    return jsonb_build_object('ok', false, 'error', 'already_sent');
  end if;
  insert into public.order_postpone_sends (postponement_id, order_id, state, manual)
  values (p.id, p.order_id, 'claimed', true)
  on conflict (postponement_id) do update set state = 'claimed', claimed_at = now(), manual = true
    where public.order_postpone_sends.state = 'waiting'
  returning postponement_id into v_claimed;
  if v_claimed is null then
    return jsonb_build_object('ok', false, 'error', 'already_sent');
  end if;
  update public.order_postponements
     set reminder_status = 'sending', reminder_manual = true, reminder_by = p_user, updated_at = now()
   where id = p.id;
  return jsonb_build_object('ok', true, 'postponement_id', p.id);
end;
$$;

-- What the sender needs.
create or replace function public.order_postpone_context(p_postponement uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'id', p.id, 'order_id', o.id, 'order_status', o.status, 'reminder_status', p.reminder_status,
    'language', p.language, 'short_code', o.short_code, 'phone', o.phone,
    'product_ar', coalesce(pr.name_ar, 'المنتج'),
    'product_fr', coalesce(nullif(btrim(public.product_name_fr(o.product_id)), ''), pr.name_ar, 'produit'),
    'conversation', (select jsonb_build_object('id', w.id, 'wa_id', w.wa_id, 'wa_user_id', w.wa_user_id, 'opted_out', w.opted_out,
                                               'last_customer_message_at', w.last_customer_message_at, 'language', w.language)
                       from public.wa_conversations w where w.id = o.wa_conversation_id))
  from public.order_postponements p
  join public.orders o on o.id = p.order_id
  left join public.products pr on pr.id = o.product_id
  where p.id = p_postponement
$$;

-- The send's result. 'sent' starts the countdown to «مغلق: لم يكتمل».
create or replace function public.order_postpone_mark(
  p_postponement uuid, p_status text, p_channel text default null, p_message uuid default null, p_error text default null)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_close integer := coalesce((select postpone_close_days from public.automation_settings where id), 3);
  p public.order_postponements%rowtype;
begin
  select * into p from public.order_postponements where id = p_postponement for update;
  if not found then return; end if;
  if p_status = 'sent' then
    update public.order_postponements
       set reminder_status = 'sent', reminder_channel = p_channel, reminder_sent_at = now(), reminder_message_id = p_message,
           reminder_error = null, close_at = now() + make_interval(days => v_close), updated_at = now()
     where id = p.id;
    update public.order_postpone_sends set state = 'sent', sent_at = now() where postponement_id = p.id;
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
       set reminder_status = p_status, reminder_error = p_error, updated_at = now(),
           close_at = coalesce(close_at, now() + make_interval(days => v_close))
     where id = p.id;
    update public.order_postpone_sends set state = p_status where postponement_id = p.id and state = 'claimed';
    insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
    values (p.order_id, null, 'postponement reminder not sent', p.reminder_by,
            jsonb_build_object('postponement_id', p.id, 'status', p_status, 'error', p_error));
  end if;
end;
$$;

-- Closes what waited long enough: no answer N days after the reminder, a
-- stopped reminder N days after its time, «لاحقًا» without a day, a template
-- never approved within N days of the time.
create or replace function public.order_postpone_close_due(p_limit integer default 20)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_close integer := coalesce((select postpone_close_days from public.automation_settings where id), 3);
  r record;
  n integer := 0;
  v_why text;
begin
  for r in
    select p.id, p.order_id, p.reminder_status, p.close_at, p.remind_at, p.response
      from public.order_postponements p
      join public.orders o on o.id = p.order_id and o.deleted_at is null and o.status = 'customer_postponed'
     where p.ended_at is null
       and ((p.close_at is not null and p.close_at <= now())
            or (p.reminder_status = 'waiting_template' and p.remind_at + make_interval(days => v_close) <= now()))
     order by coalesce(p.close_at, p.remind_at)
     limit greatest(least(coalesce(p_limit, 20), 100), 1)
     for update of p skip locked
  loop
    v_why := case
      when r.reminder_status = 'waiting_template' then 'template_not_approved'
      when r.reminder_status = 'stopped' then 'reminder_stopped'
      when r.response = 'later_unknown' then 'later_no_day'
      when r.response = 'later' then 'later_no_answer'
      when r.reminder_status = 'sent' then 'no_reply'
      else coalesce(r.reminder_status, 'no_reply') end;
    if r.reminder_status = 'waiting_template' then
      update public.order_postponements set reminder_status = 'skipped', reminder_error = 'القالب لم يُعتمد خلال المهلة', updated_at = now()
       where id = r.id;
      update public.order_postpone_sends set state = 'skipped' where postponement_id = r.id and state = 'waiting';
    end if;
    update public.orders set status = 'closed_incomplete' where id = r.order_id and status = 'customer_postponed';
    if found then
      insert into public.order_status_history (order_id, old_status, new_status, changed_by)
      values (r.order_id, 'customer_postponed', 'closed_incomplete', null);
      insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
      values (r.order_id, null, 'postponed order closed', null, jsonb_build_object('postponement_id', r.id, 'why', v_why));
      n := n + 1;
    end if;
  end loop;
  return n;
end;
$$;

-- 8. Staff actions on «المؤجلات» -------------------------------------------------------
create or replace function public.order_postpone_staff(p_postponement uuid, p_action text, p_at timestamptz default null, p_user uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_close integer := coalesce((select postpone_close_days from public.automation_settings where id), 3);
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
    if v_sent then
      -- The one reminder already went: only the date (and the closing date) move, nothing more is sent.
      update public.order_postponements
         set due_kind = 'exact', due_at = p_at, close_at = p_at + make_interval(days => v_close), updated_at = now()
       where id = p.id;
    else
      v_remind := public.postpone_fit_hours(p_at, now());
      update public.order_postponements
         set due_kind = 'exact', due_at = p_at, remind_at = v_remind, close_at = null, reminder_cancel_reason = null,
             reminder_status = case when reminder_status in ('stopped', 'cancelled') then 'scheduled' else reminder_status end,
             updated_at = now()
       where id = p.id;
    end if;
    insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
    values (p.order_id, null, 'postponement rescheduled', p_user, jsonb_build_object('postponement_id', p.id, 'due_at', p_at, 'reminder_sent', v_sent));
    return jsonb_build_object('ok', true, 'reminder_sent', v_sent, 'remind_at', v_remind);
  elsif p_action = 'stop' then
    if v_sent or p.reminder_status not in ('scheduled', 'waiting_template', 'cancelled') then
      return jsonb_build_object('ok', false, 'error', 'not_scheduled');
    end if;
    update public.order_postponements
       set reminder_status = 'stopped', reminder_cancel_reason = 'staff', updated_at = now(),
           close_at = coalesce(p.remind_at, now()) + make_interval(days => v_close)
     where id = p.id;
    insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
    values (p.order_id, null, 'postponement reminder stopped', p_user, jsonb_build_object('postponement_id', p.id));
    return jsonb_build_object('ok', true);
  elsif p_action = 'close' then
    update public.orders set status = 'closed_incomplete' where id = p.order_id and status = 'customer_postponed';
    insert into public.order_status_history (order_id, old_status, new_status, changed_by)
    values (p.order_id, 'customer_postponed', 'closed_incomplete', p_user);
    insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
    values (p.order_id, null, 'postponed order closed', p_user, jsonb_build_object('postponement_id', p.id, 'why', 'staff'));
    return jsonb_build_object('ok', true);
  end if;
  return jsonb_build_object('ok', false, 'error', 'bad_action');
end;
$$;

-- «إعادة الفتح»: the same order back to the normal confirmation flow (no new order).
create or replace function public.order_reopen_incomplete(p_order uuid, p_source text default 'staff', p_user uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  o public.orders%rowtype;
begin
  select * into o from public.orders where id = p_order and deleted_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'order_not_found');
  end if;
  if o.status not in ('closed_incomplete', 'customer_postponed') then
    return jsonb_build_object('ok', false, 'error', 'not_closed', 'status', o.status);
  end if;
  update public.orders set status = 'pending', confirm_state = null where id = p_order;
  insert into public.order_status_history (order_id, old_status, new_status, changed_by)
  values (p_order, o.status, 'pending', p_user);
  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  values (p_order, null, 'order reopened', p_user, jsonb_build_object('from', o.status, 'source', p_source));
  return jsonb_build_object('ok', true, 'order_id', p_order, 'from', o.status);
end;
$$;

-- 9. The customer's answers ---------------------------------------------------------------
-- «اليوم» / «غدًا» → the order goes back to pending with the chosen day in its
-- note (the agent reads it), the summary with «تأكيد الطلب» follows.
-- «لاحقًا» → asked once which day; the countdown restarts from now.
create or replace function public.order_postpone_respond(p_postponement uuid, p_conversation uuid, p_choice text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_close integer := coalesce((select postpone_close_days from public.automation_settings where id), 3);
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
       set status = 'pending', confirm_state = null,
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
       set response = 'later', responded_at = now(), later_asked_at = now(), close_at = now() + make_interval(days => v_close), updated_at = now()
     where id = p.id;
    insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
    values (o.id, null, 'postponement answer', null, jsonb_build_object('postponement_id', p.id, 'answer', 'later'));
    return jsonb_build_object('ok', true, 'order_id', o.id, 'language', p.language, 'choice', 'later');
  end if;
  return jsonb_build_object('ok', false, 'error', 'bad_choice');
end;
$$;

-- The day picked after «لاحقًا»: 1, 2, 3 or 7 days → one reminder that day at
-- 10:00 (the customer asked for it); 0 = «لا أعرف بعد» → nothing more is sent.
create or replace function public.order_postpone_later_pick(p_postponement uuid, p_conversation uuid, p_days integer)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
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
    insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
    values (o.id, null, 'postponement answer', null, jsonb_build_object('postponement_id', p.id, 'answer', 'later_unknown'));
    return jsonb_build_object('ok', true, 'order_id', o.id, 'language', p.language, 'days', 0, 'close_at', p.close_at);
  end if;
  v_due := ((((now() at time zone 'Africa/Nouakchott')::date + p_days)::timestamp + interval '10 hours') at time zone 'Africa/Nouakchott');
  update public.order_postponements
     set response = 'later_date', responded_at = now(), ended_at = now(), outcome = 'replaced', updated_at = now()
   where id = p.id;
  select w.last_customer_message_at into c from public.wa_conversations w where w.id = o.wa_conversation_id;
  insert into public.order_postponements
    (order_id, conversation_id, source, reason, reason_note, due_kind, due_at, remind_at, customer_last_at, language)
  values (o.id, o.wa_conversation_id, 'customer_later', p.reason, p.reason_note, 'exact', v_due, public.postpone_fit_hours(v_due, now()),
          -- The customer's next message cancels this reminder: count from now (the tap itself is older).
          greatest(coalesce(c.last_customer_message_at, now()), now()), p.language)
  returning id into v_id;
  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  values (o.id, null, 'customer postponement', null,
          jsonb_build_object('postponement_id', v_id, 'reason', p.reason, 'due_kind', 'exact', 'due_at', v_due, 'source', 'customer_later'));
  return jsonb_build_object('ok', true, 'order_id', o.id, 'language', p.language, 'days', p_days, 'due_at', v_due);
end;
$$;

-- The customer wrote after the postponement (bot run): the same order resumes
-- the normal confirmation flow (pending, no reminder running until the bot
-- sends the summary again).
create or replace function public.order_postpone_customer_wrote(p_conversation uuid, p_message_at timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  o public.orders%rowtype;
  p public.order_postponements%rowtype;
begin
  select * into o from public.orders
   where wa_conversation_id = p_conversation and deleted_at is null and status = 'customer_postponed'
   order by created_at desc limit 1 for update;
  if not found then
    return jsonb_build_object('resumed', false);
  end if;
  select * into p from public.order_postponements where order_id = o.id and ended_at is null for update;
  if not found or p.created_at >= p_message_at then
    return jsonb_build_object('resumed', false);
  end if;
  update public.order_postponements set response = coalesce(response, 'wrote'), responded_at = coalesce(responded_at, now()), updated_at = now()
   where id = p.id;
  update public.orders set status = 'pending', confirm_state = null where id = o.id;
  insert into public.order_status_history (order_id, old_status, new_status, changed_by)
  values (o.id, 'customer_postponed', 'pending', null);
  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  values (o.id, null, 'postponed order resumed', null, jsonb_build_object('postponement_id', p.id, 'why', 'customer_wrote'));
  return jsonb_build_object('resumed', true, 'order_id', o.id, 'short_code', o.short_code, 'reason', p.reason,
                            'later_asked', p.later_asked_at is not null, 'reminded', p.reminder_status = 'sent');
end;
$$;

-- The bot: the customer clearly no longer wants the order they had postponed.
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
   where x.wa_conversation_id = p_conversation and x.deleted_at is null and x.status in ('customer_postponed', 'pending')
     and exists (select 1 from public.order_postponements p where p.order_id = x.id and p.created_at > now() - interval '30 days')
   order by x.created_at desc limit 1 for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'no_postponed_order');
  end if;
  update public.order_postponements set response = 'declined', responded_at = now(), updated_at = now()
   where order_id = o.id and ended_at is null;
  update public.orders set status = 'closed_incomplete' where id = o.id;
  insert into public.order_status_history (order_id, old_status, new_status, changed_by)
  values (o.id, o.status, 'closed_incomplete', null);
  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  values (o.id, null, 'postponed order closed', null, jsonb_build_object('why', 'customer_declined'));
  return jsonb_build_object('ok', true, 'order_id', o.id, 'short_code', o.short_code);
end;
$$;

-- The bot's create_order: a closed or postponed order of this chat (30 days)
-- with one of these products comes back instead of a duplicate.
create or replace function public.order_postpone_reopen_for_bot(p_conversation uuid, p_products uuid[])
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  select x.id into v_id from public.orders x
   where x.wa_conversation_id = p_conversation and x.deleted_at is null
     and x.status in ('closed_incomplete', 'customer_postponed')
     and x.created_at > now() - interval '30 days'
     and (x.product_id = any(p_products)
          or exists (select 1 from jsonb_array_elements(case when jsonb_typeof(x.upsell_items) = 'array' then x.upsell_items else '[]'::jsonb end) i
                      where nullif(i ->> 'product_id', '')::uuid = any(p_products)))
   order by x.created_at desc limit 1;
  if v_id is null then
    return jsonb_build_object('ok', false, 'error', 'none');
  end if;
  return public.order_reopen_incomplete(v_id, 'bot', null);
end;
$$;

-- 10. Templates (zeinz_postponed_reminder, ar + fr) ----------------------------------------------
create or replace function public.order_postpone_template_status(p_status jsonb)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.automation_settings
     set postpone_template_status = coalesce(p_status, '{}'::jsonb), postpone_template_checked_at = now()
   where id;
$$;

create or replace function public.order_postpone_waiting_template()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (select 1 from public.order_postponements where ended_at is null and reminder_status = 'waiting_template');
$$;

-- 11. «المؤجلات» -----------------------------------------------------------------------------------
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
           coalesce(case when p.reminder_status in ('scheduled', 'waiting_template') then p.remind_at end, p.close_at, p.due_at, p.created_at) as key_at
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
           coalesce(ev.times, 1) as times, coalesce(ev.first_until, o.postponed_until) as first_until,
           (coalesce(ev.times, 1) >= 2 or now() >= coalesce(ev.first_until, o.postponed_until) + interval '3 days') as followup
      from public.orders o
      left join public.products pr on pr.id = o.product_id
      left join public.treasury_parties a on a.id = o.delivery_agent_id
      left join ev on ev.order_id = o.id
     where o.deleted_at is null and o.status = 'confirmed' and o.delivery_state = 'postponed' and o.postponed_until is not null
       and (p_country is null or o.country_id = p_country)
  ),
  closed as (
    select o.id as order_id, o.short_code, o.customer_name, o.phone, pr.name_ar as product, o.updated_at,
           (select p.reason from public.order_postponements p where p.order_id = o.id order by p.created_at desc limit 1) as reason
      from public.orders o
      left join public.products pr on pr.id = o.product_id
     where o.deleted_at is null and o.status = 'closed_incomplete' and o.updated_at > now() - interval '14 days'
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
    'closed', coalesce((select jsonb_agg(to_jsonb(c) order by c.updated_at desc) from closed c), '[]'::jsonb),
    'by_reason', coalesce((select jsonb_agg(jsonb_build_object('key', s.reason, 'total', s.total, 'sold', s.sold, 'delivered', s.delivered, 'closed', s.closed, 'open', s.open) order by s.total desc)
                             from (select reason, count(*)::int as total,
                                          count(*) filter (where status in ('confirmed', 'shipped'))::int as sold,
                                          count(*) filter (where status = 'shipped')::int as delivered,
                                          count(*) filter (where status = 'closed_incomplete')::int as closed,
                                          count(*) filter (where status in ('customer_postponed', 'pending', 'requires_human_intervention'))::int as open
                                     from stat_rows group by reason) s), '[]'::jsonb),
    'by_product', coalesce((select jsonb_agg(jsonb_build_object('key', s.product, 'total', s.total, 'sold', s.sold, 'delivered', s.delivered, 'closed', s.closed, 'open', s.open) order by s.total desc)
                             from (select product, count(*)::int as total,
                                          count(*) filter (where status in ('confirmed', 'shipped'))::int as sold,
                                          count(*) filter (where status = 'shipped')::int as delivered,
                                          count(*) filter (where status = 'closed_incomplete')::int as closed,
                                          count(*) filter (where status in ('customer_postponed', 'pending', 'requires_human_intervention'))::int as open
                                     from stat_rows group by product) s), '[]'::jsonb),
    'settings', (select jsonb_build_object('auto_hours', postpone_auto_hours, 'close_days', postpone_close_days,
                                           'template_status', postpone_template_status, 'template_checked_at', postpone_template_checked_at)
                   from public.automation_settings where id)
  );
$$;

-- 12. A postponed order is an open order: no promo campaign reaches it (141). --------------------
create or replace function public.marketing_has_open_order(p_key text, p_product uuid)
returns boolean
language sql
stable security definer
set search_path to 'public', 'pg_temp'
as $function$
  select exists (
    select 1 from public.orders o
    where o.deleted_at is null
      and o.status in ('pending', 'confirmed', 'customer_postponed')
      and public.marketing_phone_key(o.phone) = p_key
      and (o.product_id = p_product
           or coalesce(o.upsell_items, '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('product_id', p_product::text)))
  )
$function$;

-- 13. Grants: service role only --------------------------------------------------------------------------
do $$
declare
  f text;
begin
  foreach f in array array[
    'public.postpone_fit_hours(timestamptz, timestamptz)',
    'public.postpone_remind_at(text, timestamptz, timestamptz, integer, timestamptz)',
    'public.order_customer_postpone(uuid, text, text, timestamptz, text, text, uuid)',
    'public.orders_postpone_on_status()',
    'public.order_postpone_claim_due(integer, text[])',
    'public.order_postpone_claim_one(uuid, uuid)',
    'public.order_postpone_context(uuid)',
    'public.order_postpone_mark(uuid, text, text, uuid, text)',
    'public.order_postpone_close_due(integer)',
    'public.order_postpone_staff(uuid, text, timestamptz, uuid)',
    'public.order_reopen_incomplete(uuid, text, uuid)',
    'public.order_postpone_respond(uuid, uuid, text)',
    'public.order_postpone_later_pick(uuid, uuid, integer)',
    'public.order_postpone_customer_wrote(uuid, timestamptz)',
    'public.order_postpone_bot_close(uuid)',
    'public.order_postpone_reopen_for_bot(uuid, uuid[])',
    'public.order_postpone_template_status(jsonb)',
    'public.order_postpone_waiting_template()',
    'public.postponed_board(uuid)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
