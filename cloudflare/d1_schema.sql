-- ============================================================================
-- ERROREX Unified Cloudflare D1 Schema (Production Reference)
-- Apply locally or remotely via:
--   npx wrangler d1 execute errorex-main-db --remote --file=./cloudflare/d1_schema.sql
-- ============================================================================

CREATE TABLE IF NOT EXISTS users (
  uid TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL DEFAULT '',
  password_reset_required INTEGER NOT NULL DEFAULT 0,
  auth_migration_source TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  is_permanent_owner INTEGER NOT NULL DEFAULT 0,
  is_banned INTEGER NOT NULL DEFAULT 0,
  photo_url TEXT NOT NULL DEFAULT '',
  bio TEXT NOT NULL DEFAULT 'Available on ERROREX',
  privacy_settings TEXT NOT NULL DEFAULT '{"profilePhoto":"everyone","bio":"everyone","lastSeen":"contacts","readReceipts":true}',
  pin_hash TEXT NOT NULL DEFAULT '',
  has_pin INTEGER NOT NULL DEFAULT 0,
  failed_pin_attempts INTEGER NOT NULL DEFAULT 0,
  pin_locked_until TEXT,
  is_online INTEGER NOT NULL DEFAULT 0,
  last_seen TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_users_email_nocase ON users (email COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_users_username_nocase ON users (username COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_users_role ON users (role);
CREATE INDEX IF NOT EXISTS idx_users_updated_at ON users (updated_at DESC);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  user_agent TEXT NOT NULL DEFAULT '',
  ip_address TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_uid ON sessions (user_uid);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY,
  user_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  issued_by TEXT NOT NULL DEFAULT 'system',
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_pw_reset_user ON password_reset_tokens (user_uid, created_at DESC);

CREATE TABLE IF NOT EXISTS friend_requests (
  id TEXT PRIMARY KEY,
  sender_id TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  receiver_id TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  sender_name TEXT NOT NULL DEFAULT '',
  sender_username TEXT NOT NULL DEFAULT '',
  sender_photo TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected', 'cancelled')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (sender_id, receiver_id)
);

CREATE INDEX IF NOT EXISTS idx_friend_requests_receiver ON friend_requests (receiver_id, status);
CREATE INDEX IF NOT EXISTS idx_friend_requests_sender ON friend_requests (sender_id, status);

CREATE TABLE IF NOT EXISTS friendships (
  id TEXT PRIMARY KEY,
  user_a TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  user_b TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_a, user_b)
);

CREATE INDEX IF NOT EXISTS idx_friendships_user_a ON friendships (user_a);
CREATE INDEX IF NOT EXISTS idx_friendships_user_b ON friendships (user_b);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  is_group INTEGER NOT NULL DEFAULT 0,
  is_personal_group INTEGER NOT NULL DEFAULT 0,
  group_visibility TEXT NOT NULL DEFAULT 'private' CHECK (group_visibility IN ('public', 'private')),
  group_name TEXT,
  group_description TEXT NOT NULL DEFAULT '',
  group_photo TEXT NOT NULL DEFAULT '',
  owner_id TEXT,
  admin_ids TEXT NOT NULL DEFAULT '[]',
  participants TEXT NOT NULL DEFAULT '[]',
  participant_details TEXT NOT NULL DEFAULT '{}',
  last_message_text TEXT,
  last_message_sender_id TEXT,
  last_message_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_conversations_public_groups ON conversations (is_group, group_visibility, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations (updated_at DESC);

CREATE TABLE IF NOT EXISTS conversation_user_prefs (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  is_pinned INTEGER NOT NULL DEFAULT 0,
  is_muted INTEGER NOT NULL DEFAULT 0,
  is_archived INTEGER NOT NULL DEFAULT 0,
  is_blocked INTEGER NOT NULL DEFAULT 0,
  force_unread INTEGER NOT NULL DEFAULT 0,
  last_read_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (conversation_id, user_uid)
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  media_type TEXT NOT NULL DEFAULT 'none' CHECK (media_type IN ('none', 'image', 'video', 'audio', 'file')),
  media_url TEXT,
  audio_duration INTEGER,
  delivery_status TEXT NOT NULL DEFAULT 'sent' CHECK (delivery_status IN ('sent', 'delivered', 'read')),
  read_by TEXT NOT NULL DEFAULT '[]',
  reactions TEXT NOT NULL DEFAULT '{}',
  is_edited INTEGER NOT NULL DEFAULT 0,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  deleted_for TEXT NOT NULL DEFAULT '[]',
  deleted_for_everyone INTEGER NOT NULL DEFAULT 0,
  reply_to_message_id TEXT,
  reply_to_text TEXT,
  once_voice_consumed_by TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages (conversation_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_messages_conv_created_desc ON messages (conversation_id, created_at DESC);

CREATE TABLE IF NOT EXISTS statuses (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  user_name TEXT NOT NULL DEFAULT '',
  user_photo TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'text' CHECK (type IN ('text', 'image', 'video')),
  text TEXT NOT NULL DEFAULT '',
  media_url TEXT NOT NULL DEFAULT '',
  bg_color TEXT NOT NULL DEFAULT '#18181B',
  caption TEXT NOT NULL DEFAULT '',
  viewers TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_statuses_expires_at ON statuses (expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_statuses_user_id ON statuses (user_id);

CREATE TABLE IF NOT EXISTS media_files (
  id TEXT PRIMARY KEY,
  uploader_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('chat', 'avatar', 'group', 'status', 'sticker')),
  conversation_id TEXT,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  disk_filename TEXT NOT NULL,
  cf_r2_key TEXT NOT NULL DEFAULT '',
  cf_backed_up_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_media_files_uploader ON media_files (uploader_uid);
CREATE INDEX IF NOT EXISTS idx_media_files_conv ON media_files (conversation_id);
CREATE INDEX IF NOT EXISTS idx_media_files_r2_key ON media_files (cf_r2_key);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  subscription_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_push_subs_uid ON push_subscriptions (user_uid);

CREATE TABLE IF NOT EXISTS pending_alerts (
  id TEXT PRIMARY KEY,
  recipient_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  alert_type TEXT NOT NULL DEFAULT 'message',
  conversation_id TEXT,
  tag TEXT NOT NULL DEFAULT '',
  delivered INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_pending_alerts_recipient ON pending_alerts (recipient_uid, delivered, created_at DESC);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO app_settings (key, value)
VALUES
  ('allow_registration', 'true'),
  ('max_upload_mb', '25'),
  ('site_announcement', '""'),
  ('maintenance_mode', 'false'),
  ('cf_auto_backup_enabled', 'true'),
  ('cf_auto_backup_interval_hours', '6'),
  ('cf_mirror_media_on_upload', 'true');

CREATE TABLE IF NOT EXISTS cloudflare_backups (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('r2', 'worker_d1_r2', 'both')),
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'partial', 'failed')),
  trigger_type TEXT NOT NULL DEFAULT 'manual' CHECK (trigger_type IN ('manual', 'scheduled', 'restore')),
  snapshot_key TEXT NOT NULL DEFAULT '',
  db_counts TEXT NOT NULL DEFAULT '{}',
  media_backed_up INTEGER NOT NULL DEFAULT 0,
  media_skipped INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  checksum_sha256 TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_cloudflare_backups_created ON cloudflare_backups (created_at DESC);

CREATE TABLE IF NOT EXISTS backup_manifests (
  id TEXT PRIMARY KEY,
  snapshot_key TEXT NOT NULL,
  counts_json TEXT NOT NULL,
  exported_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_backup_manifests_created ON backup_manifests (created_at DESC);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  reset_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits (reset_at);

CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO schema_migrations (id) VALUES ('0001_init.sql'), ('0002_backups_and_ops.sql');
