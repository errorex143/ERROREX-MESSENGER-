// Pure Web Crypto Web Push (RFC 8292 VAPID ES256 + RFC 8291 aes128gcm)
import { base64UrlToBytes, bytesToBase64Url } from './crypto';
import type { Env } from './types';

interface StoredVapidKeys {
  publicKey: string;
  privateKeyJwk: JsonWebKey;
}

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, data as BufferSource);
  return new Uint8Array(sig);
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export async function ensureVapidKeypair(env: Env): Promise<StoredVapidKeys> {
  const envPub = (env.VAPID_PUBLIC_KEY || '').trim();
  const envPriv = (env.VAPID_PRIVATE_KEY || '').trim();
  if (envPub && envPriv) {
    // Support private key provided either as raw base64url 32-byte d or JSON JWK
    if (envPriv.startsWith('{')) {
      return { publicKey: envPub, privateKeyJwk: JSON.parse(envPriv) as JsonWebKey };
    }
    const pubBytes = base64UrlToBytes(envPub);
    if (pubBytes.length === 65 && pubBytes[0] === 0x04) {
      return {
        publicKey: envPub,
        privateKeyJwk: {
          kty: 'EC',
          crv: 'P-256',
          x: bytesToBase64Url(pubBytes.slice(1, 33)),
          y: bytesToBase64Url(pubBytes.slice(33, 65)),
          d: envPriv
        }
      };
    }
  }

  const stored = await env.DB.prepare(
    "SELECT value FROM app_settings WHERE key = 'vapid_keys_jwk' LIMIT 1"
  )
    .first<{ value: string }>()
    .catch(() => null);

  if (stored?.value) {
    try {
      const parsed = JSON.parse(stored.value) as StoredVapidKeys;
      if (parsed?.publicKey && parsed?.privateKeyJwk) {
        return parsed;
      }
    } catch {
      // regenerate cleanly below
    }
  }

  const kp = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  )) as CryptoKeyPair;

  // Export public raw key (65 bytes 0x04||x||y) and JWK for ECDSA P-256 signing
  const pubRaw = new Uint8Array((await crypto.subtle.exportKey('raw', kp.publicKey)) as ArrayBuffer);
  const privJwk = (await crypto.subtle.exportKey('jwk', kp.privateKey)) as JsonWebKey;
  privJwk.key_ops = ['sign'];
  privJwk.ext = true;

  const result: StoredVapidKeys = {
    publicKey: bytesToBase64Url(pubRaw),
    privateKeyJwk: privJwk
  };

  await env.DB.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('vapid_keys_jwk', ?1, ?2)
     ON CONFLICT(key) DO UPDATE SET value = ?1, updated_at = ?2`
  )
    .bind(JSON.stringify(result), new Date().toISOString())
    .run()
    .catch(() => {});

  return result;
}

async function createVapidJwt(
  audienceOrigin: string,
  subject: string,
  keys: StoredVapidKeys
): Promise<string> {
  const enc = new TextEncoder();
  const headerB64 = bytesToBase64Url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const payloadB64 = bytesToBase64Url(
    enc.encode(JSON.stringify({ aud: audienceOrigin, exp, sub: subject }))
  );
  const signingInput = `${headerB64}.${payloadB64}`;

  const ecdsaKey = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      x: keys.privateKeyJwk.x,
      y: keys.privateKeyJwk.y,
      d: keys.privateKeyJwk.d
    },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  const sigBuf = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    ecdsaKey,
    enc.encode(signingInput) as BufferSource
  );
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(sigBuf))}`;
}

async function encryptWebPushPayload(
  uaPublicB64Url: string,
  uaAuthB64Url: string,
  plaintextJson: string
): Promise<Uint8Array> {
  const uaPublicBytes = base64UrlToBytes(uaPublicB64Url);
  const uaAuthBytes = base64UrlToBytes(uaAuthB64Url);

  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    uaPublicBytes as BufferSource,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const asKeyPair = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  )) as CryptoKeyPair;

  const asPublicBytes = new Uint8Array(
    (await crypto.subtle.exportKey('raw', asKeyPair.publicKey)) as ArrayBuffer
  );
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: uaPublicKey } as any,
      asKeyPair.privateKey,
      256
    )
  );

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const enc = new TextEncoder();

  // RFC 8291 key derivation
  const prkKey = await hmacSha256(uaAuthBytes, sharedSecret);
  const keyInfo = concatBytes(
    enc.encode('WebPush: info\0'),
    uaPublicBytes,
    asPublicBytes,
    new Uint8Array([1])
  );
  const ikm = await hmacSha256(prkKey, keyInfo);

  const prk = await hmacSha256(salt, ikm);
  const cek = (
    await hmacSha256(
      prk,
      concatBytes(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1]))
    )
  ).slice(0, 16);
  const nonce = (
    await hmacSha256(
      prk,
      concatBytes(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1]))
    )
  ).slice(0, 12);

  const paddedPlaintext = concatBytes(enc.encode(plaintextJson), new Uint8Array([2]));
  const aesKey = await crypto.subtle.importKey(
    'raw',
    cek as BufferSource,
    { name: 'AES-GCM' },
    false,
    ['encrypt']
  );
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce as BufferSource },
      aesKey,
      paddedPlaintext as BufferSource
    )
  );

  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096, false);
  header[20] = asPublicBytes.length; // 65

  return concatBytes(header, asPublicBytes, encrypted);
}

export async function dispatchWebPushAlerts(
  env: Env,
  recipientIds: string[],
  opts: { alertType: 'message' | 'friend_request'; conversationId?: string | null; tag: string }
): Promise<number> {
  if (!recipientIds.length) return 0;

  const nowIso = new Date().toISOString();
  const insertAlerts: D1PreparedStatement[] = [];
  for (const rUid of recipientIds) {
    insertAlerts.push(
      env.DB.prepare(
        `INSERT INTO pending_alerts (id, recipient_uid, alert_type, conversation_id, tag, delivered, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)`
      ).bind(
        crypto.randomUUID(),
        rUid,
        opts.alertType,
        opts.conversationId || null,
        opts.tag,
        nowIso
      )
    );
  }
  await env.DB.batch(insertAlerts).catch(() => {});

  const placeholders = recipientIds.map((_, idx) => `?${idx + 1}`).join(',');
  const subsRes = await env.DB.prepare(
    `SELECT endpoint, subscription_json FROM push_subscriptions WHERE user_uid IN (${placeholders})`
  )
    .bind(...recipientIds)
    .all<{ endpoint: string; subscription_json: string }>()
    .catch(() => ({ results: [] }));

  const subs = subsRes.results || [];
  if (subs.length === 0) return 0;

  const vapid = await ensureVapidKeypair(env);
  const subject = (env.VAPID_SUBJECT || 'mailto:admin@errorex.local').trim();
  const payloadStr = JSON.stringify({
    alertType: opts.alertType,
    conversationId: opts.conversationId || null,
    tag: opts.tag
  });

  let sentCount = 0;
  await Promise.all(
    subs.map(async row => {
      try {
        const sub = JSON.parse(row.subscription_json);
        const endpoint = String(sub?.endpoint || row.endpoint || '');
        const p256dh = String(sub?.keys?.p256dh || '');
        const authSecret = String(sub?.keys?.auth || '');
        if (!endpoint || !p256dh || !authSecret) return;

        const endpointUrl = new URL(endpoint);
        const jwt = await createVapidJwt(endpointUrl.origin, subject, vapid);
        const body = await encryptWebPushPayload(p256dh, authSecret, payloadStr);

        const pushRes = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
            'Content-Encoding': 'aes128gcm',
            'Content-Type': 'application/octet-stream',
            TTL: '86400',
            Urgency: 'high'
          },
          body: body as BodyInit
        });

        if (pushRes.ok || pushRes.status === 201 || pushRes.status === 202) {
          sentCount += 1;
        } else if (pushRes.status === 404 || pushRes.status === 410) {
          await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?1')
            .bind(endpoint)
            .run()
            .catch(() => {});
        }
      } catch {
        // quiet on invalid/expired push endpoints
      }
    })
  );

  return sentCount;
}
