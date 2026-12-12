# ERROREX — Final Complete Cloudflare-Only Migration Report

## 1. Executive Summary

The **ERROREX Calculator Messenger** application has been completely migrated from its legacy multi-backend setup (Supabase client/auth/realtime/storage + Express/Node + external PostgreSQL `pg` + Firebase remnants) to a **100% Cloudflare-native serverless architecture** designed for maximum Free-Tier utilization:

- **Zero Supabase**: `@supabase/supabase-js`, `src/lib/supabase.ts`, `supabase_schema.sql`, and all Supabase env vars/branches have been removed from runtime code.
- **Zero External PostgreSQL / VPS Server**: `server.ts`, `src/server/*`, `pg`, `express`, `multer`, `ws`, and `web-push` have been replaced by a single **Cloudflare Worker** (`worker/src/index.ts`).
- **Zero Firebase**: No Firebase SDKs or config imports remain.
- **Zero Egress Private Media**: Images, videos, voice notes, 1x voice messages, avatars, group photos, status stories, and stickers are stored in a **strictly private Cloudflare R2 bucket** (`BUCKET`) with Worker authorization and HTTP `206` byte-range streaming.

---

## 2. Before vs After Architecture

| Layer | Legacy Architecture (Removed) | New Cloudflare-Native Architecture |
| :--- | :--- | :--- |
| **Compute & API** | Node.js / Express (`server.ts`, `src/server/routes.ts`) + VPS `ecosystem.config.cjs` | **Cloudflare Worker** (`worker/src/index.ts`, `routes.ts`, `mediaRoutes.ts`, `adminRoutes.ts`) |
| **Frontend Hosting** | Express static / Vite middleware | **Cloudflare Workers Static Assets** (`ASSETS` binding -> `./dist`, SPA fallback + `run_worker_first: ["/api/*", "/ws"]`) |
| **Primary Database** | Supabase + external PostgreSQL (`pg`) | **Cloudflare D1** (`DB` binding -> `errorex-main-db`, migrations in `migrations_d1/`) |
| **Media & Snapshot Storage** | Local disk (`uploads/`) + Postgres BYTEA/Base64 + optional mirror | **Private Cloudflare R2** (`BUCKET` binding -> `errorex-storage`) for both media (`media/<id>/<disk_filename>`) and AES-256-GCM snapshots (`snapshots/`) |
| **Realtime & Presence** | Supabase Realtime + Node `ws` server (`src/server/realtime.ts`) | **Cloudflare Durable Objects** (`REALTIME_HUB` -> `RealtimeHubDO` SQLite-backed DO with WebSocket Hibernation API) |
| **Auth & Crypto** | Supabase Auth + mixed Node bcrypt/crypto | **Web Crypto PBKDF2-SHA256** (100,000 iterations) + SHA-256 hashed HTTP-only sessions + 8-digit PIN cooldown + legacy reset recovery |
| **Push Notifications** | Node `web-push` package | **Pure Web Crypto RFC 8291/8292 Push** (`worker/src/push.ts`, auto-managed VAPID keys in D1) |
| **Scheduled Backups** | Manual/server timer | **Cloudflare Worker Cron Trigger** (`0 */6 * * *`) -> `worker/src/backup.ts` |

---

## 3. D1 Relational Database Schema (`migrations_d1/`)

All 13 core legacy PostgreSQL tables plus 4 Cloudflare operational/migration tables are preserved cleanly in D1 SQLite:

1. `users` — Accounts, `pbkdf2_sha256` password/PIN hashes, `password_reset_required`, `auth_migration_source`, RBAC `role` (`admin` / `member`), `is_permanent_owner`, `is_banned`, `privacy_settings`, `failed_pin_attempts`, `pin_locked_until`, presence fields.
2. `sessions` — Server-side sessions storing `token_hash` (SHA-256), never raw bearer/cookie tokens.
3. `password_reset_tokens` — SHA-256 hashed one-time reset tokens issued by admins for migrated accounts.
4. `friend_requests` — Pending/accepted/rejected/cancelled friend invitations.
5. `friendships` — Normalized bidirectional friend pairs (`user_a < user_b`).
6. `conversations` — Direct chats, Saved Notes, personal groups, private groups, and public discoverable groups (`group_visibility`).
7. `conversation_user_prefs` — Per-user pin, mute, archive, block, force-unread, and `last_read_at` timestamps.
8. `messages` — Text, media URL/type, audio duration, delivery status, `read_by`, JSON `reactions`, `is_edited`, soft delete (`deleted_for`, `deleted_for_everyone`), replies, and `once_voice_consumed_by`.
9. `statuses` — 24-hour text/image/video stories, background styling, captions, viewer lists, and `expires_at`.
10. `media_files` — Metadata linking R2 keys (`cf_r2_key`), `uploader_uid`, `scope`, and `conversation_id`.
11. `push_subscriptions` — Browser Web Push subscription JSON and endpoints.
12. `pending_alerts` — Pending unread/message notification alerts.
13. `app_settings` — Runtime admin toggles (`allow_registration`, `max_upload_mb`, `site_announcement`, `maintenance_mode`, `cf_auto_backup_enabled`, `cf_auto_backup_interval_hours`, `cf_mirror_media_on_upload`, and auto-managed `vapid_keys_jwk`).
14. `cloudflare_backups` — Backup & restore audit history, mode, trigger (`manual`, `scheduled`, `restore`), R2 `snapshot_key`, SHA-256 checksum, and counts.
15. `backup_manifests` — Snapshot manifest index.
16. `rate_limits` — Edge brute-force and registration/login sliding-window counters.
17. `schema_migrations` — Applied D1 migration ledger.

*Note: `/migrations/001_init.sql` and `/migrations/002_cloudflare_backup.sql` are preserved untouched as legacy PostgreSQL reference schemas.*

---

## 4. Private R2 Media & Range Streaming (`worker/src/mediaRoutes.ts`)

- **Upload (`POST /api/media/upload`)**: Enforces authenticated session, allowed MIME whitelist (`security.ts`), configurable `MAX_UPLOAD_MB` ceiling, and group/conversation membership check before streaming bytes to `env.BUCKET.put(r2Key)` and recording metadata in D1 `media_files`.
- **Download (`GET /api/media/:id` & `HEAD`)**: Strictly verifies session authentication (`401`) and scope-based authorization (`403`):
  - `chat`: Requires active participant in linked `conversation_id` (or admin).
  - `group`: Requires public visibility or group membership.
  - `status`: Requires friendship with uploader, uploader ownership, or owner/admin visibility.
  - `avatar` / `sticker`: Authenticated users allowed.
  - **1x Voice Protection**: Checks `once_voice_consumed_by` on linked `[ONCE_VOICE]` messages and returns `410 Gone` after consumption.
- **HTTP Range Streaming**: Uses `parseHttpRange` and R2 partial reads (`env.BUCKET.get(r2Key, { range })`) returning `206 Partial Content`, `Accept-Ranges: bytes`, `Content-Range`, and `416` for unsatisfiable ranges.

---

## 5. Durable Objects Realtime Hub (`worker/src/realtimeHub.ts`)

- Single global hub (`REALTIME_HUB.idFromName('global-hub')`) backed by SQLite storage class (`new_sqlite_classes: ["RealtimeHubDO"]`).
- Authenticates every WebSocket upgrade in `worker/src/index.ts` before forwarding to `RealtimeHubDO`. Returns `426` if `Upgrade` header is missing and `401` if unauthenticated.
- Uses **WebSocket Hibernation API** (`ctx.acceptWebSocket(server, tags)`, `webSocketMessage`, `webSocketClose`) to broadcast:
  - `connected` & `presence:sync`
  - `presence` (online/offline updates persisted back to D1 `users`)
  - `message:new`, `message:update`, `message:read`, `typing`
  - `conversation:new`, `conversation:update`
  - `status:new`, `status:delete`, `friend:update`, `user:update`, `settings:update`, `app:maintenance`

---

## 6. Deleted Legacy Runtime Files & Preserved Assets

- **Removed Runtime Files**: `src/lib/supabase.ts`, `server.ts`, `supabase_schema.sql`, `ecosystem.config.cjs`, `src/server/{cloudflareBackup.ts,db.ts,realtime.ts,routes.ts,security.ts}`, `scripts/{migrate.ts,setup-admin.ts}`.
- **Preserved Legacy Migration Reference Files**: `migrations/001_init.sql`, `migrations/002_cloudflare_backup.sql`.
- **Added Cloudflare & Migration Tooling**:
  - Config: `wrangler.jsonc`, `tsconfig.worker.json`, `vitest.config.ts`, updated `vite.config.ts`, `.env.example`, `package.json`.
  - Schemas: `migrations_d1/0001_init.sql`, `migrations_d1/0002_backups_and_ops.sql`, `cloudflare/d1_schema.sql`.
  - Worker Runtime: `worker/src/{index,types,crypto,security,db,push,realtimeHub,backup,mediaRoutes,adminRoutes,routes}.ts`.
  - Frontend API/WS Clients: `src/lib/{apiClient,realtimeClient,standaloneApi,chatStore,socialActions,userPresence,notifications}.ts`, `public/sw.js`, `src/components/messenger/AdminDashboard.tsx`, `src/components/auth/{AuthContext,AuthModal}.tsx`.
  - Migration CLI & Tests: `scripts/{export-legacy-db,import-to-d1-r2}.ts`, `worker/test/worker.test.ts`.
  - Documentation: `CLOUDFLARE_SETUP.md`, `DATA_MIGRATION.md`, `TEST_REPORT.md`, `FINAL_MIGRATION_REPORT.md`.

---

## 7. Remaining Actions Required for Live Cloudflare Production Deploy

1. Run `npx wrangler login` in your environment.
2. Provision remote resources:
   - `npx wrangler d1 create errorex-main-db` -> paste real `database_id` into `/wrangler.jsonc`.
   - `npx wrangler r2 bucket create errorex-storage`.
3. Configure production secrets (`SESSION_SECRET`, `BACKUP_ENCRYPTION_KEY`, optional `GEMINI_API_KEY`, `APP_URL`, `ADMIN_*`).
4. Apply remote D1 schema (`npm run cf:migrate:remote`) and optionally import legacy data (`scripts/import-to-d1-r2.ts --remote`).
5. Deploy (`npm run deploy`).
