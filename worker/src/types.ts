export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  REALTIME_HUB: DurableObjectNamespace;
  ASSETS?: Fetcher;
  APP_URL?: string;
  SESSION_SECRET?: string;
  BACKUP_ENCRYPTION_KEY?: string;
  GEMINI_API_KEY?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  ADMIN_EMAIL?: string;
  ADMIN_PASSWORD?: string;
  ADMIN_NAME?: string;
  ADMIN_PIN?: string;
  MAX_UPLOAD_MB?: string;
  ENVIRONMENT?: string;
}

export interface PrivacySettings {
  profilePhoto: 'everyone' | 'contacts' | 'nobody';
  bio: 'everyone' | 'contacts' | 'nobody';
  lastSeen: 'everyone' | 'contacts' | 'nobody';
  readReceipts: boolean;
}

export interface DbUserRow {
  uid: string;
  email: string;
  username: string;
  display_name: string;
  password_hash: string;
  password_reset_required: number;
  auth_migration_source: string;
  role: 'admin' | 'member';
  is_permanent_owner: number;
  is_banned: number;
  photo_url: string;
  bio: string;
  privacy_settings: string;
  pin_hash: string;
  has_pin: number;
  failed_pin_attempts: number;
  pin_locked_until: string | null;
  is_online: number;
  last_seen: string;
  created_at: string;
  updated_at: string;
}

export interface AuthedContext {
  user: DbUserRow;
  tokenHash: string;
}

export function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(data), { status, headers });
}

export function errorResponse(message: string, status = 400, extra?: Record<string, unknown>): Response {
  return jsonResponse({ error: message, ...(extra || {}) }, status);
}
