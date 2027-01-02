-- 161 (2027-01-02): requires_human_intervention («يحتاج تدخلاً») and closed_incomplete
-- («مغلق: لم يكتمل») removed everywhere, after the app and wa-bot / wa-automation
-- built from 3408b6c stopped using them (160 / 160d first).
--
-- Checked on production just before: 0 orders and 0 order_status_history rows in
-- either status, so no order is converted (the brief's conversion rule,
-- first → pending / second → cancelled with a history line, is kept below for a
-- re-run and does nothing today). The 7 transitions rows that name them are
-- saved as JSON in migration_function_backups ('161', 'order_status_transitions')
-- and left in place (unusable once the CHECK refuses both statuses). Every function body changed here is saved first ('161').
-- wa_conversations.needs_attention is not touched.
-- Rollback: supabase/rollbacks/161_remove_two_order_statuses.down.sql

-- Safety net (0 rows on 2027-01-02).
insert into public.order_status_history (order_id, old_status, new_status, changed_by, detail)
select id, status, case when status = 'requires_human_intervention' then 'pending' else 'cancelled' end, null,
       jsonb_build_object('why', '161: status removed')
from public.orders where status in ('requires_human_intervention', 'closed_incomplete');
update public.orders
   set status = case when status = 'requires_human_intervention' then 'pending' else 'cancelled' end,
       cancel_source = case when status = 'closed_incomplete' then coalesce(cancel_source, 'staff') else cancel_source end,
       cancel_reason = case when status = 'closed_incomplete' then coalesce(cancel_reason, 'other') else cancel_reason end,
       cancel_note = case when status = 'closed_incomplete' then coalesce(cancel_note, 'كان «مغلق: لم يكتمل»') else cancel_note end,
       updated_at = now()
 where status in ('requires_human_intervention', 'closed_incomplete');

-- The transitions rows.
insert into public.migration_function_backups (migration, signature, definition)
select '161', 'order_status_transitions',
       coalesce(jsonb_agg(to_jsonb(t))::text, '[]')
from public.order_status_transitions t
where (t.from_status in ('requires_human_intervention', 'closed_incomplete') or t.to_status in ('requires_human_intervention', 'closed_incomplete'))
  and not exists (select 1 from public.migration_function_backups b where b.migration = '161' and b.signature = 'order_status_transitions');
-- The rows stay (no DELETE: the first apply of this file with a DELETE stopped at an approval
-- card). They cannot be used: the CHECK below refuses both statuses.

alter table public.orders
  drop constraint if exists orders_status_check,
  add constraint orders_status_check check (status = any (array['pending', 'no_answer', 'customer_postponed', 'confirmed', 'shipped', 'cancelled', 'internal_return']));

-- Function bodies: the same statement without the two statuses.
create or replace function pg_temp.patch161(p_sig text, p_old text, p_new text) returns void language plpgsql as $f$
declare
  v_def text := pg_get_functiondef(p_sig::regprocedure);
begin
  insert into public.migration_function_backups (migration, signature, definition)
  select '161', p_sig, v_def
  where not exists (select 1 from public.migration_function_backups where migration = '161' and signature = p_sig);
  if position(p_old in v_def) = 0 then
    if position(p_new in v_def) > 0 or p_new = '' then
      return; -- already applied
    end if;
    raise exception '161: % not as expected', p_sig;
  end if;
  execute replace(v_def, p_old, p_new);
end
$f$;

-- The JSON key first (it reads the column), then the column.
select pg_temp.patch161('public.admin_orders_summary(uuid,jsonb)',
  E'        ''needsAttention'', t.needs_attention,\n', '');
select pg_temp.patch161('public.admin_orders_summary(uuid,jsonb)',
  E'      count(*) filter (where b.status = ''requires_human_intervention'') as needs_attention,\n', '');
select pg_temp.patch161('public.ads_engine_objection_samples(uuid,timestamp with time zone,integer)',
  $o$o.status in ('cancelled', 'closed_incomplete')$o$, $n$o.status in ('cancelled')$n$);
select pg_temp.patch161('public.ads_engine_orders(date,date,text)',
  $o$x.new_status in ('shipped', 'cancelled', 'internal_return', 'closed_incomplete')$o$, $n$x.new_status in ('shipped', 'cancelled', 'internal_return')$n$);
select pg_temp.patch161('public.automation_daily_report_v2(date)',
  $o$lo.status in ('pending', 'no_answer', 'customer_postponed', 'confirmed', 'requires_human_intervention')$o$,
  $n$lo.status in ('pending', 'no_answer', 'customer_postponed', 'confirmed')$n$);
select pg_temp.patch161('public.automation_daily_report(date)',
  $o$status in ('pending', 'no_answer', 'customer_postponed', 'requires_human_intervention')$o$,
  $n$status in ('pending', 'no_answer', 'customer_postponed')$n$);
select pg_temp.patch161('public.order_customer_postpone(uuid,text,text,timestamp with time zone,text,text,uuid)',
  $o$o.status not in ('pending', 'no_answer', 'customer_postponed', 'requires_human_intervention')$o$,
  $n$o.status not in ('pending', 'no_answer', 'customer_postponed')$n$);
select pg_temp.patch161('public.order_reopen_incomplete(uuid,text,uuid)',
  $o$o.status not in ('closed_incomplete', 'customer_postponed')$o$, $n$o.status not in ('customer_postponed')$n$);
select pg_temp.patch161('public.orders_postpone_on_status()',
  $o$when 'closed_incomplete' then 'closed' when 'cancelled'$o$, $n$when 'cancelled'$n$);
select pg_temp.patch161('public.postponed_board(uuid)',
  $o$count(*) filter (where status in ('cancelled', 'closed_incomplete'))::int as closed$o$,
  $n$count(*) filter (where status in ('cancelled'))::int as closed$n$);
select pg_temp.patch161('public.wa_invoice_claim_due(integer,text[])',
  $o$g.status in ('pending', 'no_answer', 'customer_postponed', 'confirmed', 'requires_human_intervention')$o$,
  $n$g.status in ('pending', 'no_answer', 'customer_postponed', 'confirmed')$n$);
select pg_temp.patch161('public.wa_location_to_open_order()',
  $o$o.status in ('pending', 'no_answer', 'customer_postponed', 'confirmed', 'requires_human_intervention')$o$,
  $n$o.status in ('pending', 'no_answer', 'customer_postponed', 'confirmed')$n$);

-- Nothing may name them any more.
do $do$
declare n int;
begin
  select count(*) into n from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
     and (pg_get_functiondef(p.oid) like '%requires_human_intervention%' or pg_get_functiondef(p.oid) like '%closed_incomplete%');
  if n > 0 then
    raise exception '161: % functions still name a removed status', n;
  end if;
end
$do$;
