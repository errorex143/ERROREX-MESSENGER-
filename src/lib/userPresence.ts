// Presence, UUID & Deterministic Space ID Helpers for Self-Hosted ERROREX

import { getStoredSessionToken } from './apiClient';

const ONLINE_STALE_WINDOW_MS = 120 * 1000;

export function generateUUID(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function isValidUUID(val?: string | null): boolean {
  if (!val || typeof val !== 'string') return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
}

export function isLegacyTestAccount(uid?: string, username?: string, displayName?: string): boolean {
  const check = `${uid || ''} ${username || ''} ${displayName || ''}`.toLowerCase();
  return (
    uid === 'user_test_partner' ||
    uid === 'user_errorex_test_account' ||
    check.includes('test_account') ||
    check.includes('test account') ||
    check.includes('test_partner')
  );
}

export function getSelfConversationId(uid: string): string {
  return `self_${uid}`;
}

export function getPersonalGroupId(uid: string): string {
  return `personal_group_${uid}`;
}

export function getDeterministicDirectConversationId(uidA: string, uidB: string): string {
  const [a, b] = [uidA, uidB].sort();
  return `dm_${a}_${b}`;
}

export function getDeterministicFriendshipId(uidA: string, uidB: string): string {
  const [a, b] = [uidA, uidB].sort();
  return `fr_${a}_${b}`;
}

export function isUserCurrentlyOnline(profile?: {
  isOnline?: boolean;
  lastSeen?: string;
} | null): boolean {
  if (!profile) return false;
  if (profile.isOnline !== true) return false;
  if (!profile.lastSeen) return true;
  const lastSeenMs = new Date(profile.lastSeen).getTime();
  if (Number.isNaN(lastSeenMs)) return true;
  return Date.now() - lastSeenMs <= ONLINE_STALE_WINDOW_MS;
}

export function formatLastSeenStatus(
  profileOrIso?: { isOnline?: boolean; lastSeen?: string } | string | null,
  compact = false
): string {
  if (!profileOrIso) return 'offline';
  if (typeof profileOrIso !== 'string') {
    if (isUserCurrentlyOnline(profileOrIso)) return 'online';
  }
  const rawLastSeen = typeof profileOrIso === 'string' ? profileOrIso : profileOrIso.lastSeen;
  if (!rawLastSeen) return 'offline';

  const seenDate = new Date(rawLastSeen);
  const ms = seenDate.getTime();
  if (Number.isNaN(ms)) return 'offline';

  const diffMin = Math.max(1, Math.floor((Date.now() - ms) / 60000));
  if (diffMin < 60) {
    return compact ? `${diffMin}m ago` : `last seen ${diffMin}m ago`;
  }

  const now = new Date();
  const isToday =
    seenDate.getDate() === now.getDate() &&
    seenDate.getMonth() === now.getMonth() &&
    seenDate.getFullYear() === now.getFullYear();

  const timeStr = seenDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (isToday) {
    return compact ? `today ${timeStr}` : `last seen today at ${timeStr}`;
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    seenDate.getDate() === yesterday.getDate() &&
    seenDate.getMonth() === yesterday.getMonth() &&
    seenDate.getFullYear() === yesterday.getFullYear();

  if (isYesterday) {
    return compact ? `yesterday ${timeStr}` : `last seen yesterday at ${timeStr}`;
  }

  const dateStr = seenDate.toLocaleDateString([], { day: 'numeric', month: 'short' });
  return compact ? `${dateStr}` : `last seen ${dateStr} at ${timeStr}`;
}

export function sendOfflineBeacon(_uid: string): void {
  try {
    const token = getStoredSessionToken();
    const url = '/api/presence/offline';
    if (typeof fetch !== 'undefined') {
      fetch(url, {
        method: 'POST',
        keepalive: true,
        credentials: 'include',
        headers: token ? { Authorization: `Bearer ${token}` } : undefined
      }).catch(() => {});
    }
  } catch {
    // quiet
  }
}

export function sanitizeSlimUrl(url?: string | null): string {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:') && trimmed.length > 1500) {
    return '';
  }
  return trimmed.slice(0, 2048);
}

export function sanitizeParticipantDetails(
  details?: Record<string, any> | null
): Record<string, any> {
  if (!details || typeof details !== 'object') return {};
  const cleaned: Record<string, any> = {};
  for (const [uid, info] of Object.entries(details)) {
    if (!info || typeof info !== 'object') continue;
    cleaned[uid] = {
      ...info,
      photoURL: sanitizeSlimUrl(info.photoURL || '')
    };
  }
  return cleaned;
}

