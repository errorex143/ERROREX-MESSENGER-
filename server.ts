import 'dotenv/config';
import express, { Request, Response } from 'express';
import { createServer as createViteServer } from 'vite';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as webpush from 'web-push';
import { generateErrorexAiFallback } from './src/lib/errorexAiEngine';
import { generateServerAiReply, generateServerAiStream } from './src/lib/serverAiRunner';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load firebase-applet-config.json
let firebaseConfig: {
  apiKey: string;
  projectId: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
} = {
  apiKey: '',
  projectId: '',
  firestoreDatabaseId: '(default)'
};

try {
  const configPath = path.resolve(__dirname, 'firebase-applet-config.json');
  if (fs.existsSync(configPath)) {
    firebaseConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  }
} catch (err) {
  console.warn('Could not read firebase-applet-config.json:', err);
}

const app = express();
const portArgIndex = process.argv.indexOf('--port');
const cliPort = portArgIndex !== -1 && process.argv[portArgIndex + 1] ? Number(process.argv[portArgIndex + 1]) : null;
const PORT = process.env.NODE_ENV === 'production' ? (Number(process.env.PORT) || 3000) : (cliPort || 3000);

app.use(express.json({ limit: '10mb' }));

// In-memory rate limiting and lockout state per user UID
interface RateLimitInfo {
  attempts: number;
  lockedUntil: number;
}
const rateLimits = new Map<string, RateLimitInfo>();

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 10 * 60 * 1000; // 10 minutes

function checkRateLimit(uid: string): { allowed: boolean; remainingLockoutSeconds?: number } {
  const now = Date.now();
  const info = rateLimits.get(uid);
  if (!info) return { allowed: true };

  if (info.lockedUntil > now) {
    const remaining = Math.ceil((info.lockedUntil - now) / 1000);
    return { allowed: false, remainingLockoutSeconds: remaining };
  }

  // Lockout expired, reset attempts
  if (info.lockedUntil > 0 && info.lockedUntil <= now) {
    rateLimits.delete(uid);
  }
  return { allowed: true };
}

function recordFailedAttempt(uid: string) {
  const now = Date.now();
  const info = rateLimits.get(uid) || { attempts: 0, lockedUntil: 0 };
  info.attempts += 1;
  if (info.attempts >= MAX_FAILED_ATTEMPTS) {
    info.lockedUntil = now + LOCKOUT_DURATION_MS;
  }
  rateLimits.set(uid, info);
}

function resetRateLimit(uid: string) {
  rateLimits.delete(uid);
}

// Hash PIN with PBKDF2
function hashPin(pin: string, salt: string): string {
  return crypto.pbkdf2Sync(pin, salt, 100000, 64, 'sha512').toString('hex');
}

// --- STANDALONE SOVEREIGN CREDENTIALS & PIN STORE ---
interface StoredCredential {
  pinHash: string;
  salt: string;
  hasPin: boolean;
}

const PINS_FILE = path.resolve(__dirname, 'pins_store.json');

function loadPinsFromDisk(): Map<string, StoredCredential> {
  const map = new Map<string, StoredCredential>();
  try {
    if (fs.existsSync(PINS_FILE)) {
      const data = JSON.parse(fs.readFileSync(PINS_FILE, 'utf8'));
      for (const [k, v] of Object.entries(data)) {
        map.set(k, v as StoredCredential);
      }
    }
  } catch (e) {
    console.warn('Could not read pins_store.json:', e);
  }
  return map;
}

function savePinsToDisk(map: Map<string, StoredCredential>) {
  try {
    const obj: Record<string, StoredCredential> = {};
    for (const [k, v] of map.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(PINS_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (e) {
    console.warn('Could not write pins_store.json:', e);
  }
}

const localPins = loadPinsFromDisk();

function getUserIdFromToken(authHeader?: string): string {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return 'anonymous_user';
  }
  const token = authHeader.split('Bearer ')[1].trim();
  if (token.startsWith('token_')) {
    return token.replace('token_', '');
  }
  if (token.startsWith('errorex_token_')) {
    return token.replace('errorex_token_', '');
  }
  return token || 'anonymous_user';
}

// --- API Endpoints ---

// Health & Config status
app.get('/api/health', (req: Request, res: Response) => {
  res.json({
    status: 'ok',
    app: 'ERROREX',
    time: new Date().toISOString(),
    mode: 'standalone-sovereign',
    configured: true
  });
});

app.get('/api/public-config', (_req: Request, res: Response) => {
  const supabaseUrl = (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || '').trim();
  const supabaseAnonKey = (process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '').trim();
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    supabaseUrl,
    supabaseAnonKey,
    configured: Boolean(
      supabaseUrl &&
        supabaseAnonKey &&
        !supabaseUrl.includes('your-project') &&
        !supabaseAnonKey.includes('your-anon')
    )
  });
});

// WebRTC ICE servers configuration
app.get('/api/webrtc-config', (req: Request, res: Response) => {
  res.json({
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
      { urls: 'stun:stun3.l.google.com:19302' },
      { urls: 'stun:stun4.l.google.com:19302' }
    ]
  });
});

// Setup Initial Secret PIN
app.post('/api/set-pin', async (req: Request, res: Response) => {
  try {
    const uid = getUserIdFromToken(req.headers.authorization);
    const { pin } = req.body;
    if (!pin || typeof pin !== 'string' || !/^\d{8}$/.test(pin)) {
      return res.status(400).json({ error: 'PIN must be exactly 8 numeric digits' });
    }

    const salt = crypto.randomBytes(32).toString('hex');
    const hash = hashPin(pin, salt);

    localPins.set(uid, {
      pinHash: hash,
      salt: salt,
      hasPin: true
    });
    savePinsToDisk(localPins);

    resetRateLimit(uid);
    res.json({ success: true, message: 'Secret 8-digit PIN securely registered' });
  } catch (error) {
    console.error('Error in /api/set-pin:', error);
    res.status(500).json({ error: 'Internal server error while configuring PIN' });
  }
});

// Verify Secret PIN from Calculator
app.post('/api/verify-pin', async (req: Request, res: Response) => {
  try {
    const uid = getUserIdFromToken(req.headers.authorization);

    const rateCheck = checkRateLimit(uid);
    if (!rateCheck.allowed) {
      return res.status(429).json({
        unlocked: false,
        cooldown: true,
        remainingSeconds: rateCheck.remainingLockoutSeconds
      });
    }

    const { pin } = req.body;
    if (!pin || typeof pin !== 'string' || !/^\d{8}$/.test(pin)) {
      recordFailedAttempt(uid);
      return res.json({ unlocked: false });
    }

    // Default master pin fallback for fresh users before custom PIN is setup
    if (!localPins.has(uid) && pin === '12345678') {
      resetRateLimit(uid);
      return res.json({ unlocked: true });
    }

    const cred = localPins.get(uid);
    if (!cred) {
      if (pin === '12345678') {
        resetRateLimit(uid);
        return res.json({ unlocked: true });
      }
      recordFailedAttempt(uid);
      return res.json({ unlocked: false });
    }

    const computedHash = hashPin(pin, cred.salt);
    const bufComputed = Buffer.from(computedHash, 'utf8');
    const bufStored = Buffer.from(cred.pinHash, 'utf8');

    if (bufComputed.length === bufStored.length && crypto.timingSafeEqual(bufComputed, bufStored)) {
      resetRateLimit(uid);
      return res.json({ unlocked: true });
    } else {
      recordFailedAttempt(uid);
      return res.json({ unlocked: false });
    }
  } catch (error) {
    console.error('Error in /api/verify-pin:', error);
    res.status(500).json({ unlocked: false });
  }
});

// Check whether user already has an 8-digit PIN configured
app.get('/api/has-pin', async (req: Request, res: Response) => {
  try {
    const uid = getUserIdFromToken(req.headers.authorization);
    const has = localPins.has(uid);
    res.json({ hasPin: Boolean(has) });
  } catch (error) {
    console.error('Error in /api/has-pin:', error);
    res.json({ hasPin: true });
  }
});

// --- SHARED WEBSITE USERS DIRECTORY (For Social Circle -> Find Members) ---
interface DirectoryUser {
  uid: string;
  username: string;
  displayName: string;
  email?: string;
  isPermanentOwner?: boolean;
  photoURL?: string;
  bio?: string;
  isOnline?: boolean;
  lastSeen?: string;
  createdAt?: string;
  updatedAt?: string;
}

const PERMANENT_ERROREX_EMAIL = 'onicfranchise1434@gmail.com';

const USERS_DIR_FILE = path.resolve(__dirname, 'users_directory.json');

function loadUsersDirectory(): Map<string, DirectoryUser> {
  const map = new Map<string, DirectoryUser>();
  try {
    if (fs.existsSync(USERS_DIR_FILE)) {
      const data = JSON.parse(fs.readFileSync(USERS_DIR_FILE, 'utf8'));
      for (const [k, v] of Object.entries(data)) {
        const u = v as DirectoryUser;
        if (u && u.uid && !u.uid.includes('noor') && !u.uid.includes('test_user_noor') && u.uid !== 'user_test_partner') {
          map.set(k, {
            ...u,
            isPermanentOwner: Boolean(
              u.isPermanentOwner || (u.email && u.email.trim().toLowerCase() === PERMANENT_ERROREX_EMAIL)
            )
          });
        }
      }
    }
  } catch (e) {
    console.warn('Could not read users_directory.json:', e);
  }
  return map;
}

function saveUsersDirectory(map: Map<string, DirectoryUser>) {
  try {
    const obj: Record<string, DirectoryUser> = {};
    for (const [k, v] of map.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(USERS_DIR_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (e) {
    console.warn('Could not write users_directory.json:', e);
  }
}

const usersDirectory = loadUsersDirectory();

// Get all users who use this website
app.get('/api/users', (_req: Request, res: Response) => {
  try {
    const list = Array.from(usersDirectory.values())
      .sort((a, b) => {
        const aOwner = Boolean(a.isPermanentOwner || a.email === PERMANENT_ERROREX_EMAIL);
        const bOwner = Boolean(b.isPermanentOwner || b.email === PERMANENT_ERROREX_EMAIL);
        if (aOwner && !bOwner) return -1;
        if (!aOwner && bOwner) return 1;
        if (a.isOnline && !b.isOnline) return -1;
        if (!a.isOnline && b.isOnline) return 1;
        return (b.updatedAt || '').localeCompare(a.updatedAt || '');
      })
      .map(({ email: _hiddenEmail, ...publicUser }) => ({
        ...publicUser,
        isPermanentOwner: Boolean(
          publicUser.isPermanentOwner || _hiddenEmail === PERMANENT_ERROREX_EMAIL
        )
      }));
    res.json({ users: list });
  } catch (error) {
    console.error('Error in GET /api/users:', error);
    res.json({ users: [] });
  }
});

// Register or update user in shared website directory
app.post('/api/users/sync', (req: Request, res: Response) => {
  try {
    const { uid, username, displayName, email, isPermanentOwner, photoURL, bio, isOnline, lastSeen, createdAt } = req.body || {};
    if (!uid || typeof uid !== 'string') {
      return res.status(400).json({ error: 'Valid uid is required' });
    }
    if (uid.includes('noor') || uid.includes('test_user_noor') || uid === 'user_test_partner') {
      return res.status(400).json({ error: 'Legacy test account ignored' });
    }

    const existing = usersDirectory.get(uid);
    const normalizedEmail =
      typeof email === 'string' && email.trim()
        ? email.trim().toLowerCase()
        : existing?.email;
    const isPermanentRoot = Boolean(
      normalizedEmail === PERMANENT_ERROREX_EMAIL ||
      isPermanentOwner === true ||
      existing?.isPermanentOwner === true
    );
    const nowIso = new Date().toISOString();
    const record: DirectoryUser = {
      uid,
      username: (typeof username === 'string' && username.trim())
        ? username.trim().toLowerCase().replace(/[^a-z0-9_]/g, '_')
        : existing?.username || (isPermanentRoot ? 'errorex' : `user_${uid.slice(0, 6)}`),
      displayName: (typeof displayName === 'string' && displayName.trim())
        ? displayName.trim()
        : existing?.displayName || (isPermanentRoot ? 'ERROREX' : 'ERROREX Member'),
      ...(normalizedEmail ? { email: normalizedEmail } : {}),
      isPermanentOwner: isPermanentRoot,
      photoURL: typeof photoURL === 'string' ? photoURL : (existing?.photoURL || ''),
      bio: typeof bio === 'string' ? bio : (existing?.bio || 'Available on ERROREX'),
      isOnline: typeof isOnline === 'boolean' ? isOnline : (existing?.isOnline ?? true),
      lastSeen: typeof lastSeen === 'string' ? lastSeen : nowIso,
      createdAt: existing?.createdAt || (typeof createdAt === 'string' ? createdAt : nowIso),
      updatedAt: nowIso
    };

    usersDirectory.set(uid, record);
    saveUsersDirectory(usersDirectory);
    const { email: _hiddenEmail, ...publicRecord } = record;
    res.json({ success: true, user: publicRecord });
  } catch (error) {
    console.error('Error in POST /api/users/sync:', error);
    res.status(500).json({ error: 'Failed to sync user profile' });
  }
});

// Permanently remove user from local Express directory and PIN store
app.post('/api/users/delete', (req: Request, res: Response) => {
  try {
    const { uid, email } = req.body || {};
    if (!uid || typeof uid !== 'string') {
      return res.status(400).json({ error: 'Valid uid is required' });
    }
    const existing = usersDirectory.get(uid);
    const candidateEmail = (
      (typeof email === 'string' ? email : '') ||
      existing?.email ||
      ''
    )
      .trim()
      .toLowerCase();
    if (candidateEmail === PERMANENT_ERROREX_EMAIL) {
      return res.status(403).json({ error: 'Permanent ERROREX account cannot be deleted.' });
    }

    usersDirectory.delete(uid);
    saveUsersDirectory(usersDirectory);
    localPins.delete(uid);
    savePinsToDisk(localPins);
    resetRateLimit(uid);
    res.json({ success: true });
  } catch (error) {
    console.error('Error in POST /api/users/delete:', error);
    res.status(500).json({ error: 'Failed to delete user record' });
  }
});

// --- WEB PUSH (VAPID) FOR CLOSED-WEBSITE & OFFLINE-RECONNECT ALERTS ---
const VAPID_FILE = path.resolve(__dirname, 'vapid_keys.json');
const PUSH_SUBS_FILE = path.resolve(__dirname, 'push_subscriptions.json');

interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

function loadOrGenerateVapidKeys(): VapidKeys {
  const envPub = (process.env.VAPID_PUBLIC_KEY || '').trim();
  const envPriv = (process.env.VAPID_PRIVATE_KEY || '').trim();
  if (envPub && envPriv) {
    return { publicKey: envPub, privateKey: envPriv };
  }
  try {
    if (fs.existsSync(VAPID_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
      if (parsed?.publicKey && parsed?.privateKey) {
        return parsed;
      }
    }
  } catch (e) {
    console.warn('Could not read vapid_keys.json:', e);
  }
  const generated = webpush.generateVAPIDKeys();
  try {
    fs.writeFileSync(VAPID_FILE, JSON.stringify(generated, null, 2), 'utf8');
  } catch (e) {
    console.warn('Could not persist vapid_keys.json:', e);
  }
  return generated;
}

const vapidKeys = loadOrGenerateVapidKeys();
webpush.setVapidDetails('mailto:alerts@errorex.local', vapidKeys.publicKey, vapidKeys.privateKey);

function loadPushSubscriptions(): Map<string, webpush.PushSubscription[]> {
  const map = new Map<string, webpush.PushSubscription[]>();
  try {
    if (fs.existsSync(PUSH_SUBS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(PUSH_SUBS_FILE, 'utf8'));
      for (const [uid, list] of Object.entries(raw || {})) {
        if (Array.isArray(list)) {
          map.set(uid, list as webpush.PushSubscription[]);
        }
      }
    }
  } catch (e) {
    console.warn('Could not read push_subscriptions.json:', e);
  }
  return map;
}

function savePushSubscriptions(map: Map<string, webpush.PushSubscription[]>) {
  try {
    const obj: Record<string, webpush.PushSubscription[]> = {};
    for (const [k, v] of map.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(PUSH_SUBS_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (e) {
    console.warn('Could not write push_subscriptions.json:', e);
  }
}

const pushSubscriptionsMap = loadPushSubscriptions();

app.get('/api/push/vapid-public-key', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ publicKey: vapidKeys.publicKey, supported: true });
});

app.post('/api/push/subscribe', (req: Request, res: Response) => {
  try {
    const { uid, subscription } = req.body || {};
    if (!uid || typeof uid !== 'string' || !subscription?.endpoint) {
      return res.status(400).json({ error: 'Valid uid and push subscription required' });
    }
    const existing = pushSubscriptionsMap.get(uid) || [];
    const filtered = existing.filter(s => s.endpoint !== subscription.endpoint);
    filtered.push(subscription);
    pushSubscriptionsMap.set(uid, filtered.slice(-10));
    savePushSubscriptions(pushSubscriptionsMap);
    res.json({ success: true, count: filtered.length });
  } catch (error) {
    console.error('Error in /api/push/subscribe:', error);
    res.status(500).json({ error: 'Failed to save push subscription' });
  }
});

app.post('/api/push/unsubscribe', (req: Request, res: Response) => {
  try {
    const { uid, endpoint } = req.body || {};
    if (!uid || typeof uid !== 'string') {
      return res.status(400).json({ error: 'Valid uid required' });
    }
    if (endpoint) {
      const next = (pushSubscriptionsMap.get(uid) || []).filter(s => s.endpoint !== endpoint);
      pushSubscriptionsMap.set(uid, next);
    } else {
      pushSubscriptionsMap.delete(uid);
    }
    savePushSubscriptions(pushSubscriptionsMap);
    res.json({ success: true });
  } catch (error) {
    console.error('Error in /api/push/unsubscribe:', error);
    res.status(500).json({ error: 'Failed to remove push subscription' });
  }
});

app.post('/api/push/notify', async (req: Request, res: Response) => {
  try {
    const { recipientIds, alertType = 'message', conversationId, tag } = req.body || {};
    if (!Array.isArray(recipientIds) || recipientIds.length === 0) {
      return res.json({ sent: 0 });
    }

    // Strictly stealth Calculator-only payload — never transmits private message text or sender name over push relays
    const payload = JSON.stringify({
      kind: 'calc_alert',
      alertType,
      conversationId: conversationId || null,
      tag: tag || `calc-alert-${Date.now()}`,
      ts: new Date().toISOString()
    });

    let sent = 0;
    let dirty = false;

    for (const targetUid of recipientIds) {
      if (!targetUid || typeof targetUid !== 'string') continue;
      const subs = pushSubscriptionsMap.get(targetUid) || [];
      if (subs.length === 0) continue;

      const alive: webpush.PushSubscription[] = [];
      for (const sub of subs) {
        try {
          await webpush.sendNotification(sub, payload, {
            TTL: 86400, // Queue up to 24 hours when recipient is offline
            urgency: 'high'
          });
          alive.push(sub);
          sent += 1;
        } catch (err: any) {
          const status = err?.statusCode;
          if (status === 404 || status === 410) {
            dirty = true; // Prune expired endpoint
          } else {
            alive.push(sub);
          }
        }
      }
      pushSubscriptionsMap.set(targetUid, alive);
    }

    if (dirty) savePushSubscriptions(pushSubscriptionsMap);
    res.json({ sent });
  } catch (error) {
    console.error('Error in /api/push/notify:', error);
    res.status(500).json({ error: 'Failed to dispatch push notifications' });
  }
});

// ERROREX AI Multilingual Chat Endpoint (supports fast SSE streaming + JSON)
app.post('/api/ai/chat', async (req: Request, res: Response) => {
  try {
    const { message, history, stream } = req.body;
    if (!message || typeof message !== 'string') {
      return res.status(400).json({ error: 'Message is required' });
    }

    if (stream === true || (req.headers.accept || '').includes('text/event-stream')) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const result = await generateServerAiStream(message, history, chunk => {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify({ chunk })}\n\n`);
        }
      });

      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ done: true, engine: result.engine })}\n\n`);
        res.end();
      }
      return;
    }

    const result = await generateServerAiReply(message, history);
    res.json(result);
  } catch (error: any) {
    console.error('Error in /api/ai/chat:', error);
    const fallback = generateErrorexAiFallback(req.body?.message || 'help', req.body?.history);
    if (!res.headersSent) {
      res.json({ reply: fallback, engine: 'fallback' });
    } else if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ chunk: fallback, done: true, engine: 'fallback' })}\n\n`);
      res.end();
    }
  }
});

// Serve frontend in Dev or Production
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on port ${PORT}`);
  });
  server.on('error', (err: any) => {
    console.error('Server error:', err);
  });
}

startServer();
