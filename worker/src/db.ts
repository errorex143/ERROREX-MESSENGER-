import { hashSecretPbkdf2 } from './crypto';
import type { DbUserRow, Env, PrivacySettings } from './types';

export const DEFAULT_PRIVACY: PrivacySettings = {
  profilePhoto: 'everyone',
  bio: 'everyone',
  lastSeen: 'contacts',
  readReceipts: true
};

export function safeJsonParse<T = any>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') {
    return (raw as T) ?? fallback;
  }
  if (!raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function runD1Batch(db: D1Database, stmts: D1PreparedStatement[]): Promise<void> {
  if (stmts.length === 0) return;
  const BATCH_SIZE = 45;
  for (let i = 0; i < stmts.length; i += BATCH_SIZE) {
    await db.batch(stmts.slice(i, i + BATCH_SIZE));
  }
}

export function sanitizeClientProfile(row: DbUserRow, includeEmail = false) {
  const privacy = safeJsonParse<PrivacySettings>(row.privacy_settings, DEFAULT_PRIVACY);
  return {
    uid: row.uid,
    username: row.username,
    displayName: row.display_name,
    ...(includeEmail ? { email: row.email } : {}),
    role: row.role,
    isPermanentOwner: Boolean(row.is_permanent_owner),
    isBanned: Boolean(row.is_banned),
    photoURL: row.photo_url || '',
    bio: row.bio || 'Available on ERROREX',
    privacySettings: {
      profilePhoto: privacy.profilePhoto || 'everyone',
      bio: privacy.bio || 'everyone',
      lastSeen: privacy.lastSeen || 'contacts',
      readReceipts: privacy.readReceipts !== false
    },
    hasPin: Boolean(row.has_pin),
    failedPinAttempts: Number(row.failed_pin_attempts || 0),
    isPinLocked: Boolean(
      row.pin_locked_until && new Date(row.pin_locked_until).getTime() > Date.now()
    ),
    isOnline: Boolean(row.is_online),
    lastSeen: row.last_seen,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function mapConversationRow(row: any, pref?: any) {
  const participants = safeJsonParse<string[]>(row.participants, []);
  const adminIds = safeJsonParse<string[]>(row.admin_ids, []);
  const participantDetails = safeJsonParse<Record<string, any>>(row.participant_details, {});
  return {
    id: row.id,
    participants: Array.isArray(participants) ? participants : [],
    participantDetails: participantDetails && typeof participantDetails === 'object' ? participantDetails : {},
    isGroup: Boolean(row.is_group),
    isPersonalGroup: Boolean(row.is_personal_group),
    groupVisibility: row.group_visibility === 'public' ? 'public' : 'private',
    groupName: row.group_name || undefined,
    groupDescription: row.group_description || '',
    groupPhoto: row.group_photo || '',
    ownerId: row.owner_id || undefined,
    adminIds: Array.isArray(adminIds) ? adminIds : [],
    lastMessageText: row.last_message_text || '',
    lastMessageSenderId: row.last_message_sender_id || undefined,
    lastMessageAt: row.last_message_at || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    unreadCount: 0,
    ...(pref
      ? {
          isPinned: Boolean(pref.is_pinned),
          isMuted: Boolean(pref.is_muted),
          isArchived: Boolean(pref.is_archived),
          isBlocked: Boolean(pref.is_blocked),
          forceUnread: Boolean(pref.force_unread),
          lastReadAt: pref.last_read_at || undefined
        }
      : {})
  };
}

export function mapMessageRow(row: any, viewerUid?: string) {
  const consumedBy = safeJsonParse<string[]>(row.once_voice_consumed_by, []);
  const isConsumedOnceVoice =
    Boolean(viewerUid) &&
    row.sender_id !== viewerUid &&
    row.media_type === 'audio' &&
    String(row.text || '').trim().startsWith('[ONCE_VOICE]') &&
    Array.isArray(consumedBy) &&
    consumedBy.includes(viewerUid!);

  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    text: row.text || '',
    mediaType: row.media_type || 'none',
    mediaUrl: isConsumedOnceVoice ? undefined : row.media_url || undefined,
    audioDuration: row.audio_duration !== null && row.audio_duration !== undefined ? Number(row.audio_duration) : undefined,
    deliveryStatus: row.delivery_status || 'sent',
    readBy: safeJsonParse<string[]>(row.read_by, []),
    reactions: safeJsonParse<Record<string, string[]>>(row.reactions, {}),
    isEdited: Boolean(row.is_edited),
    isDeleted: Boolean(row.is_deleted),
    deletedFor: safeJsonParse<string[]>(row.deleted_for, []),
    deletedForEveryone: Boolean(row.deleted_for_everyone),
    replyToMessageId: row.reply_to_message_id || undefined,
    replyToText: row.reply_to_text || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function mapStatusRow(row: any) {
  return {
    id: row.id,
    userId: row.user_id,
    userName: row.user_name || '',
    userPhoto: row.user_photo || undefined,
    type: row.type || 'text',
    text: row.text || undefined,
    mediaUrl: row.media_url || undefined,
    bgColor: row.bg_color || '#18181B',
    caption: row.caption || undefined,
    viewers: safeJsonParse<string[]>(row.viewers, []),
    createdAt: row.created_at,
    expiresAt: row.expires_at
  };
}

export function mapFriendRequestRow(row: any) {
  return {
    id: row.id,
    senderId: row.sender_id,
    receiverId: row.receiver_id,
    senderName: row.sender_name || '',
    senderUsername: row.sender_username || '',
    senderPhoto: row.sender_photo || '',
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export async function getAppSettingsMap(db: D1Database): Promise<Record<string, any>> {
  const defaults: Record<string, any> = {
    allow_registration: true,
    max_upload_mb: 25,
    site_announcement: '',
    maintenance_mode: false,
    cf_auto_backup_enabled: true,
    cf_auto_backup_interval_hours: 6,
    cf_mirror_media_on_upload: true
  };
  try {
    const res = await db.prepare('SELECT key, value FROM app_settings').all<{ key: string; value: string }>();
    for (const row of res.results || []) {
      defaults[row.key] = safeJsonParse(row.value, row.value);
    }
  } catch {
    // ignore if table empty
  }
  return defaults;
}

export async function generateUniqueUsername(db: D1Database, rawBase: string): Promise<string> {
  const clean =
    rawBase
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 18) || 'member';

  let candidate = clean;
  for (let i = 0; i < 8; i++) {
    const existing = await db
      .prepare('SELECT uid FROM users WHERE LOWER(username) = LOWER(?1) LIMIT 1')
      .bind(candidate)
      .first();
    if (!existing) return candidate;
    const suffix = Math.floor(1000 + Math.random() * 9000);
    candidate = `${clean.slice(0, 14)}_${suffix}`;
  }
  return `${clean.slice(0, 12)}_${Date.now().toString(36).slice(-5)}`;
}

export async function ensureDefaultSpacesForUser(db: D1Database, user: DbUserRow): Promise<void> {
  const nowIso = new Date().toISOString();
  const detailMap = {
    [user.uid]: {
      displayName: user.display_name,
      username: user.username,
      photoURL: user.photo_url || '',
      bio: user.bio || 'Available on ERROREX',
      isPermanentOwner: Boolean(user.is_permanent_owner)
    }
  };
  const detailsJson = JSON.stringify(detailMap);
  const participantsJson = JSON.stringify([user.uid]);

  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO conversations (
          id, is_group, is_personal_group, group_visibility, group_name, group_description,
          owner_id, admin_ids, participants, participant_details,
          last_message_text, last_message_at, created_at, updated_at
        ) VALUES (?1, 0, 0, 'private', ?2, 'Private Vault Space', ?3, ?4, ?5, ?6, '', ?7, ?7, ?7)`
      )
      .bind(
        `self_${user.uid}`,
        `${user.display_name} (You)`,
        user.uid,
        participantsJson,
        participantsJson,
        detailsJson,
        nowIso
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO conversations (
          id, is_group, is_personal_group, group_visibility, group_name, group_description,
          owner_id, admin_ids, participants, participant_details,
          last_message_text, last_message_at, created_at, updated_at
        ) VALUES (?1, 1, 1, 'private', 'Personal Group', 'Your personal private workspace & saved group notes', ?2, ?3, ?4, ?5, 'Personal group created', ?6, ?6, ?6)`
      )
      .bind(
        `personal_group_${user.uid}`,
        user.uid,
        participantsJson,
        participantsJson,
        detailsJson,
        nowIso
      )
  ]);
}

export async function seedAdminFromEnvIfEmpty(env: Env): Promise<void> {
  const email = (env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = env.ADMIN_PASSWORD || '';
  if (!email || password.length < 6) return;

  const adminRow = await env.DB.prepare(
    "SELECT uid FROM users WHERE role = 'admin' LIMIT 1"
  )
    .first()
    .catch(() => null);
  if (adminRow) return;

  const existingByEmail = await env.DB.prepare(
    'SELECT uid FROM users WHERE LOWER(email) = LOWER(?1) LIMIT 1'
  )
    .bind(email)
    .first<{ uid: string }>()
    .catch(() => null);

  const nowIso = new Date().toISOString();
  const passwordHash = await hashSecretPbkdf2(password);
  const rawPin = (env.ADMIN_PIN || '').trim();
  const hasValidPin = /^\d{8}$/.test(rawPin);
  const pinHash = hasValidPin ? await hashSecretPbkdf2(rawPin) : '';

  if (existingByEmail) {
    await env.DB.prepare(
      `UPDATE users SET role = 'admin', is_permanent_owner = 1, password_hash = ?1, password_reset_required = 0, updated_at = ?2 WHERE uid = ?3`
    )
      .bind(passwordHash, nowIso, existingByEmail.uid)
      .run();
    return;
  }

  const uid = crypto.randomUUID();
  const displayName = (env.ADMIN_NAME || 'System Admin').trim().slice(0, 40) || 'System Admin';
  const username = await generateUniqueUsername(env.DB, displayName);

  await env.DB.prepare(
    `INSERT INTO users (
      uid, email, username, display_name, password_hash, password_reset_required,
      role, is_permanent_owner, is_banned, photo_url, bio,
      pin_hash, has_pin, is_online, last_seen, created_at, updated_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, 0, 'admin', 1, 0, '', 'Official ERROREX Admin', ?6, ?7, 0, ?8, ?8, ?8)`
  )
    .bind(uid, email, username, displayName, passwordHash, pinHash, hasValidPin ? 1 : 0, nowIso)
    .run();

  const created = await env.DB.prepare('SELECT * FROM users WHERE uid = ?1').bind(uid).first<DbUserRow>();
  if (created) {
    await ensureDefaultSpacesForUser(env.DB, created);
  }
}

export async function getUserJoinedConversationIds(db: D1Database, uid: string): Promise<string[]> {
  const res = await db
    .prepare('SELECT id, participants FROM conversations WHERE participants LIKE ?1')
    .bind(`%"${uid}"%`)
    .all<{ id: string; participants: string }>();
  const ids: string[] = [];
  for (const row of res.results || []) {
    const arr = safeJsonParse<string[]>(row.participants, []);
    if (Array.isArray(arr) && arr.includes(uid)) {
      ids.push(row.id);
    }
  }
  return ids;
}

export async function deleteMediaFilesFromR2AndD1(
  env: Env,
  rows: Array<{ id: string; disk_filename: string; cf_r2_key?: string }>
): Promise<void> {
  if (!rows.length) return;
  const r2Keys: string[] = [];
  const stmts: D1PreparedStatement[] = [];
  for (const r of rows) {
    const key = r.cf_r2_key || `media/${r.id}/${r.disk_filename}`;
    r2Keys.push(key);
    stmts.push(env.DB.prepare('DELETE FROM media_files WHERE id = ?1').bind(r.id));
  }
  await Promise.all(
    r2Keys.map(k =>
      env.BUCKET.delete(k).catch(() => {})
    )
  );
  await runD1Batch(env.DB, stmts);
}
