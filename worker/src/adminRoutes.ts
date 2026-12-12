import {
  buildFullDatabaseSnapshot,
  getCloudflareOverview,
  listCloudflareSnapshots,
  restoreFromCloudflareSnapshot,
  runCompleteCloudflareBackup,
  testCloudflareHealth
} from './backup';
import { generateOpaqueToken, sha256Hex } from './crypto';
import {
  deleteMediaFilesFromR2AndD1,
  getAppSettingsMap,
  mapConversationRow,
  sanitizeClientProfile
} from './db';
import { emitRealtimeBroadcast, emitRealtimeToUsers } from './realtimeHub';
import { AuthedContext, DbUserRow, Env, errorResponse, jsonResponse } from './types';

export async function handleAdminRoutes(
  req: Request,
  env: Env,
  path: string,
  auth: AuthedContext
): Promise<Response | null> {
  if (!path.startsWith('/api/admin/')) return null;

  if (auth.user.role !== 'admin') {
    return errorResponse('Admin privilege required.', 403);
  }

  // 1. Overview & Policy Settings
  if (req.method === 'GET' && path === '/api/admin/overview') {
    const [
      usersAgg,
      convsAgg,
      msgsAgg,
      statusesAgg,
      mediaAgg,
      settingsMap
    ] = await Promise.all([
      env.DB.prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN is_online = 1 THEN 1 ELSE 0 END) AS online_count,
                SUM(CASE WHEN is_banned = 1 THEN 1 ELSE 0 END) AS banned_count,
                SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END) AS admin_count
         FROM users`
      ).first<any>(),
      env.DB.prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN is_group = 1 THEN 1 ELSE 0 END) AS groups_count,
                SUM(CASE WHEN is_group = 1 AND group_visibility = 'public' THEN 1 ELSE 0 END) AS public_groups
         FROM conversations`
      ).first<any>(),
      env.DB.prepare('SELECT COUNT(*) AS total FROM messages').first<any>(),
      env.DB.prepare('SELECT COUNT(*) AS total FROM statuses WHERE expires_at > ?1')
        .bind(new Date().toISOString())
        .first<any>(),
      env.DB.prepare(
        'SELECT COUNT(*) AS total, COALESCE(SUM(size_bytes), 0) AS bytes FROM media_files'
      ).first<any>(),
      getAppSettingsMap(env.DB)
    ]);

    return jsonResponse({
      stats: {
        totalUsers: Number(usersAgg?.total || 0),
        onlineUsers: Number(usersAgg?.online_count || 0),
        bannedUsers: Number(usersAgg?.banned_count || 0),
        adminUsers: Number(usersAgg?.admin_count || 0),
        totalConversations: Number(convsAgg?.total || 0),
        totalGroups: Number(convsAgg?.groups_count || 0),
        publicGroups: Number(convsAgg?.public_groups || 0),
        totalMessages: Number(msgsAgg?.total || 0),
        activeStatuses: Number(statusesAgg?.total || 0),
        mediaFilesCount: Number(mediaAgg?.total || 0),
        mediaTotalBytes: Number(mediaAgg?.bytes || 0)
      },
      settings: {
        allow_registration: settingsMap.allow_registration !== false,
        max_upload_mb: Number(settingsMap.max_upload_mb || 25),
        site_announcement: String(settingsMap.site_announcement || ''),
        maintenance_mode: Boolean(settingsMap.maintenance_mode)
      }
    });
  }

  if (req.method === 'PATCH' && path === '/api/admin/settings') {
    const body = (await req.json().catch(() => ({}))) as Record<string, any>;
    const nowIso = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [];

    if (body.allow_registration !== undefined) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO app_settings (key, value, updated_at) VALUES ('allow_registration', ?1, ?2)
           ON CONFLICT(key) DO UPDATE SET value = ?1, updated_at = ?2`
        ).bind(JSON.stringify(Boolean(body.allow_registration)), nowIso)
      );
    }
    if (body.max_upload_mb !== undefined) {
      const clamped = Math.max(1, Math.min(100, Number(body.max_upload_mb) || 25));
      stmts.push(
        env.DB.prepare(
          `INSERT INTO app_settings (key, value, updated_at) VALUES ('max_upload_mb', ?1, ?2)
           ON CONFLICT(key) DO UPDATE SET value = ?1, updated_at = ?2`
        ).bind(JSON.stringify(clamped), nowIso)
      );
    }
    if (body.site_announcement !== undefined) {
      const txt = String(body.site_announcement || '').slice(0, 300);
      stmts.push(
        env.DB.prepare(
          `INSERT INTO app_settings (key, value, updated_at) VALUES ('site_announcement', ?1, ?2)
           ON CONFLICT(key) DO UPDATE SET value = ?1, updated_at = ?2`
        ).bind(JSON.stringify(txt), nowIso)
      );
    }
    if (body.maintenance_mode !== undefined) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO app_settings (key, value, updated_at) VALUES ('maintenance_mode', ?1, ?2)
           ON CONFLICT(key) DO UPDATE SET value = ?1, updated_at = ?2`
        ).bind(JSON.stringify(Boolean(body.maintenance_mode)), nowIso)
      );
    }

    if (stmts.length > 0) {
      await env.DB.batch(stmts);
    }
    const updated = await getAppSettingsMap(env.DB);
    await emitRealtimeBroadcast(env, { type: 'settings:update', settings: updated });
    return jsonResponse({
      settings: {
        allow_registration: updated.allow_registration !== false,
        max_upload_mb: Number(updated.max_upload_mb || 25),
        site_announcement: String(updated.site_announcement || ''),
        maintenance_mode: Boolean(updated.maintenance_mode)
      }
    });
  }

  // 2. Users Management
  if (req.method === 'GET' && path === '/api/admin/users') {
    const res = await env.DB.prepare(
      'SELECT * FROM users ORDER BY role ASC, created_at DESC LIMIT 300'
    ).all<DbUserRow>();
    return jsonResponse({
      users: (res.results || []).map(r => sanitizeClientProfile(r, true))
    });
  }

  const userResetTokenMatch = path.match(/^\/api\/admin\/users\/([^/]+)\/reset-token$/);
  if (req.method === 'POST' && userResetTokenMatch) {
    const targetUid = decodeURIComponent(userResetTokenMatch[1]);
    const target = await env.DB.prepare('SELECT uid, email, username FROM users WHERE uid = ?1 LIMIT 1')
      .bind(targetUid)
      .first<{ uid: string; email: string; username: string }>();
    if (!target) return errorResponse('User not found.', 404);

    const rawToken = generateOpaqueToken(18);
    const tokenHash = await sha256Hex(rawToken);
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

    await env.DB.prepare(
      `INSERT INTO password_reset_tokens (id, user_uid, token_hash, issued_by, expires_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
    )
      .bind(crypto.randomUUID(), targetUid, tokenHash, auth.user.uid, expiresAt, new Date().toISOString())
      .run();

    return jsonResponse({
      success: true,
      uid: target.uid,
      email: target.email,
      resetToken: rawToken,
      expiresAt
    });
  }

  const userParamMatch = path.match(/^\/api\/admin\/users\/([^/]+)$/);
  if (userParamMatch) {
    const targetUid = decodeURIComponent(userParamMatch[1]);

    if (req.method === 'PATCH') {
      const body = (await req.json().catch(() => ({}))) as {
        role?: 'admin' | 'member';
        isBanned?: boolean;
        unlockPin?: boolean;
        resetPin?: boolean;
      };

      const target = await env.DB.prepare('SELECT * FROM users WHERE uid = ?1 LIMIT 1')
        .bind(targetUid)
        .first<DbUserRow>();
      if (!target) return errorResponse('User not found.', 404);

      if (targetUid === auth.user.uid && (body.role === 'member' || body.isBanned === true)) {
        return errorResponse('You cannot demote or ban your own admin account.', 400);
      }

      const nextRole =
        body.role === 'admin' || body.role === 'member' ? body.role : target.role;
      const nextOwner =
        body.role === 'admin' ? 1 : body.role === 'member' ? 0 : target.is_permanent_owner;
      const nextBanned = body.isBanned !== undefined ? (body.isBanned ? 1 : 0) : target.is_banned;
      const nextPinHash = body.resetPin ? '' : target.pin_hash;
      const nextHasPin = body.resetPin ? 0 : target.has_pin;
      const nextFailedPin = body.unlockPin || body.resetPin ? 0 : target.failed_pin_attempts;
      const nextLockedUntil = body.unlockPin || body.resetPin ? null : target.pin_locked_until;
      const nowIso = new Date().toISOString();

      await env.DB.prepare(
        `UPDATE users
         SET role = ?1, is_permanent_owner = ?2, is_banned = ?3,
             pin_hash = ?4, has_pin = ?5, failed_pin_attempts = ?6,
             pin_locked_until = ?7, updated_at = ?8
         WHERE uid = ?9`
      )
        .bind(
          nextRole,
          nextOwner,
          nextBanned,
          nextPinHash,
          nextHasPin,
          nextFailedPin,
          nextLockedUntil,
          nowIso,
          targetUid
        )
        .run();

      if (nextBanned) {
        await env.DB.prepare('DELETE FROM sessions WHERE user_uid = ?1').bind(targetUid).run();
      }

      const updated = await env.DB.prepare('SELECT * FROM users WHERE uid = ?1')
        .bind(targetUid)
        .first<DbUserRow>();
      const clientUser = updated ? sanitizeClientProfile(updated, true) : null;
      if (clientUser) {
        await emitRealtimeBroadcast(env, { type: 'user:update', user: clientUser });
      }
      return jsonResponse({ user: clientUser });
    }

    if (req.method === 'DELETE') {
      if (targetUid === auth.user.uid) {
        return errorResponse('Use Delete Account in Settings to delete your own account.', 400);
      }

      const mediaRows = await env.DB.prepare(
        'SELECT id, disk_filename, cf_r2_key FROM media_files WHERE uploader_uid = ?1'
      )
        .bind(targetUid)
        .all<{ id: string; disk_filename: string; cf_r2_key: string }>();

      await deleteMediaFilesFromR2AndD1(env, mediaRows.results || []);
      await env.DB.prepare('DELETE FROM users WHERE uid = ?1').bind(targetUid).run();

      await emitRealtimeBroadcast(env, { type: 'user:delete', uid: targetUid });
      return jsonResponse({ success: true });
    }
  }

  // 3. Groups Management
  if (req.method === 'GET' && path === '/api/admin/groups') {
    const res = await env.DB.prepare(
      'SELECT * FROM conversations WHERE is_group = 1 ORDER BY updated_at DESC LIMIT 300'
    ).all();
    return jsonResponse({
      groups: (res.results || []).map(r => mapConversationRow(r))
    });
  }

  const groupParamMatch = path.match(/^\/api\/admin\/groups\/([^/]+)$/);
  if (req.method === 'DELETE' && groupParamMatch) {
    const groupId = decodeURIComponent(groupParamMatch[1]);
    const conv = await env.DB.prepare('SELECT participants FROM conversations WHERE id = ?1')
      .bind(groupId)
      .first<{ participants: string }>();

    const mediaRows = await env.DB.prepare(
      'SELECT id, disk_filename, cf_r2_key FROM media_files WHERE conversation_id = ?1'
    )
      .bind(groupId)
      .all<{ id: string; disk_filename: string; cf_r2_key: string }>();
    await deleteMediaFilesFromR2AndD1(env, mediaRows.results || []);
    await env.DB.prepare('DELETE FROM conversations WHERE id = ?1').bind(groupId).run();

    const participants = conv ? (JSON.parse(conv.participants || '[]') as string[]) : [];
    if (participants.length) {
      await emitRealtimeToUsers(env, participants, { type: 'conversation:delete', id: groupId });
    }
    return jsonResponse({ success: true });
  }

  // 4. Cloudflare Native Encrypted Backup & Restore Endpoints
  if (req.method === 'GET' && path === '/api/admin/cloudflare/status') {
    return jsonResponse(await getCloudflareOverview(env));
  }

  if (req.method === 'POST' && path === '/api/admin/cloudflare/test') {
    return jsonResponse(await testCloudflareHealth(env));
  }

  if (req.method === 'POST' && path === '/api/admin/cloudflare/backup-all') {
    try {
      const backup = await runCompleteCloudflareBackup(env, 'manual', auth.user.uid);
      return jsonResponse({ backup });
    } catch (err: any) {
      return errorResponse(err?.message || 'Backup failed.', 500);
    }
  }

  if (req.method === 'PATCH' && path === '/api/admin/cloudflare/settings') {
    const body = (await req.json().catch(() => ({}))) as Record<string, any>;
    const nowIso = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [];

    if (body.cf_auto_backup_enabled !== undefined) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO app_settings (key, value, updated_at) VALUES ('cf_auto_backup_enabled', ?1, ?2)
           ON CONFLICT(key) DO UPDATE SET value = ?1, updated_at = ?2`
        ).bind(JSON.stringify(Boolean(body.cf_auto_backup_enabled)), nowIso)
      );
    }
    if (body.cf_auto_backup_interval_hours !== undefined) {
      const hrs = Math.max(1, Math.min(168, Number(body.cf_auto_backup_interval_hours) || 6));
      stmts.push(
        env.DB.prepare(
          `INSERT INTO app_settings (key, value, updated_at) VALUES ('cf_auto_backup_interval_hours', ?1, ?2)
           ON CONFLICT(key) DO UPDATE SET value = ?1, updated_at = ?2`
        ).bind(JSON.stringify(hrs), nowIso)
      );
    }
    if (body.cf_mirror_media_on_upload !== undefined) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO app_settings (key, value, updated_at) VALUES ('cf_mirror_media_on_upload', ?1, ?2)
           ON CONFLICT(key) DO UPDATE SET value = ?1, updated_at = ?2`
        ).bind(JSON.stringify(Boolean(body.cf_mirror_media_on_upload)), nowIso)
      );
    }

    if (stmts.length > 0) await env.DB.batch(stmts);
    const updated = await getAppSettingsMap(env.DB);
    return jsonResponse({
      policy: {
        cf_auto_backup_enabled: updated.cf_auto_backup_enabled !== false,
        cf_auto_backup_interval_hours: Number(updated.cf_auto_backup_interval_hours || 6),
        cf_mirror_media_on_upload: updated.cf_mirror_media_on_upload !== false
      }
    });
  }

  if (req.method === 'GET' && path === '/api/admin/cloudflare/snapshots') {
    return jsonResponse({ snapshots: await listCloudflareSnapshots(env) });
  }

  if (req.method === 'POST' && path === '/api/admin/cloudflare/restore') {
    const body = (await req.json().catch(() => ({}))) as { snapshotKey?: string };
    try {
      const result = await restoreFromCloudflareSnapshot(
        env,
        String(body.snapshotKey || ''),
        auth.user.uid
      );
      return jsonResponse(result);
    } catch (err: any) {
      return errorResponse(err?.message || 'Restore failed.', 400);
    }
  }

  if (req.method === 'GET' && path === '/api/admin/cloudflare/export-archive') {
    const snapshot = await buildFullDatabaseSnapshot(env.DB);
    return new Response(JSON.stringify(snapshot, null, 2), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="errorex-complete-backup-${new Date().toISOString().slice(0, 10)}.json"`,
        'Cache-Control': 'no-store'
      }
    });
  }

  return null;
}
