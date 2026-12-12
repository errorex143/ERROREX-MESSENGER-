import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unstable_dev, type Unstable_DevWorker } from 'wrangler';
import {
  decryptBackupJson,
  encryptBackupJson,
  hashSecretPbkdf2,
  isLegacyNonPbkdf2Hash,
  verifySecretPbkdf2
} from '../src/crypto';
import { parseHttpRange } from '../src/security';

const TEST_PERSIST_DIR = path.resolve('.wrangler/test-state-vitest');

function getFilesRecursive(dir: string, exts: string[]): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'test') continue;
      results.push(...getFilesRecursive(full, exts));
    } else if (exts.some(ext => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

describe('1. Worker Crypto, Range Parser & Zero-Supabase Audit', () => {
  it('hashes and verifies PBKDF2-SHA256 secrets and flags legacy non-PBKDF2 hashes', async () => {
    const hash = await hashSecretPbkdf2('Errorex#Secret99');
    expect(hash.startsWith('pbkdf2_sha256$100000$')).toBe(true);
    expect(isLegacyNonPbkdf2Hash(hash)).toBe(false);
    expect(isLegacyNonPbkdf2Hash('$2b$10$abcdefghijklmnopqrstuu')).toBe(true);
    expect(isLegacyNonPbkdf2Hash('scrypt:abcdef:123456')).toBe(true);
    expect(await verifySecretPbkdf2('Errorex#Secret99', hash)).toBe(true);
    expect(await verifySecretPbkdf2('WrongPassword123', hash)).toBe(false);
  });

  it('encrypts and decrypts AES-256-GCM backup envelopes with integrity verification', async () => {
    const sample = { version: 'v2', users: [{ uid: 'u1', username: 'alice' }], count: 1 };
    const secret = 'test-backup-encryption-secret-32chars!';
    const { envelopeJson, plaintextSha256 } = await encryptBackupJson(sample, secret);

    const parsed = JSON.parse(envelopeJson);
    expect(parsed.format).toBe('errorex-cf-backup-enc-v1');
    expect(parsed.alg).toBe('AES-256-GCM');
    expect(parsed.plaintextSha256).toBe(plaintextSha256);

    const decrypted = await decryptBackupJson(envelopeJson, secret);
    expect(decrypted.data).toEqual(sample);
    expect(decrypted.sha256).toBe(plaintextSha256);
    expect(decrypted.wasEncrypted).toBe(true);

    await expect(decryptBackupJson(envelopeJson, 'wrong-secret-padding-length')).rejects.toThrow();

    const tampered = JSON.parse(envelopeJson);
    tampered.plaintextSha256 = '0'.repeat(64);
    await expect(decryptBackupJson(JSON.stringify(tampered), secret)).rejects.toThrow(/integrity|sha/i);
  });

  it('parses HTTP Range headers accurately and detects unsatisfiable ranges', () => {
    expect(parseHttpRange('bytes=0-9', 100)).toEqual({ offset: 0, length: 10, start: 0, end: 9 });
    expect(parseHttpRange('bytes=10-', 100)).toEqual({ offset: 10, length: 90, start: 10, end: 99 });
    expect(parseHttpRange('bytes=-20', 100)).toEqual({ offset: 80, length: 20, start: 80, end: 99 });
    expect(parseHttpRange('bytes=200-250', 100)).toBe('unsatisfiable');
    expect(parseHttpRange(null, 100)).toBe('none');
  });

  it('contains zero active Supabase, Firebase, Express, or pg imports in runtime code', () => {
    const files = [
      ...getFilesRecursive('src', ['.ts', '.tsx']),
      ...getFilesRecursive('worker/src', ['.ts']),
      'package.json',
      'wrangler.jsonc',
      '.env.example'
    ];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content, `Unexpected @supabase reference in ${file}`).not.toMatch(/@supabase\/supabase-js/);
      expect(content, `Unexpected SUPABASE_ env var in ${file}`).not.toMatch(/SUPABASE_/);
      expect(content, `Unexpected pg import in ${file}`).not.toMatch(/from\s+['"]pg['"]/);
      expect(content, `Unexpected express import in ${file}`).not.toMatch(/from\s+['"]express['"]/);
      expect(content, `Unexpected firebase import in ${file}`).not.toMatch(/firebase\//);
    }
  });
});

describe('2. Cloudflare Worker + D1 + Private R2 + Durable Objects End-to-End', () => {
  let worker: Unstable_DevWorker;
  let baseUrl = '';
  let adminToken = '';
  let adminUid = '';
  let userBToken = '';
  let userBUid = '';
  let userCToken = '';
  let userCUid = '';
  let dmConvId = '';
  let publicGroupId = '';
  let uploadedChatMediaId = '';
  let onceVoiceMediaId = '';
  let onceVoiceMsgId = '';
  let snapshotKey = '';

  async function api(pathUrl: string, opts: RequestInit = {}, token?: string) {
    const headers = new Headers(opts.headers || {});
    if (token) headers.set('Authorization', `Bearer ${token}`);
    if (opts.body && !(opts.body instanceof FormData) && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return fetch(`${baseUrl}${pathUrl}`, { ...opts, headers });
  }

  beforeAll(async () => {
    fs.rmSync(TEST_PERSIST_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEST_PERSIST_DIR, { recursive: true });

    execFileSync(
      'npx',
      [
        'wrangler',
        'd1',
        'execute',
        'errorex-main-db',
        '--local',
        '--persist-to',
        TEST_PERSIST_DIR,
        '--file=./migrations_d1/0001_init.sql'
      ],
      { stdio: 'pipe' }
    );
    execFileSync(
      'npx',
      [
        'wrangler',
        'd1',
        'execute',
        'errorex-main-db',
        '--local',
        '--persist-to',
        TEST_PERSIST_DIR,
        '--file=./migrations_d1/0002_backups_and_ops.sql'
      ],
      { stdio: 'pipe' }
    );

    worker = await unstable_dev('worker/src/index.ts', {
      config: 'wrangler.jsonc',
      local: true,
      persistTo: TEST_PERSIST_DIR,
      vars: {
        BACKUP_ENCRYPTION_KEY: 'vitest-strong-encryption-key-2026!',
        MAX_UPLOAD_MB: '25',
        ENVIRONMENT: 'test'
      },
      experimental: { disableExperimentalWarning: true }
    });
    baseUrl = `http://${worker.address}:${worker.port}`;
  });

  afterAll(async () => {
    if (worker) {
      await worker.stop();
    }
    fs.rmSync(TEST_PERSIST_DIR, { recursive: true, force: true });
  });

  it('bootstraps initial admin, enforces setup status, and checks auth session', async () => {
    const s0 = (await (await api('/api/setup/status')).json()) as any;
    expect(s0.hasAdmin).toBe(false);
    expect(s0.dbConnected).toBe(true);

    const res = await api('/api/admin/bootstrap', {
      method: 'POST',
      body: JSON.stringify({
        email: 'admin@errorex.test',
        password: 'AdminPassword!123',
        displayName: 'Chief Owner'
      })
    });
    expect(res.status).toBe(201);
    const data = (await res.json()) as any;
    expect(data.token).toBeTruthy();
    expect(data.user.role).toBe('admin');
    adminToken = data.token;
    adminUid = data.user.uid;

    const s1 = (await (await api('/api/setup/status')).json()) as any;
    expect(s1.hasAdmin).toBe(true);

    const meRes = await api('/api/auth/me', {}, adminToken);
    expect(meRes.status).toBe(200);
    const meData = (await meRes.json()) as any;
    expect(meData.user.uid).toBe(adminUid);
  });

  it('registers member accounts, enforces RBAC 403 on admin routes, and tests 8-digit PIN lockout', async () => {
    const regB = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'alice@errorex.test',
        password: 'AlicePassword!123',
        displayName: 'Alice'
      })
    });
    expect(regB.status).toBe(201);
    const dataB = (await regB.json()) as any;
    userBToken = dataB.token;
    userBUid = dataB.user.uid;

    const regC = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'mallory@errorex.test',
        password: 'MalloryPassword!123',
        displayName: 'Mallory'
      })
    });
    expect(regC.status).toBe(201);
    const dataC = (await regC.json()) as any;
    userCToken = dataC.token;
    userCUid = dataC.user.uid;

    // Member hitting admin endpoint -> 403
    const forbiddenAdmin = await api('/api/admin/overview', {}, userBToken);
    expect(forbiddenAdmin.status).toBe(403);

    // Setup 8-digit PIN for Alice
    const pinSet = await api(
      '/api/pin/set',
      { method: 'POST', body: JSON.stringify({ pin: '12345678' }) },
      userBToken
    );
    expect(pinSet.status).toBe(200);

    // Wrong PIN brute force triggers 429 cooldown on 5th failed attempt
    for (let i = 0; i < 4; i++) {
      const r = await api('/api/pin/verify', { method: 'POST', body: JSON.stringify({ pin: '00000000' }) }, userBToken);
      expect(r.status).toBe(200);
      expect(((await r.json()) as any).unlocked).toBe(false);
    }
    const lockedRes = await api(
      '/api/pin/verify',
      { method: 'POST', body: JSON.stringify({ pin: '00000000' }) },
      userBToken
    );
    expect(lockedRes.status).toBe(429);

    // Admin unlocks Alice's PIN -> correct PIN now succeeds
    const unlockRes = await api(
      `/api/admin/users/${encodeURIComponent(userBUid)}`,
      { method: 'PATCH', body: JSON.stringify({ unlockPin: true }) },
      adminToken
    );
    expect(unlockRes.status).toBe(200);

    const okPin = await api('/api/pin/verify', { method: 'POST', body: JSON.stringify({ pin: '12345678' }) }, userBToken);
    expect(okPin.status).toBe(200);
    expect(((await okPin.json()) as any).unlocked).toBe(true);
  });

  it('completes legacy/admin reset-token and 8-digit PIN password recovery flows', async () => {
    // 1. Admin issues a one-time reset token for Mallory
    const tokRes = await api(`/api/admin/users/${encodeURIComponent(userCUid)}/reset-token`, { method: 'POST' }, adminToken);
    expect(tokRes.status).toBe(200);
    const tokData = (await tokRes.json()) as any;
    expect(tokData.resetToken).toBeTruthy();

    // 2. Mallory completes password reset with the token
    const resetRes = await api('/api/auth/complete-reset', {
      method: 'POST',
      body: JSON.stringify({
        email: 'mallory@errorex.test',
        resetToken: tokData.resetToken,
        newPassword: 'MalloryNewPass!456'
      })
    });
    expect(resetRes.status).toBe(200);
    const resetData = (await resetRes.json()) as any;
    userCToken = resetData.token;

    // 3. Reusing single-use token is rejected
    const reuseRes = await api('/api/auth/complete-reset', {
      method: 'POST',
      body: JSON.stringify({
        email: 'mallory@errorex.test',
        resetToken: tokData.resetToken,
        newPassword: 'AnotherPass!789'
      })
    });
    expect(reuseRes.status).toBe(401);

    // 4. Alice recovers password using her 8-digit PIN
    const pinRecoveryRes = await api('/api/auth/complete-reset', {
      method: 'POST',
      body: JSON.stringify({
        email: 'alice@errorex.test',
        pin: '12345678',
        newPassword: 'AliceNewPass!999'
      })
    });
    expect(pinRecoveryRes.status).toBe(200);
    const pinRecoveryData = (await pinRecoveryRes.json()) as any;
    userBToken = pinRecoveryData.token;
  });

  it('creates public/private groups, enforces group visibility, and sends/edits/reacts on messages', async () => {
    // Admin creates DM with Alice
    const dmRes = await api(
      '/api/conversations',
      { method: 'POST', body: JSON.stringify({ isGroup: false, targetUid: userBUid }) },
      adminToken
    );
    expect([200, 201]).toContain(dmRes.status);
    dmConvId = ((await dmRes.json()) as any).conversation.id;

    // Admin creates a public group and a private group
    const pubRes = await api(
      '/api/conversations',
      {
        method: 'POST',
        body: JSON.stringify({
          isGroup: true,
          groupVisibility: 'public',
          groupName: 'Public Lounge'
        })
      },
      adminToken
    );
    expect(pubRes.status).toBe(201);
    publicGroupId = ((await pubRes.json()) as any).conversation.id;

    const privRes = await api(
      '/api/conversations',
      {
        method: 'POST',
        body: JSON.stringify({
          isGroup: true,
          groupVisibility: 'private',
          groupName: 'Secret Room'
        })
      },
      adminToken
    );
    const privId = ((await privRes.json()) as any).conversation.id;

    // Alice joins Public Lounge -> 200; tries to join Secret Room -> 403
    expect((await api(`/api/groups/${encodeURIComponent(publicGroupId)}/join`, { method: 'POST' }, userBToken)).status).toBe(200);
    expect((await api(`/api/groups/${encodeURIComponent(privId)}/join`, { method: 'POST' }, userBToken)).status).toBe(403);

    // Send, React, Edit message in DM
    const msgRes = await api(
      `/api/conversations/${encodeURIComponent(dmConvId)}/messages`,
      { method: 'POST', body: JSON.stringify({ text: 'Hello Cloudflare World' }) },
      adminToken
    );
    expect(msgRes.status).toBe(201);
    const msgId = ((await msgRes.json()) as any).message.id;

    const reactRes = await api(
      `/api/messages/${encodeURIComponent(msgId)}/react`,
      { method: 'POST', body: JSON.stringify({ emoji: '🔥' }) },
      userBToken
    );
    expect(reactRes.status).toBe(200);
    expect(((await reactRes.json()) as any).message.reactions['🔥']).toContain(userBUid);

    const editRes = await api(
      `/api/messages/${encodeURIComponent(msgId)}`,
      { method: 'PATCH', body: JSON.stringify({ text: 'Hello Cloudflare Edge!' }) },
      adminToken
    );
    expect(editRes.status).toBe(200);
    expect(((await editRes.json()) as any).message.isEdited).toBe(true);
  });

  it('uploads private R2 media, enforces 401/403 access control, serves 206 byte ranges, and enforces 1x voice consumption', async () => {
    const sampleBytes = new TextEncoder().encode('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    const fd = new FormData();
    fd.append('file', new File([sampleBytes], 'clip.mp4', { type: 'video/mp4' }));
    fd.append('scope', 'chat');
    fd.append('conversationId', dmConvId);

    const upRes = await api('/api/media/upload', { method: 'POST', body: fd }, adminToken);
    expect(upRes.status).toBe(201);
    const upData = (await upRes.json()) as any;
    uploadedChatMediaId = upData.id;
    expect(upData.url).toBe(`/api/media/${uploadedChatMediaId}`);

    // Unauthenticated download -> 401
    expect((await api(`/api/media/${uploadedChatMediaId}`)).status).toBe(401);

    // Mallory (not in DM) -> 403
    expect((await api(`/api/media/${uploadedChatMediaId}`, {}, userCToken)).status).toBe(403);

    // Alice (participant) full read -> 200
    const fullRes = await api(`/api/media/${uploadedChatMediaId}`, {}, userBToken);
    expect(fullRes.status).toBe(200);
    expect(await fullRes.text()).toBe('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');

    // Alice Range request bytes=2-6 -> 206 Partial Content
    const rangeRes = await api(
      `/api/media/${uploadedChatMediaId}`,
      { headers: { Range: 'bytes=2-6' } },
      userBToken
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('Content-Range')).toBe(`bytes 2-6/${sampleBytes.byteLength}`);
    expect(await rangeRes.text()).toBe('23456');

    // 1x Voice Note server-enforced consumption
    const voiceFd = new FormData();
    voiceFd.append('file', new File([new Uint8Array([1, 2, 3, 4])], 'voice.webm', { type: 'audio/webm' }));
    voiceFd.append('scope', 'chat');
    voiceFd.append('conversationId', dmConvId);
    const vUp = await api('/api/media/upload', { method: 'POST', body: voiceFd }, adminToken);
    expect(vUp.status).toBe(201);
    onceVoiceMediaId = ((await vUp.json()) as any).id;

    const vMsgRes = await api(
      `/api/conversations/${encodeURIComponent(dmConvId)}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({
          text: '[ONCE_VOICE] 1x Voice Memo',
          mediaType: 'audio',
          mediaUrl: `/api/media/${onceVoiceMediaId}`,
          audioDuration: 3
        })
      },
      adminToken
    );
    onceVoiceMsgId = ((await vMsgRes.json()) as any).message.id;

    // Alice can stream before consuming, then after consume-voice gets 403
    expect((await api(`/api/media/${onceVoiceMediaId}`, {}, userBToken)).status).toBe(200);
    expect(
      (await api(`/api/messages/${encodeURIComponent(onceVoiceMsgId)}/consume-voice`, { method: 'POST' }, userBToken))
        .status
    ).toBe(200);
    expect((await api(`/api/media/${onceVoiceMediaId}`, {}, userBToken)).status).toBe(410);
  });

  it('connects to Durable Object /ws with presence sync and enforces upgrade + auth', async () => {
    // Missing Upgrade header -> 426
    const noUpgrade = await api('/ws');
    expect(noUpgrade.status).toBe(426);

    // Upgrade header without auth -> 401 (use node:http because undici fetch forbids Upgrade header)
    const unauthWsStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: worker.address,
          port: worker.port,
          path: '/ws',
          method: 'GET',
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket'
          }
        },
        res => {
          res.resume();
          resolve(res.statusCode || 0);
        }
      );
      req.on('error', reject);
      req.end();
    });
    expect(unauthWsStatus).toBe(401);

    // Authenticated WebSocket upgrade against Durable Object RealtimeHubDO
    const wsUrl = `ws://${worker.address}:${worker.port}/ws?token=${encodeURIComponent(adminToken)}`;
    const received = await new Promise<any[]>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const msgs: any[] = [];
      const timer = setTimeout(() => {
        ws.close();
        resolve(msgs);
      }, 2500);

      ws.addEventListener('message', evt => {
        try {
          msgs.push(JSON.parse(String(evt.data)));
          if (msgs.some(m => m.type === 'connected') && msgs.some(m => m.type === 'presence:sync')) {
            clearTimeout(timer);
            ws.close();
            resolve(msgs);
          }
        } catch {
          // ignore
        }
      });
      ws.addEventListener('error', err => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const connectedEvt = received.find(m => m.type === 'connected');
    const presenceEvt = received.find(m => m.type === 'presence:sync');
    expect(connectedEvt?.uid).toBe(adminUid);
    expect(presenceEvt?.onlineUids).toContain(adminUid);
  });

  it('runs D1/R2/DO health diagnostics, encrypted backup-all, and SHA-256 verified restore', async () => {
    const testRes = await api('/api/admin/cloudflare/test', { method: 'POST' }, adminToken);
    expect(testRes.status).toBe(200);
    const testData = (await testRes.json()) as any;
    expect(testData.r2.ok).toBe(true);
    expect(testData.worker.ok).toBe(true);

    const backupRes = await api('/api/admin/cloudflare/backup-all', { method: 'POST' }, adminToken);
    expect(backupRes.status).toBe(200);
    const backupData = (await backupRes.json()) as any;
    snapshotKey = backupData.backup.snapshotKey;
    expect(snapshotKey).toMatch(/^snapshots\/errorex-full-.*\.enc\.json$/);
    expect(backupData.backup.checksumSha256).toHaveLength(64);
    expect(backupData.backup.mediaBackedUp).toBeGreaterThanOrEqual(1);

    const snapsRes = await api('/api/admin/cloudflare/snapshots', {}, adminToken);
    expect(snapsRes.status).toBe(200);
    const snaps = ((await snapsRes.json()) as any).snapshots;
    expect(snaps.some((s: any) => s.key === snapshotKey)).toBe(true);

    const restoreRes = await api(
      '/api/admin/cloudflare/restore',
      { method: 'POST', body: JSON.stringify({ snapshotKey }) },
      adminToken
    );
    expect(restoreRes.status).toBe(200);
    const restoreData = (await restoreRes.json()) as any;
    expect(restoreData.success).toBe(true);
    expect(restoreData.counts.users).toBeGreaterThanOrEqual(3);
    expect(restoreData.restoredMediaCount).toBeGreaterThanOrEqual(1);
  });
});
