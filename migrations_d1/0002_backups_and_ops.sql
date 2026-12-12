-- ============================================================================
-- ERROREX Cloudflare D1 Backup, Audit & Edge Rate-Limiting Schema (0002)
-- ============================================================================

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

INSERT OR IGNORE INTO app_settings (key, value)
VALUES
  ('cf_auto_backup_enabled', 'true'),
  ('cf_auto_backup_interval_hours', '6'),
  ('cf_mirror_media_on_upload', 'true');

INSERT OR IGNORE INTO schema_migrations (id) VALUES ('0002_backups_and_ops.sql');
