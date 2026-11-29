-- Down for 093: the handoff texts before 093 (columns stay: 089 owns them).
update public.bot_settings set
  handoff_message_ar = 'شكراً لك، سيتواصل معك أحد أعضاء فريقنا في أقرب وقت.',
  handoff_message_fr = 'Merci, un membre de notre équipe va vous répondre très bientôt.',
  handoff_message_night_ar = 'سيرد عليك فريقنا هنا من الساعة 08:00',
  handoff_message_night_fr = 'Notre équipe vous répond ici dès 08:00',
  updated_at = now();
