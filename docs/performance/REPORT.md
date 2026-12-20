# Performance work — report (2026-12-20)

Goal: the whole app (admin, store, landing pages) fast on weak Android phones and on computers;
page changes feel instant; the «زينة» logo animation is the only loading indicator.
Baseline: [`BEFORE.md`](BEFORE.md). All work was pushed to `main` (Netlify deploys each push);
`npm run build` passed before every push. No business logic, statuses, treasury, inventory, profit,
automation, bot (`supabase/functions/*`), Meta Pixel/CAPI or permission rule was changed.

Commits (oldest first): `179334e` baseline · `a13650c` auth · `dbe2967` loader · `df0a52e` migration 121 + home ·
`f8cecef` orders paging · `774a5e8` WhatsApp, nav, parallel reads · `8518141` phones (lazy code, blur, lists, SW).

---

## 1. Changes by phase

### Phase 0 — baseline
- `docs/performance/BEFORE.md`: First Load JS per route, production row counts, queries per page.

### Phase 1 — auth: one session per request
- `src/lib/auth/admin.ts`: `resolveAdminAuth` (React `cache()`), used by `getAdminSession`, `assertAdminUser`
  and every `assert*` helper. Same errors as before: 401 `Unauthorized`, 403 `Forbidden` / `Account suspended`.
  New `getAdminAuthState()`.
- `src/middleware.ts`: `auth.getClaims()` instead of `auth.getUser()`. The project JWKS has an ES256 key, so
  the JWT is checked locally (no network call). The `profiles` route check left the middleware; it sets an
  `x-pathname` header. `busyResponse` (timeout), the prefetch path and the login-page redirect are kept.
- `src/lib/auth/route-guard.ts` (new) `enforceAdminRoute()`: the same route mapping (`canAccessRoute`) and the
  same redirects (`/admin/login?next=`, `?error=forbidden|suspended`, `/admin?error=forbidden`). Called by
  `(dashboard)/layout.tsx` and as the first line of all 37 dashboard pages (soft navigation does not re-render
  the layout, so the page must check too). Page-level `assertPermission` calls are unchanged.
- `getCountryScope`, `getInventoryPageContext`, `getTreasuryPageContext` are request-cached (`cache()`).

### Phase 2 — orders, home, database
- **Migration 121** (section 3): `admin_orders_filtered`, `admin_orders_summary`, `admin_home_summary`
  (all `SECURITY INVOKER`, so RLS still applies).
- **Orders** (`orders/page.tsx`, `list-data.ts`, `list-actions.ts`, `OrdersAdminView.tsx`):
  50 rows per page ordered `ordered_at desc` (tie-break `id`), cursor on `(ordered_at, id)`; "load more" button
  plus an IntersectionObserver. Tabs, filters and search run in SQL (name, phone digits, short code; 300 ms
  debounce). Tab counts, matching count, totals and day groups come from `admin_orders_summary`, refreshed
  1.5 s after realtime/edit/delete events. "Select all matching" asks the server for the ids.
  All page reads run in one `Promise.all`.
- **Order detail**: the modal code and its extras (automation, invoice) start loading on `pointerdown`
  (`order-prefetch.ts`), so the click opens it instantly. An order opened from a delivery queue that is not
  in the loaded page is fetched by id.
- **Home** (`(dashboard)/page.tsx`): one `admin_home_summary` call replaces reading every order and ad-spend
  row; the other reads run in parallel. Production dry run: identical figures (see section 3).

### Phase 3 — data volume
- `src/lib/supabase/fetch-all.ts`: after the first page, remaining pages load 3 at a time (same order).
- WhatsApp inbox: 30 conversations, more on scroll (cursor on `last_message_at`); search goes to the server
  so it still covers every conversation; reconcile limited to the loaded page.
- WhatsApp thread: last 40 messages, older ones on scroll up (`message-actions.ts`); conversation and
  messages read in parallel.
- Note editor in orders: optimistic save, rolls back with an error message and the draft restored.

### Phase 4 — navigation
- `loading.tsx` with `<ZeinaLoader />` for the dashboard home, orders, whatsapp, treasury, inventory,
  analytics, products, meta, marketing, staff; `(store)/loading.tsx` with `delayMs={300}`.
- `prefetch` on the WhatsApp and treasury tab links (the sidebar already had it).

### Phase 5 — lighter on phones
- `next/dynamic` (`ssr:false`, small Zeina loader): recharts (`analytics/charts.tsx` via `charts-lazy.tsx`),
  `CampaignManager`, `OrderDetailModal`, `WhatsAppSaleForm`, `TransactionDetailsDialog`.
- Backdrop blur only from 768 px up: `.admin-glass` (globals.css) uses the same `--admin-glass` tint over the
  solid page background on phones; overlays, sticky bars, store header and landing modals use `md:` blur.
- `content-visibility:auto; contain-intrinsic-size:auto 120px` (`.cv-row` / `[data-cv]`) on order cards,
  inbox rows and product cards. The inbox row is now a memoized `ConversationRow`.
- Product thumbnails (56 px) go through the image optimizer, lazy and async, for the hosts allowed in
  `next.config.ts`; the 2 MB source PNGs were downloaded in full before.
- Service worker (`src/app/sw.ts`, scope `/admin/`): `defaultCache` removed; StaleWhileRevalidate only for
  `/_next/static/*` and small optimized thumbnails (width ≤ 256). No HTML, no RSC, no `/api/*` caching;
  documents are NetworkOnly so the `/~offline` fallback still works.
- Dashboard uses system fonts only (Geist Mono removed; `font-mono` falls back to the system monospace).

### Phase 6 — store
- `(store)/page.tsx` keeps `force-dynamic`: it reads the visitor's geo header (country filter).
- `(store)/[slug]/page.tsx` already uses ISR (`revalidate = 60` + `revalidatePath` on product edits); kept.
- Product images already use `next/image`; catalog `priority` now on the first card only.
- Meta Pixel loading, PageView/Lead/Purchase timing and CAPI: untouched.

### Loader
- `src/components/ZeinaLoader.tsx` (as provided) and its CSS in `globals.css`; used in every `loading.tsx`, every
  dynamic/Suspense fallback (`size="sm"`), and in place of section loading text (collection dialog, treasury
  details). Save buttons and the login button keep their own state.
- `~offline` shows `public/icons/logo-zeina.png`; `manifest.ts` `background_color` / `theme_color` = `#000000`.

---

## 2. Before / after

### First Load JS (`npm run build`)

| Route | Before | After |
|---|---|---|
| `/admin` | 107 kB | 107 kB |
| `/admin/orders` | 290 kB | **236 kB** |
| `/admin/analytics` | 263 kB | **157 kB** |
| `/admin/analytics/[productId]` | 241 kB | **137 kB** |
| `/admin/whatsapp` | 199 kB | 201 kB |
| `/admin/whatsapp/[id]` | 209 kB | 212 kB |
| `/admin/treasury` | 156 kB | 154 kB |
| `/admin/inventory` | 135 kB | 135 kB |
| `/admin/products` | 145 kB | 145 kB |
| `/admin/meta` | 200 kB | 200 kB (no charts there; the weight is the realtime client) |
| `/~offline` | 113 kB | 107 kB |

WhatsApp grew by 2–3 kB (paging and the load-older code).

### Supabase calls and rows per page load

Auth on every `/admin/*` navigation: **before** middleware `getUser` + `profiles`, layout `getUser` + `profiles`,
plus `getUser` + `profiles` per `assert*` call. **After**: middleware verifies the JWT locally (0 calls);
one cached `getUser` + `profiles` per request shared by the layout, the route gate and every `assert*`.

| Page | Before | After |
|---|---|---|
| `/admin` | ≈ 2,566 orders + ≈ 2,059 ad-spend rows + treasury rows | products + 1 summary row (`admin_home_summary`) + opex |
| `/admin/orders` | ≈ 2,566 full order rows (≈ 3 MB) + 2 full reads for uncollected | 50 rows + 1 summary row; +50 per scroll |
| `/admin/whatsapp` | ≤ 300 conversations | 30 (+ up to 100 needing attention); +30 per scroll |
| `/admin/whatsapp/[id]` | ≤ 300 messages | 40; +40 when scrolling up |
| `/admin/analytics` | full orders + ad spend (unchanged: see section 5) | same rows, pages fetched 3 at a time |
| `/admin/treasury`, `/inventory`, `/products` | small | same, reads in parallel / request-cached |

---

## 3. Migration 121

- File: `supabase/migrations/121_performance.sql`; rollback `supabase/rollbacks/121_performance.down.sql`.
- Contents:
  - `admin_orders_filtered(p_country uuid, p_filters jsonb) returns setof orders`: the list's tab, status,
    product, source, delivery, feedback, date-range and search filters, plus the `(ordered_at, id)` cursor.
  - `admin_orders_summary(p_country uuid, p_filters jsonb) returns jsonb`: tab counts, matching count, totals
    per currency, day keys (Africa/Nouakchott).
  - `admin_home_summary(p_country uuid) returns jsonb`: the home figures and the 6 most recent orders.
  - All three: `SECURITY INVOKER`; execute revoked from `public`/`anon`, granted to `authenticated`, `service_role`.
  - `drop index products_old_slugs_idx` (duplicate of `products_old_slugs_gin`).
  - `ALTER POLICY` on `admins_select_self`, `payment_methods_admin_write`, `payment_methods_public_read_active`,
    `products_admin_write`, `profiles_select_own`: `auth.uid()` → `(select auth.uid())`, conditions otherwise
    word for word.
- Backup before applying (targeted `pg_dump` of products, admins, payment_methods, profiles):
  `C:\Users\multi media\Documents\zeinz-before-121-2026-12-20.dump` (outside the repo: it holds customer data).
- Applied to production 2026-12-20 13:26 UTC with `psql --single-transaction`. Verified: the three functions
  are invoker, `anon` cannot execute them, the index is gone, the policies are rewritten;
  `supabase/checks/verify_migrations.sql` shows 100–121 all present.
- Same-results checks on production: home (Mauritania) 2,409 orders, 12 today, 135 pending, revenue
  1,755,090, profit 452,761.91, same 6 recent ids — identical to the old code; Saudi Arabia/Kuwait 0.
  Orders paging: 2,409 rows over 49 pages in exactly the old order; pending 135 = 135.
- `supabase/MIGRATIONS_LOG.md`: rows for 102–106 and 119 (present on production, previously unrecorded) and 121.
- Next migration number: **122**.

---

## 4. Decisions taken alone

1. `staleTimes` kept at `{dynamic: 180, static: 300}` (already set) rather than lowering dynamic to 30:
   every mutation already calls `revalidatePath`/`router.refresh`, and 180 s keeps back-navigation instant.
2. Home "recent orders" kept at 6, not 8: the brief also requires identical results.
3. No trigram index on name/short code: the existing `treasury_norm` index normalises Arabic letters, which
   would change which orders match. The existing phone-digits index matches the new query; no new index needed.
4. Deleted-orders and problem counts stay as separate head queries (they use different RLS/service paths).
5. The deleted-orders page was already paged by 50; left as is.
6. Order search now also matches the short code (asked for in the brief).
7. Optimistic updates: the order status change was already optimistic; the note editor was made optimistic.
8. Supabase `/render/image` returns 403 (image transforms not enabled), so thumbnails use the Next image
   optimizer instead, and only for the hosts allowed in `next.config.ts`; any other host stays as before.
9. Storefront fonts (Tajawal, Geist) kept: they are the store's look; only the dashboard went to system fonts.
10. `/[slug]` kept at `revalidate = 60` (not 300): status or price changes made outside the admin pages
    (for example by automation) may not call `revalidatePath`, so the shorter window is the safer choice.
11. Catalog image `priority` reduced from the first 3 cards to the first only (as the brief says).
12. `content-visibility` not applied to table rows (treasury table, desktop order table): browsers ignore
    size containment on `<tr>`. It is on the card and list rows instead.

---

## 5. Manual steps

1. **Netlify functions region** — currently `us-east-2` while the database is in `eu-west-1`; every server
   render crosses the Atlantic several times. The Netlify tools available here cannot change it.
   Netlify → project **zeinee** → Project configuration → Build & deploy → Functions → **Functions region**
   → choose **EU (Ireland) eu-west-1** (or Frankfurt eu-central-1) → Save, then trigger a new deploy.
   This may need a paid plan; it is likely the single biggest remaining speed gain.
2. **Supabase JWT signing keys** — nothing to do: the JWKS already has an ES256 key, so `getClaims()` verifies
   locally. (Supabase → Project Settings → JWT Keys, if it ever needs checking.)

---

## 6. Not done, and why

- Analytics profit in SQL: the page recomputes profit per period on the client from raw rows; moving it would
  change how periods are cut. Rows are now fetched 3 pages at a time instead.
- Treasury: already paged through RPCs; transaction search (feature 120) still covers every transaction.
- Optimistic updates for the WhatsApp-orders confirm/cancel/no-answer buttons, "send to agents" and product
  status: they depend on server-side checks whose failure modes would need new rollback UI; left as they are.
- `React.memo` on order cards: the card closes over many handlers of the view; splitting it is a larger refactor
  with regression risk. The cards get `content-visibility` and the existing memoized badges.
- Bot rules editor: it is the page's own content, so `next/dynamic` would not save anything.
- `/admin/meta` size: no charts there; the weight is the shared realtime client.
- Meta Pixel, CAPI, OG images, bot and automation: untouched by design.
