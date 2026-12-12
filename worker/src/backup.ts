import { decryptBackupJson, encryptBackupJson, sha256Hex } from './crypto';
import { getAppSettingsMap, runD1Batch, safeJsonParse } from './db';
import { getEffectiveEncryptionSecret } from './security';
import type { Env } from './types';

export interface SnapshotPayload {
  version: string;
  exportedAt: string;
  source: string;
  counts: Record<string, number>;
  tables: {
    users: any[];
    friend_requests: any[];
    friendships: any[];
    conversations: any[];
    conversation_user_prefs: any[];
    messages: any[];
    statuses: any[];
    media_files: any[];
    push_subscriptions: any[];
    app_settings: any[];
  };
}

let backupRunInProgress = false;

export async function buildFullDatabaseSnapshot(db: D1Database): Promise<SnapshotPayload> {
  const [
    usersRes,
    frRes,
    fsRes,
    convsRes,
    prefsRes,
    msgsRes,
    statusesRes,
    mediaRes,
    pushRes,
    settingsRes
  ] = await Promise.all([
    db.prepare('SELECT * FROM users ORDER BY created_at ASC').all(),
    db.prepare('SELECT * FROM friend_requests ORDER BY created_at ASC').all(),
    db.prepare('SELECT * FROM friendships ORDER BY created_at ASC').all(),
    db.prepare('SELECT * FROM conversations ORDER BY created_at ASC').all(),
    db.prepare('SELECT * FROM conversation_user_prefs ORDER BY updated_at ASC').all(),
    db.prepare('SELECT * FROM messages ORDER BY created_at ASC').all(),
    db.prepare('SELECT * FROM statuses ORDER BY created_at ASC').all(),
    db.prepare('SELECT * FROM media_files ORDER BY created_at ASC').all(),
    db.prepare('SELECT * FROM push_subscriptions ORDER BY id ASC').all(),
    db.prepare('SELECT * FROM app_settings ORDER BY key ASC').all()
  ]);

  const users = (usersRes.results || []).map((u: any) => ({
    ...u,
    is_permanent_owner: Boolean(u.is_permanent_owner),
    is_banned: Boolean(u.is_banned),
    has_pin: Boolean(u.has_pin),
    is_online: Boolean(u.is_online),
    privacy_settings: safeJsonParse(u.privacy_settings, {})
  }));

  const conversations = (convsRes.results || []).map((c: any) => ({
    ...c,
    is_group: Boolean(c.is_group),
    is_personal_group: Boolean(c.is_personal_group),
    admin_ids: safeJsonParse(c.admin_ids, []),
    participants: safeJsonParse(c.participants, []),
    participant_details: safeJsonParse(c.participant_details, {})
  }));

  const prefs = (prefsRes.results || []).map((p: any) => ({
    ...p,
    is_pinned: Boolean(p.is_pinned),
    is_muted: Boolean(p.is_muted),
    is_archived: Boolean(p.is_archived),
    is_blocked: Boolean(p.is_blocked),
    force_unread: Boolean(p.force_unread)
  }));

  const messages = (msgsRes.results || []).map((m: any) => ({
    ...m,
    read_by: safeJsonParse(m.read_by, []),
    reactions: safeJsonParse(m.reactions, {}),
    is_edited: Boolean(m.is_edited),
    is_deleted: Boolean(m.is_deleted),
    deleted_for: safeJsonParse(m.deleted_for, []),
    deleted_for_everyone: Boolean(m.deleted_for_everyone),
    once_voice_consumed_by: safeJsonParse(m.once_voice_consumed_by, [])
  }));

  const statuses = (statusesRes.results || []).map((s: any) => ({
    ...s,
    viewers: safeJsonParse(s.viewers, [])
  }));

  const push_subscriptions = (pushRes.results || []).map((ps: any) => ({
    ...ps,
    subscription_json: safeJsonParse(ps.subscription_json, {})
  }));

  const app_settings = (settingsRes.results || [])
    .filter((s: any) => s.key !== 'vapid_keys_jwk')
    .map((s: any) => ({
      ...s,
      value: safeJsonParse(s.value, s.value)
    }));

  const friend_requests = frRes.results || [];
  const friendships = fsRes.results || [];
  const media_files = mediaRes.results || [];

  return {
    version: 'errorex-cloudflare-backup-v2',
    exportedAt: new Date().toISOString(),
    source: 'cloudflare-d1-r2',
    counts: {
      users: users.length,
      friend_requests: friend_requests.length,
      friendships: friendships.length,
      conversations: conversations.length,
      conversation_user_prefs: prefs.length,
      messages: messages.length,
      statuses: statuses.length,
      media_files: media_files.length,
      push_subscriptions: push_subscriptions.length,
      app_settings: app_settings.length
    },
    tables: {
      users,
      friend_requests,
      friendships,
      conversations,
      conversation_user_prefs: prefs,
      messages,
      statuses,
      media_files,
      push_subscriptions,
      app_settings
    }
  };
}

export async function runCompleteCloudflareBackup(
  env: Env,
  triggerType: 'manual' | 'scheduled' = 'manual',
  createdBy: string | null = null
) {
  if (backupRunInProgress) {
    throw new Error('A Cloudflare backup is already running.');
  }
  backupRunInProgress = true;
  const runId = crypto.randomUUID();
  const startedAt = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO cloudflare_backups (id, mode, status, trigger_type, created_by, created_at)
     VALUES (?1, 'both', 'running', ?2, ?3, ?4)`
  )
    .bind(runId, triggerType, createdBy, startedAt)
    .run();

  try {
    // 1. Verify R2 presence for any media rows missing cf_backed_up_at
    const mediaRowsRes = await env.DB.prepare(
      'SELECT id, disk_filename, size_bytes, cf_r2_key, cf_backed_up_at FROM media_files ORDER BY created_at ASC'
    ).all<{
      id: string;
      disk_filename: string;
      size_bytes: number;
      cf_r2_key: string;
      cf_backed_up_at: string | null;
    }>();

    let mediaVerified = 0;
    let mediaSkipped = 0;
    let totalBytes = 0;
    const markUpdates: D1PreparedStatement[] = [];
    const nowIso = new Date().toISOString();

    for (const mf of mediaRowsRes.results || []) {
      const key = mf.cf_r2_key || `media/${mf.id}/${mf.disk_filename}`;
      totalBytes += Number(mf.size_bytes || 0);
      if (!mf.cf_backed_up_at) {
        const head = await env.BUCKET.head(key).catch(() => null);
        if (head) {
          mediaVerified += 1;
          markUpdates.push(
            env.DB.prepare(
              'UPDATE media_files SET cf_r2_key = ?1, cf_backed_up_at = ?2 WHERE id = ?3'
            ).bind(key, nowIso, mf.id)
          );
        } else {
          mediaSkipped += 1;
        }
      } else {
        mediaVerified += 1;
      }
    }
    await runD1Batch(env.DB, markUpdates);

    // 2. Build encrypted D1 snapshot & store in private R2
    const snapshot = await buildFullDatabaseSnapshot(env.DB);
    const encSecret = getEffectiveEncryptionSecret(env);
    const { envelopeJson, plaintextSha256 } = await encryptBackupJson(snapshot, encSecret);
    const encBytes = new TextEncoder().encode(envelopeJson);
    totalBytes += encBytes.byteLength;

    const tsSlug = new Date().toISOString().replace(/[:.]/g, '-');
    const snapshotKey = `snapshots/errorex-full-${tsSlug}.enc.json`;

    await env.BUCKET.put(snapshotKey, envelopeJson, {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { sha256: plaintextSha256, version: snapshot.version }
    });
    await env.BUCKET.put('snapshots/latest.enc.json', envelopeJson, {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { sha256: plaintextSha256, sourceKey: snapshotKey }
    });

    const completedAt = new Date().toISOString();
    const status = mediaSkipped > 0 ? 'partial' : 'completed';

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO backup_manifests (id, snapshot_key, counts_json, exported_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`
      ).bind(
        runId,
        snapshotKey,
        JSON.stringify(snapshot.counts),
        snapshot.exportedAt,
        completedAt
      ),
      env.DB.prepare(
        `UPDATE cloudflare_backups
         SET status = ?1, snapshot_key = ?2, db_counts = ?3, media_backed_up = ?4,
             media_skipped = ?5, total_bytes = ?6, checksum_sha256 = ?7, completed_at = ?8
         WHERE id = ?9`
      ).bind(
        status,
        snapshotKey,
        JSON.stringify(snapshot.counts),
        mediaVerified,
        mediaSkipped,
        totalBytes,
        plaintextSha256,
        completedAt,
        runId
      )
    ]);

    return {
      id: runId,
      mode: 'both',
      status,
      triggerType,
      snapshotKey,
      dbCounts: snapshot.counts,
      mediaBackedUp: mediaVerified,
      mediaSkipped,
      totalBytes,
      checksumSha256: plaintextSha256,
      errorMessage: '',
      createdAt: startedAt,
      completedAt
    };
  } catch (err: any) {
    await env.DB.prepare(
      `UPDATE cloudflare_backups SET status = 'failed', error_message = ?1, completed_at = ?2 WHERE id = ?3`
    )
      .bind(String(err?.message || 'Backup failed'), new Date().toISOString(), runId)
      .run()
      .catch(() => {});
    throw err;
  } finally {
    backupRunInProgress = false;
  }
}

export async function listCloudflareSnapshots(env: Env) {
  const listed = await env.BUCKET.list({ prefix: 'snapshots/', limit: 50 });
  return listed.objects
    .map(obj => ({
      key: obj.key,
      size: obj.size,
      lastModified: obj.uploaded.toISOString(),
      source: 'r2'
    }))
    .sort((a, b) => b.lastModified.localeCompare(a.lastModified));
}

export async function testCloudflareHealth(env: Env) {
  let d1Ok = false;
  let d1Msg = 'D1 check pending';
  try {
    await env.DB.prepare('SELECT 1 AS ok').first();
    d1Ok = true;
    d1Msg = 'Connected cleanly to Cloudflare D1 (errorex-main-db).';
  } catch (err: any) {
    d1Msg = err?.message || 'D1 query failed.';
  }

  let r2Ok = false;
  let r2Msg = 'R2 check pending';
  let snapshotCount = 0;
  try {
    const listed = await env.BUCKET.list({ prefix: 'snapshots/', limit: 25 });
    r2Ok = true;
    snapshotCount = listed.objects.length;
    r2Msg = `Connected cleanly to private R2 bucket (errorex-storage, ${snapshotCount} snapshot(s)).`;
  } catch (err: any) {
    r2Msg = err?.message || 'R2 bucket check failed.';
  }

  let doOk = false;
  try {
    const id = env.REALTIME_HUB.idFromName('global');
    const res = await env.REALTIME_HUB.get(id).fetch('https://realtime-hub/internal/online');
    doOk = res.ok;
  } catch {
    doOk = false;
  }

  return {
    r2: {
      configured: true,
      ok: r2Ok,
      message: r2Msg,
      snapshotCount
    },
    worker: {
      configured: true,
      ok: d1Ok && doOk,
      message: d1Ok
        ? `${d1Msg} Durable Objects RealtimeHub ${doOk ? 'online' : 'degraded'}.`
        : d1Msg
    }
  };
}

export async function getCloudflareOverview(env: Env) {
  const settings = await getAppSettingsMap(env.DB);
  const [mediaAgg, historyRes] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN cf_backed_up_at IS NOT NULL THEN 1 ELSE 0 END) AS backed_up,
              COALESCE(SUM(size_bytes), 0) AS total_bytes
       FROM media_files`
    ).first<{ total: number; backed_up: number; total_bytes: number }>(),
    env.DB.prepare(
      `SELECT * FROM cloudflare_backups ORDER BY created_at DESC LIMIT 20`
    ).all<any>()
  ]);

  const total = Number(mediaAgg?.total || 0);
  const backedUp = Number(mediaAgg?.backed_up || 0);

  return {
    config: {
      r2Configured: true,
      workerConfigured: true,
      anyConfigured: true,
      r2Bucket: 'errorex-storage',
      r2EndpointHost: 'Native R2 Binding (Private)',
      workerHost: 'Cloudflare Workers + D1 + DO'
    },
    isRunning: backupRunInProgress,
    mediaStats: {
      total,
      backedUp,
      pending: Math.max(0, total - backedUp),
      totalBytes: Number(mediaAgg?.total_bytes || 0)
    },
    policy: {
      cf_auto_backup_enabled: settings.cf_auto_backup_enabled !== false,
      cf_auto_backup_interval_hours: Number(settings.cf_auto_backup_interval_hours || 6),
      cf_mirror_media_on_upload: settings.cf_mirror_media_on_upload !== false
    },
    history: (historyRes.results || []).map((row: any) => ({
      id: row.id,
      mode: row.mode,
      status: row.status,
      triggerType: row.trigger_type,
      snapshotKey: row.snapshot_key || '',
      dbCounts: safeJsonParse(row.db_counts, {}),
      mediaBackedUp: Number(row.media_backed_up || 0),
      mediaSkipped: Number(row.media_skipped || 0),
      totalBytes: Number(row.total_bytes || 0),
      checksumSha256: row.checksum_sha256 || '',
      errorMessage: row.error_message || '',
      createdAt: row.created_at,
      completedAt: row.completed_at || null
    }))
  };
}

export async function restoreFromCloudflareSnapshot(
  env: Env,
  snapshotKey: string,
  adminUid: string
) {
  if (!snapshotKey || !snapshotKey.startsWith('snapshots/') || snapshotKey.includes('..')) {
    throw new Error('Invalid snapshot key.');
  }

  const obj = await env.BUCKET.get(snapshotKey);
  if (!obj) {
    throw new Error('Snapshot not found in R2 storage.');
  }
  const rawText = await obj.text();
  const { data: snapshot, sha256 } = await decryptBackupJson<SnapshotPayload>(
    rawText,
    getEffectiveEncryptionSecret(env)
  );

  const tables = snapshot?.tables;
  if (!tables || !Array.isArray(tables.users) || tables.users.length === 0) {
    throw new Error('Snapshot payload is empty or invalid (missing users).');
  }

  const runId = crypto.randomUUID();
  const startedAt = new Date().toISOString();

  // Order deletes children -> parents; inserts parents -> children
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare('DELETE FROM pending_alerts'),
    env.DB.prepare('DELETE FROM push_subscriptions'),
    env.DB.prepare('DELETE FROM messages'),
    env.DB.prepare('DELETE FROM conversation_user_prefs'),
    env.DB.prepare('DELETE FROM statuses'),
    env.DB.prepare('DELETE FROM friend_requests'),
    env.DB.prepare('DELETE FROM friendships'),
    env.DB.prepare('DELETE FROM media_files'),
    env.DB.prepare('DELETE FROM conversations'),
    env.DB.prepare('DELETE FROM users')
  ];

  for (const u of tables.users || []) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO users (
          uid, email, username, display_name, password_hash, password_reset_required, auth_migration_source,
          role, is_permanent_owner, is_banned, photo_url, bio, privacy_settings,
          pin_hash, has_pin, failed_pin_attempts, pin_locked_until, is_online, last_seen, created_at, updated_at
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21)`
      ).bind(
        u.uid,
        u.email || '',
        u.username || '',
        u.display_name || 'Member',
        u.password_hash || '',
        u.password_reset_required ? 1 : 0,
        u.auth_migration_source || '',
        u.role === 'admin' ? 'admin' : 'member',
        u.is_permanent_owner ? 1 : 0,
        u.is_banned ? 1 : 0,
        u.photo_url || '',
        u.bio || 'Available on ERROREX',
        typeof u.privacy_settings === 'string'
          ? u.privacy_settings
          : JSON.stringify(u.privacy_settings || {}),
        u.pin_hash || '',
        u.has_pin ? 1 : 0,
        Number(u.failed_pin_attempts || 0),
        u.pin_locked_until || null,
        u.is_online ? 1 : 0,
        u.last_seen || startedAt,
        u.created_at || startedAt,
        u.updated_at || startedAt
      )
    );
  }

  for (const fr of tables.friend_requests || []) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO friend_requests (id, sender_id, receiver_id, sender_name, sender_username, sender_photo, status, created_at, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)`
      ).bind(
        fr.id,
        fr.sender_id,
        fr.receiver_id,
        fr.sender_name || '',
        fr.sender_username || '',
        fr.sender_photo || '',
        fr.status || 'pending',
        fr.created_at || startedAt,
        fr.updated_at || startedAt
      )
    );
  }

  for (const f of tables.friendships || []) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO friendships (id, user_a, user_b, created_at, updated_at) VALUES (?1,?2,?3,?4,?5)`
      ).bind(f.id, f.user_a, f.user_b, f.created_at || startedAt, f.updated_at || f.created_at || startedAt)
    );
  }

  for (const c of tables.conversations || []) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO conversations (
          id, is_group, is_personal_group, group_visibility, group_name, group_description, group_photo,
          owner_id, admin_ids, participants, participant_details,
          last_message_text, last_message_sender_id, last_message_at, created_at, updated_at
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)`
      ).bind(
        c.id,
        c.is_group ? 1 : 0,
        c.is_personal_group ? 1 : 0,
        c.group_visibility === 'public' ? 'public' : 'private',
        c.group_name || null,
        c.group_description || '',
        c.group_photo || '',
        c.owner_id || null,
        typeof c.admin_ids === 'string' ? c.admin_ids : JSON.stringify(c.admin_ids || []),
        typeof c.participants === 'string' ? c.participants : JSON.stringify(c.participants || []),
        typeof c.participant_details === 'string'
          ? c.participant_details
          : JSON.stringify(c.participant_details || {}),
        c.last_message_text || '',
        c.last_message_sender_id || null,
        c.last_message_at || startedAt,
        c.created_at || startedAt,
        c.updated_at || startedAt
      )
    );
  }

  for (const p of tables.conversation_user_prefs || []) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO conversation_user_prefs (conversation_id, user_uid, is_pinned, is_muted, is_archived, is_blocked, force_unread, last_read_at, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)`
      ).bind(
        p.conversation_id,
        p.user_uid,
        p.is_pinned ? 1 : 0,
        p.is_muted ? 1 : 0,
        p.is_archived ? 1 : 0,
        p.is_blocked ? 1 : 0,
        p.force_unread ? 1 : 0,
        p.last_read_at || null,
        p.updated_at || startedAt
      )
    );
  }

  for (const m of tables.messages || []) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO messages (
          id, conversation_id, sender_id, sender_name, text, media_type, media_url, audio_duration,
          delivery_status, read_by, reactions, is_edited, is_deleted, deleted_for, deleted_for_everyone,
          reply_to_message_id, reply_to_text, once_voice_consumed_by, created_at, updated_at
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20)`
      ).bind(
        m.id,
        m.conversation_id,
        m.sender_id,
        m.sender_name || 'Member',
        m.text || '',
        m.media_type || 'none',
        m.media_url || null,
        m.audio_duration ?? null,
        m.delivery_status || 'sent',
        typeof m.read_by === 'string' ? m.read_by : JSON.stringify(m.read_by || []),
        typeof m.reactions === 'string' ? m.reactions : JSON.stringify(m.reactions || {}),
        m.is_edited ? 1 : 0,
        m.is_deleted ? 1 : 0,
        typeof m.deleted_for === 'string' ? m.deleted_for : JSON.stringify(m.deleted_for || []),
        m.deleted_for_everyone ? 1 : 0,
        m.reply_to_message_id || null,
        m.reply_to_text || null,
        typeof m.once_voice_consumed_by === 'string'
          ? m.once_voice_consumed_by
          : JSON.stringify(m.once_voice_consumed_by || []),
        m.created_at || startedAt,
        m.updated_at || startedAt
      )
    );
  }

  for (const s of tables.statuses || []) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO statuses (id, user_id, user_name, user_photo, type, text, media_url, bg_color, caption, viewers, created_at, updated_at, expires_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)`
      ).bind(
        s.id,
        s.user_id,
        s.user_name || '',
        s.user_photo || '',
        s.type || 'text',
        s.text || '',
        s.media_url || '',
        s.bg_color || '#18181B',
        s.caption || '',
        typeof s.viewers === 'string' ? s.viewers : JSON.stringify(s.viewers || []),
        s.created_at || startedAt,
        s.updated_at || s.created_at || startedAt,
        s.expires_at || startedAt
      )
    );
  }

  let restoredMediaCount = 0;
  for (const mf of tables.media_files || []) {
    const r2Key = mf.cf_r2_key || `media/${mf.id}/${mf.disk_filename}`;
    const head = await env.BUCKET.head(r2Key).catch(() => null);
    if (head) restoredMediaCount += 1;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO media_files (id, uploader_uid, scope, conversation_id, original_name, mime_type, size_bytes, disk_filename, cf_r2_key, cf_backed_up_at, created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)`
      ).bind(
        mf.id,
        mf.uploader_uid,
        mf.scope || 'chat',
        mf.conversation_id || null,
        mf.original_name || '',
        mf.mime_type || 'application/octet-stream',
        Number(mf.size_bytes || 0),
        mf.disk_filename || '',
        r2Key,
        head ? startedAt : mf.cf_backed_up_at || null,
        mf.created_at || startedAt
      )
    );
  }

  for (const ps of tables.push_subscriptions || []) {
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO push_subscriptions (user_uid, endpoint, subscription_json, updated_at)
         VALUES (?1,?2,?3,?4)`
      ).bind(
        ps.user_uid,
        ps.endpoint,
        typeof ps.subscription_json === 'string'
          ? ps.subscription_json
          : JSON.stringify(ps.subscription_json || {}),
        ps.updated_at || startedAt
      )
    );
  }

  for (const as of tables.app_settings || []) {
    if (!as.key || as.key === 'vapid_keys_jwk') continue;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES (?1,?2,?3)
         ON CONFLICT(key) DO UPDATE SET value = ?2, updated_at = ?3`
      ).bind(as.key, JSON.stringify(as.value), startedAt)
    );
  }

  const completedAt = new Date().toISOString();
  stmts.push(
    env.DB.prepare(
      `INSERT INTO cloudflare_backups (id, mode, status, trigger_type, snapshot_key, db_counts, media_backed_up, media_skipped, total_bytes, checksum_sha256, created_by, created_at, completed_at)
       VALUES (?1,'both','completed','restore',?2,?3,?4,0,?5,?6,?7,?8,?9)`
    ).bind(
      runId,
      snapshotKey,
      JSON.stringify(snapshot.counts || {}),
      restoredMediaCount,
      rawText.length,
      sha256,
      adminUid,
      startedAt,
      completedAt
    )
  );

  await runD1Batch(env.DB, stmts);

  return {
    success: true,
    snapshotKey,
    restoredMediaCount,
    counts: snapshot.counts || {},
    checksumSha256: sha256
  };
}

export async function handleScheduledCloudflareBackup(env: Env): Promise<void> {
  const settings = await getAppSettingsMap(env.DB);
  if (settings.cf_auto_backup_enabled === false) return;

  const intervalHours = Math.max(1, Number(settings.cf_auto_backup_interval_hours || 6));
  const lastRun = await env.DB.prepare(
    `SELECT created_at FROM cloudflare_backups
     WHERE trigger_type IN ('manual', 'scheduled') AND status IN ('completed', 'partial')
     ORDER BY created_at DESC LIMIT 1`
  )
    .first<{ created_at: string }>()
    .catch(() => null);

  if (lastRun?.created_at) {
    const elapsedMs = Date.now() - new Date(lastRun.created_at).getTime();
    if (elapsedMs < intervalHours * 3600 * 1000 - 60000) {
      return;
    }
  }

  await runCompleteCloudflareBackup(env, 'scheduled', null);
}

export async function computeSnapshotSha256(snapshot: SnapshotPayload): Promise<string> {
  return sha256Hex(JSON.stringify(snapshot));
}
