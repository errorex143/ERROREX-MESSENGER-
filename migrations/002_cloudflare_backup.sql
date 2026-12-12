-- ============================================================================
-- ERROREX Cloudflare Complete Backup Schema (Migration 002)
-- Tracks R2 + D1 backup snapshots, media mirror status, and backup policies
-- ============================================================================

ALTER TABLE media_files
  ADD COLUMN IF NOT EXISTS cf_r2_key TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS cf_backed_up_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_media_files_cf_pending
  ON media_files (cf_backed_up_at)
  WHERE cf_backed_up_at IS NULL;

CREATE TABLE IF NOT EXISTS cloudflare_backups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mode TEXT NOT NULL CHECK (mode IN ('r2', 'worker_d1_r2', 'both')),
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'partial', 'failed')),
  trigger_type TEXT NOT NULL DEFAULT 'manual' CHECK (trigger_type IN ('manual', 'scheduled', 'restore')),
  snapshot_key TEXT NOT NULL DEFAULT '',
  db_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  media_backed_up INT NOT NULL DEFAULT 0,
  media_skipped INT NOT NULL DEFAULT 0,
  total_bytes BIGINT NOT NULL DEFAULT 0,
  checksum_sha256 TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_cloudflare_backups_created
  ON cloudflare_backups (created_at DESC);

INSERT INTO app_settings (key, value)
VALUES
  ('cf_auto_backup_enabled', 'false'::jsonb),
  ('cf_auto_backup_interval_hours', '6'::jsonb),
  ('cf_mirror_media_on_upload', 'true'::jsonb)
ON CONFLICT (key) DO NOTHING;
