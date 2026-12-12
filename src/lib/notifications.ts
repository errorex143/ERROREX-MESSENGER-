import { getFreshAccessToken, getStoredSessionToken } from './apiClient';

export interface NotificationPrefs {
  soundEnabled: boolean;
  vibrateEnabled: boolean;
  browserAlertsEnabled: boolean;
  showMessagePreview: boolean;
  stealthCalculatorMode: boolean;
}

export interface IncomingToastAlert {
  id: string;
  type: 'message' | 'friend_request';
  conversationId?: string;
  senderName: string;
  senderUsername?: string;
  senderPhoto?: string | null;
  previewText: string;
  createdAt: string;
  isGroup?: boolean;
  groupName?: string;
}

// 10 distinct vibration pulses for incoming message & friend alerts
export const TEN_PULSE_VIBRATION: number[] = [
  180, 110,
  180, 110,
  180, 110,
  180, 110,
  180, 110,
  180, 110,
  180, 110,
  180, 110,
  180, 110,
  180
];

const PREFS_STORAGE_KEY = 'errorex_notification_prefs_v1';

const DEFAULT_PREFS: NotificationPrefs = {
  soundEnabled: true,
  vibrateEnabled: true,
  browserAlertsEnabled: true,
  showMessagePreview: true,
  stealthCalculatorMode: true
};

type PrefsListener = (prefs: NotificationPrefs) => void;
const prefsListeners = new Set<PrefsListener>();

export function getNotificationPrefs(): NotificationPrefs {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (raw) {
      return { ...DEFAULT_PREFS, ...JSON.parse(raw) };
    }
  } catch {
    // quiet
  }
  return { ...DEFAULT_PREFS };
}

export function saveNotificationPrefs(updates: Partial<NotificationPrefs>): NotificationPrefs {
  const next = { ...getNotificationPrefs(), ...updates };
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // quiet
  }
  prefsListeners.forEach(fn => {
    try {
      fn(next);
    } catch {
      // quiet
    }
  });
  // Mirror latest vibration & stealth preferences into Service Worker IndexedDB
  syncServiceWorkerState({
    vibrateEnabled: next.vibrateEnabled,
    stealthCalculatorMode: next.stealthCalculatorMode
  }).catch(() => {});
  return next;
}

export function subscribeNotificationPrefs(fn: PrefsListener): () => void {
  prefsListeners.add(fn);
  return () => {
    prefsListeners.delete(fn);
  };
}

// --- Service Worker Registration (Required for Mobile/Tablet Chrome, Web Push & Background Sync) ---
let swRegistrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;

export function registerNotificationServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return Promise.resolve(null);
  }
  if (!swRegistrationPromise) {
    swRegistrationPromise = navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then(reg => reg)
      .catch(() => null);
  }
  return swRegistrationPromise;
}

export async function syncServiceWorkerState(config: {
  uid?: string;
  seenIds?: string[];
  vibrateEnabled?: boolean;
  stealthCalculatorMode?: boolean;
}): Promise<void> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  try {
    const reg = await registerNotificationServiceWorker();
    const target = reg?.active || navigator.serviceWorker.controller;
    const accessToken = await getFreshAccessToken().catch(() => null);
    if (target) {
      target.postMessage({
        type: 'ERROREX_SYNC_CONFIG',
        ...config,
        ...(accessToken ? { accessToken } : {}),
        lastCheckedAt: new Date().toISOString()
      });
    }
    if (reg) {
      const regAny = reg as unknown as {
        sync?: { register: (tag: string) => Promise<void> };
        periodicSync?: { register: (tag: string, opts: { minInterval: number }) => Promise<void> };
      };
      if (regAny.sync?.register) {
        regAny.sync.register('calc-offline-catchup').catch(() => {});
      }
      if (regAny.periodicSync?.register) {
        regAny.periodicSync
          .register('calc-background-sync', { minInterval: 15 * 60 * 1000 })
          .catch(() => {});
      }
    }
  } catch {
    // quiet
  }
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export async function subscribeBrowserToWebPush(uid: string): Promise<boolean> {
  if (
    !uid ||
    typeof window === 'undefined' ||
    !('serviceWorker' in navigator) ||
    !('PushManager' in window)
  ) {
    return false;
  }
  if (getBrowserNotificationPermission() !== 'granted') return false;

  try {
    const reg =
      (await registerNotificationServiceWorker()) || (await navigator.serviceWorker.ready);
    if (!reg || !reg.pushManager) return false;

    const keyRes = await fetch('/api/push/vapid-public-key', {
      cache: 'no-store',
      credentials: 'include'
    });
    const contentType = keyRes.headers.get('content-type') || '';
    if (!keyRes.ok || !contentType.includes('application/json')) return false;
    const keyData = await keyRes.json();
    if (!keyData?.publicKey) return false;

    let subscription = await reg.pushManager.getSubscription();
    if (!subscription) {
      const appServerKey = urlBase64ToUint8Array(keyData.publicKey);
      subscription = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey.buffer as ArrayBuffer
      });
    }

    const token = getStoredSessionToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const subRes = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers,
      credentials: 'include',
      body: JSON.stringify({ uid, subscription })
    });
    return subRes.ok;
  } catch {
    return false;
  }
}

export async function triggerPushNotificationForUsers(
  recipientIds: string[],
  opts?: {
    alertType?: 'message' | 'friend_request';
    conversationId?: string;
    tag?: string;
  }
): Promise<void> {
  if (!Array.isArray(recipientIds) || recipientIds.length === 0) return;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;
  try {
    const token = getStoredSessionToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    await fetch('/api/push/notify', {
      method: 'POST',
      keepalive: true,
      credentials: 'include',
      headers,
      body: JSON.stringify({
        recipientIds,
        alertType: opts?.alertType || 'message',
        conversationId: opts?.conversationId || null,
        tag: opts?.tag || `calc-alert-${Date.now()}`
      })
    });
  } catch {
    // quiet on offline
  }
}

export type BrowserPermissionState = 'granted' | 'denied' | 'default' | 'unsupported';

export function getBrowserNotificationPermission(): BrowserPermissionState {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  return Notification.permission;
}

export async function requestBrowserNotificationPermission(uid?: string): Promise<BrowserPermissionState> {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  try {
    await registerNotificationServiceWorker();
    const res = await Notification.requestPermission();
    if (res === 'granted' && uid) {
      subscribeBrowserToWebPush(uid).catch(() => {});
    }
    return res;
  } catch {
    return Notification.permission || 'default';
  }
}

// --- AudioContext Unlock & Notification Chime (Works across Mobile Safari, Android & Desktop) ---
let sharedAudioCtx: AudioContext | null = null;
let audioUnlockAttached = false;

function getOrCreateAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new AudioCtx();
  }
  return sharedAudioCtx;
}

export function ensureAudioUnlocked(): void {
  if (typeof window === 'undefined' || audioUnlockAttached) return;
  audioUnlockAttached = true;

  const unlock = () => {
    const ctx = getOrCreateAudioContext();
    if (ctx && ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
  };

  window.addEventListener('pointerdown', unlock, { passive: true });
  window.addEventListener('keydown', unlock, { passive: true });
}

export function playMessageNotificationChime(): void {
  const prefs = getNotificationPrefs();
  if (!prefs.soundEnabled) return;

  try {
    const ctx = getOrCreateAudioContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }

    const now = ctx.currentTime;
    // Pleasant 2-note crystalline chime
    const notes = [
      { freq: 784, start: 0, dur: 0.12 },
      { freq: 1046.5, start: 0.095, dur: 0.19 }
    ];

    notes.forEach(n => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(n.freq, now + n.start);
      gain.gain.setValueAtTime(0.001, now + n.start);
      gain.gain.linearRampToValueAtTime(0.08, now + n.start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, now + n.start + n.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.02);
    });
  } catch {
    // Ignore autoplay restriction before first user interaction
  }
}

export function triggerDeviceVibration(): void {
  const prefs = getNotificationPrefs();
  if (!prefs.vibrateEnabled) return;
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      const ok = navigator.vibrate(TEN_PULSE_VIBRATION);
      if (!ok) {
        navigator.vibrate(280);
      }
    }
  } catch {
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(280);
      }
    } catch {
      // quiet
    }
  }
}

export async function dispatchSystemNotification(params: {
  title: string;
  body: string;
  icon?: string | null;
  tag: string;
  conversationId?: string;
  type?: 'message' | 'friend_request';
  onClickFallback?: () => void;
}): Promise<boolean> {
  const prefs = getNotificationPrefs();
  if (!prefs.browserAlertsEnabled) return false;
  if (getBrowserNotificationPermission() !== 'granted') return false;

  const isStealth = prefs.stealthCalculatorMode !== false;

  const safeIcon = isStealth
    ? '/calculator-192.png'
    : params.icon && (params.icon.startsWith('http') || params.icon.startsWith('data:image/'))
    ? params.icon
    : '/calculator-192.png';

  const effectiveTitle = isStealth ? 'Calculator' : params.title;
  const effectiveBody = isStealth
    ? params.type === 'friend_request'
      ? 'Memory register updated'
      : 'Calculation ready · 1'
    : params.body;

  const notifOptions: NotificationOptions & { renotify?: boolean; vibrate?: number[] } = {
    body: effectiveBody,
    icon: safeIcon,
    badge: '/calculator-badge-96.png',
    tag: isStealth ? `calc-${params.tag}` : params.tag,
    renotify: true,
    vibrate: prefs.vibrateEnabled ? TEN_PULSE_VIBRATION : undefined,
    data: {
      conversationId: params.conversationId || null,
      type: params.type || 'message',
      stealth: isStealth
    }
  };

  // Prefer Service Worker registration (mandatory on Android Mobile & Tablet browsers)
  try {
    if ('serviceWorker' in navigator) {
      const reg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise<null>(resolve => setTimeout(() => resolve(null), 1200))
      ]);
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(effectiveTitle, notifOptions);
        return true;
      }
    }
  } catch {
    // Fall back to direct Notification constructor on Desktop
  }

  try {
    const n = new Notification(effectiveTitle, notifOptions);
    n.onclick = () => {
      try {
        window.focus();
      } catch {
        // quiet
      }
      params.onClickFallback?.();
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}
