# Performance baseline (before) — 2026-12-20

Measured on `main` @ 4e29ed7 (before the performance work), `npm run build` (Next.js 15.2.9).

## First Load JS per route

```
┌ ƒ /                                      4.79 kB         127 kB
├ ○ /_not-found                              990 B         104 kB
├ ● /[slug]                                15.4 kB         140 kB          1m      1y
├   ├ /car                                                                 1m      1y
├   └ /pump-kwt                                                            1m      1y
├ ○ /~offline                              1.04 kB         113 kB
├ ƒ /admin                                   183 B         107 kB
├ ƒ /admin/analytics                       14.1 kB         263 kB
├ ƒ /admin/analytics/[productId]           1.66 kB         241 kB
├ ƒ /admin/audit                             183 B         107 kB
├ ƒ /admin/countries                       5.46 kB         136 kB
├ ƒ /admin/inventory                       4.37 kB         135 kB
├ ƒ /admin/inventory/[productId]           5.04 kB         149 kB
├ ƒ /admin/inventory/count-sheet           2.48 kB         109 kB
├ ƒ /admin/inventory/opening               4.16 kB         144 kB
├ ƒ /admin/inventory/restock               5.07 kB         145 kB
├ ƒ /admin/inventory/restock/[purchaseId]  2.24 kB         146 kB
├ ○ /admin/login                           2.17 kB         199 kB
├ ƒ /admin/marketing                       8.59 kB         148 kB
├ ƒ /admin/meta                            8.61 kB         200 kB
├ ƒ /admin/orders                          45.9 kB         290 kB
├ ƒ /admin/orders/deleted                  5.01 kB         145 kB
├ ƒ /admin/products                        5.39 kB         145 kB
├ ƒ /admin/products/[id]/edit                209 B         201 kB
├ ƒ /admin/products/[id]/landing-setup       217 B         206 kB
├ ƒ /admin/products/new                    5.62 kB         136 kB
├ ƒ /admin/staff                           8.03 kB         139 kB
├ ƒ /admin/treasury                        4.16 kB         156 kB
├ ƒ /admin/treasury/parties/[partyId]      1.42 kB         153 kB
├ ƒ /admin/treasury/reconciliation           748 B         131 kB
├ ƒ /admin/treasury/settle                 6.76 kB         147 kB
├ ƒ /admin/treasury/setup                  7.25 kB         147 kB
├ ƒ /admin/treasury/transactions           2.82 kB         154 kB
├ ƒ /admin/whatsapp                        1.91 kB         199 kB
├ ƒ /admin/whatsapp/[id]                   2.72 kB         209 kB
├ ƒ /admin/whatsapp/agents                 1.85 kB         133 kB
├ ƒ /admin/whatsapp/automation             4.27 kB         120 kB
├ ƒ /admin/whatsapp/bot                    4.71 kB         111 kB
├ ƒ /admin/whatsapp/bot/products           6.09 kB         173 kB
├ ƒ /admin/whatsapp/bot/rules              4.36 kB         111 kB
├ ƒ /admin/whatsapp/bot/test               4.27 kB         111 kB
├ ƒ /admin/whatsapp/orders                 4.54 kB         111 kB
├ ƒ /admin/whatsapp/report                   183 B         107 kB
├ ƒ /admin/whatsapp/upsells                 5.8 kB         112 kB
├ ƒ /api/admin/assistant                     208 B         104 kB
├ ƒ /api/admin/marketing-sender-status       208 B         104 kB
├ ƒ /api/admin/meta-events                   208 B         104 kB
├ ƒ /api/admin/treasury/receipt              208 B         104 kB
├ ƒ /api/admin/upload-image                  208 B         104 kB
├ ƒ /api/cron/ad-spend-sync                  208 B         104 kB
├ ƒ /api/cron/meta-stuck-events              208 B         104 kB
├ ƒ /api/internal/wa-bot                     208 B         104 kB
├ ƒ /api/media/report-failure                208 B         104 kB
├ ƒ /api/meta/cancel                         208 B         104 kB
├ ƒ /api/meta/client-failure                 208 B         104 kB
├ ƒ /api/meta/health                         208 B         104 kB
├ ƒ /api/meta/initiate-checkout              208 B         104 kB
├ ƒ /api/meta/lead                           208 B         104 kB
├ ƒ /api/meta/purchase                       208 B         104 kB
├ ƒ /api/orders                              208 B         104 kB
├ ƒ /api/orders/[id]                         208 B         104 kB
├ ƒ /api/orders/meta/lead                    208 B         104 kB
├ ƒ /api/orders/meta/lead-payload            208 B         104 kB
├ ƒ /api/orders/session/clear                208 B         104 kB
├ ƒ /api/whatsapp/send                       208 B         104 kB
├ ○ /apple-icon.png                            0 B            0 B
├ ○ /icon.png                                  0 B            0 B
├ ○ /manifest.webmanifest                    208 B         104 kB
└ ƒ /order-success                         3.12 kB         128 kB
+ First Load JS shared by all               103 kB
  ├ chunks/4bd1b696-c4d1183e6353b361.js    53.3 kB
  ├ chunks/7797-46be5b931a0300e7.js        47.3 kB
  └ other shared chunks (total)            2.82 kB
```

Main pages: `/admin` 107 kB · `/admin/orders` 290 kB · `/admin/whatsapp` 199 kB · `/admin/treasury` 156 kB ·
`/admin/inventory` 135 kB · `/admin/analytics` 263 kB · `/admin/products` 145 kB · `/admin/meta` 200 kB.

## Supabase calls per page load (read from the code)

Row counts from production (`pg_stat_user_tables`, 2026-12-20): orders 2,566 · product_ad_spend_daily 2,059 ·
treasury_transactions 1,729 · inventory_movements 930 · wa_conversations 8,989 · wa_messages 53,414.

Every `/admin/*` navigation (before): middleware `auth.getUser()` + `profiles` (2 network calls), then the
layout `getUser` + `profiles` + `countries_public` (3), and each `assert*` helper in the page/loaders runs its own
`getUser` + `profiles` again (2 per call, not cached).

| Page | Queries (besides the auth above) | Rows fetched |
|---|---|---|
| `/admin` | products, orders `fetchAllRows` (3 pages × 1000), ad spend `fetchAllRows` (3 pages), opex (treasury txns `fetchAllRows` + categories + settings), autofill count | ≈ 2,566 orders + ≈ 2,059 ad-spend rows + treasury txns |
| `/admin/orders` | orders `fetchAllRows` (3 pages, full rows + product join), products, delivery queues, problem count, deleted count, uncollected (2 × `fetchAllRows`), affiliate sheet logs | ≈ 2,566 full order rows (≈ 3 MB RSC payload) |
| `/admin/whatsapp` | latest 200 conversations + up to 100 needing attention; client reconcile 100 on every focus | ≤ 300 |
| `/admin/whatsapp/[id]` | conversation + last 300 messages | ≤ 300 |
| `/admin/treasury` | settings, account balances, agent holdings, agent balances (RPC), categories, parties, last 10 txns (RPC) | small (views/RPC) |
| `/admin/inventory` | settings, stock `fetchAllRows`, recent purchases (5) + lines | stock rows (per product) |
| `/admin/analytics` | products, campaigns, ad sets, orders `fetchAllRows`, ad spend `fetchAllRows`, affiliate data, opex | ≈ 2,566 orders + ≈ 2,059 ad-spend rows |
| `/admin/products` | products of the country + per-page counts | ≈ 45 |
