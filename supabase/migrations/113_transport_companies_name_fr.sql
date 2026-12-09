-- 113 — French names for transport companies (WhatsApp bot, French chats).
--
-- The transport list sent to a French-speaking customer showed the Arabic
-- names («الأمانة للنقل»…). The bot now uses name_fr when set, else a built-in
-- French spelling (TRANSPORT_FR in automation/logic.ts), else name_ar.
-- The bot reads the table with select("*"), so it works before and after this file.
-- transport_companies was created by hand in production: "if exists" keeps this
-- file harmless on a database without it.

alter table if exists public.transport_companies add column if not exists name_fr text;

do $$
begin
  if to_regclass('public.transport_companies') is not null then
    update public.transport_companies t
       set name_fr = v.name_fr
      from (values
        ('الأمانة للنقل', 'Amana Transport'),
        ('التيسير للنقل', 'Taysir Transport'),
        ('ساليمة فوياج', 'Salima Voyages'),
        ('سونف', 'SONEF'),
        ('STM', 'STM'),
        ('طيبة للنقل', 'Taiba Transport'),
        ('الفلاح للنقل', 'El Fellah Transport'),
        ('قرطبة للنقل', 'Cordoue Transport'),
        ('الهجرة للنقل', 'El Hijra Transport'),
        ('بريمير كلاس', 'Premier Class'),
        ('المسافر للنقل', 'El Moussafir Transport'),
        ('السلامة للنقل', 'Es Salama Transport'),
        ('الموريتانية للنقل', 'Mauritanienne Transport'),
        ('28 نوفمبر', '28 Novembre')
      ) as v(name_ar, name_fr)
     where btrim(t.name_ar) = v.name_ar
       and nullif(btrim(t.name_fr), '') is null;
    comment on column public.transport_companies.name_fr is
      'French name shown to French-speaking customers in the bot''s transport list (empty = built-in French spelling, else name_ar).';
  end if;
end $$;
