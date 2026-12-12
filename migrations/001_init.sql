-- ============================================================================
-- ERROREX Standalone PostgreSQL Schema (Migration 001)
-- Clean local self-hosted database for VPS deployment
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Users & Auth Credentials
CREATE TABLE IF NOT EXISTS users (
  uid TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  username TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  is_permanent_owner BOOLEAN NOT NULL DEFAULT false,
  is_banned BOOLEAN NOT NULL DEFAULT false,
  photo_url TEXT NOT NULL DEFAULT '',
  bio TEXT NOT NULL DEFAULT 'Available on ERROREX',
  privacy_settings JSONB NOT NULL DEFAULT '{"profilePhoto":"everyone","bio":"everyone","lastSeen":"contacts","readReceipts":true}'::jsonb,
  pin_hash TEXT NOT NULL DEFAULT '',
  has_pin BOOLEAN NOT NULL DEFAULT false,
  failed_pin_attempts INT NOT NULL DEFAULT 0,
  pin_locked_until TIMESTAMPTZ,
  is_online BOOLEAN NOT NULL DEFAULT false,
  last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_email_lower ON users (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users (LOWER(username));
CREATE INDEX IF NOT EXISTS idx_users_role ON users (role);

-- 2. Server-Side Sessions (Opaque token SHA-256 hash stored, never raw token)
CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash TEXT UNIQUE NOT NULL,
  user_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  user_agent TEXT NOT NULL DEFAULT '',
  ip_address TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_uid ON sessions (user_uid);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at);

-- 3. Friend Requests
CREATE TABLE IF NOT EXISTS friend_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_id TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  receiver_id TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  sender_name TEXT NOT NULL DEFAULT '',
  sender_username TEXT NOT NULL DEFAULT '',
  sender_photo TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (sender_id, receiver_id)
);

CREATE INDEX IF NOT EXISTS idx_friend_requests_receiver ON friend_requests (receiver_id, status);
CREATE INDEX IF NOT EXISTS idx_friend_requests_sender ON friend_requests (sender_id, status);

-- 4. Friendships
CREATE TABLE IF NOT EXISTS friendships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_a TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  user_b TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_a, user_b)
);

CREATE INDEX IF NOT EXISTS idx_friendships_user_a ON friendships (user_a);
CREATE INDEX IF NOT EXISTS idx_friendships_user_b ON friendships (user_b);

-- 5. Conversations (Direct, Self, Personal Group, Private Group, Public Group)
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  is_group BOOLEAN NOT NULL DEFAULT false,
  is_personal_group BOOLEAN NOT NULL DEFAULT false,
  group_visibility TEXT NOT NULL DEFAULT 'private' CHECK (group_visibility IN ('public', 'private')),
  group_name TEXT,
  group_description TEXT NOT NULL DEFAULT '',
  group_photo TEXT NOT NULL DEFAULT '',
  owner_id TEXT,
  admin_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  participants JSONB NOT NULL DEFAULT '[]'::jsonb,
  participant_details JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_message_text TEXT,
  last_message_sender_id TEXT,
  last_message_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_conversations_participants_gin ON conversations USING GIN (participants);
CREATE INDEX IF NOT EXISTS idx_conversations_public_groups ON conversations (is_group, group_visibility, updated_at DESC);

-- 6. Per-User Conversation Preferences (Pin, Mute, Archive, Block, Read Timestamp)
CREATE TABLE IF NOT EXISTS conversation_user_prefs (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  is_pinned BOOLEAN NOT NULL DEFAULT false,
  is_muted BOOLEAN NOT NULL DEFAULT false,
  is_archived BOOLEAN NOT NULL DEFAULT false,
  is_blocked BOOLEAN NOT NULL DEFAULT false,
  force_unread BOOLEAN NOT NULL DEFAULT false,
  last_read_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (conversation_id, user_uid)
);

-- 7. Messages
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  media_type TEXT NOT NULL DEFAULT 'none' CHECK (media_type IN ('none', 'image', 'video', 'audio', 'file')),
  media_url TEXT,
  audio_duration INT,
  delivery_status TEXT NOT NULL DEFAULT 'sent' CHECK (delivery_status IN ('sent', 'delivered', 'read')),
  read_by JSONB NOT NULL DEFAULT '[]'::jsonb,
  reactions JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_edited BOOLEAN NOT NULL DEFAULT false,
  is_deleted BOOLEAN NOT NULL DEFAULT false,
  deleted_for JSONB NOT NULL DEFAULT '[]'::jsonb,
  deleted_for_everyone BOOLEAN NOT NULL DEFAULT false,
  reply_to_message_id TEXT,
  reply_to_text TEXT,
  once_voice_consumed_by JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages (conversation_id, created_at ASC);

-- 8. 24-Hour Status Stories
CREATE TABLE IF NOT EXISTS statuses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  user_name TEXT NOT NULL DEFAULT '',
  user_photo TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'text' CHECK (type IN ('text', 'image', 'video')),
  text TEXT NOT NULL DEFAULT '',
  media_url TEXT NOT NULL DEFAULT '',
  bg_color TEXT NOT NULL DEFAULT '#18181B',
  caption TEXT NOT NULL DEFAULT '',
  viewers JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_statuses_expires_at ON statuses (expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_statuses_user_id ON statuses (user_id);

-- 9. Uploaded Media Files Metadata (Files stored outside public source/dist on VPS disk)
CREATE TABLE IF NOT EXISTS media_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  uploader_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('chat', 'avatar', 'group', 'status', 'sticker')),
  conversation_id TEXT,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  disk_filename TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_media_files_uploader ON media_files (uploader_uid);
CREATE INDEX IF NOT EXISTS idx_media_files_conv ON media_files (conversation_id);

-- 10. Web Push Subscriptions & Pending Alerts (Self-hosted Service Worker polling)
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id BIGSERIAL PRIMARY KEY,
  user_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  endpoint TEXT UNIQUE NOT NULL,
  subscription_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_push_subs_uid ON push_subscriptions (user_uid);

CREATE TABLE IF NOT EXISTS pending_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  alert_type TEXT NOT NULL DEFAULT 'message',
  conversation_id TEXT,
  tag TEXT NOT NULL DEFAULT '',
  delivered BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pending_alerts_recipient ON pending_alerts (recipient_uid, delivered, created_at DESC);

-- 11. Application Settings (Managed via Admin Dashboard)
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO app_settings (key, value)
VALUES
  ('allow_registration', 'true'::jsonb),
  ('max_upload_mb', '25'::jsonb),
  ('site_announcement', '""'::jsonb),
  ('maintenance_mode', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- 12. Migration bookkeeping
CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
