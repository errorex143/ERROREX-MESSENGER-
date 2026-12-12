# ERROREX Migration Report — Standalone Self-Hosted Architecture

## 1. Replaced External Services & Artifacts

| Legacy Dependency / File | Replacement in Standalone Build |
|---|---|
| `@supabase/supabase-js`, `src/lib/supabase.ts`, `src/lib/supabaseSync.ts`, `supabase_schema.sql` | PostgreSQL schema (`migrations/001_init.sql`) + `pg` pool (`src/server/db.ts`) + Express REST API (`src/server/routes.ts`) + disk media storage |
| `firebase`, `src/lib/firebase.ts`, `firebase-applet-config.json`, `firebase-blueprint.json`, `firestore.rules` | Express session auth + `src/lib/standaloneApi.ts` reactive local cache backed by `/api/*` + `/ws` |
| `functions/api/*` (Cloudflare Pages Functions) | Native Express routes on Node.js (`server.ts`) |
| `public/sw.js` Supabase REST polling | Authenticated `GET /api/push/pending` background check + server Web Push (`web-push`) |
| Base64 media stored in PostgreSQL/JSON | Multipart `POST /api/media/upload` saving to `UPLOAD_DIR` (`./data/uploads`) + authorized `GET /api/media/:id` with HTTP `Range` |
| Hardcoded test PIN / owner email guards | Server-side `role = 'admin'` & `is_permanent_owner`, hashed `scrypt` password/PIN verification, and one-time bootstrap |
| Client local JSON stores (`pins_store.json`, `users_directory.json`) | PostgreSQL tables (`users`, `sessions`, `friend_requests`, `friendships`, `conversations`, `messages`, `statuses`, `media_files`, `push_subscriptions`, `pending_alerts`, `app_settings`) |

## 2. Database Schema (`migrations/001_init.sql`)

- `users`: profile, credentials (`password_hash`, `pin_hash`), role (`admin` / `member`), `pin_locked_until`, `privacy_settings`, presence (`is_online`, `last_seen`).
- `sessions`: server-side token hashes with expiration for `HttpOnly` cookie and bearer session auth.
- `friend_requests` & `friendships`: social graph, request deduplication, reverse auto-accept.
- `conversations`, `conversation_user_prefs`, `messages`: 1-on-1 chats, self-notes, Personal/Private/Public groups, reactions, replies, edits, 1x voice memo consumption, soft/hard deletion.
- `statuses`: 24-hour ephemeral text/image/video stories.
- `media_files`: metadata (`scope`, `conversation_id`, `disk_filename`, `mime_type`, `size_bytes`) pointing to binary files outside web root.
- `push_subscriptions`, `pending_alerts`, `app_settings`: Web Push + server policy controls.

## 3. Admin Console (`src/components/messenger/AdminDashboard.tsx`)

Accessible only when authenticated user `role === 'admin'`, enforced on every `/api/admin/*` route via `requireAuth` + `requireAdmin`:
- Live server overview counts and disk media totals
- Platform settings (`allow_registration`, `maintenance_mode`, `max_upload_mb`, `site_announcement`)
- Member moderation (promote/demote admin, ban/unban, unlock PIN cooldown, reset PIN, delete user)
- Group moderation (inspect visibility & delete groups)
