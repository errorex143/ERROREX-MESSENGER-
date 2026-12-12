import { generateServerAiReply, generateServerAiStream } from '../../src/lib/serverAiRunner';
import { handleAdminRoutes } from './adminRoutes';
import {
  generateOpaqueToken,
  hashSecretPbkdf2,
  isLegacyNonPbkdf2Hash,
  sha256Hex,
  timingSafeEqualStrings,
  verifySecretPbkdf2
} from './crypto';
import {
  deleteMediaFilesFromR2AndD1,
  ensureDefaultSpacesForUser,
  generateUniqueUsername,
  getAppSettingsMap,
  getUserJoinedConversationIds,
  mapConversationRow,
  mapFriendRequestRow,
  mapMessageRow,
  mapStatusRow,
  runD1Batch,
  safeJsonParse,
  sanitizeClientProfile,
  seedAdminFromEnvIfEmpty
} from './db';
import { handleMediaRoutes } from './mediaRoutes';
import { dispatchWebPushAlerts, ensureVapidKeypair } from './push';
import { emitRealtimeBroadcast, emitRealtimeToUsers } from './realtimeHub';
import {
  SESSION_TTL_MS,
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  consumeRateLimit,
  extractSessionToken,
  getClientIp,
  isOriginAllowedForMutation
} from './security';
import { AuthedContext, DbUserRow, Env, errorResponse, jsonResponse } from './types';

function extractMediaIdFromUrl(mediaUrl?: string | null): string | null {
  if (!mediaUrl || typeof mediaUrl !== 'string') return null;
  const m = mediaUrl.match(/\/api\/media\/([0-9a-f-]{36})/i);
  return m ? m[1] : null;
}

async function createSessionForUser(
  req: Request,
  env: Env,
  reqUrl: URL,
  uid: string
): Promise<{ rawToken: string; cookieHeader: string }> {
  const rawToken = generateOpaqueToken(32);
  const tokenHash = await sha256Hex(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  const ua = (req.headers.get('User-Agent') || '').slice(0, 250);
  const ip = getClientIp(req);

  await env.DB.prepare(
    `INSERT INTO sessions (id, token_hash, user_uid, user_agent, ip_address, expires_at, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
  )
    .bind(crypto.randomUUID(), tokenHash, uid, ua, ip, expiresAt, new Date().toISOString())
    .run();

  return {
    rawToken,
    cookieHeader: buildSessionCookieHeader(rawToken, reqUrl)
  };
}

async function authenticateRequest(req: Request, env: Env, url: URL): Promise<AuthedContext | null> {
  const token = extractSessionToken(req, url);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);

  const row = await env.DB.prepare(
    `SELECT u.*, s.expires_at AS session_expires_at
     FROM sessions s
     JOIN users u ON u.uid = s.user_uid
     WHERE s.token_hash = ?1
     LIMIT 1`
  )
    .bind(tokenHash)
    .first<DbUserRow & { session_expires_at: string }>();

  if (!row) return null;
  if (new Date(row.session_expires_at).getTime() <= Date.now()) {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?1').bind(tokenHash).run().catch(() => {});
    return null;
  }
  if (row.is_banned) return null;
  return { user: row, tokenHash };
}

export async function handleApiRequest(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method.toUpperCase();

  // Origin CSRF protection on cookie/state-changing routes
  if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) {
    if (!isOriginAllowedForMutation(req, url, env)) {
      return errorResponse('Forbidden origin.', 403);
    }
  }

  // Ensure optional env admin bootstrap when DB is freshly initialized
  await seedAdminFromEnvIfEmpty(env).catch(() => {});

  // --------------------------------------------------------------------------
  // 1. Public Health & Setup Status
  // --------------------------------------------------------------------------
  if (method === 'GET' && path === '/api/health') {
    let dbOk = false;
    let r2Ok = false;
    try {
      await env.DB.prepare('SELECT 1 AS ok').first();
      dbOk = true;
    } catch {
      dbOk = false;
    }
    try {
      await env.BUCKET.list({ prefix: 'snapshots/', limit: 1 });
      r2Ok = true;
    } catch {
      r2Ok = false;
    }
    return jsonResponse(
      {
        status: dbOk && r2Ok ? 'ok' : 'degraded',
        backend: 'cloudflare-workers',
        db: dbOk ? 'd1-connected' : 'd1-error',
        storage: r2Ok ? 'r2-connected' : 'r2-error'
      },
      dbOk ? 200 : 503
    );
  }

  if (method === 'GET' && path === '/api/setup/status') {
    const [adminRow, settings] = await Promise.all([
      env.DB.prepare("SELECT uid FROM users WHERE role = 'admin' LIMIT 1").first().catch(() => null),
      getAppSettingsMap(env.DB)
    ]);
    return jsonResponse({
      dbConnected: true,
      hasAdmin: Boolean(adminRow),
      allowRegistration: settings.allow_registration !== false,
      maintenanceMode: Boolean(settings.maintenance_mode)
    });
  }

  if (method === 'GET' && path === '/api/settings/public') {
    const settings = await getAppSettingsMap(env.DB);
    return jsonResponse({
      settings: {
        allow_registration: settings.allow_registration !== false,
        max_upload_mb: Number(settings.max_upload_mb || 25),
        site_announcement: String(settings.site_announcement || ''),
        maintenance_mode: Boolean(settings.maintenance_mode)
      }
    });
  }

  // --------------------------------------------------------------------------
  // 2. Authentication Routes (Zero Supabase, 100% Web Crypto PBKDF2 + D1)
  // --------------------------------------------------------------------------
  if (method === 'POST' && path === '/api/admin/bootstrap') {
    const existingAdmin = await env.DB.prepare(
      "SELECT uid FROM users WHERE role = 'admin' LIMIT 1"
    ).first();
    if (existingAdmin) {
      return errorResponse('An administrator already exists on this server.', 403);
    }

    const body = (await req.json().catch(() => ({}))) as {
      email?: string;
      password?: string;
      displayName?: string;
    };
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const displayName = String(body.displayName || '').trim().slice(0, 40) || email.split('@')[0] || 'Admin';

    if (!email.includes('@') || !email.includes('.')) {
      return errorResponse('Valid email address is required.', 400);
    }
    if (password.length < 6) {
      return errorResponse('Password must be at least 6 characters.', 400);
    }

    const dup = await env.DB.prepare('SELECT uid FROM users WHERE LOWER(email) = LOWER(?1) LIMIT 1')
      .bind(email)
      .first();
    if (dup) {
      return errorResponse('Account with this email already exists.', 409);
    }

    const uid = crypto.randomUUID();
    const username = await generateUniqueUsername(env.DB, displayName);
    const passwordHash = await hashSecretPbkdf2(password);
    const nowIso = new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO users (
        uid, email, username, display_name, password_hash, password_reset_required,
        role, is_permanent_owner, is_banned, photo_url, bio,
        has_pin, is_online, last_seen, created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, 0, 'admin', 1, 0, '', 'Official ERROREX Admin', 0, 1, ?6, ?6, ?6)`
    )
      .bind(uid, email, username, displayName, passwordHash, nowIso)
      .run();

    const userRow = (await env.DB.prepare('SELECT * FROM users WHERE uid = ?1').bind(uid).first<DbUserRow>())!;
    await ensureDefaultSpacesForUser(env.DB, userRow);
    const session = await createSessionForUser(req, env, url, uid);

    return jsonResponse(
      { user: sanitizeClientProfile(userRow, true), token: session.rawToken },
      201,
      { 'Set-Cookie': session.cookieHeader }
    );
  }

  if (method === 'POST' && path === '/api/auth/register') {
    const ip = getClientIp(req);
    const rl = await consumeRateLimit(env.DB, `reg:${ip}`, 15, 10 * 60 * 1000);
    if (!rl.allowed) {
      return errorResponse(`Too many registration attempts. Retry in ${rl.retryAfterSeconds}s.`, 429);
    }

    const settings = await getAppSettingsMap(env.DB);
    if (settings.allow_registration === false) {
      return errorResponse('Public registration is currently disabled by administrator.', 403);
    }
    if (settings.maintenance_mode === true) {
      return errorResponse('Server is currently in maintenance mode.', 503);
    }

    const body = (await req.json().catch(() => ({}))) as {
      email?: string;
      password?: string;
      displayName?: string;
      username?: string;
    };
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const displayName =
      String(body.displayName || '').trim().slice(0, 40) || email.split('@')[0] || 'Member';

    if (!email.includes('@') || !email.includes('.')) {
      return errorResponse('Please enter a valid email address.', 400);
    }
    if (password.length < 6) {
      return errorResponse('Password must be at least 6 characters.', 400);
    }

    const existing = await env.DB.prepare('SELECT uid FROM users WHERE LOWER(email) = LOWER(?1) LIMIT 1')
      .bind(email)
      .first();
    if (existing) {
      return errorResponse('An account with this email already exists.', 409);
    }

    const anyAdmin = await env.DB.prepare("SELECT uid FROM users WHERE role = 'admin' LIMIT 1").first();
    const isFirstAdmin = !anyAdmin;

    const uid = crypto.randomUUID();
    const username = await generateUniqueUsername(env.DB, body.username || displayName);
    const passwordHash = await hashSecretPbkdf2(password);
    const nowIso = new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO users (
        uid, email, username, display_name, password_hash, password_reset_required,
        role, is_permanent_owner, is_banned, photo_url, bio,
        has_pin, is_online, last_seen, created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7, 0, '', ?8, 0, 1, ?9, ?9, ?9)`
    )
      .bind(
        uid,
        email,
        username,
        displayName,
        passwordHash,
        isFirstAdmin ? 'admin' : 'member',
        isFirstAdmin ? 1 : 0,
        isFirstAdmin ? 'Official ERROREX Admin' : 'Available on ERROREX',
        nowIso
      )
      .run();

    const userRow = (await env.DB.prepare('SELECT * FROM users WHERE uid = ?1').bind(uid).first<DbUserRow>())!;
    await ensureDefaultSpacesForUser(env.DB, userRow);
    const session = await createSessionForUser(req, env, url, uid);

    const clientUser = sanitizeClientProfile(userRow, true);
    await emitRealtimeBroadcast(env, { type: 'user:update', user: sanitizeClientProfile(userRow, false) });

    return jsonResponse(
      { user: clientUser, token: session.rawToken },
      201,
      { 'Set-Cookie': session.cookieHeader }
    );
  }

  if (method === 'POST' && path === '/api/auth/login') {
    const ip = getClientIp(req);
    const rl = await consumeRateLimit(env.DB, `login:${ip}`, 25, 10 * 60 * 1000);
    if (!rl.allowed) {
      return errorResponse(`Too many login attempts. Retry in ${rl.retryAfterSeconds}s.`, 429);
    }

    const body = (await req.json().catch(() => ({}))) as {
      identifier?: string;
      email?: string;
      password?: string;
    };
    const identifier = String(body.identifier || body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!identifier || !password) {
      return errorResponse('Email/username and password are required.', 400);
    }

    const user = await env.DB.prepare(
      'SELECT * FROM users WHERE LOWER(email) = LOWER(?1) OR LOWER(username) = LOWER(?1) LIMIT 1'
    )
      .bind(identifier)
      .first<DbUserRow>();

    if (!user) {
      return errorResponse('Invalid email or password.', 401);
    }
    if (user.is_banned) {
      return errorResponse('This account has been suspended by an administrator.', 403);
    }

    const settings = await getAppSettingsMap(env.DB);
    if (settings.maintenance_mode === true && user.role !== 'admin') {
      return errorResponse('Server maintenance mode is enabled. Only admins may log in.', 503);
    }

    // Legacy Postgres scrypt / migrated Supabase users: trigger verified reset flow rather than bypassing auth
    if (user.password_reset_required || isLegacyNonPbkdf2Hash(user.password_hash) || !user.password_hash) {
      return errorResponse(
        'Your migrated account requires a quick password reset using your 8-digit Calculator PIN or an Admin Reset Token.',
        409,
        {
          code: 'PASSWORD_MIGRATION_REQUIRED',
          requiresPasswordReset: true,
          hasPin: Boolean(user.has_pin && user.pin_hash),
          email: user.email
        }
      );
    }

    const valid = await verifySecretPbkdf2(password, user.password_hash);
    if (!valid) {
      return errorResponse('Invalid email or password.', 401);
    }

    const nowIso = new Date().toISOString();
    await env.DB.prepare('UPDATE users SET is_online = 1, last_seen = ?1, updated_at = ?1 WHERE uid = ?2')
      .bind(nowIso, user.uid)
      .run();
    await ensureDefaultSpacesForUser(env.DB, user);

    const freshUser = (await env.DB.prepare('SELECT * FROM users WHERE uid = ?1').bind(user.uid).first<DbUserRow>())!;
    const session = await createSessionForUser(req, env, url, user.uid);

    return jsonResponse(
      { user: sanitizeClientProfile(freshUser, true), token: session.rawToken },
      200,
      { 'Set-Cookie': session.cookieHeader }
    );
  }

  // Verified Migration / Recovery Password Reset (8-Digit PIN OR Admin One-Time Token)
  if (
    method === 'POST' &&
    (path === '/api/auth/complete-reset' || path === '/api/auth/complete-password-reset')
  ) {
    const ip = getClientIp(req);
    const rl = await consumeRateLimit(env.DB, `pwreset:${ip}`, 12, 15 * 60 * 1000);
    if (!rl.allowed) {
      return errorResponse(`Too many password reset attempts. Retry in ${rl.retryAfterSeconds}s.`, 429);
    }

    const body = (await req.json().catch(() => ({}))) as {
      email?: string;
      pin?: string;
      resetToken?: string;
      newPassword?: string;
    };
    const email = String(body.email || '').trim().toLowerCase();
    const pin = String(body.pin || '').trim();
    const resetToken = String(body.resetToken || '').trim();
    const newPassword = String(body.newPassword || '');

    if (!email || newPassword.length < 6) {
      return errorResponse('Email and a new password (min 6 chars) are required.', 400);
    }

    const user = await env.DB.prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?1) LIMIT 1')
      .bind(email)
      .first<DbUserRow>();
    if (!user) return errorResponse('Account not found.', 404);
    if (user.is_banned) return errorResponse('Account is suspended.', 403);

    let verified = false;
    let consumedTokenId: string | null = null;

    if (resetToken) {
      const tokenHash = await sha256Hex(resetToken);
      const tokenRow = await env.DB.prepare(
        `SELECT id, expires_at, used_at FROM password_reset_tokens
         WHERE user_uid = ?1 AND token_hash = ?2 LIMIT 1`
      )
        .bind(user.uid, tokenHash)
        .first<{ id: string; expires_at: string; used_at: string | null }>();

      if (tokenRow && !tokenRow.used_at && new Date(tokenRow.expires_at).getTime() > Date.now()) {
        verified = true;
        consumedTokenId = tokenRow.id;
      }
    } else if (/^\d{8}$/.test(pin) && user.has_pin && user.pin_hash) {
      if (user.pin_locked_until && new Date(user.pin_locked_until).getTime() > Date.now()) {
        return errorResponse('PIN is temporarily locked. Ask your administrator for a Reset Token.', 429);
      }
      if (user.pin_hash.startsWith('pbkdf2_sha256$')) {
        verified = await verifySecretPbkdf2(pin, user.pin_hash);
      }
    }

    if (!verified) {
      return errorResponse(
        'Invalid or expired recovery credential. Check your 8-digit PIN or ask an Admin for a Reset Token.',
        401
      );
    }

    const nowIso = new Date().toISOString();
    const newHash = await hashSecretPbkdf2(newPassword);
    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `UPDATE users
         SET password_hash = ?1, password_reset_required = 0, is_online = 1, last_seen = ?2, updated_at = ?2
         WHERE uid = ?3`
      ).bind(newHash, nowIso, user.uid)
    ];
    if (consumedTokenId) {
      stmts.push(
        env.DB.prepare('UPDATE password_reset_tokens SET used_at = ?1 WHERE id = ?2').bind(
          nowIso,
          consumedTokenId
        )
      );
    }
    await env.DB.batch(stmts);
    await ensureDefaultSpacesForUser(env.DB, user);

    const freshUser = (await env.DB.prepare('SELECT * FROM users WHERE uid = ?1').bind(user.uid).first<DbUserRow>())!;
    const session = await createSessionForUser(req, env, url, user.uid);

    return jsonResponse(
      { user: sanitizeClientProfile(freshUser, true), token: session.rawToken },
      200,
      { 'Set-Cookie': session.cookieHeader }
    );
  }

  if (method === 'POST' && path === '/api/auth/logout') {
    const auth = await authenticateRequest(req, env, url);
    if (auth) {
      const nowIso = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?1').bind(auth.tokenHash),
        env.DB.prepare('UPDATE users SET is_online = 0, last_seen = ?1 WHERE uid = ?2').bind(
          nowIso,
          auth.user.uid
        )
      ]).catch(() => {});
      await emitRealtimeBroadcast(env, {
        type: 'presence',
        uid: auth.user.uid,
        isOnline: false,
        lastSeen: nowIso
      });
    }
    return jsonResponse({ success: true }, 200, {
      'Set-Cookie': buildClearSessionCookieHeader(url)
    });
  }

  // --------------------------------------------------------------------------
  // Protected Routes Below Require Authenticated User Session
  // --------------------------------------------------------------------------
  const auth = await authenticateRequest(req, env, url);
  if (!auth) {
    return errorResponse('Authentication required.', 401);
  }

  // Delegate Admin Routes (/api/admin/*)
  const adminRes = await handleAdminRoutes(req, env, path, auth);
  if (adminRes) return adminRes;

  // Delegate Private R2 Media Routes (/api/media/*)
  const mediaRes = await handleMediaRoutes(req, env, url, path, auth);
  if (mediaRes) return mediaRes;

  const uid = auth.user.uid;

  // Auth Self Endpoints
  if (method === 'GET' && path === '/api/auth/me') {
    return jsonResponse({ user: sanitizeClientProfile(auth.user, true) });
  }

  if (method === 'POST' && path === '/api/auth/change-password') {
    const body = (await req.json().catch(() => ({}))) as {
      currentPassword?: string;
      newPassword?: string;
    };
    const currentPassword = String(body.currentPassword || '');
    const newPassword = String(body.newPassword || '');
    if (!currentPassword || newPassword.length < 6) {
      return errorResponse('Current password and new password (min 6 chars) are required.', 400);
    }
    const ok = await verifySecretPbkdf2(currentPassword, auth.user.password_hash);
    if (!ok) return errorResponse('Current password is incorrect.', 401);
    const newHash = await hashSecretPbkdf2(newPassword);
    await env.DB.prepare(
      'UPDATE users SET password_hash = ?1, password_reset_required = 0, updated_at = ?2 WHERE uid = ?3'
    )
      .bind(newHash, new Date().toISOString(), uid)
      .run();
    return jsonResponse({ success: true });
  }

  if (method === 'POST' && path === '/api/auth/verify-credentials') {
    const body = (await req.json().catch(() => ({}))) as { email?: string; password?: string };
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (email !== auth.user.email.toLowerCase()) {
      return errorResponse('Email does not match your account.', 401);
    }
    const ok = await verifySecretPbkdf2(password, auth.user.password_hash);
    if (!ok) return errorResponse('Password verification failed.', 401);
    return jsonResponse({ verified: true });
  }

  if (method === 'DELETE' && path === '/api/auth/account') {
    const body = (await req.json().catch(() => ({}))) as { email?: string; password?: string };
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (email !== auth.user.email.toLowerCase()) {
      return errorResponse('Account email confirmation mismatch.', 401);
    }
    const ok = await verifySecretPbkdf2(password, auth.user.password_hash);
    if (!ok) return errorResponse('Password verification failed.', 401);

    const mediaRows = await env.DB.prepare(
      'SELECT id, disk_filename, cf_r2_key FROM media_files WHERE uploader_uid = ?1'
    )
      .bind(uid)
      .all<{ id: string; disk_filename: string; cf_r2_key: string }>();

    await deleteMediaFilesFromR2AndD1(env, mediaRows.results || []);
    await env.DB.prepare('DELETE FROM users WHERE uid = ?1').bind(uid).run();
    await emitRealtimeBroadcast(env, { type: 'user:delete', uid });

    return jsonResponse({ success: true }, 200, {
      'Set-Cookie': buildClearSessionCookieHeader(url)
    });
  }

  // --------------------------------------------------------------------------
  // 3. 8-Digit Calculator Secret PIN System
  // --------------------------------------------------------------------------
  if (method === 'GET' && path === '/api/pin/status') {
    return jsonResponse({
      hasPin: Boolean(auth.user.has_pin),
      isLocked: Boolean(
        auth.user.pin_locked_until && new Date(auth.user.pin_locked_until).getTime() > Date.now()
      )
    });
  }

  if (method === 'POST' && path === '/api/pin/set') {
    const body = (await req.json().catch(() => ({}))) as { pin?: string };
    const pin = String(body.pin || '').trim();
    if (!/^\d{8}$/.test(pin)) {
      return errorResponse('PIN must be exactly 8 numeric digits.', 400);
    }
    const pinHash = await hashSecretPbkdf2(pin);
    await env.DB.prepare(
      `UPDATE users
       SET pin_hash = ?1, has_pin = 1, failed_pin_attempts = 0, pin_locked_until = NULL, updated_at = ?2
       WHERE uid = ?3`
    )
      .bind(pinHash, new Date().toISOString(), uid)
      .run();
    return jsonResponse({ success: true, hasPin: true });
  }

  if (method === 'POST' && path === '/api/pin/verify') {
    const body = (await req.json().catch(() => ({}))) as { pin?: string };
    const pin = String(body.pin || '').trim();
    if (!/^\d{8}$/.test(pin) || !auth.user.has_pin || !auth.user.pin_hash) {
      return jsonResponse({ unlocked: false });
    }

    if (auth.user.pin_locked_until) {
      const remainingMs = new Date(auth.user.pin_locked_until).getTime() - Date.now();
      if (remainingMs > 0) {
        return jsonResponse(
          {
            unlocked: false,
            cooldown: true,
            remainingSeconds: Math.ceil(remainingMs / 1000)
          },
          429
        );
      }
    }

    const ok = await verifySecretPbkdf2(pin, auth.user.pin_hash);
    if (ok) {
      await env.DB.prepare(
        'UPDATE users SET failed_pin_attempts = 0, pin_locked_until = NULL WHERE uid = ?1'
      )
        .bind(uid)
        .run();
      return jsonResponse({ unlocked: true });
    }

    const nextAttempts = Number(auth.user.failed_pin_attempts || 0) + 1;
    const lockUntil =
      nextAttempts >= 5 ? new Date(Date.now() + 60 * 1000).toISOString() : null;
    await env.DB.prepare(
      'UPDATE users SET failed_pin_attempts = ?1, pin_locked_until = ?2 WHERE uid = ?3'
    )
      .bind(nextAttempts >= 5 ? 0 : nextAttempts, lockUntil, uid)
      .run();

    if (lockUntil) {
      return jsonResponse(
        { unlocked: false, cooldown: true, remainingSeconds: 60 },
        429
      );
    }
    return jsonResponse({ unlocked: false });
  }

  // --------------------------------------------------------------------------
  // 4. Users Directory & Profile Updates + Offline Beacon
  // --------------------------------------------------------------------------
  if (method === 'GET' && path === '/api/users') {
    const res = await env.DB.prepare(
      'SELECT * FROM users WHERE is_banned = 0 ORDER BY is_permanent_owner DESC, display_name ASC LIMIT 300'
    ).all<DbUserRow>();
    return jsonResponse({
      users: (res.results || []).map(r => sanitizeClientProfile(r, r.uid === uid))
    });
  }

  const userGetMatch = path.match(/^\/api\/users\/([^/]+)$/);
  if (method === 'GET' && userGetMatch && userGetMatch[1] !== 'me') {
    const targetUid = decodeURIComponent(userGetMatch[1]);
    const row = await env.DB.prepare('SELECT * FROM users WHERE uid = ?1 LIMIT 1')
      .bind(targetUid)
      .first<DbUserRow>();
    if (!row) return errorResponse('User not found.', 404);
    return jsonResponse({ user: sanitizeClientProfile(row, targetUid === uid) });
  }

  if (method === 'PATCH' && path === '/api/users/me') {
    const body = (await req.json().catch(() => ({}))) as Record<string, any>;
    const nowIso = new Date().toISOString();

    let nextUsername = auth.user.username;
    if (typeof body.username === 'string' && body.username.trim()) {
      const cleanU = body.username
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, '_')
        .slice(0, 24);
      if (cleanU && cleanU !== auth.user.username) {
        const taken = await env.DB.prepare(
          'SELECT uid FROM users WHERE LOWER(username) = LOWER(?1) AND uid != ?2 LIMIT 1'
        )
          .bind(cleanU, uid)
          .first();
        if (taken) return errorResponse('Username is already taken.', 409);
        nextUsername = cleanU;
      }
    }

    const nextDisplayName =
      typeof body.displayName === 'string' && body.displayName.trim()
        ? body.displayName.trim().slice(0, 40)
        : auth.user.display_name;
    const nextPhoto =
      typeof body.photoURL === 'string'
        ? body.photoURL.startsWith('data:') && body.photoURL.length > 1500
          ? auth.user.photo_url
          : body.photoURL.slice(0, 2048)
        : auth.user.photo_url;
    const nextBio =
      typeof body.bio === 'string' ? body.bio.slice(0, 220) : auth.user.bio;
    const nextPrivacy =
      body.privacySettings && typeof body.privacySettings === 'object'
        ? JSON.stringify(body.privacySettings)
        : auth.user.privacy_settings;
    const nextOnline =
      body.isOnline !== undefined ? (body.isOnline ? 1 : 0) : auth.user.is_online;
    const nextLastSeen = body.isOnline !== undefined ? nowIso : auth.user.last_seen;

    await env.DB.prepare(
      `UPDATE users
       SET username = ?1, display_name = ?2, photo_url = ?3, bio = ?4,
           privacy_settings = ?5, is_online = ?6, last_seen = ?7, updated_at = ?8
       WHERE uid = ?9`
    )
      .bind(
        nextUsername,
        nextDisplayName,
        nextPhoto,
        nextBio,
        nextPrivacy,
        nextOnline,
        nextLastSeen,
        nowIso,
        uid
      )
      .run();

    const updated = (await env.DB.prepare('SELECT * FROM users WHERE uid = ?1').bind(uid).first<DbUserRow>())!;
    const clientSelf = sanitizeClientProfile(updated, true);
    const clientPublic = sanitizeClientProfile(updated, false);
    await emitRealtimeBroadcast(env, { type: 'user:update', user: clientPublic });

    return jsonResponse({ user: clientSelf });
  }

  if (method === 'POST' && path === '/api/presence/offline') {
    const nowIso = new Date().toISOString();
    await env.DB.prepare('UPDATE users SET is_online = 0, last_seen = ?1 WHERE uid = ?2')
      .bind(nowIso, uid)
      .run();
    await emitRealtimeBroadcast(env, { type: 'presence', uid, isOnline: false, lastSeen: nowIso });
    return jsonResponse({ ok: true });
  }

  // --------------------------------------------------------------------------
  // 5. Friends & Friend Requests
  // --------------------------------------------------------------------------
  if (method === 'GET' && path === '/api/friends/requests') {
    const res = await env.DB.prepare(
      `SELECT * FROM friend_requests
       WHERE sender_id = ?1 OR receiver_id = ?1
       ORDER BY created_at DESC LIMIT 200`
    )
      .bind(uid)
      .all();
    return jsonResponse({ requests: (res.results || []).map(mapFriendRequestRow) });
  }

  if (method === 'POST' && path === '/api/friends/requests') {
    const body = (await req.json().catch(() => ({}))) as { receiverId?: string };
    const receiverId = String(body.receiverId || '').trim();
    if (!receiverId || receiverId === uid) {
      return errorResponse('Invalid friend request target.', 400);
    }

    const receiver = await env.DB.prepare('SELECT * FROM users WHERE uid = ?1 AND is_banned = 0 LIMIT 1')
      .bind(receiverId)
      .first<DbUserRow>();
    if (!receiver) return errorResponse('Target user not found.', 404);

    const [a, b] = [uid, receiverId].sort();
    const existingFriend = await env.DB.prepare(
      'SELECT id FROM friendships WHERE user_a = ?1 AND user_b = ?2 LIMIT 1'
    )
      .bind(a, b)
      .first();
    if (existingFriend) {
      return jsonResponse({ outcome: 'already_friends' });
    }

    const nowIso = new Date().toISOString();
    // Auto-accept if opposite pending request exists
    const incomingPending = await env.DB.prepare(
      `SELECT * FROM friend_requests
       WHERE sender_id = ?1 AND receiver_id = ?2 AND status = 'pending' LIMIT 1`
    )
      .bind(receiverId, uid)
      .first();

    if (incomingPending) {
      const friendshipId = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE friend_requests SET status = 'accepted', updated_at = ?1 WHERE id = ?2`
        ).bind(nowIso, incomingPending.id),
        env.DB.prepare(
          `INSERT OR IGNORE INTO friendships (id, user_a, user_b, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?4)`
        ).bind(friendshipId, a, b, nowIso)
      ]);
      await emitRealtimeToUsers(env, [uid, receiverId], { type: 'friends:refresh' });
      return jsonResponse({ outcome: 'auto_accepted' });
    }

    const outgoingExisting = await env.DB.prepare(
      'SELECT * FROM friend_requests WHERE sender_id = ?1 AND receiver_id = ?2 LIMIT 1'
    )
      .bind(uid, receiverId)
      .first<any>();

    if (outgoingExisting && outgoingExisting.status === 'pending') {
      return jsonResponse({
        outcome: 'already_pending',
        request: mapFriendRequestRow(outgoingExisting)
      });
    }

    const reqId = outgoingExisting?.id || crypto.randomUUID();
    if (outgoingExisting) {
      await env.DB.prepare(
        `UPDATE friend_requests
         SET sender_name = ?1, sender_username = ?2, sender_photo = ?3,
             status = 'pending', updated_at = ?4
         WHERE id = ?5`
      )
        .bind(
          auth.user.display_name,
          auth.user.username,
          auth.user.photo_url || '',
          nowIso,
          reqId
        )
        .run();
    } else {
      await env.DB.prepare(
        `INSERT INTO friend_requests (
          id, sender_id, receiver_id, sender_name, sender_username, sender_photo, status, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7, ?7)`
      )
        .bind(
          reqId,
          uid,
          receiverId,
          auth.user.display_name,
          auth.user.username,
          auth.user.photo_url || '',
          nowIso
        )
        .run();
    }

    const saved = await env.DB.prepare('SELECT * FROM friend_requests WHERE id = ?1').bind(reqId).first();
    const mapped = mapFriendRequestRow(saved);
    await emitRealtimeToUsers(env, [uid, receiverId], {
      type: 'friend_request:update',
      request: mapped
    });
    await dispatchWebPushAlerts(env, [receiverId], {
      alertType: 'friend_request',
      tag: `friend-${reqId}`
    }).catch(() => {});

    return jsonResponse({ outcome: 'sent', request: mapped }, 201);
  }

  const respondFrMatch = path.match(/^\/api\/friends\/requests\/([^/]+)\/respond$/);
  if (method === 'POST' && respondFrMatch) {
    const reqId = decodeURIComponent(respondFrMatch[1]);
    const body = (await req.json().catch(() => ({}))) as {
      action?: 'accept' | 'reject' | 'cancel';
    };
    const action = body.action;
    if (action !== 'accept' && action !== 'reject' && action !== 'cancel') {
      return errorResponse('Invalid action.', 400);
    }

    const fr = await env.DB.prepare('SELECT * FROM friend_requests WHERE id = ?1 LIMIT 1')
      .bind(reqId)
      .first<any>();
    if (!fr) return errorResponse('Friend request not found.', 404);

    if (action === 'cancel' && fr.sender_id !== uid) {
      return errorResponse('Only sender can cancel a request.', 403);
    }
    if ((action === 'accept' || action === 'reject') && fr.receiver_id !== uid) {
      return errorResponse('Only receiver can respond to a request.', 403);
    }

    const nextStatus =
      action === 'accept' ? 'accepted' : action === 'reject' ? 'rejected' : 'cancelled';
    const nowIso = new Date().toISOString();

    const stmts: D1PreparedStatement[] = [
      env.DB.prepare('UPDATE friend_requests SET status = ?1, updated_at = ?2 WHERE id = ?3').bind(
        nextStatus,
        nowIso,
        reqId
      )
    ];

    if (action === 'accept') {
      const [a, b] = [fr.sender_id, fr.receiver_id].sort();
      stmts.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO friendships (id, user_a, user_b, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?4)`
        ).bind(crypto.randomUUID(), a, b, nowIso)
      );
    }

    await env.DB.batch(stmts);
    await emitRealtimeToUsers(env, [fr.sender_id, fr.receiver_id], { type: 'friends:refresh' });
    return jsonResponse({ success: true, status: nextStatus });
  }

  if (method === 'GET' && path === '/api/friends') {
    const res = await env.DB.prepare(
      'SELECT * FROM friendships WHERE user_a = ?1 OR user_b = ?1 ORDER BY created_at DESC'
    )
      .bind(uid)
      .all<any>();
    const friendships = (res.results || []).map((f: any) => ({
      id: f.id,
      user1Id: f.user_a,
      user2Id: f.user_b,
      users: [f.user_a, f.user_b],
      createdAt: f.created_at
    }));
    return jsonResponse({ friendships });
  }

  const delFriendMatch = path.match(/^\/api\/friends\/([^/]+)$/);
  if (method === 'DELETE' && delFriendMatch) {
    const friendUid = decodeURIComponent(delFriendMatch[1]);
    const [a, b] = [uid, friendUid].sort();
    await env.DB.prepare('DELETE FROM friendships WHERE user_a = ?1 AND user_b = ?2').bind(a, b).run();
    await emitRealtimeToUsers(env, [uid, friendUid], { type: 'friends:refresh' });
    return jsonResponse({ success: true });
  }

  // --------------------------------------------------------------------------
  // 6. Conversations & Public/Private Groups
  // --------------------------------------------------------------------------
  if (method === 'GET' && path === '/api/conversations') {
    const [convRes, prefsRes] = await Promise.all([
      env.DB.prepare(
        'SELECT * FROM conversations WHERE participants LIKE ?1 ORDER BY last_message_at DESC'
      )
        .bind(`%"${uid}"%`)
        .all<any>(),
      env.DB.prepare('SELECT * FROM conversation_user_prefs WHERE user_uid = ?1')
        .bind(uid)
        .all<any>()
    ]);

    const prefMap = new Map<string, any>();
    for (const p of prefsRes.results || []) {
      prefMap.set(p.conversation_id, p);
    }

    const conversations = (convRes.results || [])
      .filter(row => safeJsonParse<string[]>(row.participants, []).includes(uid))
      .map(row => mapConversationRow(row, prefMap.get(row.id)));

    return jsonResponse({ conversations });
  }

  if (method === 'GET' && (path === '/api/conversations/public' || path === '/api/groups/public')) {
    const res = await env.DB.prepare(
      `SELECT * FROM conversations WHERE is_group = 1 AND group_visibility = 'public'
       ORDER BY updated_at DESC LIMIT 100`
    ).all<any>();
    return jsonResponse({
      groups: (res.results || []).map(row => mapConversationRow(row))
    });
  }

  if (method === 'POST' && path === '/api/conversations') {
    const body = (await req.json().catch(() => ({}))) as Record<string, any>;
    const isGroup = Boolean(body.isGroup);
    const targetUid = typeof body.targetUid === 'string' ? body.targetUid.trim() : '';

    if (!isGroup && targetUid) {
      if (targetUid === uid) {
        await ensureDefaultSpacesForUser(env.DB, auth.user);
        const selfConv = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?1 LIMIT 1')
          .bind(`self_${uid}`)
          .first();
        return jsonResponse({ conversation: mapConversationRow(selfConv) });
      }
      const targetUser = await env.DB.prepare('SELECT * FROM users WHERE uid = ?1 LIMIT 1')
        .bind(targetUid)
        .first<DbUserRow>();
      if (!targetUser) return errorResponse('Target user not found.', 404);

      const [a, b] = [uid, targetUid].sort();
      const dmId = `dm_${a}_${b}`;
      const existingDm = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?1 LIMIT 1')
        .bind(dmId)
        .first();
      if (existingDm) {
        return jsonResponse({ conversation: mapConversationRow(existingDm) });
      }

      const nowIso = new Date().toISOString();
      const details = {
        [uid]: {
          displayName: auth.user.display_name,
          username: auth.user.username,
          photoURL: auth.user.photo_url || '',
          bio: auth.user.bio || ''
        },
        [targetUid]: {
          displayName: targetUser.display_name,
          username: targetUser.username,
          photoURL: targetUser.photo_url || '',
          bio: targetUser.bio || ''
        }
      };

      await env.DB.prepare(
        `INSERT INTO conversations (
          id, is_group, is_personal_group, group_visibility, owner_id, admin_ids,
          participants, participant_details, last_message_text, last_message_at, created_at, updated_at
        ) VALUES (?1, 0, 0, 'private', ?2, ?3, ?4, ?5, '', ?6, ?6, ?6)`
      )
        .bind(dmId, uid, JSON.stringify([uid, targetUid]), JSON.stringify([a, b]), JSON.stringify(details), nowIso)
        .run();

      const createdDm = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?1').bind(dmId).first();
      const mappedDm = mapConversationRow(createdDm);
      await emitRealtimeToUsers(env, [a, b], { type: 'conversation:update', conversation: mappedDm });
      return jsonResponse({ conversation: mappedDm }, 201);
    }

    const rawParticipants = Array.isArray(body.participants) ? body.participants.map(String) : [];
    const participants = Array.from(new Set([uid, ...rawParticipants.filter(Boolean)]));
    const isPersonalGroup = Boolean(body.isPersonalGroup);
    const visibility = body.groupVisibility === 'public' ? 'public' : 'private';
    const convId =
      typeof body.id === 'string' && body.id.trim()
        ? body.id.trim()
        : isGroup
        ? `group_${crypto.randomUUID()}`
        : crypto.randomUUID();
    const nowIso = new Date().toISOString();

    const existing = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?1 LIMIT 1')
      .bind(convId)
      .first<any>();
    if (existing) {
      return jsonResponse({ conversation: mapConversationRow(existing) });
    }

    const adminIds = Array.isArray(body.adminIds)
      ? Array.from(new Set([uid, ...body.adminIds.map(String)]))
      : [uid];

    await env.DB.prepare(
      `INSERT INTO conversations (
        id, is_group, is_personal_group, group_visibility, group_name, group_description,
        group_photo, owner_id, admin_ids, participants, participant_details,
        last_message_text, last_message_sender_id, last_message_at, created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14, ?14)`
    )
      .bind(
        convId,
        isGroup ? 1 : 0,
        isPersonalGroup ? 1 : 0,
        visibility,
        body.groupName || null,
        body.groupDescription || '',
        body.groupPhoto || '',
        body.ownerId || uid,
        JSON.stringify(adminIds),
        JSON.stringify(participants),
        JSON.stringify(body.participantDetails || {}),
        body.lastMessageText || '',
        body.lastMessageSenderId || null,
        nowIso
      )
      .run();

    const created = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?1').bind(convId).first();
    const mapped = mapConversationRow(created);
    await emitRealtimeToUsers(env, participants, {
      type: 'conversation:update',
      conversation: mapped
    });
    return jsonResponse({ conversation: mapped }, 201);
  }

  // Group / Conversation join & leave (supports both /api/conversations/* and /api/groups/*)
  const convJoinMatch = path.match(/^\/api\/(?:conversations|groups)\/([^/]+)\/join$/);
  if (method === 'POST' && convJoinMatch) {
    const convId = decodeURIComponent(convJoinMatch[1]);
    const conv = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?1 LIMIT 1')
      .bind(convId)
      .first<any>();
    if (!conv || !conv.is_group) return errorResponse('Group not found.', 404);
    if (conv.group_visibility !== 'public') {
      return errorResponse('Only public groups can be joined openly.', 403);
    }

    const parts = safeJsonParse<string[]>(conv.participants, []);
    const details = safeJsonParse<Record<string, any>>(conv.participant_details, {});
    if (!parts.includes(uid)) parts.push(uid);
    details[uid] = {
      displayName: auth.user.display_name,
      username: auth.user.username,
      photoURL: auth.user.photo_url || '',
      bio: auth.user.bio || ''
    };
    const nowIso = new Date().toISOString();

    await env.DB.prepare(
      `UPDATE conversations SET participants = ?1, participant_details = ?2, updated_at = ?3 WHERE id = ?4`
    )
      .bind(JSON.stringify(parts), JSON.stringify(details), nowIso, convId)
      .run();

    const updated = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?1').bind(convId).first();
    const mapped = mapConversationRow(updated);
    await emitRealtimeToUsers(env, parts, { type: 'conversation:update', conversation: mapped });
    return jsonResponse({ conversation: mapped });
  }

  const convLeaveMatch = path.match(/^\/api\/(?:conversations|groups)\/([^/]+)\/leave$/);
  if (method === 'POST' && convLeaveMatch) {
    const convId = decodeURIComponent(convLeaveMatch[1]);
    const conv = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?1 LIMIT 1')
      .bind(convId)
      .first<any>();
    if (!conv || !conv.is_group) return errorResponse('Group not found.', 404);

    const oldParts = safeJsonParse<string[]>(conv.participants, []);
    if (!oldParts.includes(uid)) return errorResponse('You are not in this group.', 403);

    const nextParts = oldParts.filter(p => p !== uid);
    const nextAdmins = safeJsonParse<string[]>(conv.admin_ids, []).filter(a => a !== uid);
    const details = safeJsonParse<Record<string, any>>(conv.participant_details, {});
    delete details[uid];
    const nowIso = new Date().toISOString();

    if (nextParts.length === 0) {
      await env.DB.prepare('DELETE FROM conversations WHERE id = ?1').bind(convId).run();
    } else {
      const nextOwner = conv.owner_id === uid ? nextAdmins[0] || nextParts[0] : conv.owner_id;
      await env.DB.prepare(
        `UPDATE conversations SET owner_id = ?1, admin_ids = ?2, participants = ?3, participant_details = ?4, updated_at = ?5 WHERE id = ?6`
      )
        .bind(
          nextOwner,
          JSON.stringify(nextAdmins),
          JSON.stringify(nextParts),
          JSON.stringify(details),
          nowIso,
          convId
        )
        .run();
    }

    await emitRealtimeToUsers(env, [uid], { type: 'conversation:delete', id: convId });
    return jsonResponse({ success: true });
  }

  const convReadMatch = path.match(/^\/api\/conversations\/([^/]+)\/read$/);
  if (method === 'POST' && convReadMatch) {
    const convId = decodeURIComponent(convReadMatch[1]);
    const conv = await env.DB.prepare('SELECT participants FROM conversations WHERE id = ?1 LIMIT 1')
      .bind(convId)
      .first<{ participants: string }>();
    if (!conv) return errorResponse('Conversation not found.', 404);
    const parts = safeJsonParse<string[]>(conv.participants, []);
    if (!parts.includes(uid) && auth.user.role !== 'admin') {
      return errorResponse('Forbidden conversation access.', 403);
    }

    const msgRows = await env.DB.prepare(
      'SELECT id, sender_id, read_by, delivery_status FROM messages WHERE conversation_id = ?1'
    )
      .bind(convId)
      .all<any>();

    const nowIso = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [];
    const updatedIds: string[] = [];

    for (const row of msgRows.results || []) {
      const readBy = safeJsonParse<string[]>(row.read_by, []);
      const needsReadBy = !readBy.includes(uid);
      const needsStatus = row.sender_id !== uid && row.sender_id !== 'system' && row.delivery_status !== 'read';
      if (needsReadBy || needsStatus) {
        if (needsReadBy) readBy.push(uid);
        updatedIds.push(row.id);
        stmts.push(
          env.DB.prepare(
            'UPDATE messages SET read_by = ?1, delivery_status = ?2, updated_at = ?3 WHERE id = ?4'
          ).bind(
            JSON.stringify(readBy),
            row.sender_id !== uid ? 'read' : row.delivery_status,
            nowIso,
            row.id
          )
        );
      }
    }

    if (stmts.length > 0) {
      await runD1Batch(env.DB, stmts);
      await emitRealtimeToUsers(env, parts, {
        type: 'messages:read',
        conversationId: convId,
        messageIds: updatedIds,
        readerId: uid
      });
    }

    await env.DB.prepare(
      `INSERT INTO conversation_user_prefs (
        conversation_id, user_uid, force_unread, last_read_at, updated_at
      ) VALUES (?1, ?2, 0, ?3, ?3)
       ON CONFLICT(conversation_id, user_uid) DO UPDATE SET
        force_unread = 0, last_read_at = ?3, updated_at = ?3`
    )
      .bind(convId, uid, nowIso)
      .run();

    return jsonResponse({ success: true, updatedIds });
  }

  const convClearMatch = path.match(/^\/api\/conversations\/([^/]+)\/clear$/);
  if (method === 'POST' && convClearMatch) {
    const convId = decodeURIComponent(convClearMatch[1]);
    const conv = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?1 LIMIT 1')
      .bind(convId)
      .first<any>();
    if (!conv) return errorResponse('Conversation not found.', 404);
    const parts = safeJsonParse<string[]>(conv.participants, []);
    if (!parts.includes(uid) && auth.user.role !== 'admin') {
      return errorResponse('Forbidden conversation clear.', 403);
    }

    const mediaRows = await env.DB.prepare(
      'SELECT id, disk_filename, cf_r2_key FROM media_files WHERE conversation_id = ?1'
    )
      .bind(convId)
      .all<{ id: string; disk_filename: string; cf_r2_key: string }>();
    await deleteMediaFilesFromR2AndD1(env, mediaRows.results || []);

    const nowIso = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare('DELETE FROM messages WHERE conversation_id = ?1').bind(convId),
      env.DB.prepare(
        `UPDATE conversations SET last_message_text = 'Messages cleared', updated_at = ?1 WHERE id = ?2`
      ).bind(nowIso, convId)
    ]);

    const updated = mapConversationRow(
      await env.DB.prepare('SELECT * FROM conversations WHERE id = ?1').bind(convId).first()
    );
    await emitRealtimeToUsers(env, parts, {
      type: 'messages:deleted',
      conversationId: convId,
      messageIds: [],
      scope: 'clear'
    });
    await emitRealtimeToUsers(env, parts, { type: 'conversation:update', conversation: updated });
    return jsonResponse({ success: true });
  }

  if (method === 'POST' && path === '/api/messages/delete') {
    const body = (await req.json().catch(() => ({}))) as {
      conversationId?: string;
      messageIds?: string[];
      scope?: 'me' | 'everyone';
    };
    const convId = String(body.conversationId || '').trim();
    const messageIds = Array.isArray(body.messageIds)
      ? body.messageIds.map(String).filter(Boolean)
      : [];
    const scope = body.scope === 'everyone' ? 'everyone' : 'me';

    if (!convId || messageIds.length === 0) {
      return errorResponse('conversationId and messageIds are required.', 400);
    }

    const conv = await env.DB.prepare('SELECT participants FROM conversations WHERE id = ?1 LIMIT 1')
      .bind(convId)
      .first<{ participants: string }>();
    if (!conv) return errorResponse('Conversation not found.', 404);
    const parts = safeJsonParse<string[]>(conv.participants, []);
    if (!parts.includes(uid) && auth.user.role !== 'admin') {
      return errorResponse('Forbidden conversation access.', 403);
    }

    const nowIso = new Date().toISOString();
    const msgStmts: D1PreparedStatement[] = [];
    const mediaToDelete: Array<{ id: string; disk_filename: string; cf_r2_key: string }> = [];
    const mutatedIds: string[] = [];

    for (const msgId of messageIds.slice(0, 100)) {
      const msg = await env.DB.prepare(
        'SELECT id, sender_id, media_url, deleted_for FROM messages WHERE id = ?1 AND conversation_id = ?2 LIMIT 1'
      )
        .bind(msgId, convId)
        .first<any>();
      if (!msg) continue;

      if (scope === 'everyone') {
        if (msg.sender_id !== uid && auth.user.role !== 'admin') {
          continue;
        }
        const mediaId = extractMediaIdFromUrl(msg.media_url);
        if (mediaId) {
          const mf = await env.DB.prepare(
            'SELECT id, disk_filename, cf_r2_key FROM media_files WHERE id = ?1'
          )
            .bind(mediaId)
            .first<{ id: string; disk_filename: string; cf_r2_key: string }>();
          if (mf) mediaToDelete.push(mf);
        }
        mutatedIds.push(msg.id);
        msgStmts.push(
          env.DB.prepare(
            `UPDATE messages SET is_deleted = 1, deleted_for_everyone = 1, text = '', media_url = NULL, media_type = 'none', updated_at = ?1 WHERE id = ?2`
          ).bind(nowIso, msg.id)
        );
      } else {
        const deletedFor = safeJsonParse<string[]>(msg.deleted_for, []);
        if (!deletedFor.includes(uid)) deletedFor.push(uid);
        mutatedIds.push(msg.id);
        msgStmts.push(
          env.DB.prepare('UPDATE messages SET deleted_for = ?1, updated_at = ?2 WHERE id = ?3').bind(
            JSON.stringify(deletedFor),
            nowIso,
            msg.id
          )
        );
      }
    }

    if (mediaToDelete.length > 0) {
      await deleteMediaFilesFromR2AndD1(env, mediaToDelete);
    }
    if (msgStmts.length > 0) {
      await runD1Batch(env.DB, msgStmts);
      await emitRealtimeToUsers(env, scope === 'everyone' ? parts : [uid], {
        type: 'messages:deleted',
        conversationId: convId,
        messageIds: mutatedIds,
        scope,
        userId: uid
      });
    }

    return jsonResponse({ success: true, deletedIds: mutatedIds });
  }

  const convPrefsMatch = path.match(/^\/api\/conversations\/([^/]+)\/prefs$/);
  if (method === 'PATCH' && convPrefsMatch) {
    const convId = decodeURIComponent(convPrefsMatch[1]);
    const body = (await req.json().catch(() => ({}))) as Record<string, any>;
    const existing = await env.DB.prepare(
      'SELECT * FROM conversation_user_prefs WHERE conversation_id = ?1 AND user_uid = ?2 LIMIT 1'
    )
      .bind(convId, uid)
      .first<any>();

    const nowIso = new Date().toISOString();
    const next = {
      is_pinned: body.isPinned !== undefined ? (body.isPinned ? 1 : 0) : existing?.is_pinned || 0,
      is_muted: body.isMuted !== undefined ? (body.isMuted ? 1 : 0) : existing?.is_muted || 0,
      is_archived:
        body.isArchived !== undefined ? (body.isArchived ? 1 : 0) : existing?.is_archived || 0,
      is_blocked: body.isBlocked !== undefined ? (body.isBlocked ? 1 : 0) : existing?.is_blocked || 0,
      force_unread:
        body.forceUnread !== undefined ? (body.forceUnread ? 1 : 0) : existing?.force_unread || 0,
      last_read_at: body.lastReadAt !== undefined ? body.lastReadAt : existing?.last_read_at || null
    };

    await env.DB.prepare(
      `INSERT INTO conversation_user_prefs (
        conversation_id, user_uid, is_pinned, is_muted, is_archived, is_blocked, force_unread, last_read_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT(conversation_id, user_uid) DO UPDATE SET
        is_pinned = ?3, is_muted = ?4, is_archived = ?5, is_blocked = ?6,
        force_unread = ?7, last_read_at = ?8, updated_at = ?9`
    )
      .bind(
        convId,
        uid,
        next.is_pinned,
        next.is_muted,
        next.is_archived,
        next.is_blocked,
        next.force_unread,
        next.last_read_at,
        nowIso
      )
      .run();

    return jsonResponse({ success: true });
  }

  // Messages collection inside conversation
  const convMsgsMatch = path.match(/^\/api\/conversations\/([^/]+)\/messages$/);
  if (convMsgsMatch) {
    const convId = decodeURIComponent(convMsgsMatch[1]);
    const conv = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?1 LIMIT 1')
      .bind(convId)
      .first<any>();

    if (method === 'GET') {
      if (!conv) return jsonResponse({ messages: [] });
      const parts = safeJsonParse<string[]>(conv.participants, []);
      if (!parts.includes(uid) && auth.user.role !== 'admin') {
        return errorResponse('Forbidden conversation access.', 403);
      }

      const beforeIso = url.searchParams.get('before')?.trim() || '';
      const rawLimit = Number(url.searchParams.get('limit') || 0);

      let rows: any[] = [];
      if (beforeIso || rawLimit > 0) {
        const limit = Math.max(1, Math.min(200, rawLimit || 40));
        if (beforeIso) {
          const res = await env.DB.prepare(
            `SELECT * FROM messages WHERE conversation_id = ?1 AND created_at < ?2
             ORDER BY created_at DESC LIMIT ?3`
          )
            .bind(convId, beforeIso, limit)
            .all<any>();
          rows = (res.results || []).reverse();
        } else {
          const res = await env.DB.prepare(
            `SELECT * FROM messages WHERE conversation_id = ?1 ORDER BY created_at DESC LIMIT ?2`
          )
            .bind(convId, limit)
            .all<any>();
          rows = (res.results || []).reverse();
        }
      } else {
        const res = await env.DB.prepare(
          'SELECT * FROM messages WHERE conversation_id = ?1 ORDER BY created_at ASC LIMIT 300'
        )
          .bind(convId)
          .all<any>();
        rows = res.results || [];
      }

      // Mark unread incoming 'sent' messages as 'delivered' when recipient fetches
      const toDeliver = rows.filter(
        r => r.sender_id !== uid && r.delivery_status === 'sent'
      );
      if (toDeliver.length > 0) {
        const deliverStmts = toDeliver.map(r =>
          env.DB.prepare("UPDATE messages SET delivery_status = 'delivered' WHERE id = ?1").bind(r.id)
        );
        await runD1Batch(env.DB, deliverStmts);
      }

      return jsonResponse({
        messages: rows.map(r => mapMessageRow(r, uid))
      });
    }

    if (method === 'POST') {
      if (!conv) return errorResponse('Conversation not found.', 404);
      const parts = safeJsonParse<string[]>(conv.participants, []);
      if (!parts.includes(uid) && auth.user.role !== 'admin') {
        return errorResponse('Forbidden conversation write.', 403);
      }

      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      const msgId =
        typeof body.id === 'string' && body.id.trim() ? body.id.trim() : crypto.randomUUID();
      const text = String(body.text || '').slice(0, 8000);
      const mediaType = ['image', 'video', 'audio', 'file'].includes(body.mediaType)
        ? body.mediaType
        : 'none';
      const mediaUrl = typeof body.mediaUrl === 'string' ? body.mediaUrl.slice(0, 2048) : null;
      const audioDuration =
        body.audioDuration !== undefined && body.audioDuration !== null
          ? Number(body.audioDuration)
          : null;
      const nowIso = new Date().toISOString();

      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO messages (
            id, conversation_id, sender_id, sender_name, text, media_type, media_url, audio_duration,
            delivery_status, read_by, reactions, is_edited, is_deleted, deleted_for, deleted_for_everyone,
            reply_to_message_id, reply_to_text, once_voice_consumed_by, created_at, updated_at
          ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'sent',?9,'{}',0,0,'[]',0,?10,?11,'[]',?12,?12)`
        ).bind(
          msgId,
          convId,
          uid,
          auth.user.display_name,
          text,
          mediaType,
          mediaUrl,
          audioDuration,
          JSON.stringify([uid]),
          body.replyToMessageId || null,
          body.replyToText ? String(body.replyToText).slice(0, 500) : null,
          nowIso
        ),
        env.DB.prepare(
          `UPDATE conversations
           SET last_message_text = ?1, last_message_sender_id = ?2, last_message_at = ?3, updated_at = ?3
           WHERE id = ?4`
        ).bind(
          text || (mediaType !== 'none' ? `[${mediaType}]` : ''),
          uid,
          nowIso,
          convId
        )
      ]);

      const savedRow = await env.DB.prepare('SELECT * FROM messages WHERE id = ?1').bind(msgId).first();
      const mapped = mapMessageRow(savedRow, uid);

      await emitRealtimeToUsers(env, parts, {
        type: 'message:new',
        message: mapped
      });

      const recipients = parts.filter(p => p !== uid);
      if (recipients.length > 0) {
        await dispatchWebPushAlerts(env, recipients, {
          alertType: 'message',
          conversationId: convId,
          tag: `msg-${convId}`
        }).catch(() => {});
      }

      return jsonResponse({ message: mapped }, 201);
    }
  }

  // Single Conversation CRUD (/api/conversations/:id)
  const convIdMatch = path.match(/^\/api\/conversations\/([^/]+)$/);
  if (convIdMatch) {
    const convId = decodeURIComponent(convIdMatch[1]);
    const conv = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?1 LIMIT 1')
      .bind(convId)
      .first<any>();
    if (!conv) return errorResponse('Conversation not found.', 404);
    const parts = safeJsonParse<string[]>(conv.participants, []);
    const admins = safeJsonParse<string[]>(conv.admin_ids, []);

    if (method === 'GET') {
      if (!parts.includes(uid) && conv.group_visibility !== 'public' && auth.user.role !== 'admin') {
        return errorResponse('Forbidden.', 403);
      }
      return jsonResponse({ conversation: mapConversationRow(conv) });
    }

    if (method === 'PATCH') {
      if (!parts.includes(uid) && auth.user.role !== 'admin') {
        return errorResponse('Forbidden.', 403);
      }
      const isGroupAdmin =
        !conv.is_group ||
        conv.owner_id === uid ||
        admins.includes(uid) ||
        auth.user.role === 'admin';
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;

      if (
        (body.groupName !== undefined ||
          body.groupDescription !== undefined ||
          body.groupPhoto !== undefined ||
          body.groupVisibility !== undefined ||
          body.participants !== undefined ||
          body.adminIds !== undefined) &&
        !isGroupAdmin
      ) {
        return errorResponse('Only group admins can update group settings.', 403);
      }

      const nextParticipants = Array.isArray(body.participants)
        ? Array.from(new Set(body.participants.map(String)))
        : parts;
      const nextAdmins = Array.isArray(body.adminIds)
        ? Array.from(new Set(body.adminIds.map(String)))
        : admins;
      const nowIso = new Date().toISOString();

      await env.DB.prepare(
        `UPDATE conversations
         SET group_name = ?1, group_description = ?2, group_photo = ?3, group_visibility = ?4,
             participants = ?5, admin_ids = ?6, participant_details = ?7, updated_at = ?8
         WHERE id = ?9`
      )
        .bind(
          body.groupName !== undefined ? body.groupName : conv.group_name,
          body.groupDescription !== undefined ? body.groupDescription : conv.group_description,
          body.groupPhoto !== undefined ? body.groupPhoto : conv.group_photo,
          body.groupVisibility === 'public'
            ? 'public'
            : body.groupVisibility === 'private'
            ? 'private'
            : conv.group_visibility,
          JSON.stringify(nextParticipants),
          JSON.stringify(nextAdmins),
          body.participantDetails !== undefined
            ? JSON.stringify(body.participantDetails)
            : conv.participant_details,
          nowIso,
          convId
        )
        .run();

      const updated = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?1').bind(convId).first();
      const mapped = mapConversationRow(updated);
      const notifySet = Array.from(new Set([...parts, ...nextParticipants]));
      await emitRealtimeToUsers(env, notifySet, { type: 'conversation:update', conversation: mapped });
      return jsonResponse({ conversation: mapped });
    }

    if (method === 'DELETE') {
      const canDelete =
        !conv.is_group ||
        conv.owner_id === uid ||
        admins.includes(uid) ||
        auth.user.role === 'admin';
      if (!canDelete) return errorResponse('Not authorized to delete this conversation.', 403);

      const mediaRows = await env.DB.prepare(
        'SELECT id, disk_filename, cf_r2_key FROM media_files WHERE conversation_id = ?1'
      )
        .bind(convId)
        .all<{ id: string; disk_filename: string; cf_r2_key: string }>();
      await deleteMediaFilesFromR2AndD1(env, mediaRows.results || []);
      await env.DB.prepare('DELETE FROM conversations WHERE id = ?1').bind(convId).run();

      await emitRealtimeToUsers(env, parts, { type: 'conversation:delete', id: convId });
      return jsonResponse({ success: true });
    }
  }

  // --------------------------------------------------------------------------
  // 7. Individual Message Mutations
  // --------------------------------------------------------------------------
  const msgActionMatch = path.match(
    /^\/api\/messages\/([^/]+)(?:\/(react|read|once-voice-consume|consume-voice))?$/
  );
  if (msgActionMatch) {
    const msgId = decodeURIComponent(msgActionMatch[1]);
    const subAction = msgActionMatch[2] === 'consume-voice' ? 'once-voice-consume' : msgActionMatch[2] || '';

    const msg = await env.DB.prepare('SELECT * FROM messages WHERE id = ?1 LIMIT 1').bind(msgId).first<any>();
    if (!msg) return errorResponse('Message not found.', 404);
    const conv = await env.DB.prepare('SELECT participants FROM conversations WHERE id = ?1 LIMIT 1')
      .bind(msg.conversation_id)
      .first<{ participants: string }>();
    const parts = conv ? safeJsonParse<string[]>(conv.participants, []) : [];
    if (!parts.includes(uid) && auth.user.role !== 'admin') {
      return errorResponse('Forbidden message access.', 403);
    }

    const nowIso = new Date().toISOString();

    if (method === 'POST' && subAction === 'react') {
      const body = (await req.json().catch(() => ({}))) as { emoji?: string };
      const emoji = String(body.emoji || '').trim();
      if (!emoji) return errorResponse('Emoji required.', 400);

      const reactions = safeJsonParse<Record<string, string[]>>(msg.reactions, {});
      const list = Array.isArray(reactions[emoji]) ? [...reactions[emoji]] : [];
      if (list.includes(uid)) {
        reactions[emoji] = list.filter(u => u !== uid);
        if (reactions[emoji].length === 0) delete reactions[emoji];
      } else {
        reactions[emoji] = [...list, uid];
      }

      await env.DB.prepare('UPDATE messages SET reactions = ?1, updated_at = ?2 WHERE id = ?3')
        .bind(JSON.stringify(reactions), nowIso, msgId)
        .run();

      const updated = mapMessageRow(
        await env.DB.prepare('SELECT * FROM messages WHERE id = ?1').bind(msgId).first(),
        uid
      );
      await emitRealtimeToUsers(env, parts, { type: 'message:update', message: updated });
      return jsonResponse({ message: updated });
    }

    if (method === 'POST' && subAction === 'read') {
      const readBy = safeJsonParse<string[]>(msg.read_by, []);
      if (!readBy.includes(uid)) readBy.push(uid);
      const nextStatus = msg.sender_id !== uid ? 'read' : msg.delivery_status;

      await env.DB.prepare(
        'UPDATE messages SET read_by = ?1, delivery_status = ?2, updated_at = ?3 WHERE id = ?4'
      )
        .bind(JSON.stringify(readBy), nextStatus, nowIso, msgId)
        .run();

      const updated = mapMessageRow(
        await env.DB.prepare('SELECT * FROM messages WHERE id = ?1').bind(msgId).first(),
        uid
      );
      await emitRealtimeToUsers(env, parts, { type: 'message:update', message: updated });
      return jsonResponse({ message: updated });
    }

    if (method === 'POST' && subAction === 'once-voice-consume') {
      const consumed = safeJsonParse<string[]>(msg.once_voice_consumed_by, []);
      if (!consumed.includes(uid)) consumed.push(uid);
      const readBy = safeJsonParse<string[]>(msg.read_by, []);
      if (!readBy.includes(uid)) readBy.push(uid);

      await env.DB.prepare(
        `UPDATE messages SET once_voice_consumed_by = ?1, read_by = ?2, delivery_status = 'read', updated_at = ?3 WHERE id = ?4`
      )
        .bind(JSON.stringify(consumed), JSON.stringify(readBy), nowIso, msgId)
        .run();

      const updated = mapMessageRow(
        await env.DB.prepare('SELECT * FROM messages WHERE id = ?1').bind(msgId).first(),
        uid
      );
      await emitRealtimeToUsers(env, parts, { type: 'message:update', message: updated });
      return jsonResponse({ message: updated });
    }

    if (method === 'PATCH' && !subAction) {
      if (msg.sender_id !== uid && auth.user.role !== 'admin') {
        return errorResponse('Only sender can edit a message.', 403);
      }
      const body = (await req.json().catch(() => ({}))) as { text?: string };
      const text = String(body.text || '').slice(0, 8000);
      await env.DB.prepare(
        'UPDATE messages SET text = ?1, is_edited = 1, updated_at = ?2 WHERE id = ?3'
      )
        .bind(text, nowIso, msgId)
        .run();

      const updated = mapMessageRow(
        await env.DB.prepare('SELECT * FROM messages WHERE id = ?1').bind(msgId).first(),
        uid
      );
      await emitRealtimeToUsers(env, parts, { type: 'message:update', message: updated });
      return jsonResponse({ message: updated });
    }

    if (method === 'DELETE' && !subAction) {
      const scope = url.searchParams.get('scope') === 'everyone' ? 'everyone' : 'me';
      if (scope === 'everyone') {
        if (msg.sender_id !== uid && auth.user.role !== 'admin') {
          return errorResponse('Only sender or admin can delete for everyone.', 403);
        }
        const mediaId = extractMediaIdFromUrl(msg.media_url);
        if (mediaId) {
          const mf = await env.DB.prepare('SELECT id, disk_filename, cf_r2_key FROM media_files WHERE id = ?1')
            .bind(mediaId)
            .first<{ id: string; disk_filename: string; cf_r2_key: string }>();
          if (mf) await deleteMediaFilesFromR2AndD1(env, [mf]);
        }
        await env.DB.prepare(
          `UPDATE messages SET is_deleted = 1, deleted_for_everyone = 1, text = '', media_url = NULL, media_type = 'none', updated_at = ?1 WHERE id = ?2`
        )
          .bind(nowIso, msgId)
          .run();
      } else {
        const deletedFor = safeJsonParse<string[]>(msg.deleted_for, []);
        if (!deletedFor.includes(uid)) deletedFor.push(uid);
        await env.DB.prepare('UPDATE messages SET deleted_for = ?1, updated_at = ?2 WHERE id = ?3')
          .bind(JSON.stringify(deletedFor), nowIso, msgId)
          .run();
      }

      const updated = mapMessageRow(
        await env.DB.prepare('SELECT * FROM messages WHERE id = ?1').bind(msgId).first(),
        uid
      );
      await emitRealtimeToUsers(env, scope === 'everyone' ? parts : [uid], {
        type: 'message:update',
        message: updated
      });
      return jsonResponse({ message: updated });
    }
  }

  // --------------------------------------------------------------------------
  // 8. 24-Hour Status Stories
  // --------------------------------------------------------------------------
  if (method === 'GET' && path === '/api/statuses') {
    const nowIso = new Date().toISOString();
    const res = await env.DB.prepare(
      'SELECT * FROM statuses WHERE expires_at > ?1 ORDER BY created_at DESC LIMIT 200'
    )
      .bind(nowIso)
      .all();
    return jsonResponse({ statuses: (res.results || []).map(mapStatusRow) });
  }

  if (method === 'POST' && path === '/api/statuses') {
    const body = (await req.json().catch(() => ({}))) as Record<string, any>;
    const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : crypto.randomUUID();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = body.expiresAt || new Date(nowMs + 24 * 3600 * 1000).toISOString();
    const stType = ['text', 'image', 'video'].includes(body.type) ? body.type : 'text';

    await env.DB.prepare(
      `INSERT INTO statuses (
        id, user_id, user_name, user_photo, type, text, media_url, bg_color, caption, viewers, created_at, updated_at, expires_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, '[]', ?10, ?10, ?11)`
    )
      .bind(
        id,
        uid,
        auth.user.display_name,
        auth.user.photo_url || '',
        stType,
        String(body.text || '').slice(0, 1200),
        String(body.mediaUrl || '').slice(0, 2048),
        String(body.bgColor || '#18181B').slice(0, 32),
        String(body.caption || '').slice(0, 400),
        nowIso,
        expiresAt
      )
      .run();

    const saved = mapStatusRow(await env.DB.prepare('SELECT * FROM statuses WHERE id = ?1').bind(id).first());
    await emitRealtimeBroadcast(env, { type: 'status:new', status: saved });
    return jsonResponse({ status: saved }, 201);
  }

  const statusViewMatch = path.match(/^\/api\/statuses\/([^/]+)\/view$/);
  if (method === 'POST' && statusViewMatch) {
    const statusId = decodeURIComponent(statusViewMatch[1]);
    const st = await env.DB.prepare('SELECT * FROM statuses WHERE id = ?1 LIMIT 1').bind(statusId).first<any>();
    if (!st) return errorResponse('Status not found.', 404);
    const viewers = safeJsonParse<string[]>(st.viewers, []);
    if (!viewers.includes(uid)) viewers.push(uid);
    await env.DB.prepare('UPDATE statuses SET viewers = ?1, updated_at = ?2 WHERE id = ?3')
      .bind(JSON.stringify(viewers), new Date().toISOString(), statusId)
      .run();

    const updated = mapStatusRow(await env.DB.prepare('SELECT * FROM statuses WHERE id = ?1').bind(statusId).first());
    await emitRealtimeBroadcast(env, { type: 'status:update', status: updated });
    return jsonResponse({ status: updated });
  }

  const statusDelMatch = path.match(/^\/api\/statuses\/([^/]+)$/);
  if (method === 'DELETE' && statusDelMatch) {
    const statusId = decodeURIComponent(statusDelMatch[1]);
    const st = await env.DB.prepare('SELECT * FROM statuses WHERE id = ?1 LIMIT 1').bind(statusId).first<any>();
    if (!st) return errorResponse('Status not found.', 404);
    if (st.user_id !== uid && auth.user.role !== 'admin') {
      return errorResponse('Not authorized to delete this status.', 403);
    }

    const mediaId = extractMediaIdFromUrl(st.media_url);
    if (mediaId) {
      const mf = await env.DB.prepare('SELECT id, disk_filename, cf_r2_key FROM media_files WHERE id = ?1')
        .bind(mediaId)
        .first<{ id: string; disk_filename: string; cf_r2_key: string }>();
      if (mf) await deleteMediaFilesFromR2AndD1(env, [mf]);
    }
    await env.DB.prepare('DELETE FROM statuses WHERE id = ?1').bind(statusId).run();
    await emitRealtimeBroadcast(env, { type: 'status:delete', id: statusId });
    return jsonResponse({ success: true });
  }

  // --------------------------------------------------------------------------
  // 9. Web Push Notifications (RFC 8291/8292 Pure Web Crypto)
  // --------------------------------------------------------------------------
  if (method === 'GET' && path === '/api/push/vapid-public-key') {
    const keys = await ensureVapidKeypair(env);
    return jsonResponse({ publicKey: keys.publicKey });
  }

  if (method === 'POST' && path === '/api/push/subscribe') {
    const body = (await req.json().catch(() => ({}))) as { subscription?: any };
    const sub = body.subscription;
    const endpoint = String(sub?.endpoint || '').trim();
    if (!endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
      return errorResponse('Valid PushSubscription required.', 400);
    }
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO push_subscriptions (user_uid, endpoint, subscription_json, updated_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(endpoint) DO UPDATE SET user_uid = ?1, subscription_json = ?3, updated_at = ?4`
    )
      .bind(uid, endpoint, JSON.stringify(sub), nowIso)
      .run();
    return jsonResponse({ success: true });
  }

  if (method === 'POST' && path === '/api/push/notify') {
    const body = (await req.json().catch(() => ({}))) as {
      recipientIds?: string[];
      alertType?: 'message' | 'friend_request';
      conversationId?: string | null;
      tag?: string;
    };
    const recipientIds = Array.isArray(body.recipientIds)
      ? body.recipientIds.map(String).filter(id => id && id !== uid)
      : [];
    const sentCount = await dispatchWebPushAlerts(env, recipientIds, {
      alertType: body.alertType === 'friend_request' ? 'friend_request' : 'message',
      conversationId: body.conversationId || null,
      tag: body.tag || `calc-alert-${Date.now()}`
    });
    return jsonResponse({ success: true, sentCount });
  }

  if (method === 'GET' && path === '/api/push/pending') {
    const res = await env.DB.prepare(
      `SELECT id, alert_type, conversation_id, tag, created_at
       FROM pending_alerts
       WHERE recipient_uid = ?1 AND delivered = 0
       ORDER BY created_at DESC LIMIT 10`
    )
      .bind(uid)
      .all<any>();
    const alerts = res.results || [];
    if (alerts.length > 0) {
      const markStmts = alerts.map(a =>
        env.DB.prepare('UPDATE pending_alerts SET delivered = 1 WHERE id = ?1').bind(a.id)
      );
      await runD1Batch(env.DB, markStmts);
    }
    return jsonResponse({ alerts });
  }

  // --------------------------------------------------------------------------
  // 10. ERROREX AI Assistant (Server-Side Gemini API Key via Worker Env)
  // --------------------------------------------------------------------------
  if (method === 'POST' && path === '/api/ai/chat') {
    const rl = await consumeRateLimit(env.DB, `ai:${uid}`, 40, 60 * 1000);
    if (!rl.allowed) {
      return errorResponse(`AI rate limit reached. Retry in ${rl.retryAfterSeconds}s.`, 429);
    }

    const body = (await req.json().catch(() => ({}))) as {
      message?: string;
      history?: any[];
      stream?: boolean;
    };
    const message = String(body.message || '').trim();
    if (!message) return errorResponse('Message text required.', 400);

    const history = Array.isArray(body.history) ? body.history.slice(-20) : undefined;
    const apiKey = (env.GEMINI_API_KEY || '').trim();

    if (body.stream) {
      const encoder = new TextEncoder();
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();

      const writeEvent = async (obj: unknown) => {
        await writer.write(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
      };

      void (async () => {
        try {
          const result = await generateServerAiStream(
            message,
            history,
            chunk => {
              void writeEvent({ chunk });
            },
            apiKey
          );
          await writeEvent({ done: true, reply: result.reply, engine: result.engine });
        } catch (err: any) {
          await writeEvent({ error: err?.message || 'AI error' });
        } finally {
          await writer.close().catch(() => {});
        }
      })();

      return new Response(readable, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform'
        }
      });
    }

    const result = await generateServerAiReply(message, history, apiKey);
    return jsonResponse(result);
  }

  return errorResponse(`API route not found: ${path}`, 404);
}
