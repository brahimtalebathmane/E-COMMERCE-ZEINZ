-- 118 — Invoice (PDF) and feedback message after «تم التسليم» (owner brief, 2026-12-14)
--
-- A. Trigger. An order that becomes shipped gets invoice_due_at = now() + delay,
--    only while automation_settings.invoice_feedback_enabled is on, and only:
--    local-operations country, own product (not affiliate), not deleted,
--    shipped_at >= invoice_enabled_at (the first switch-on), not invoiced yet.
--    Delay: invoice_delay_minutes (10) in Nouakchott, invoice_interior_delay_minutes
--    (1440) for the interior («تم التسليم» there = left at the station).
--    Same pattern as orders_wa_upsell_on_confirm (117): an error never fails the
--    status change.
-- B. wa-bot's minute tick claims with wa_invoice_claim_due(): at most once, the
--    status moves to 'sending' under the row locks. Orders of one
--    manual_sale_group_id share one invoice (invoice_lead_order_id; the number is
--    on the lead order only).
-- C. invoice_send_status:
--      scheduled         waiting for invoice_due_at
--      sending           claimed by the tick or by a manual resend
--      sent              accepted by WhatsApp
--      waiting_template  24 h window closed and template not approved yet; claimed
--                        again when it is approved or when the customer writes
--      failed / skipped  reason in invoice_send_error
-- D. Every step is a row in order_status_history (new_status 'invoice …' /
--    'feedback …', detail jsonb), like automation_reoffer_log (108).
--
-- Run through the MCP (execute_sql, one transaction). Re-runnable.

set local lock_timeout = '15s';
lock table public.orders, public.automation_settings in access exclusive mode;

-- ---------------------------------------------------------------------------
-- Columns
-- ---------------------------------------------------------------------------
alter table public.orders
  add column if not exists invoice_due_at timestamptz,
  add column if not exists invoice_number text,
  add column if not exists invoice_url text,
  add column if not exists invoice_sent_at timestamptz,
  add column if not exists invoice_send_status text,
  add column if not exists invoice_send_error text,
  add column if not exists invoice_claimed_at timestamptz,
  add column if not exists invoice_attempts integer not null default 0,
  add column if not exists invoice_lead_order_id uuid references public.orders(id) on delete set null,
  add column if not exists invoice_message_id uuid,
  add column if not exists feedback_status text,
  add column if not exists feedback_at timestamptz;

alter table public.orders drop constraint if exists orders_invoice_send_status_check;
alter table public.orders add constraint orders_invoice_send_status_check check (
  invoice_send_status is null or invoice_send_status in ('scheduled', 'sending', 'sent', 'waiting_template', 'failed', 'skipped'));
alter table public.orders drop constraint if exists orders_feedback_status_check;
alter table public.orders add constraint orders_feedback_status_check check (
  feedback_status is null or feedback_status in ('satisfied', 'problem'));

create unique index if not exists orders_invoice_number_key on public.orders (invoice_number) where invoice_number is not null;
create index if not exists orders_invoice_open_idx on public.orders (invoice_send_status, invoice_due_at)
  where invoice_send_status in ('scheduled', 'sending', 'waiting_template');
create index if not exists orders_invoice_lead_idx on public.orders (invoice_lead_order_id) where invoice_lead_order_id is not null;
create index if not exists orders_feedback_problem_idx on public.orders (feedback_at) where feedback_status = 'problem';

comment on column public.orders.invoice_due_at is '118: when the invoice of this delivered order is due (trg_orders_wa_invoice_on_shipped).';
comment on column public.orders.invoice_lead_order_id is '118: the order that carries the invoice number; orders of one manual_sale_group_id share it.';

create sequence if not exists public.order_invoice_number_seq;
revoke all on sequence public.order_invoice_number_seq from public, anon, authenticated;
grant usage, select on sequence public.order_invoice_number_seq to service_role;

alter table public.automation_settings
  add column if not exists invoice_feedback_enabled boolean not null default false,
  add column if not exists invoice_enabled_at timestamptz,
  add column if not exists invoice_delay_minutes integer not null default 10,
  add column if not exists invoice_interior_delay_minutes integer not null default 1440,
  add column if not exists invoice_template_status jsonb not null default '{}'::jsonb,
  add column if not exists invoice_template_checked_at timestamptz;
alter table public.automation_settings drop constraint if exists automation_settings_invoice_delay_check;
alter table public.automation_settings add constraint automation_settings_invoice_delay_check
  check (invoice_delay_minutes between 0 and 10080 and invoice_interior_delay_minutes between 0 and 20160);

-- invoice_enabled_at: stamped by the first switch-on, never moved afterwards.
create or replace function public.automation_settings_invoice_enabled_at()
returns trigger
language plpgsql
set search_path to 'public', 'pg_temp'
as $function$
begin
  if new.invoice_feedback_enabled and new.invoice_enabled_at is null then
    new.invoice_enabled_at := now();
  end if;
  return new;
end;
$function$;
drop trigger if exists trg_automation_settings_invoice_enabled_at on public.automation_settings;
create trigger trg_automation_settings_invoice_enabled_at
  before insert or update on public.automation_settings
  for each row execute function public.automation_settings_invoice_enabled_at();

-- Private bucket (signed URLs only; written with the service role).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('invoices', 'invoices', false, 5242880, array['application/pdf'])
on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- Small helpers
-- ---------------------------------------------------------------------------
create or replace function public.wa_invoice_is_interior(o public.orders)
returns boolean language sql immutable set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(o.is_interior, false)
      or nullif(btrim(coalesce(o.delivery_wilaya, '')), '') is not null
      or nullif(btrim(coalesce(o.transport_company, '')), '') is not null;
$function$;

-- The orders this feature covers, whatever their invoice state. Orders shipped
-- before the first switch-on are never covered (also not by the manual button).
create or replace function public.wa_invoice_covered(o public.orders, p_enabled_at timestamptz)
returns boolean language sql stable security definer set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(
         o.status = 'shipped' and o.deleted_at is null
     and p_enabled_at is not null and o.shipped_at is not null and o.shipped_at >= p_enabled_at
     and public.is_local_operations_country(o.country_id)
     and exists (select 1 from public.products p where p.id = o.product_id and p.fulfillment_type is distinct from 'affiliate'), false);
$function$;

-- The chat of an order: its own, else the one of its phone number.
create or replace function public.wa_invoice_conversation(o public.orders)
returns uuid language sql stable security definer set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(o.wa_conversation_id, (
    select c.id from public.wa_conversations c
    where c.wa_id = case when length(regexp_replace(o.phone, '\D', '', 'g')) = 8 then '222' else '' end
                    || regexp_replace(o.phone, '\D', '', 'g')
    limit 1));
$function$;

create or replace function public.wa_invoice_language(o public.orders)
returns text language sql stable security definer set search_path to 'public', 'pg_temp'
as $function$
  select case when lower(coalesce(
      nullif(btrim(o.customer_language), ''),
      (select nullif(btrim(c.language), '') from public.wa_conversations c where c.id = public.wa_invoice_conversation(o)),
      'ar')) like 'fr%' then 'fr' else 'ar' end;
$function$;

create or replace function public.wa_invoice_log(p_order uuid, p_label text, p_detail jsonb, p_user uuid default null)
returns void language sql security definer set search_path to 'public', 'pg_temp'
as $function$
  insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
  select o.id, o.status, p_label, p_user, coalesce(p_detail, '{}'::jsonb) from public.orders o where o.id = p_order;
$function$;

-- ---------------------------------------------------------------------------
-- A. The trigger (name sorts after trg_orders_stamp_fulfillment, which sets shipped_at)
-- ---------------------------------------------------------------------------
create or replace function public.orders_wa_invoice_on_shipped()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  s record;
  v_minutes integer;
begin
  begin
    if new.invoice_sent_at is not null or new.invoice_send_status = 'sending' then
      return new;
    end if;
    select a.invoice_feedback_enabled as is_on, a.invoice_enabled_at, a.invoice_delay_minutes, a.invoice_interior_delay_minutes
      into s from public.automation_settings a where a.id;
    if not found or not s.is_on or not public.wa_invoice_covered(new, s.invoice_enabled_at) then
      return new;
    end if;
    v_minutes := case when public.wa_invoice_is_interior(new) then s.invoice_interior_delay_minutes else s.invoice_delay_minutes end;
    insert into public.order_status_history (order_id, old_status, new_status, detail)
    values (new.id, new.status, 'invoice scheduled', jsonb_build_object('due_at', now() + make_interval(mins => greatest(v_minutes, 0))));
    new.invoice_due_at := now() + make_interval(mins => greatest(v_minutes, 0));
    new.invoice_send_status := 'scheduled';
    new.invoice_send_error := null;
    new.invoice_attempts := 0;
  exception when others then
    -- The status change never fails because of the invoice.
    raise warning 'wa invoice: could not schedule the invoice for order %: %', new.id, sqlerrm;
  end;
  return new;
end;
$function$;

drop trigger if exists trg_orders_wa_invoice_on_shipped on public.orders;
create trigger trg_orders_wa_invoice_on_shipped
  before update of status on public.orders
  for each row
  when (new.status = 'shipped' and old.status is distinct from new.status)
  execute function public.orders_wa_invoice_on_shipped();

-- ---------------------------------------------------------------------------
-- B. Claim
-- ---------------------------------------------------------------------------
-- One order (and its group): moves every covered, not yet invoiced member to
-- 'sending' and returns the lead order. The rows are locked first, so a
-- second tick (or a double click) finds 'sending' and gets nothing.
create or replace function public.wa_invoice_claim(p_order uuid, p_manual boolean default false, p_user uuid default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  o public.orders%rowtype;
  v_enabled timestamptz;
  v_lead uuid;
  v_ids uuid[];
begin
  select * into o from public.orders where id = p_order;
  if not found or o.deleted_at is not null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  perform 1 from public.orders x
   where x.id = o.id or (o.manual_sale_group_id is not null and x.manual_sale_group_id = o.manual_sale_group_id)
   order by x.id for update;
  select * into o from public.orders where id = p_order;
  select a.invoice_enabled_at into v_enabled from public.automation_settings a where a.id;

  if o.status <> 'shipped' then return jsonb_build_object('ok', false, 'error', 'not_delivered'); end if;
  if v_enabled is null then return jsonb_build_object('ok', false, 'error', 'never_enabled'); end if;
  if not public.wa_invoice_covered(o, v_enabled) then return jsonb_build_object('ok', false, 'error', 'not_covered'); end if;
  if o.invoice_send_status = 'sending' and o.invoice_claimed_at > now() - interval '15 minutes' then
    return jsonb_build_object('ok', false, 'error', 'busy');
  end if;
  if p_manual then
    if o.invoice_claimed_at > now() - interval '30 seconds' then return jsonb_build_object('ok', false, 'error', 'busy'); end if;
  elsif o.invoice_sent_at is not null or coalesce(o.invoice_send_status, '') not in ('scheduled', 'waiting_template') then
    return jsonb_build_object('ok', false, 'error', 'already_handled');
  end if;

  v_lead := coalesce(o.invoice_lead_order_id, o.id);
  select array_agg(x.id) into v_ids
  from public.orders x
  where x.id = o.id
     or (o.manual_sale_group_id is not null and x.manual_sale_group_id = o.manual_sale_group_id
         and public.wa_invoice_covered(x, v_enabled)
         and (x.invoice_lead_order_id = v_lead
              or (x.invoice_lead_order_id is null and x.invoice_sent_at is null and o.invoice_sent_at is null)));
  update public.orders x set
    invoice_send_status = 'sending', invoice_claimed_at = now(), invoice_due_at = null,
    invoice_lead_order_id = v_lead, invoice_attempts = x.invoice_attempts + 1
  where x.id = any (v_ids);
  if p_manual then
    perform public.wa_invoice_log(i, 'invoice manual send', null, p_user) from unnest(v_ids) i;
  end if;
  return jsonb_build_object('ok', true, 'lead', v_lead, 'orders', to_jsonb(v_ids));
end;
$function$;

-- The result of one send, on every order of the invoice. 'scheduled' = try again in 5 minutes.
create or replace function public.wa_invoice_mark(
  p_lead uuid, p_status text, p_error text default null, p_via text default null, p_message uuid default null, p_user uuid default null)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  r record;
begin
  if p_status not in ('scheduled', 'sent', 'waiting_template', 'failed', 'skipped') then
    raise exception 'wa_invoice_mark: unknown status %', p_status;
  end if;
  for r in
    update public.orders o set
      invoice_send_status = p_status,
      invoice_send_error = case when p_status = 'sent' then null else left(p_error, 500) end,
      invoice_sent_at = case when p_status = 'sent' then now() else o.invoice_sent_at end,
      invoice_message_id = case when p_status = 'sent' then p_message else o.invoice_message_id end,
      invoice_due_at = case when p_status = 'scheduled' then now() + interval '5 minutes' else null end
    where o.invoice_lead_order_id = p_lead and o.invoice_send_status in ('sending', 'sent')
    returning o.id
  loop
    perform public.wa_invoice_log(r.id,
      case p_status when 'sent' then 'invoice sent' when 'waiting_template' then 'invoice waiting template'
                    when 'failed' then 'invoice failed' when 'skipped' then 'invoice skipped' else 'invoice retry' end,
      jsonb_strip_nulls(jsonb_build_object('error', left(p_error, 500), 'via', p_via)), p_user);
  end loop;
end;
$function$;

-- The tick: housekeeping, then the due orders (lead order ids, already 'sending').
-- p_ready_languages: languages whose template is approved ('ar', 'fr').
create or replace function public.wa_invoice_claim_due(p_limit integer default 10, p_ready_languages text[] default '{}')
returns uuid[]
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  s record;
  r record;
  v_claim jsonb;
  v_out uuid[] := '{}';
begin
  select a.invoice_feedback_enabled as is_on, a.invoice_enabled_at into s from public.automation_settings a where a.id;
  if not found or not s.is_on or s.invoice_enabled_at is null then return v_out; end if;

  -- WhatsApp may refuse a message after accepting it (status webhook): never shown as sent.
  for r in
    select distinct o.invoice_lead_order_id as lead, m.error
    from public.orders o join public.wa_messages m on m.id = o.invoice_message_id
    where o.invoice_send_status = 'sent' and o.invoice_sent_at > now() - interval '24 hours' and m.status = 'failed'
  loop
    update public.orders set invoice_sent_at = null where invoice_lead_order_id = r.lead;
    perform public.wa_invoice_mark(r.lead, case when r.error like '%131047%' then 'waiting_template' else 'failed' end,
                                   coalesce(r.error, 'رفض واتساب الرسالة'));
  end loop;

  -- A worker that died mid-send: the customer may already have the invoice, so a person decides.
  for r in
    select distinct o.invoice_lead_order_id as lead from public.orders o
    where o.invoice_send_status = 'sending' and o.invoice_claimed_at < now() - interval '15 minutes'
  loop
    perform public.wa_invoice_mark(r.lead, 'failed', 'انقطع الإرسال قبل اكتماله، أعد الإرسال يدوياً');
  end loop;

  -- No longer delivered / deleted, or due long ago (the switch was off): nothing goes out.
  for r in
    update public.orders o set
      invoice_send_status = 'skipped', invoice_due_at = null,
      invoice_send_error = case when public.wa_invoice_covered(o, s.invoice_enabled_at) then 'فات موعد الإرسال' else 'لم يعد الطلب مُسلَّماً' end
    where o.invoice_send_status in ('scheduled', 'waiting_template')
      and (not public.wa_invoice_covered(o, s.invoice_enabled_at)
           or (o.invoice_send_status = 'scheduled' and o.invoice_due_at < now() - interval '3 days'))
    returning o.id, o.invoice_send_error
  loop
    perform public.wa_invoice_log(r.id, 'invoice skipped', jsonb_build_object('error', r.invoice_send_error));
  end loop;

  for r in
    select o.id
    from public.orders o
    left join public.wa_conversations c on c.id = public.wa_invoice_conversation(o)
    where o.invoice_send_status in ('scheduled', 'waiting_template') and o.invoice_sent_at is null
      and public.wa_invoice_covered(o, s.invoice_enabled_at)
      and ((o.invoice_send_status = 'scheduled' and o.invoice_due_at <= now())
        or (o.invoice_send_status = 'waiting_template' and o.invoice_attempts < 6
            and (c.last_customer_message_at > now() - interval '23 hours 50 minutes'
                 or public.wa_invoice_language(o) = any (coalesce(p_ready_languages, '{}')))))
      -- One invoice per group: wait (at most a day) for its orders still on the way or not due yet.
      and not exists (
        select 1 from public.orders g
        where o.manual_sale_group_id is not null and g.manual_sale_group_id = o.manual_sale_group_id
          and g.id <> o.id and g.deleted_at is null and o.shipped_at > now() - interval '1 day'
          and (g.status in ('pending', 'confirmed', 'requires_human_intervention')
               or (g.status = 'shipped' and g.invoice_send_status = 'scheduled' and g.invoice_due_at > now())))
    order by coalesce(o.invoice_due_at, o.shipped_at)
    limit greatest(1, least(coalesce(p_limit, 10), 50))
  loop
    v_claim := public.wa_invoice_claim(r.id);
    if (v_claim ->> 'ok')::boolean then v_out := v_out || (v_claim ->> 'lead')::uuid; end if;
  end loop;
  return v_out;
end;
$function$;

-- Is anything waiting for the template? (the tick then asks YCloud, every 5 minutes at most)
create or replace function public.wa_invoice_waiting_template()
returns boolean language sql stable security definer set search_path to 'public', 'pg_temp'
as $function$
  select exists (select 1 from public.orders where invoice_send_status = 'waiting_template');
$function$;

create or replace function public.wa_invoice_template_status(p_status jsonb)
returns void language sql security definer set search_path to 'public', 'pg_temp'
as $function$
  update public.automation_settings set invoice_template_status = p_status, invoice_template_checked_at = now() where id;
$function$;

-- ---------------------------------------------------------------------------
-- What the invoice says. Gives the lead order its number the first time.
-- ---------------------------------------------------------------------------
create or replace function public.wa_invoice_context(p_lead uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  o public.orders%rowtype;
begin
  update public.orders set invoice_number =
    'ZN-' || to_char(now(), 'YYYY') || '-' || lpad(nextval('public.order_invoice_number_seq')::text, 5, '0')
  where id = p_lead and invoice_number is null;
  select * into o from public.orders where id = p_lead;
  if not found then return null; end if;
  return jsonb_build_object(
    'lead', o.id, 'number', o.invoice_number, 'attempts', o.invoice_attempts, 'language', public.wa_invoice_language(o),
    'customer_name', o.customer_name, 'phone', o.phone, 'currency', o.currency,
    'area', o.delivery_area, 'wilaya', o.delivery_wilaya, 'moughataa', o.delivery_moughataa,
    'transport_company', o.transport_company,
    'transport_company_fr', (select t.name_fr from public.transport_companies t
       where t.name_ar = o.transport_company order by (t.wilaya = o.delivery_wilaya) desc nulls last limit 1),
    'interior', public.wa_invoice_is_interior(o),
    'conversation', (select jsonb_build_object('id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id,
         'opted_out', c.opted_out, 'last_customer_message_at', c.last_customer_message_at)
       from public.wa_conversations c where c.id = public.wa_invoice_conversation(o)),
    'orders', (select jsonb_agg(jsonb_build_object(
         'id', x.id, 'code', x.short_code, 'shipped_at', x.shipped_at, 'quantity', x.quantity,
         'unit_price', x.unit_price, 'total', x.total_price,
         'name_ar', p.name_ar, 'name_fr', public.product_name_fr(p.id),
         'extras', coalesce((select jsonb_agg(jsonb_build_object(
             'name_ar', coalesce(e ->> 'name_ar', ep.name_ar), 'name_fr', public.product_name_fr(ep.id),
             'quantity', coalesce((e ->> 'quantity')::int, 1), 'unit_price', (e ->> 'unit_price')::numeric))
           from jsonb_array_elements(case when jsonb_typeof(x.upsell_items) = 'array' then x.upsell_items else '[]'::jsonb end) e
           left join public.products ep on ep.id = (e ->> 'product_id')::uuid), '[]'::jsonb))
         order by x.ordered_at, x.id)
       from public.orders x join public.products p on p.id = x.product_id
       where x.invoice_lead_order_id = p_lead));
end;
$function$;

create or replace function public.wa_invoice_set_url(p_lead uuid, p_url text)
returns void language sql security definer set search_path to 'public', 'pg_temp'
as $function$
  update public.orders set invoice_url = p_url where invoice_lead_order_id = p_lead;
$function$;

-- ---------------------------------------------------------------------------
-- D. The customer's answer («راضٍ» / «عندي مشكلة»), from the chat that got the message
-- ---------------------------------------------------------------------------
create or replace function public.wa_invoice_feedback(p_order uuid, p_conversation uuid, p_status text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  o public.orders%rowtype;
  r record;
  v_changed boolean := false;
begin
  if p_status not in ('satisfied', 'problem') then
    raise exception 'wa_invoice_feedback: unknown status %', p_status;
  end if;
  select * into o from public.orders where id = p_order for update;
  if not found or o.deleted_at is not null or o.invoice_lead_order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if o.wa_conversation_id is distinct from p_conversation
     and public.wa_invoice_conversation(o) is distinct from p_conversation
     and not exists (select 1 from public.wa_messages m where m.id = o.invoice_message_id and m.conversation_id = p_conversation) then
    return jsonb_build_object('ok', false, 'error', 'not_yours');
  end if;
  for r in
    update public.orders x set feedback_status = p_status, feedback_at = now()
    where x.invoice_lead_order_id = o.invoice_lead_order_id and x.feedback_status is distinct from p_status
    returning x.id
  loop
    v_changed := true;
    perform public.wa_invoice_log(r.id, 'feedback ' || p_status, null);
  end loop;
  return jsonb_build_object('ok', true, 'changed', v_changed, 'language', public.wa_invoice_language(o),
    'code', o.short_code, 'customer_name', o.customer_name,
    'product_name', (select p.name_ar from public.products p where p.id = o.product_id));
end;
$function$;

-- ---------------------------------------------------------------------------
-- Grants: service role only
-- ---------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array[
    'public.orders_wa_invoice_on_shipped()', 'public.automation_settings_invoice_enabled_at()',
    'public.wa_invoice_is_interior(public.orders)', 'public.wa_invoice_covered(public.orders, timestamptz)',
    'public.wa_invoice_conversation(public.orders)', 'public.wa_invoice_language(public.orders)',
    'public.wa_invoice_log(uuid, text, jsonb, uuid)', 'public.wa_invoice_claim(uuid, boolean, uuid)',
    'public.wa_invoice_mark(uuid, text, text, text, uuid, uuid)', 'public.wa_invoice_claim_due(integer, text[])',
    'public.wa_invoice_waiting_template()', 'public.wa_invoice_template_status(jsonb)',
    'public.wa_invoice_context(uuid)', 'public.wa_invoice_set_url(uuid, text)',
    'public.wa_invoice_feedback(uuid, uuid, text)']
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

notify pgrst, 'reload schema';
