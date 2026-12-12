// Disguised Calculator Service Worker (Cloudflare Workers Web Push + /api/push/pending)
// Supports:
// 1. Real Web Push alerts even when the website is closed or user was offline
// 2. Stealth Calculator logo notification (no message text or sender shown on status/lock bar)
// 3. 10-pulse tactile vibration pattern
// 4. Periodic / Background Sync catch-up via IndexedDB

const TEN_PULSE_VIBRATION = [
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

const SW_DB_NAME = 'errorex_sw_db';
const SW_STORE = 'state';

function openSwDb() {
  return new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open(SW_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SW_STORE)) {
          db.createObjectStore(SW_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    } catch (err) {
      reject(err);
    }
  });
}

async function readSwState() {
  try {
    const db = await openSwDb();
    return await new Promise(resolve => {
      const tx = db.transaction(SW_STORE, 'readonly');
      const store = tx.objectStore(SW_STORE);
      const req = store.get('config');
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function writeSwState(updater) {
  try {
    const db = await openSwDb();
    const current = (await readSwState()) || {};
    const next = typeof updater === 'function' ? updater(current) : { ...current, ...updater };
    await new Promise(resolve => {
      const tx = db.transaction(SW_STORE, 'readwrite');
      tx.objectStore(SW_STORE).put(next, 'config');
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  } catch {
    // quiet
  }
}

function buildStealthNotificationOptions(data) {
  const alertType = (data && data.alertType) || 'message';
  const conversationId = (data && data.conversationId) || null;
  const tag = (data && data.tag) || `calc-alert-${Date.now()}`;
  const vibrateEnabled = data && data.vibrateEnabled === false ? false : true;

  return {
    title: 'Calculator',
    options: {
      body: alertType === 'friend_request' ? 'Memory register updated' : 'Calculation ready · 1',
      icon: '/calculator-192.png',
      badge: '/calculator-badge-96.png',
      tag,
      renotify: true,
      vibrate: vibrateEnabled ? TEN_PULSE_VIBRATION : undefined,
      silent: false,
      data: {
        conversationId,
        alertType,
        stealth: true
      }
    }
  };
}

self.addEventListener('install', event => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', event => {
  const msg = event.data || {};
  if (msg.type === 'ERROREX_SYNC_CONFIG') {
    event.waitUntil(
      writeSwState(prev => {
        const mergedSeen = Array.from(
          new Set([...(prev.seenIds || []), ...(msg.seenIds || [])])
        ).slice(-200);
        return {
          ...prev,
          uid: msg.uid || prev.uid || '',
          accessToken: msg.accessToken !== undefined ? msg.accessToken : (prev.accessToken || ''),
          vibrateEnabled: msg.vibrateEnabled !== undefined ? msg.vibrateEnabled : (prev.vibrateEnabled ?? true),
          stealthCalculatorMode:
            msg.stealthCalculatorMode !== undefined
              ? msg.stealthCalculatorMode
              : (prev.stealthCalculatorMode ?? true),
          seenIds: mergedSeen,
          lastCheckedAt: msg.lastCheckedAt || prev.lastCheckedAt || new Date().toISOString()
        };
      })
    );
  }
});

// Fires even when website tab is completely closed or screen is off (Android / Desktop / iOS PWA)
self.addEventListener('push', event => {
  let payload = {};
  try {
    if (event.data) {
      payload = event.data.json();
    }
  } catch {
    payload = { alertType: 'message' };
  }

  event.waitUntil(
    (async () => {
      const state = await readSwState();
      const built = buildStealthNotificationOptions({
        ...payload,
        vibrateEnabled: state ? state.vibrateEnabled !== false : true
      });
      await self.registration.showNotification(built.title, built.options);
    })()
  );
});

async function pollUnreadMessagesInBackground() {
  const state = await readSwState();
  if (!state || !state.uid) return;

  try {
    const headers = {};
    if (state.accessToken) {
      headers['Authorization'] = `Bearer ${state.accessToken}`;
    }
    const res = await fetch('/api/push/pending', {
      method: 'GET',
      credentials: 'include',
      headers,
      cache: 'no-store'
    });
    if (!res.ok) return;
    const data = await res.json();
    const alerts = Array.isArray(data && data.alerts) ? data.alerts : [];
    if (alerts.length === 0) return;

    const seenSet = new Set(state.seenIds || []);
    const freshAlerts = alerts.filter(a => a && a.id && !seenSet.has(a.id));

    if (freshAlerts.length > 0) {
      const latest = freshAlerts[0];
      const built = buildStealthNotificationOptions({
        alertType: latest.alert_type || 'message',
        conversationId: latest.conversation_id || null,
        tag: latest.tag || `calc-alert-${latest.conversation_id || Date.now()}`,
        vibrateEnabled: state.vibrateEnabled !== false
      });
      await self.registration.showNotification(built.title, built.options);

      freshAlerts.forEach(a => seenSet.add(a.id));
      await writeSwState({
        seenIds: Array.from(seenSet).slice(-200),
        lastCheckedAt: new Date().toISOString()
      });
    }
  } catch {
    // quiet when offline or unauthenticated
  }
}

self.addEventListener('sync', event => {
  if (event.tag === 'calc-offline-catchup') {
    event.waitUntil(pollUnreadMessagesInBackground());
  }
});

self.addEventListener('periodicsync', event => {
  if (event.tag === 'calc-background-sync') {
    event.waitUntil(pollUnreadMessagesInBackground());
  }
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const data = event.notification.data || {};
  const conversationId = data.conversationId || null;
  const alertType = data.alertType || 'message';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.focus();
          client.postMessage({
            type: 'ERROREX_NOTIFICATION_CLICK',
            conversationId,
            alertType
          });
          return;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow('/');
      }
    })
  );
});
