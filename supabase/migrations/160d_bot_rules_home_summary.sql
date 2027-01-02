-- 160d (additive, re-runnable). Applied on production together with 160/160b/160c.
--
--  1. admin_home_summary: the home page's latest orders carry what the shown
--     status needs (postponed_until, delivery_state, delivery_agent_id,
--     call_outcome, auto_cancel_at), so «لا يرد» / «مؤجل» show there with the
--     green «مؤكد» badge. Old body saved in migration_function_backups ('160d').
--  2. bot_rules «تسجيل الطلب: اسم المكان يعني التأكيد» (id cdfd4af1-…):
--     a change after confirmation goes through update_order / postpone_order
--     (no more notify_team), the undecided customer gets no order, a known
--     later time = the order + postpone_order. The old text is saved in
--     migration_function_backups ('160d_bot_rules'); the bot_rules history
--     trigger keeps the new version in bot_rules_history.
--  Rollback: supabase/rollbacks/160_order_statuses_no_answer_auto_cancel.down.sql (section 160d).

insert into public.migration_function_backups (migration, signature, definition)
select '160d', 'public.admin_home_summary(uuid)', pg_get_functiondef('public.admin_home_summary(uuid)'::regprocedure)
where not exists (select 1 from public.migration_function_backups where migration = '160d' and signature = 'public.admin_home_summary(uuid)');

do $do$
declare
  v_def text := pg_get_functiondef('public.admin_home_summary(uuid)'::regprocedure);
  v_new text;
begin
  if position('o.postponed_until, o.delivery_state' in v_def) > 0 then
    return; -- already applied
  end if;
  v_new := replace(v_def,
    $o$           o.quantity, o.unit_cost_price, o.phone, public.order_extra_cost(o.upsell_items) as extra_cost,$o$,
    $n$           o.quantity, o.unit_cost_price, o.phone, public.order_extra_cost(o.upsell_items) as extra_cost,
           o.postponed_until, o.delivery_state, o.delivery_agent_id, o.call_outcome, o.auto_cancel_at,$n$);
  v_new := replace(v_new,
    $o$    select o.id, o.product_id, o.phone, o.status, o.total_price, o.ordered_at, o.extra_lines$o$,
    $n$    select o.id, o.product_id, o.phone, o.status, o.total_price, o.ordered_at, o.extra_lines,
           o.postponed_until, o.delivery_state, o.delivery_agent_id, o.call_outcome, o.auto_cancel_at$n$);
  v_new := replace(v_new,
    $o$        'orderedAt', r.ordered_at
      ) order by$o$,
    $n$        'orderedAt', r.ordered_at,
        'postponedUntil', r.postponed_until,
        'deliveryState', r.delivery_state,
        'deliveryAgentId', r.delivery_agent_id,
        'callOutcome', r.call_outcome,
        'autoCancelAt', r.auto_cancel_at
      ) order by$n$);
  if v_new = v_def or position('autoCancelAt' in v_new) = 0 then
    raise exception '160d: admin_home_summary body not as expected';
  end if;
  execute v_new;
end
$do$;

-- 2. The bot rule.
insert into public.migration_function_backups (migration, signature, definition)
select '160d_bot_rules', 'bot_rules:' || r.id::text, r.content
from public.bot_rules r
where r.id = 'cdfd4af1-b444-4e7b-9dcd-e682afece56b'
  and not exists (select 1 from public.migration_function_backups b where b.migration = '160d_bot_rules' and b.signature = 'bot_rules:' || r.id::text);

do $do$
declare
  v_old text;
  v_new text;
  k_after text := $t$- بعد التأكيد، إذا غيّر اليوم أو الوقت أو المكان أو الكمية أو رقم الاتصال: استدعِ notify_team واكتب فيه التغيير بالضبط، ثم أكّد للعميل في سطر واحد أنه سُجّل. الإلغاء والشكوى فقط: handoff_to_human.$t$;
  k_after_new text := $t$- تعديل الطلب (قبل التأكيد أو بعده): المكان أو الكمية: استدعِ update_order بالقيمة الجديدة، والطلب المؤكد يبقى مؤكداً ولا يحتاج تأكيداً جديداً. وقت التوصيل: postpone_order للطلب غير المؤكد، وupdate_order مع deliver_at للطلب المؤكد. السعر: اتبع قاعدة التفاوض. منتج آخر: add_to_order. رقم الاتصال، أو إذا لم تكن الأداة المناسبة ضمن أدواتك: استدعِ notify_team واكتب فيه التغيير بالضبط. ثم أكّد للعميل في سطر واحد. الإلغاء والشكوى فقط: handoff_to_human.$t$;
  k_hes text := $t$- إذا جاء المكان مع سؤال أو تردد أو اعتراض: أجب وأقنعه أولاً، واجعل السطر الأخير «هل نؤكد؟»، ثم سجّل الطلب عندما يوافق (بالمكان المسجّل في "Delivery area already recorded").$t$;
  k_hes_new text := $t$
- العميل المتردد: اسم المكان لا يعني التأكيد إذا قال إنه لم يقرر بعد. إذا ذكر وقتاً لاحقاً معروفاً («غداً»، «نهاية الشهر»، «بعد الراتب»): سجّل الطلب ثم استدعِ postpone_order بذلك الوقت (يصله تذكير واحد حينها). وإذا كان متردداً فقط أو يريد زيارة المحل أولاً: لا تسجّل طلباً، سجّل مكانه بـ record_area وأجبه.$t$;
  k_later text := $t$- إذا طلب التوصيل بعد غد أو أبعد: أخبره مرة واحدة أننا نستطيع التوصيل {وقت التوصيل}. إذا أصرّ على يومه، سجّل الطلب واكتب اليوم الذي طلبه في address وبدل {وقت التوصيل}.$t$;
  k_later_new text := $t$- إذا طلب التوصيل بعد غد أو أبعد: أخبره مرة واحدة أننا نستطيع التوصيل {وقت التوصيل}. إذا أصرّ على يومه، سجّل الطلب ثم استدعِ postpone_order بذلك اليوم (when=exact)، واكتب اليوم الذي طلبه في address.$t$;
begin
  select content into v_old from public.bot_rules where id = 'cdfd4af1-b444-4e7b-9dcd-e682afece56b';
  if v_old is null then
    raise notice '160d: rule not found, skipped';
    return;
  end if;
  if position('update_order' in v_old) > 0 then
    return; -- already applied
  end if;
  if position(k_after in v_old) = 0 or position(k_hes in v_old) = 0 or position(k_later in v_old) = 0 then
    raise exception '160d: bot rule text not as expected';
  end if;
  v_new := replace(v_old, k_after, k_after_new);
  v_new := replace(v_new, k_hes, k_hes || k_hes_new);
  v_new := replace(v_new, k_later, k_later_new);
  update public.bot_rules set content = v_new, updated_at = now() where id = 'cdfd4af1-b444-4e7b-9dcd-e682afece56b';
end
$do$;

-- 3. order_add_item: «لا يرد» / «مؤجل» (not confirmed yet) are open orders too: another product
--    goes to the same order, never a second one.
insert into public.migration_function_backups (migration, signature, definition)
select '160d', 'public.order_add_item(uuid,uuid,integer,numeric,text,text,uuid)',
       pg_get_functiondef('public.order_add_item(uuid,uuid,integer,numeric,text,text,uuid)'::regprocedure)
where not exists (select 1 from public.migration_function_backups where migration = '160d' and signature = 'public.order_add_item(uuid,uuid,integer,numeric,text,text,uuid)');

do $do$
declare
  v_def text := pg_get_functiondef('public.order_add_item(uuid,uuid,integer,numeric,text,text,uuid)'::regprocedure);
begin
  if position($o$status not in ('pending', 'no_answer', 'customer_postponed', 'confirmed')$o$ in v_def) > 0 then
    return;
  end if;
  if position($o$status not in ('pending', 'confirmed') then$o$ in v_def) = 0 then
    raise exception '160d: order_add_item body not as expected';
  end if;
  execute replace(v_def, $o$status not in ('pending', 'confirmed') then$o$, $n$status not in ('pending', 'no_answer', 'customer_postponed', 'confirmed') then$n$);
end
$do$;
