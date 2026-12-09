# Bowlful Database — standalone back office

Rebuild of the Bowlful Database (originally a fullstack app in Muse) as a
standalone Node.js 20 + Express + Postgres app, so it can be deployed to
Render and connected to the website and Stripe later.

## What it is

Staff back office for Bowlful (healthy meal prep, Surrey BC):

- Customers, subscriptions (real plan prices), weekly orders with
  Sunday/Wednesday batches, kitchen production totals, deliveries in
  Surrey-loop order, Money (e-Transfer / Stripe / cash), Email
  (queued-only — nothing actually sends yet), Promotions, Website Content
  blocks, delivery labels, and Staff & Roles.
- Staff and customer sign-in with scrypt-hashed + salted passwords.
- The 28-dish menu (24 mains + 4 breakfasts) with macros and ingredient
  grams, seeded from the real menu sheets.

## Prices (baked in, from the real business)

- Plans: 5/week $69.99 weekly / $249.99 per 4 weeks; 10/week $129.99 /
  $469.99; 15/week $189.99 / $689.99; 20/week $249.99 / $899.99.
- Breakfast add-on: **$5.99 each, 0–5 per week.** (This was "to be
  confirmed" in the old Database — it is confirmed now. Never put the
  TBC wording back.)
- Delivery: flat **$2.50 per delivery**, every area. No free delivery.

## API

Every action is `POST /api/<actionName>` with a JSON body, returning
`{ ok: true, ... }` or `{ ok: false, error: "..." }`. The 38 action names
match the original Database exactly (see `src/actions.js`):

`getbootstrap`, `createowner`, `signin`, `createstaff`, `liststaff`,
`updatestaff`, `customerregister`, `customersignin`, `savecustomer`,
`listcustomers`, `createsubscription`, `listsubscriptions`,
`updatesubscriptionstatus`, `saveorder`, `listorders`, `setselection`,
`listselections`, `getproduction`, `savedelivery`, `listdeliveries`,
`savepayment`, `listpayments`, `getoverview`, `getcustomerportal`,
`finishdatabasesetup`, `seedmenu`, `seedcontentblocks`, `listmenuitems`,
`savemenuitem`, `listcontentblocks`, `savecontentblock`, `listpromotions`,
`savepromotion`, `setpromotionactive`, `getemailcenter`, `queuecampaign`,
`saveautomation`, `reseteverything`.

Auth: staff/customer sign-in sets a signed, httpOnly session cookie.
Staff calls pass the staff id as `actorId` (it must match the session).
`reseteverything` is owner-only and needs `confirmText: "RESET EVERYTHING"`.

Public read helpers for the later website wiring (no auth, active items
only): `GET /api/public/menu`, `GET /api/public/content-blocks`,
`GET /api/menu-photo/:id`.

One deliberate deviation from the original: `seedmenu` here requires a
staff session. In the original it took no actor (the artifact platform
gated it). On a public host an unauthenticated seed could wipe the menu
for anyone, so it is staff-only here.

## Run it locally (test database)

```bash
npm install
npm test        # boots the server against an in-memory Postgres emulator
                # and walks the main flows end to end
npm run seed    # same in-memory database: creates schema + seeds 28 dishes
npm start       # needs DATABASE_URL (or USE_PG_MEM=1 for the test database)
```

`USE_PG_MEM=1` is a clearly-marked local test stand-in only. Production
always uses the real Neon Postgres via `DATABASE_URL`.

## Deploy to Render (free) + Neon (free)

Prerequisites (accounts in Vishav's name — Atal is 15 and cannot own
them): a Render account and a Neon account, both free, no card. The Neon
project already exists: `purple-mouse-68170323`, US East 1 (Virginia).

1. Push this folder to a new public GitHub repo, e.g. `Atal433/bowlful-database`:
   ```bash
   cd bowlful-database
   git init
   git add .
   git commit -m "Bowlful Database standalone app"
   git branch -M main
   git remote add origin https://github.com/Atal433/bowlful-database.git
   git push -u origin main
   ```
   Never commit a `.env` file or any secret. `.gitignore` already excludes
   `.env` and `node_modules/`.
2. In Render (Vishav's account): **New → Web Service → Build and deploy
   from a Git repository** → connect GitHub → pick `bowlful-database`,
   branch `main`, Region **Oregon** (closest to BC), Runtime **Node**,
   Build Command `npm install`, Start Command `npm start`, Plan **Free**.
   (Or use the `render.yaml` Blueprint in this repo.)
3. In the Render service's **Environment** settings, set:
   - `DATABASE_URL` = the Neon **pooled** connection string (copy it from
     the Neon dashboard — project `purple-mouse-68170323` — and paste it
     directly into Render, never into chat or email).
   - `SESSION_SECRET` = a fresh long random string (Render can generate
     one; the `render.yaml` Blueprint does this automatically).
   - `NODE_ENV` = `production`
   - `CORS_ORIGINS` = `https://bowlful.ca,https://www.bowlful.ca`
   - `APP_BASE_URL` = the Render service URL (e.g.
     `https://bowlful-database.onrender.com`)
   - Do **not** set any Stripe or email-sending keys in this step.
4. Deploy. On first run, open the service URL:
   - Create the owner account on the first-run setup screen (new email +
     8+ character password — hashed passwords cannot be copied over).
   - Sign in, run **Seed menu** (28 dishes) and **Seed content blocks**
     (11 blocks) from the dashboard (or `POST /api/seedmenu` and
     `POST /api/seedcontentblocks`).
   - Add Vishav Sharma as an owner in Staff & Roles.
5. Smoke-test the hosted copy: staff sign-in works; menu lists 28 dishes;
   plan prices and $2.50 delivery are correct; breakfast add-on is $5.99
   each; labels section present.

## Free-tier caveats

- Render free web services spin down after 15 idle minutes; the first
  request after idle takes about 1 minute to wake. $7/month Starter
  removes that.
- Render free services have no persistent disk — everything lives in
  Neon Postgres (dish photos are stored as blobs on the dish row).
- Neon Free: 1 GB storage, 100 compute hours/month, scales to zero after
  5 idle minutes and wakes in well under a second.

## What is NOT in this step

- **Stripe is not wired.** No Stripe keys anywhere in this repo. The
  website checkout stays demo-only until the payments step (test keys +
  fake test card first, then live keys), after Stripe verification clears.
- **Email does not send.** Campaigns queue into the outbox with status
  `queued` and are never marked sent. Real sending needs an email
  provider connected at launch (Vishav pays).
- **The website is not wired yet.** That is the next step after hosting:
  checkout calls this API, then the demo admin comes off the website.
- **No live data was migrated.** The Muse Database had 0 customers /
  orders / subscriptions / payments when last checked — the hosted copy
  starts fresh (seed + recreate owner). If any real data exists in the
  Muse copy, export it before switching over.

## Files

- `server.js` — Express app, API dispatch, session cookies, CORS.
- `src/config.js` — plans, delivery fee, loop, breakfast price, env.
- `src/db.js` — Postgres pool + schema (all tables).
- `src/auth.js` — scrypt passwords, HMAC session tokens.
- `src/actions.js` — the 38 actions.
- `src/seed.js` — seedmenu / seedcontentblocks / automation seeding.
- `data/menu.js` — the exact 28 dishes. `data/contentblocks.js` — the 11
  website content blocks. `data/automations.js` — the 3 email automations.
- `public/` — the staff dashboard UI (sign-in, overview, customers, menu,
  orders, kitchen, delivery + labels, money, email, promotions, website
  content, staff & roles).
- `scripts/seed.js` — `npm run seed`. `test/smoke.js` — `npm test`.
- `render.yaml` — Render Blueprint. `.env.example` — env var names only.
