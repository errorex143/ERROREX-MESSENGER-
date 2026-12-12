#!/usr/bin/env npx tsx
/**
 * ERROREX Legacy Data Exporter (Supabase / PostgreSQL JSON / Express Backup Archive -> Cloudflare D1/R2 Bundle)
 *
 * Zero external DB SDK dependencies required at runtime. Accepts:
 *  - Exported archive JSON (from Admin Dashboard Export / previous /api/admin/cloudflare/export-archive)
 *  - Per-table JSON or NDJSON dumps placed in a directory (e.g. from `psql -c "\copy (SELECT row_to_json(t)) TO ..."` or Supabase SQL Editor JSON export)
 *  - Optional local uploads folder (--media-dir ./uploads) for binary R2 upload manifest
 *
 * Usage:
 *   npx tsx scripts/export-legacy-db.ts --input ./legacy-export.json --media-dir ./uploads --out ./tmp/cf-migration
 *   npx tsx scripts/export-legacy-db.ts --tables-dir ./pg-json-dump --media-dir ./uploads --out ./tmp/cf-migration
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

interface ExportArgs {
  input?: string;
  tablesDir?: string;
  mediaDir?: string;
  outDir: string;
  source: string;
}

function parseArgs(argv: string[]): ExportArgs {
  const getFlag = (name: string): string | undefined => {
    const idx = argv.indexOf(`--${name}`);
    if (idx !== -1 && argv[idx + 1]) return argv[idx + 1];
    const eq = argv.find(a => a.startsWith(`--${name}=`));
    return eq ? eq.slice(name.length + 3) : undefined;
  };

  return {
    input: getFlag('input'),
    tablesDir: getFlag('tables-dir'),
    mediaDir: getFlag('media-dir'),
    outDir: getFlag('out') || './tmp/cf-migration',
    source: getFlag('source') || 'postgres-legacy'
  };
}

function safeJson(val: unknown, fallback: unknown): unknown {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return fallback;
    try {
      return JSON.parse(trimmed);
    } catch {
      return fallback;
    }
  }
  return val;
}

function toIso(val: unknown, fallback?: string): string {
  if (!val) return fallback || new Date().toISOString();
  const d = new Date(String(val));
  return Number.isNaN(d.getTime()) ? fallback || new Date().toISOString() : d.toISOString();
}

function loadTableFile(dir: string, tableName: string): any[] {
  const jsonPath = path.join(dir, `${tableName}.json`);
  if (fs.existsSync(jsonPath)) {
    const raw = fs.readFileSync(jsonPath, 'utf8').trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed.rows)) return parsed.rows;
    if (Array.isArray(parsed.data)) return parsed.data;
    return [];
  }

  const ndjsonPath = path.join(dir, `${tableName}.ndjson`);
  if (fs.existsSync(ndjsonPath)) {
    const lines = fs
      .readFileSync(ndjsonPath, 'utf8')
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean);
    return lines.map(l => JSON.parse(l));
  }

  return [];
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.input && !args.tablesDir) {
    console.error(
      'ERROREX Legacy Exporter\n' +
        'Usage:\n' +
        '  npx tsx scripts/export-legacy-db.ts --input <archive.json> [--media-dir <uploads>] [--out ./tmp/cf-migration]\n' +
        '  npx tsx scripts/export-legacy-db.ts --tables-dir <dir-of-table-json> [--media-dir <uploads>] [--out ./tmp/cf-migration]'
    );
    process.exit(1);
  }

  let rawTables: Record<string, any[]> = {};

  if (args.input) {
    const rawText = fs.readFileSync(path.resolve(args.input), 'utf8');
    const parsed = JSON.parse(rawText);
    rawTables = parsed.tables ? parsed.tables : parsed;
  } else if (args.tablesDir) {
    const dir = path.resolve(args.tablesDir);
    const tableNames = [
      'users',
      'friend_requests',
      'friendships',
      'conversations',
      'conversation_user_prefs',
      'messages',
      'statuses',
      'media_files',
      'push_subscriptions',
      'pending_alerts',
      'app_settings',
      'cloudflare_backups'
    ];
    for (const t of tableNames) {
      rawTables[t] = loadTableFile(dir, t);
    }
  }

  const users = (rawTables.users || []).map((u: any) => {
    const hash = String(u.password_hash || '');
    const isPbkdf2 = hash.startsWith('pbkdf2_sha256$');
    const pinHash = String(u.pin_hash || '');
    const pinIsPbkdf2 = !pinHash || pinHash.startsWith('pbkdf2_sha256$');
    return {
      uid: String(u.uid || u.id),
      email: String(u.email || '').trim().toLowerCase(),
      username: String(u.username || '').trim().toLowerCase(),
      display_name: String(u.display_name || u.username || 'Member'),
      password_hash: isPbkdf2 ? hash : '',
      password_reset_required: isPbkdf2 ? Number(u.password_reset_required ? 1 : 0) : 1,
      auth_migration_source: isPbkdf2 ? String(u.auth_migration_source || 'native') : args.source,
      role: u.role === 'admin' ? 'admin' : 'member',
      is_permanent_owner: u.is_permanent_owner || u.role === 'admin' ? 1 : 0,
      is_banned: u.is_banned ? 1 : 0,
      pin_hash: pinIsPbkdf2 ? pinHash : '',
      has_pin: pinIsPbkdf2 && Boolean(u.has_pin || pinHash) ? 1 : 0,
      failed_pin_attempts: Number(u.failed_pin_attempts || 0),
      pin_locked_until: u.pin_locked_until ? toIso(u.pin_locked_until) : null,
      photo_url: String(u.photo_url || ''),
      bio: String(u.bio || 'Available on ERROREX'),
      privacy_settings: JSON.stringify(
        safeJson(u.privacy_settings, {
          profilePhoto: 'everyone',
          bio: 'everyone',
          lastSeen: 'contacts',
          readReceipts: true
        })
      ),
      is_online: 0,
      last_seen: toIso(u.last_seen),
      created_at: toIso(u.created_at),
      updated_at: toIso(u.updated_at)
    };
  });

  const userUidSet = new Set(users.map(u => u.uid));

  const friend_requests = (rawTables.friend_requests || [])
    .filter((fr: any) => userUidSet.has(String(fr.sender_id)) && userUidSet.has(String(fr.receiver_id)))
    .map((fr: any) => ({
      id: String(fr.id),
      sender_id: String(fr.sender_id),
      sender_name: String(fr.sender_name || ''),
      sender_username: String(fr.sender_username || ''),
      sender_photo: String(fr.sender_photo || ''),
      receiver_id: String(fr.receiver_id),
      receiver_name: String(fr.receiver_name || ''),
      receiver_username: String(fr.receiver_username || ''),
      receiver_photo: String(fr.receiver_photo || ''),
      status: ['pending', 'accepted', 'rejected', 'cancelled'].includes(fr.status) ? fr.status : 'pending',
      created_at: toIso(fr.created_at),
      updated_at: toIso(fr.updated_at)
    }));

  const friendships = (rawTables.friendships || [])
    .filter((fsRow: any) => userUidSet.has(String(fsRow.user_a)) && userUidSet.has(String(fsRow.user_b)))
    .map((fsRow: any) => {
      const pair = [String(fsRow.user_a), String(fsRow.user_b)].sort();
      return {
        id: String(fsRow.id || `${pair[0]}_${pair[1]}`),
        user_a: pair[0],
        user_b: pair[1],
        created_at: toIso(fsRow.created_at),
        updated_at: toIso(fsRow.updated_at)
      };
    });

  const conversations = (rawTables.conversations || []).map((c: any) => ({
    id: String(c.id),
    is_group: c.is_group ? 1 : 0,
    is_personal_group: c.is_personal_group ? 1 : 0,
    group_visibility: c.group_visibility === 'public' ? 'public' : 'private',
    group_name: c.group_name ?? null,
    group_description: c.group_description ?? null,
    group_photo: c.group_photo ?? null,
    owner_id: c.owner_id ?? null,
    admin_ids: JSON.stringify(safeJson(c.admin_ids, [])),
    participants: JSON.stringify(safeJson(c.participants, [])),
    participant_details: JSON.stringify(safeJson(c.participant_details, {})),
    last_message_text: String(c.last_message_text || ''),
    last_message_sender_id: c.last_message_sender_id ?? null,
    last_message_at: c.last_message_at ? toIso(c.last_message_at) : null,
    created_at: toIso(c.created_at),
    updated_at: toIso(c.updated_at)
  }));

  const convIdSet = new Set(conversations.map(c => c.id));

  const conversation_user_prefs = (rawTables.conversation_user_prefs || [])
    .filter((p: any) => convIdSet.has(String(p.conversation_id)) && userUidSet.has(String(p.user_uid)))
    .map((p: any) => ({
      conversation_id: String(p.conversation_id),
      user_uid: String(p.user_uid),
      is_pinned: p.is_pinned ? 1 : 0,
      is_muted: p.is_muted ? 1 : 0,
      is_archived: p.is_archived ? 1 : 0,
      is_blocked: p.is_blocked ? 1 : 0,
      force_unread: p.force_unread ? 1 : 0,
      last_read_at: p.last_read_at ? toIso(p.last_read_at) : null,
      updated_at: toIso(p.updated_at)
    }));

  const messages = (rawTables.messages || [])
    .filter((m: any) => convIdSet.has(String(m.conversation_id)))
    .map((m: any) => ({
      id: String(m.id),
      conversation_id: String(m.conversation_id),
      sender_id: String(m.sender_id),
      sender_name: String(m.sender_name || 'Member'),
      text: String(m.text || ''),
      media_type: ['image', 'video', 'audio', 'file'].includes(m.media_type) ? m.media_type : 'none',
      media_url: m.media_url ? String(m.media_url) : null,
      audio_duration: m.audio_duration !== null && m.audio_duration !== undefined ? Number(m.audio_duration) : null,
      delivery_status: ['sent', 'delivered', 'read'].includes(m.delivery_status) ? m.delivery_status : 'sent',
      read_by: JSON.stringify(safeJson(m.read_by, [])),
      reactions: JSON.stringify(safeJson(m.reactions, {})),
      is_edited: m.is_edited ? 1 : 0,
      is_deleted: m.is_deleted ? 1 : 0,
      deleted_for: JSON.stringify(safeJson(m.deleted_for, [])),
      deleted_for_everyone: m.deleted_for_everyone ? 1 : 0,
      reply_to_message_id: m.reply_to_message_id ?? null,
      reply_to_text: m.reply_to_text ?? null,
      once_voice_consumed_by: JSON.stringify(safeJson(m.once_voice_consumed_by, [])),
      created_at: toIso(m.created_at),
      updated_at: toIso(m.updated_at)
    }));

  const statuses = (rawTables.statuses || [])
    .filter((s: any) => userUidSet.has(String(s.user_id)))
    .map((s: any) => ({
      id: String(s.id),
      user_id: String(s.user_id),
      user_name: String(s.user_name || ''),
      user_photo: String(s.user_photo || ''),
      type: ['text', 'image', 'video'].includes(s.type) ? s.type : 'text',
      text: String(s.text || ''),
      media_url: String(s.media_url || ''),
      bg_color: String(s.bg_color || '#18181B'),
      caption: String(s.caption || ''),
      viewers: JSON.stringify(safeJson(s.viewers, [])),
      created_at: toIso(s.created_at),
      updated_at: toIso(s.updated_at || s.created_at),
      expires_at: toIso(s.expires_at)
    }));

  const mediaManifest: Array<{
    id: string;
    r2Key: string;
    localPath: string | null;
    mimeType: string;
    sizeBytes: number;
    existsOnDisk: boolean;
  }> = [];

  const resolvedMediaDir = args.mediaDir ? path.resolve(args.mediaDir) : null;
  const media_files = (rawTables.media_files || []).map((mf: any) => {
    const id = String(mf.id);
    const diskFilename = String(mf.disk_filename || `${id}.bin`);
    const r2Key = String(mf.cf_r2_key || `media/${id}/${diskFilename}`);
    const candidatePath = resolvedMediaDir ? path.join(resolvedMediaDir, diskFilename) : null;
    const existsOnDisk = Boolean(candidatePath && fs.existsSync(candidatePath));
    mediaManifest.push({
      id,
      r2Key,
      localPath: existsOnDisk ? candidatePath : null,
      mimeType: String(mf.mime_type || 'application/octet-stream'),
      sizeBytes: Number(mf.size_bytes || 0),
      existsOnDisk
    });

    return {
      id,
      uploader_uid: String(mf.uploader_uid || ''),
      scope: ['chat', 'avatar', 'group', 'status'].includes(mf.scope) ? mf.scope : 'chat',
      conversation_id: mf.conversation_id ?? null,
      original_name: String(mf.original_name || ''),
      mime_type: String(mf.mime_type || 'application/octet-stream'),
      size_bytes: Number(mf.size_bytes || 0),
      disk_filename: diskFilename,
      cf_r2_key: r2Key,
      cf_backed_up_at: mf.cf_backed_up_at ? toIso(mf.cf_backed_up_at) : null,
      created_at: toIso(mf.created_at)
    };
  });

  const push_subscriptions = (rawTables.push_subscriptions || [])
    .filter((ps: any) => userUidSet.has(String(ps.user_uid)))
    .map((ps: any) => ({
      user_uid: String(ps.user_uid),
      endpoint: String(ps.endpoint),
      subscription_json: JSON.stringify(safeJson(ps.subscription_json, {})),
      updated_at: toIso(ps.updated_at)
    }));

  const app_settings = (rawTables.app_settings || []).map((as: any) => ({
    key: String(as.key),
    value: typeof as.value === 'string' ? as.value : JSON.stringify(as.value),
    updated_at: toIso(as.updated_at)
  }));

  const normalized = {
    version: 'errorex-d1-r2-migration-v1',
    exportedAt: new Date().toISOString(),
    source: args.source,
    counts: {
      users: users.length,
      friend_requests: friend_requests.length,
      friendships: friendships.length,
      conversations: conversations.length,
      conversation_user_prefs: conversation_user_prefs.length,
      messages: messages.length,
      statuses: statuses.length,
      media_files: media_files.length,
      push_subscriptions: push_subscriptions.length,
      app_settings: app_settings.length,
      users_requiring_password_reset: users.filter(u => u.password_reset_required === 1).length
    },
    tables: {
      users,
      friend_requests,
      friendships,
      conversations,
      conversation_user_prefs,
      messages,
      statuses,
      media_files,
      push_subscriptions,
      app_settings
    }
  };

  const outDir = path.resolve(args.outDir);
  fs.mkdirSync(outDir, { recursive: true });

  const snapshotJson = JSON.stringify(normalized, null, 2);
  const sha256 = crypto.createHash('sha256').update(snapshotJson).digest('hex');

  fs.writeFileSync(path.join(outDir, 'snapshot.json'), snapshotJson, 'utf8');
  fs.writeFileSync(
    path.join(outDir, 'media-manifest.json'),
    JSON.stringify({ sha256, items: mediaManifest }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(outDir, 'checksum.sha256'),
    `${sha256}  snapshot.json\n`,
    'utf8'
  );

  console.log('ERROREX Legacy Export Complete');
  console.log(`Output directory : ${outDir}`);
  console.log(`Snapshot SHA-256 : ${sha256}`);
  console.log('Counts:', normalized.counts);
  console.log(
    `Media files found on disk: ${mediaManifest.filter(m => m.existsOnDisk).length} / ${mediaManifest.length}`
  );
}

main();
