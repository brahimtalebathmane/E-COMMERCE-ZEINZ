-- 104_automation_fixes_negotiation.sql
-- Automation track 1 fixes, phase 3 (owner brief 2026-12-03, section 3):
-- the negotiation is redesigned. Still behind bot_negotiation_enabled (off).
--   * wa_negotiation_quote also returns the chat's language (French chats get
--     the French sentences).
--   * The rule text the model reads while the switch is on is replaced by the
--     new one — only where it is still the 100 default (a text edited by hand
--     is left as it is). The old text is kept in automation_rule_edits (102),
--     and the rollback puts it back.
-- ADDITIVE ONLY: one replaced read function (same signature, one more key),
-- the one automation_settings value the brief allows to change. No DROP, no
-- RENAME, no type change, no DELETE, no UPDATE of orders or rules.
-- Down: rollbacks/104_automation_fixes_negotiation.down.sql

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
    'area', c.area, 'language', c.language)
  from public.products p
  left join public.wa_conversations c on c.id = p_conversation
  left join public.wa_negotiations n on n.conversation_id = p_conversation and n.product_id = p.id
  where p.id = p_product and p.deleted_at is null and p.bot_enabled
$$;
revoke all on function public.wa_negotiation_quote(uuid, uuid) from public, anon, authenticated;
grant execute on function public.wa_negotiation_quote(uuid, uuid) to service_role;

-- The old text first (kept for the report and the rollback), then the new one.
insert into public.automation_rule_edits (migration, rule_title, find, replace)
select '104', 'automation_settings.negotiation_rule_text', a.negotiation_rule_text,
'التفاوض على السعر (هذه القاعدة تسبق أي عبارة «لا تخفيض» في القواعد الأخرى):
- متى: يطلب العميل تخفيضاً أو يقول إن السعر مرتفع («واعر»، «غالي»، «نقص»، «خفض»، «آخر سعر»، cher، réduction…)، أو يعرض سعراً. استدعِ check_price_offer أولاً، ثم قل جملتها كما هي حرفياً، بلغة المحادثة.
- لا تخفيض مفاجئ أبداً، ولا تقبل سعراً دون نقاش وسبب: القرار للأداة وحدها، ولا تذكر أبداً سعراً غير الذي تعيده.
- ask_location: اسأل بالضبط «أين أنت؟ في نواكشوط أم في الداخل؟ حتى أعرف هل أستطيع أن أخفض لك السعر». عندما يجيب بمكانه، استدعِ check_price_offer من جديد مع area.
- give_discount_with_reason أو accept_offer_with_reason: قل جملة السبب كما هي («بما أنك في {المقاطعة}، سنخفض لك السعر إلى {السعر}، لأننا أصلاً ندفع هذا المبلغ لمحطات الشحن عند التوصيل للداخل»). إذا كان المكان جواباً على سؤالك، فاسم المكان يعني التأكيد: سجّل الطلب فوراً (create_order) بهذا المكان، والسعر المخفّض يُطبَّق تلقائياً.
- interior_no_discount: لا تخفيض للداخل. اشرح بلطف أن التوصيل مجاني وأننا ندفع رسوم محطة النقل، فالسعر نهائي، ثم أقنعه بالقيمة.
- already_discounted: تخفيض واحد فقط في المحادثة: قل «هذا آخر سعر» ثم أقنعه بالقيمة.
- no_negotiation: لا تخفيض على هذا المنتج: أقنعه بالقيمة بالسعر نفسه.'
from public.automation_settings a
where a.id and not exists (select 1 from public.automation_rule_edits e where e.migration = '104')
on conflict (migration, rule_title, find) do nothing;

update public.automation_settings a
   set negotiation_rule_text = e.replace, updated_at = now()
  from public.automation_rule_edits e
 where a.id and e.migration = '104' and e.rule_title = 'automation_settings.negotiation_rule_text'
   and e.applied_at is null and a.negotiation_rule_text = e.find
   and a.negotiation_rule_text like 'التفاوض على السعر (هذه القاعدة تسبق%'
   and a.negotiation_rule_text like '%say_last_price أو offer_last_price%';

update public.automation_rule_edits e
   set applied_at = now()
  from public.automation_settings a
 where a.id and e.migration = '104' and e.applied_at is null and a.negotiation_rule_text = e.replace;
