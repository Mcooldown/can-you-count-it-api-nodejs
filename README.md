# can-you-count-it-api-nodejs

JavaScript (ESM) + [Hono](https://hono.dev/) port of `can-you-count-it-api`, configured for **free, always-on (no sleep)** deployment on **Cloudflare Workers + D1**, and also runnable directly on **Node.js**.

---

## Features & Compatibility

* **All 15 `/api/*` endpoints** ported from the original Laravel API (`Auth`, `Level`, `Score`, `Item`, `UserItem`) + `GET /api/health`.
* **Persistent JWT Blacklist (`revoked_tokens` table):** `/api/logout` invalidates tokens across all edge workers.
* **Cloudflare Workers Free-Tier Safe Auth:** Uses native WebCrypto `PBKDF2-SHA256` (`crypto.subtle`) and HS256 JWTs (`hono/jwt`) so password hashing and verification stay well under Cloudflare's 10 ms Free-tier CPU limit.
* **Schema + Seed Parity:** [migrations/0001_init.sql](migrations/0001_init.sql) and [migrations/0002_seed.sql](migrations/0002_seed.sql) recreate the 5 Laravel tables and seed the 5 levels and 6 items.

---

## 1. Local Development

```bash
npm install
npm test
```

### Option A: Run with Cloudflare Workers + Local D1 (recommended before deploying)
```bash
copy .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

### Option B: Run directly with Node.js (uses built-in `node:sqlite`)
```bash
copy .env.example .env
npm start
```

---

## 2. Deploy Free & Always-On to Cloudflare Workers + D1

No credit card is required on Cloudflare Workers Free (up to **100,000 requests/day**, no container sleep).

1. **Authenticate Wrangler with Cloudflare:**
   ```bash
   npx wrangler login
   ```

2. **Create your D1 database:**
   ```bash
   npx wrangler d1 create can-you-count-it-db
   ```
   Copy the `database_id` printed in the terminal and paste it into `wrangler.toml` replacing `REPLACE_WITH_YOUR_D1_DATABASE_ID`.

3. **Apply schema & seed data to the remote D1 database:**
   ```bash
   npm run db:migrate:remote
   ```

4. **Set your production secrets (`JWT_SECRET`, `RESEND_API_KEY`, and optional `TURNSTILE_SECRET_KEY`):**
   ```bash
   npx wrangler secret put JWT_SECRET
   npx wrangler secret put RESEND_API_KEY
   # Optional (for Turnstile anti-bot protection on /api/start-game):
   npx wrangler secret put TURNSTILE_SECRET_KEY
   ```
   *(For `RESEND_API_KEY`, create a free API key at [resend.com](https://resend.com). Update `RESEND_FROM_EMAIL` in `wrangler.toml` if you verify a custom sending domain.)*

5. **Deploy:**
   ```bash
   npm run deploy
   ```
   Wrangler will print your live `https://can-you-count-it-api.<subdomain>.workers.dev` URL.

### Optional: Auto-Deploy via GitHub Actions
A workflow is included at [.github/workflows/deploy.yml](.github/workflows/deploy.yml). Add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` to your GitHub repository secrets to auto-test, migrate, and deploy on pushes to `main`.

---

## 3. API Endpoints

| Group | Method & Path | Auth |
| :--- | :--- | :--- |
| Health | `GET /api/health` | Public |
| Auth | `POST /api/add-user` | Public |
| Auth | `POST /api/verify-email` | Public |
| Auth | `POST /api/resend-verification` | Public |
| Auth | `POST /api/authenticate-user` | Public |
| Auth | `POST /api/forgot-password` | Public |
| Auth | `POST /api/verify-reset-code` | Public |
| Auth | `POST /api/reset-password` | Public |
| Auth | `POST /api/logout` | Bearer JWT |
| Auth | `POST /api/get-auth-user` | Bearer JWT |
| Levels | `GET/POST /api/get-all-levels` | Public |
| Levels | `GET/POST /api/get-level-by-id` | Public |
| Scores | `POST /api/start-game` | Bearer JWT (Verified) |
| Scores | `POST /api/game-batch` | Bearer JWT (Verified) |
| Scores | `POST /api/add-score` | Bearer JWT (Verified) |
| Scores | `GET/POST /api/get-scores-by-id` | Public |
| Scores | `GET/POST /api/get-scores-by-level-id` | Public |
| Scores | `GET/POST /api/get-scores-by-user-id` | Public |
| Items | `POST /api/get-all-items` | Bearer JWT |
| Items | `POST /api/get-item-by-id` | Bearer JWT |
| User Items | `POST /api/get-all-user-items` | Bearer JWT |
| User Items | `POST /api/add-user-item` | Bearer JWT |
| User Items | `POST /api/use-user-item` | Bearer JWT |
