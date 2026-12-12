// Web Crypto Utilities for Cloudflare Workers (PBKDF2-SHA256 + SHA-256 + AES-256-GCM)

const PBKDF2_ITERATIONS = 100000;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(b64url: string): Uint8Array {
  const padLen = (4 - (b64url.length % 4)) % 4;
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  return base64ToBytes(b64);
}

export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const enc = new TextEncoder();
  return timingSafeEqualBytes(enc.encode(a), enc.encode(b));
}

export async function sha256Bytes(input: string | ArrayBuffer | Uint8Array): Promise<Uint8Array> {
  const buf =
    typeof input === 'string'
      ? new TextEncoder().encode(input)
      : input instanceof Uint8Array
      ? input
      : new Uint8Array(input);
  const digest = await crypto.subtle.digest('SHA-256', buf as BufferSource);
  return new Uint8Array(digest);
}

export async function sha256Hex(input: string | ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = await sha256Bytes(input);
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

export function generateOpaqueToken(byteLength = 32): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return bytesToBase64Url(bytes);
}

export async function hashSecretPbkdf2(secret: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256'
    },
    keyMaterial,
    256
  );
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(new Uint8Array(bits))}`;
}

export function isLegacyNonPbkdf2Hash(stored?: string | null): boolean {
  if (!stored) return false;
  const trimmed = stored.trim();
  if (!trimmed) return false;
  return !trimmed.startsWith('pbkdf2_sha256$');
}

export async function verifySecretPbkdf2(secret: string, stored?: string | null): Promise<boolean> {
  if (!stored || !stored.startsWith('pbkdf2_sha256$')) return false;
  const parts = stored.split('$');
  if (parts.length !== 4) return false;
  const iterations = Number(parts[1]);
  if (!Number.isFinite(iterations) || iterations < 10000 || iterations > 100000) {
    return false;
  }

  try {
    const salt = base64ToBytes(parts[2]);
    const expected = base64ToBytes(parts[3]);
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: salt as BufferSource,
        iterations,
        hash: 'SHA-256'
      },
      keyMaterial,
      expected.length * 8
    );
    return timingSafeEqualBytes(new Uint8Array(bits), expected);
  } catch {
    return false;
  }
}

export interface EncryptedBackupEnvelope {
  format: 'errorex-cf-backup-enc-v1';
  alg: 'AES-256-GCM';
  ivB64: string;
  ciphertextB64: string;
  plaintextSha256: string;
  exportedAt: string;
}

async function deriveAes256Key(secret: string, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  const keyBytes = await sha256Bytes(`errorex-backup-aes:${secret}`);
  return crypto.subtle.importKey('raw', keyBytes as BufferSource, { name: 'AES-GCM' }, false, [usage]);
}

export async function encryptBackupJson(
  payload: unknown,
  encryptionSecret: string
): Promise<{ envelopeJson: string; plaintextSha256: string }> {
  const plaintextStr = JSON.stringify(payload);
  const plaintextBytes = new TextEncoder().encode(plaintextStr);
  const plaintextSha256 = await sha256Hex(plaintextBytes);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAes256Key(encryptionSecret, 'encrypt');
  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    plaintextBytes as BufferSource
  );
  const envelope: EncryptedBackupEnvelope = {
    format: 'errorex-cf-backup-enc-v1',
    alg: 'AES-256-GCM',
    ivB64: bytesToBase64(iv),
    ciphertextB64: bytesToBase64(new Uint8Array(cipherBuf)),
    plaintextSha256,
    exportedAt: (payload as any)?.exportedAt || new Date().toISOString()
  };
  return {
    envelopeJson: JSON.stringify(envelope),
    plaintextSha256
  };
}

export async function decryptBackupJson<T = any>(
  rawEnvelopeOrPlain: string,
  encryptionSecret: string
): Promise<{ data: T; sha256: string; wasEncrypted: boolean }> {
  const parsed = JSON.parse(rawEnvelopeOrPlain);
  if (parsed && parsed.format === 'errorex-cf-backup-enc-v1' && parsed.ciphertextB64 && parsed.ivB64) {
    if (!encryptionSecret || encryptionSecret.length < 16) {
      throw new Error('BACKUP_ENCRYPTION_KEY is missing or too short to decrypt backup snapshot.');
    }
    const key = await deriveAes256Key(encryptionSecret, 'decrypt');
    const iv = base64ToBytes(String(parsed.ivB64));
    const cipherBytes = base64ToBytes(String(parsed.ciphertextB64));
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      cipherBytes as BufferSource
    );
    const plainStr = new TextDecoder().decode(plainBuf);
    const actualSha = await sha256Hex(plainStr);
    if (parsed.plaintextSha256 && !timingSafeEqualStrings(actualSha, String(parsed.plaintextSha256))) {
      throw new Error('Backup snapshot SHA-256 integrity verification failed.');
    }
    return {
      data: JSON.parse(plainStr) as T,
      sha256: actualSha,
      wasEncrypted: true
    };
  }

  const sha = await sha256Hex(rawEnvelopeOrPlain);
  return { data: parsed as T, sha256: sha, wasEncrypted: false };
}
