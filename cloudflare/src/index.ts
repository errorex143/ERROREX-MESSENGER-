interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
}

interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<T[]>;
}

interface R2ObjectBody {
  body: ReadableStream<Uint8Array>;
  httpEtag: string;
  writeHttpMetadata(headers: Headers): void;
}

interface R2ListedObject {
  key: string;
  size: number;
  uploaded: Date;
}

interface R2Bucket {
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | string | null,
    options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }
  ): Promise<unknown>;
  get(key: string): Promise<R2ObjectBody | null>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; limit?: number }): Promise<{ objects: R2ListedObject[] }>;
}

export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  CF_BACKUP_TOKEN: string;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store'
    }
  });
}

function timingSafeEqualString(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function isAuthorized(req: Request, env: Env): boolean {
  const secret = (env.CF_BACKUP_TOKEN || '').trim();
  if (!secret || secret.length < 16) return false;
  const auth = req.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return false;
  const token = auth.slice(7).trim();
  return timingSafeEqualString(token, secret);
}

async function runD1Statements(db: D1Database, stmts: D1PreparedStatement[]) {
  const BATCH_SIZE = 50;
  for (let i = 0; i < stmts.length; i += BATCH_SIZE) {
    await db.batch(stmts.slice(i, i + BATCH_SIZE));
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (!isAuthorized(req, env)) {
      return jsonResponse({ error: 'Unauthorized Cloudflare backup request.' }, 401);
    }

    const url = new URL(req.url);
    const pathname = url.pathname;

    // 1. Live D1 + R2 Health Check
    if (req.method === 'GET' && pathname === '/health') {
      let d1Ready = false;
      let r2Ready = false;
      let lastBackupAt: string | null = null;
      try {
        const res = await env.DB.prepare(
          'SELECT created_at FROM backup_manifests ORDER BY created_at DESC LIMIT 1'
        ).first<{ created_at: string }>();
        d1Ready = true;
        lastBackupAt = res?.created_at || null;
      } catch {
        d1Ready = false;
      }
      try {
        await env.BUCKET.list({ prefix: 'snapshots/', limit: 1 });
        r2Ready = true;
      } catch {
        r2Ready = false;
      }
      return jsonResponse({ ok: d1Ready && r2Ready, d1Ready, r2Ready, lastBackupAt });
    }

    // 2. Store Complete Database Snapshot (R2 JSON + D1 Full Mirror)
    if (req.method === 'POST' && pathname === '/backup/snapshot') {
      const rawBody = await req.text();
      let parsed: any;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return jsonResponse({ error: 'Invalid JSON snapshot payload.' }, 400);
      }

      const tables = parsed?.tables;
      if (!tables || !Array.isArray(tables.users)) {
        return jsonResponse({ error: 'Snapshot tables missing.' }, 400);
      }

      const snapshotKey =
        req.headers.get('X-Snapshot-Key') ||
        `snapshots/errorex-full-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
      const runId = req.headers.get('X-Backup-Run-Id') || crypto.randomUUID();

      await env.BUCKET.put(snapshotKey, rawBody, {
        httpMetadata: { contentType: 'application/json' }
      });
      await env.BUCKET.put('snapshots/latest.json', rawBody, {
        httpMetadata: { contentType: 'application/json' }
      });

      const stmts: D1PreparedStatement[] = [
        env.DB.prepare('DELETE FROM users'),
        env.DB.prepare('DELETE FROM friend_requests'),
        env.DB.prepare('DELETE FROM friendships'),
        env.DB.prepare('DELETE FROM conversations'),
        env.DB.prepare('DELETE FROM conversation_user_prefs'),
        env.DB.prepare('DELETE FROM messages'),
        env.DB.prepare('DELETE FROM statuses'),
        env.DB.prepare('DELETE FROM media_files'),
        env.DB.prepare('DELETE FROM push_subscriptions'),
        env.DB.prepare('DELETE FROM app_settings')
      ];

      for (const u of tables.users || []) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO users (uid, email, username, display_name, password_hash, role, is_permanent_owner, is_banned, photo_url, bio, privacy_settings, pin_hash, has_pin, is_online, last_seen, created_at, updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)`
          ).bind(
            u.uid,
            u.email || '',
            u.username || '',
            u.display_name || '',
            u.password_hash || '',
            u.role || 'member',
            u.is_permanent_owner ? 1 : 0,
            u.is_banned ? 1 : 0,
            u.photo_url || '',
            u.bio || '',
            JSON.stringify(u.privacy_settings || {}),
            u.pin_hash || '',
            u.has_pin ? 1 : 0,
            u.is_online ? 1 : 0,
            u.last_seen || null,
            u.created_at || null,
            u.updated_at || null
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
            fr.created_at || null,
            fr.updated_at || null
          )
        );
      }

      for (const f of tables.friendships || []) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO friendships (id, user_a, user_b, created_at) VALUES (?1,?2,?3,?4)`
          ).bind(f.id, f.user_a, f.user_b, f.created_at || null)
        );
      }

      for (const c of tables.conversations || []) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO conversations (id, is_group, is_personal_group, group_visibility, group_name, group_description, group_photo, owner_id, admin_ids, participants, participant_details, last_message_text, last_message_sender_id, last_message_at, created_at, updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)`
          ).bind(
            c.id,
            c.is_group ? 1 : 0,
            c.is_personal_group ? 1 : 0,
            c.group_visibility || 'private',
            c.group_name || null,
            c.group_description || '',
            c.group_photo || '',
            c.owner_id || null,
            JSON.stringify(c.admin_ids || []),
            JSON.stringify(c.participants || []),
            JSON.stringify(c.participant_details || {}),
            c.last_message_text || '',
            c.last_message_sender_id || null,
            c.last_message_at || null,
            c.created_at || null,
            c.updated_at || null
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
            p.updated_at || null
          )
        );
      }

      for (const m of tables.messages || []) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO messages (id, conversation_id, sender_id, sender_name, text, media_type, media_url, audio_duration, delivery_status, read_by, reactions, is_edited, is_deleted, deleted_for, deleted_for_everyone, reply_to_message_id, reply_to_text, once_voice_consumed_by, created_at, updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20)`
          ).bind(
            m.id,
            m.conversation_id,
            m.sender_id,
            m.sender_name,
            m.text || '',
            m.media_type || 'none',
            m.media_url || null,
            m.audio_duration ?? null,
            m.delivery_status || 'sent',
            JSON.stringify(m.read_by || []),
            JSON.stringify(m.reactions || {}),
            m.is_edited ? 1 : 0,
            m.is_deleted ? 1 : 0,
            JSON.stringify(m.deleted_for || []),
            m.deleted_for_everyone ? 1 : 0,
            m.reply_to_message_id || null,
            m.reply_to_text || null,
            JSON.stringify(m.once_voice_consumed_by || []),
            m.created_at || null,
            m.updated_at || null
          )
        );
      }

      for (const st of tables.statuses || []) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO statuses (id, user_id, user_name, user_photo, type, text, media_url, bg_color, caption, viewers, created_at, expires_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)`
          ).bind(
            st.id,
            st.user_id,
            st.user_name || '',
            st.user_photo || '',
            st.type || 'text',
            st.text || '',
            st.media_url || '',
            st.bg_color || '#18181B',
            st.caption || '',
            JSON.stringify(st.viewers || []),
            st.created_at || null,
            st.expires_at || null
          )
        );
      }

      for (const mf of tables.media_files || []) {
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
            mf.cf_r2_key || `media/${mf.id}/${mf.disk_filename}`,
            mf.cf_backed_up_at || null,
            mf.created_at || null
          )
        );
      }

      for (const ps of tables.push_subscriptions || []) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO push_subscriptions (id, user_uid, endpoint, subscription_json, updated_at)
             VALUES (?1,?2,?3,?4,?5)`
          ).bind(
            Number(ps.id),
            ps.user_uid,
            ps.endpoint,
            JSON.stringify(ps.subscription_json || {}),
            ps.updated_at || null
          )
        );
      }

      for (const as of tables.app_settings || []) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO app_settings (key, value, updated_at) VALUES (?1,?2,?3)`
          ).bind(as.key, JSON.stringify(as.value), as.updated_at || null)
        );
      }

      stmts.push(
        env.DB.prepare(
          `INSERT INTO backup_manifests (id, snapshot_key, counts_json, exported_at, created_at)
           VALUES (?1,?2,?3,?4,?5)`
        ).bind(
          runId,
          snapshotKey,
          JSON.stringify(parsed.counts || {}),
          parsed.exportedAt || new Date().toISOString(),
          new Date().toISOString()
        )
      );

      await runD1Statements(env.DB, stmts);
      return jsonResponse({ success: true, snapshotKey, counts: parsed.counts });
    }

    // 3. Mirror / Download / Delete Media Files in Private R2
    if (pathname.startsWith('/backup/media/')) {
      const mediaId = decodeURIComponent(pathname.slice('/backup/media/'.length));
      if (!mediaId || mediaId.includes('..') || mediaId.includes('/')) {
        return jsonResponse({ error: 'Invalid media ID.' }, 400);
      }
      const filename = (url.searchParams.get('filename') || mediaId).replace(/[/\\]/g, '');
      const key = `media/${mediaId}/${filename}`;

      if (req.method === 'PUT') {
        const bytes = await req.arrayBuffer();
        await env.BUCKET.put(key, bytes, {
          httpMetadata: {
            contentType: req.headers.get('Content-Type') || 'application/octet-stream'
          },
          customMetadata: {
            scope: url.searchParams.get('scope') || 'chat',
            originalName: req.headers.get('X-Original-Filename') || filename
          }
        });
        return jsonResponse({ success: true, key, size: bytes.byteLength });
      }

      if (req.method === 'GET') {
        const obj = await env.BUCKET.get(key);
        if (!obj) return jsonResponse({ error: 'Media object not found in R2.' }, 404);
        const headers = new Headers();
        obj.writeHttpMetadata(headers);
        headers.set('etag', obj.httpEtag);
        return new Response(obj.body, { status: 200, headers });
      }

      if (req.method === 'DELETE') {
        await env.BUCKET.delete(key);
        return jsonResponse({ success: true });
      }
    }

    // 4. List R2 Snapshots & D1 Manifests
    if (req.method === 'GET' && pathname === '/backup/list') {
      const listed = await env.BUCKET.list({ prefix: 'snapshots/', limit: 40 });
      const snapshots = listed.objects
        .map(o => ({ key: o.key, size: o.size, uploaded: o.uploaded.toISOString() }))
        .sort((a, b) => b.uploaded.localeCompare(a.uploaded));
      return jsonResponse({ snapshots });
    }

    // 5. Fetch Full Snapshot for Restore
    if (req.method === 'GET' && pathname === '/backup/snapshot') {
      const key = url.searchParams.get('key') || 'snapshots/latest.json';
      if (!key.startsWith('snapshots/') || key.includes('..')) {
        return jsonResponse({ error: 'Invalid snapshot key.' }, 400);
      }
      const obj = await env.BUCKET.get(key);
      if (!obj) return jsonResponse({ error: 'Snapshot not found in R2.' }, 404);
      return new Response(obj.body, {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      });
    }

    return jsonResponse({ error: 'Route not found.' }, 404);
  }
};
