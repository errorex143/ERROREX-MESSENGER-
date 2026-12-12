# ERROREX — Cloudflare Setup & Deployment Guide (Free-Tier Native)

This guide covers end-to-end provisioning and deployment of the ERROREX Calculator Messenger application on **Cloudflare Workers + D1 + Private R2 + SQLite-backed Durable Objects + Workers Static Assets**.

---

## 1. Architecture & Resource Summary

| Service | Binding / Class | Resource Name | Purpose |
| :--- | :--- | :--- | :--- |
| **Cloudflare Worker** | `worker/src/index.ts` | `errorex-backend` | Unified REST API, Auth/PIN, R2 streaming, Admin API, Gemini AI proxy, Web Push, Cron snapshots |
| **Cloudflare Static Assets** | `ASSETS` | `./dist` | Same-origin React 19 + Vite SPA (`run_worker_first: ["/api/*", "/ws"]`) |
| **Cloudflare D1** | `DB` | `errorex-main-db` | Primary relational SQLite database (users, sessions, messages, groups, statuses, media metadata, backups) |
| **Cloudflare R2** | `BUCKET` | `errorex-storage` | Strictly private object store (`media/<id>/<disk_filename>` and AES-256-GCM snapshots in `snapshots/`) |
| **Cloudflare Durable Object** | `REALTIME_HUB` | `RealtimeHubDO` | WebSocket Hibernation API hub for `/ws`, live events, typing indicators, and online presence |
| **Cron Trigger** | `triggers.crons` | `0 */6 * * *` | Automated 6-hour full encrypted D1 + R2 snapshot |

---

## 2. Cloudflare Free Tier Allowance & Optimization

ERROREX is engineered to operate comfortably within **Cloudflare Free Plan** limits (verify latest account limits in the Cloudflare Dashboard):

- **Workers Free Plan**: 100,000 requests/day, 10 ms CPU time per request.
  - Optimization: PBKDF2-SHA256 (`100,000` iterations) runs inside native `crypto.subtle` hardware Web Crypto rather than pure JS bcrypt loops; D1 queries use indexed lookups (`idx_messages_conv_created_desc`, `idx_users_email_nocase`, `idx_sessions_user_uid`).
- **D1 Free Plan**: 5M rows read/day, 100K rows written/day, 5 GB total storage.
  - Optimization: Cursor pagination on `/api/conversations/:id/messages?before=...&limit=40`, no binary blobs stored in SQLite, and indexed queries.
- **R2 Free Plan**: 10 GB storage/month, 1M Class A ops/month (uploads/puts/lists), 10M Class B ops/month (reads/heads), **$0 egress fees**.
  - Optimization: `BUCKET` is private (no public `.r2.dev` exposure), and `/api/media/:id` supports `Range` (`206 Partial Content`) plus immutable private cache headers (`Cache-Control: private, max-age=86400, immutable`).
- **Durable Objects (SQLite Free Tier)**: Configured with `"new_sqlite_classes": ["RealtimeHubDO"]` in `wrangler.jsonc`; uses WebSocket Hibernation (`ctx.acceptWebSocket` / `webSocketMessage` / `webSocketClose`) so idle connections consume zero memory/compute duration while preserving live presence tags.

---

## 3. Prerequisites

1. A free Cloudflare account with **Workers**, **D1**, and **R2** enabled (R2 may require initial activation in the Cloudflare Dashboard).
2. Node.js 20+ and npm installed locally.
3. Dependencies installed:
   ```bash
   npm install
   ```
4. Authenticate Wrangler CLI:
   ```bash
   npx wrangler login
   ```

---

## 4. Provision Cloudflare D1 & R2

### Step 4.1 Create the D1 Database
```bash
npx wrangler d1 create errorex-main-db
```
Copy the printed `database_id` UUID from the command output and replace `REPLACE_WITH_D1_DATABASE_ID` in `/wrangler.jsonc`:
```jsonc
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "errorex-main-db",
      "database_id": "<YOUR_REAL_D1_DATABASE_ID>",
      "migrations_dir": "./migrations_d1"
    }
  ]
```

### Step 4.2 Create the Private R2 Bucket
```bash
npx wrangler r2 bucket create errorex-storage
```
Keep public access **disabled** on `errorex-storage`. All media reads and writes flow exclusively through authenticated Worker endpoints (`/api/media/upload`, `/api/media/:id`).

---

## 5. Apply D1 Database Schemas

### Local Development (Miniflare / SQLite)
```bash
npm run cf:migrate:local
```

### Remote Production (Cloudflare Edge)
```bash
npm run cf:migrate:remote
```
Both commands execute:
1. `./migrations_d1/0001_init.sql` (core 13+ application tables, indices, and default settings)
2. `./migrations_d1/0002_backups_and_ops.sql` (backup logs, manifests, rate-limiting buckets, and Cron backup settings)

---

## 6. Configure Production Secrets

Never place secrets in `wrangler.jsonc` or client `VITE_*` variables. Set them via Wrangler secrets:

```bash
# Required: Session HMAC/cookie origin hardening & secret signing
npx wrangler secret put SESSION_SECRET

# Required for AES-256-GCM encrypted R2 backup snapshots (generate: openssl rand -hex 32)
npx wrangler secret put BACKUP_ENCRYPTION_KEY

# Optional: Enables server-side ERROREX AI (/api/ai/chat)
npx wrangler secret put GEMINI_API_KEY

# Optional: Restrict CORS / Origin validation to your production domain
npx wrangler secret put APP_URL

# Optional: Initial system admin bootstrap credentials (if D1 users table has 0 admins)
npx wrangler secret put ADMIN_EMAIL
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put ADMIN_NAME
```

> **Web Push (VAPID)**: If `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` secrets are not supplied, the Worker automatically generates an ECDSA P-256 VAPID keypair via Web Crypto and persists it inside D1 `app_settings` (`vapid_keys_jwk`) on first push subscription/dispatch.

---

## 7. Local Development & Verification

```bash
# 1. Apply local D1 schema
npm run cf:migrate:local

# 2. Typecheck frontend + Worker
npm run lint

# 3. Run automated unit + Miniflare E2E integration tests
npm run test

# 4. Build SPA + verify Worker bundle dry-run
npm run build

# 5. Start full-stack local dev server on port 3000 (SPA + Worker + local D1/R2/DO)
npm run dev
```

For fast frontend HMR paired with local Worker proxy (`/api/*` and `/ws` proxied in `vite.config.ts` to `127.0.0.1:8787`):
- Terminal 1: `npm run dev:worker`
- Terminal 2: `npm run dev:client`

---

## 8. Deploy to Cloudflare

```bash
npm run deploy
```
This runs `vite build` (outputs `./dist`) followed by `wrangler deploy` (deploys Worker API, binds `ASSETS`, `DB`, `BUCKET`, `REALTIME_HUB`, and activates the `0 */6 * * *` scheduled backup trigger).

---

## 9. First-Time Admin Bootstrap & Operations

1. Open your deployed Workers URL (`https://errorex-backend.<your-subdomain>.workers.dev`).
2. If no admin exists in `users`, the app shows the **Initial Admin Setup** screen (or uses `ADMIN_EMAIL` / `ADMIN_PASSWORD` if configured).
3. Inside the messenger -> **Admin Dashboard**:
   - **Cloudflare Native Tab**: Run `Test D1 / R2 / DO Connection`, trigger manual `Backup All Now`, inspect `snapshots/errorex-full-*.enc.json` files, or trigger `Restore Snapshot`.
   - **Users Tab**: Promote/demote roles, unlock 8-digit PIN cooldowns, ban/unban members, or issue one-time **Reset Token** credentials for migrated legacy accounts.

---

## 10. Troubleshooting

- **`database_id` invalid or not found**: Confirm `database_id` in `/wrangler.jsonc` matches the UUID returned by `npx wrangler d1 create errorex-main-db`.
- **`Missing table` errors on first launch**: Run `npm run cf:migrate:remote` (or `npm run cf:migrate:local` for local dev).
- **`/ws` returns 401 or disconnects**: Ensure cookies or `?token=` query bearer auth are transmitted on the WebSocket handshake and `APP_URL` matches your production origin.
- **Media upload `413 Payload Too Large`**: Adjust `MAX_UPLOAD_MB` in `wrangler.jsonc` or Admin Dashboard `max_upload_mb` (capped at `100` MB per Worker request limit on free plans).
