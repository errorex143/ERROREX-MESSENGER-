import type { Env } from './types';

export const SESSION_COOKIE_NAME = 'errorex_sid';
export const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days

export const ALLOWED_MEDIA_MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/octet-stream': '.bin'
};

export function isValidUuidLike(val: unknown): val is string {
  return (
    typeof val === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val.trim())
  );
}

export function normalizeBaseMime(mime: string | null | undefined): string {
  return String(mime || '').split(';')[0].trim().toLowerCase();
}

export function sanitizeOriginalFilename(name: string | null | undefined): string {
  const cleaned = String(name || 'upload')
    .replace(/[\x00-\x1f<>:"/\\|?*]+/g, '_')
    .trim();
  return cleaned.slice(0, 120) || 'upload';
}

export function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.get('Cookie') || '';
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function extractSessionToken(req: Request, url: URL): string {
  const auth = req.headers.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE_NAME]) {
    return cookies[SESSION_COOKIE_NAME];
  }
  const queryToken = url.searchParams.get('token');
  if (queryToken) return queryToken.trim();
  return '';
}

export function buildSessionCookieHeader(
  token: string,
  reqUrl: URL,
  maxAgeSeconds = Math.floor(SESSION_TTL_MS / 1000)
): string {
  const isSecure = reqUrl.protocol === 'https:';
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, maxAgeSeconds)}`
  ];
  if (isSecure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function buildClearSessionCookieHeader(reqUrl: URL): string {
  return buildSessionCookieHeader('', reqUrl, 0);
}

export function getClientIp(req: Request): string {
  return (
    req.headers.get('CF-Connecting-IP') ||
    req.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

export function isOriginAllowedForMutation(req: Request, reqUrl: URL, env: Env): boolean {
  const originHeader = req.headers.get('Origin');
  if (!originHeader) {
    return true;
  }
  let originUrl: URL;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }

  if (originUrl.origin === reqUrl.origin) return true;
  if (
    originUrl.hostname === 'localhost' ||
    originUrl.hostname === '127.0.0.1'
  ) {
    return true;
  }
  if (env.APP_URL) {
    try {
      const configured = new URL(env.APP_URL);
      if (originUrl.origin === configured.origin) return true;
    } catch {
      // ignore invalid APP_URL
    }
  }
  return false;
}

export async function consumeRateLimit(
  db: D1Database,
  bucketKey: string,
  maxHits: number,
  windowMs: number
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const now = Date.now();
  const existing = await db
    .prepare('SELECT count, reset_at FROM rate_limits WHERE bucket_key = ?1')
    .bind(bucketKey)
    .first<{ count: number; reset_at: number }>()
    .catch(() => null);

  if (!existing || existing.reset_at <= now) {
    const resetAt = now + windowMs;
    await db
      .prepare(
        `INSERT INTO rate_limits (bucket_key, count, reset_at) VALUES (?1, 1, ?2)
         ON CONFLICT(bucket_key) DO UPDATE SET count = 1, reset_at = ?2`
      )
      .bind(bucketKey, resetAt)
      .run()
      .catch(() => {});
    return { allowed: true, retryAfterSeconds: 0 };
  }

  if (existing.count >= maxHits) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.reset_at - now) / 1000))
    };
  }

  await db
    .prepare('UPDATE rate_limits SET count = count + 1 WHERE bucket_key = ?1')
    .bind(bucketKey)
    .run()
    .catch(() => {});

  return { allowed: true, retryAfterSeconds: 0 };
}

export function getEffectiveEncryptionSecret(env: Env): string {
  const k = (env.BACKUP_ENCRYPTION_KEY || '').trim();
  if (k && k.length >= 16) return k;
  const s = (env.SESSION_SECRET || '').trim();
  if (s && s.length >= 16) return s;
  return 'errorex-local-dev-ephemeral-secret-change-in-production';
}

export function parseHttpRange(
  rangeHeader: string | null,
  totalSize: number
): { offset: number; length: number; start: number; end: number } | 'none' | 'unsatisfiable' {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return 'none';
  if (totalSize <= 0) return 'unsatisfiable';
  const spec = rangeHeader.slice(6).split(',')[0].trim();
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) return 'unsatisfiable';
  const startRaw = spec.slice(0, dashIdx).trim();
  const endRaw = spec.slice(dashIdx + 1).trim();

  let start: number;
  let end: number;

  if (startRaw === '') {
    const suffixLen = Number(endRaw);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) return 'unsatisfiable';
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(startRaw);
    if (!Number.isInteger(start) || start < 0 || start >= totalSize) return 'unsatisfiable';
    end = endRaw ? Math.min(totalSize - 1, Number(endRaw)) : totalSize - 1;
    if (!Number.isInteger(end) || end < start) return 'unsatisfiable';
  }

  return {
    offset: start,
    length: end - start + 1,
    start,
    end
  };
}

export function applySecurityHeaders(headers: Headers): void {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
}
