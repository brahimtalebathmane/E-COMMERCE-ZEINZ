-- 100_automation_bot_negotiation.sql
-- Automation track 1, phase 3 (owner brief 2026-12-02): C — the bot may
-- negotiate down to products.bot_last_price (never below), computed by a tool
-- that reads the database (not by the model). Off unless
-- automation_settings.bot_negotiation_enabled.
--
-- ADDITIVE ONLY: one new nullable product column, one new table, two new
-- automation_settings columns with defaults, functions, and history rows.
-- No existing rule is edited: while the switch is on, wa-bot applies the
-- alternative text (negotiation_rule_text) and the replacements
-- (negotiation_rule_patches) to the rules it sends to the model; the current
-- rule texts are snapshotted in bot_rules_history first (owner's request).
-- Down: rollbacks/100_automation_bot_negotiation.down.sql

alter table public.products add column if not exists bot_last_price numeric(12, 2);
alter table public.products drop constraint if exists products_bot_last_price_check;
alter table public.products add constraint products_bot_last_price_check check (bot_last_price is null or bot_last_price > 0);
comment on column public.products.bot_last_price is
  'Lowest unit price the WhatsApp bot may agree to (automation C). Null = no negotiation on this product.';

-- Negotiation state per chat and product (objections without a number, "last price" said once, agreed price).
create table if not exists public.wa_negotiations (
  conversation_id uuid not null references public.wa_conversations (id) on delete cascade,
  product_id uuid not null references public.products (id) on delete cascade,
  objections integer not null default 0 check (objections >= 0),
  last_price_said boolean not null default false,
  agreed_price numeric(12, 2) check (agreed_price is null or agreed_price > 0),
  updated_at timestamptz not null default now(),
  primary key (conversation_id, product_id)
);
create index if not exists wa_negotiations_product_idx on public.wa_negotiations (product_id);
alter table public.wa_negotiations enable row level security;
drop policy if exists "wa_negotiations_select" on public.wa_negotiations;
create policy "wa_negotiations_select" on public.wa_negotiations for select to authenticated
  using ((select public.has_panel_permission('manage_whatsapp_bot')));
revoke all on public.wa_negotiations from anon, authenticated;
grant select on public.wa_negotiations to authenticated;
grant all on public.wa_negotiations to service_role;

alter table public.automation_settings
  add column if not exists negotiation_rule_text text not null default
'التفاوض على السعر (هذه القاعدة تسبق أي عبارة «لا تخفيض» في القواعد الأخرى):
- عندما يعترض العميل على السعر أو يعرض سعراً، استدعِ check_price_offer أولاً، ثم قل بالضبط ما تعيده الأداة، ثم اختم بـ«سطر الطلب».
- لا تذكر أبداً سعراً أقل مما تعيده الأداة، ولا تخترع خصماً أو عرضاً.
- إذا أعادت الأداة accept: أكّد السعر المتفق عليه، وسجّل الطلب كالعادة عندما يرسل مقاطعته.
- إذا أعادت persuade أو hold_price: أقنعه بالقيمة (نسخة أصلية، ضمان، الدفع عند الاستلام) بالسعر الذي أعادته.
- إذا أعادت say_last_price أو offer_last_price: قل «آخر سعر لدينا» مع الرقم الذي أعادته.',
  add column if not exists negotiation_rule_patches jsonb not null default
'[{"find":"- لا تعطِ أي تخفيض أبداً، ولا تذكر سعراً سابقاً","replace":"- لا تعطِ أي تخفيض إلا ما تعيده الأداة check_price_offer، ولا تذكر سعراً سابقاً"},
  {"find":": لا تخفيض. اعترف بلطف","replace":": اتبع قاعدة التفاوض على السعر (check_price_offer). اعترف بلطف"},
  {"find":"لا كذب، ولا تخفيض،","replace":"لا كذب، ولا تخفيض إلا عبر check_price_offer،"},
  {"find":"ولا وعد بالمعاينة قبل الدفع، ولا تخفيض.","replace":"ولا وعد بالمعاينة قبل الدفع، ولا تخفيض إلا السعر المتفق عليه عبر check_price_offer."}]'::jsonb;

-- The rules as they are before the negotiation text exists (owner: keep the old version in bot_rules_history).
insert into public.bot_rules_history (rule_id, action, title, content, category, is_active, sort_order, changed_by)
select r.id, 'update', r.title, r.content, r.category, r.is_active, r.sort_order, null
from public.bot_rules r
where r.deleted_at is null and r.is_active and r.content like '%تخفيض%'
  and not exists (
    select 1 from public.bot_rules_history h
     where h.rule_id = r.id and h.content = r.content and h.action = 'update' and h.changed_by is null
       and h.changed_at > now() - interval '1 day');

-- What the tool needs: the price the bot quotes, the last price, the chat's state.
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
    'area', c.area)
  from public.products p
  left join public.wa_conversations c on c.id = p_conversation
  left join public.wa_negotiations n on n.conversation_id = p_conversation and n.product_id = p.id
  where p.id = p_product and p.deleted_at is null and p.bot_enabled
$$;

create or replace function public.wa_negotiation_save(
  p_conversation uuid, p_product uuid, p_objections integer, p_last_price_said boolean, p_agreed_price numeric)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_last numeric;
begin
  select bot_last_price into v_last from public.products where id = p_product;
  -- Never below the last price, whatever the caller says.
  if p_agreed_price is not null and (v_last is null or p_agreed_price < v_last) then
    raise exception 'agreed price below the last price' using errcode = 'check_violation';
  end if;
  insert into public.wa_negotiations (conversation_id, product_id, objections, last_price_said, agreed_price, updated_at)
  values (p_conversation, p_product, greatest(coalesce(p_objections, 0), 0), coalesce(p_last_price_said, false), p_agreed_price, now())
  on conflict (conversation_id, product_id) do update
    set objections = excluded.objections, last_price_said = excluded.last_price_said,
        agreed_price = coalesce(excluded.agreed_price, public.wa_negotiations.agreed_price), updated_at = now();
end;
$$;

-- The price create_order uses: the agreed one, only while the switch is on and never below the last price.
create or replace function public.wa_negotiation_agreed_price(p_conversation uuid, p_product uuid)
returns numeric
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select n.agreed_price
  from public.wa_negotiations n
  join public.products p on p.id = n.product_id
  where n.conversation_id = p_conversation and n.product_id = p_product
    and n.agreed_price is not null and p.bot_last_price is not null and n.agreed_price >= p.bot_last_price
    and n.updated_at > now() - interval '48 hours'
    and exists (select 1 from public.automation_settings a where a.id and a.bot_negotiation_enabled)
$$;

revoke all on function public.wa_negotiation_quote(uuid, uuid) from public, anon, authenticated;
revoke all on function public.wa_negotiation_save(uuid, uuid, integer, boolean, numeric) from public, anon, authenticated;
revoke all on function public.wa_negotiation_agreed_price(uuid, uuid) from public, anon, authenticated;
grant execute on function public.wa_negotiation_quote(uuid, uuid) to service_role;
grant execute on function public.wa_negotiation_save(uuid, uuid, integer, boolean, numeric) to service_role;
grant execute on function public.wa_negotiation_agreed_price(uuid, uuid) to service_role;
