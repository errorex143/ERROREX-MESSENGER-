// Cloudflare Durable Objects WebSocket Realtime & Presence Client
import { getStoredSessionToken } from './apiClient';

export type RealtimeEvent = {
  type: string;
  [key: string]: any;
};

type RealtimeListener = (event: RealtimeEvent) => void;

const listeners = new Set<RealtimeListener>();
const onlineUidSet = new Set<string>();

let socket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let shouldStayConnected = false;
let reconnectAttempt = 0;

function emitEvent(ev: RealtimeEvent) {
  listeners.forEach(fn => {
    try {
      fn(ev);
    } catch {
      // quiet
    }
  });
}

export function getRealtimeOnlineUids(): Set<string> {
  return new Set(onlineUidSet);
}

export function isUserPresentOnline(uid: string): boolean {
  return onlineUidSet.has(uid);
}

function clearTimers() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

function scheduleReconnect() {
  if (!shouldStayConnected || reconnectTimer) return;
  const delay = Math.min(15000, 1000 * Math.pow(1.6, reconnectAttempt));
  reconnectAttempt = Math.min(reconnectAttempt + 1, 6);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (shouldStayConnected) openSocket();
  }, delay);
}

function openSocket() {
  if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const token = getStoredSessionToken();
  if (!token) return;
  const wsUrl = `${protocol}//${window.location.host}/ws?token=${encodeURIComponent(token)}`;

  try {
    const ws = new WebSocket(wsUrl);
    socket = ws;

    ws.onopen = () => {
      reconnectAttempt = 0;
      clearTimers();
      pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: 'ping' }));
          } catch {
            // ignore
          }
        }
      }, 25000);
      emitEvent({ type: 'ws:open' });
    };

    ws.onmessage = event => {
      try {
        const parsed = JSON.parse(String(event.data || '{}'));
        if (!parsed || typeof parsed.type !== 'string') return;

        if (parsed.type === 'connected' || parsed.type === 'presence:sync') {
          onlineUidSet.clear();
          if (Array.isArray(parsed.onlineUids)) {
            parsed.onlineUids.forEach((id: string) => {
              if (id) onlineUidSet.add(id);
            });
          }
        } else if (parsed.type === 'presence' && parsed.uid) {
          if (parsed.isOnline) {
            onlineUidSet.add(parsed.uid);
          } else {
            onlineUidSet.delete(parsed.uid);
          }
        }

        emitEvent(parsed);
      } catch {
        // ignore malformed frames
      }
    };

    ws.onclose = () => {
      if (socket === ws) socket = null;
      clearTimers();
      if (shouldStayConnected) scheduleReconnect();
    };

    ws.onerror = () => {};
  } catch {
    scheduleReconnect();
  }
}

export function connectRealtime(_uid?: string): void {
  shouldStayConnected = true;
  openSocket();
}

export function disconnectRealtime(): void {
  shouldStayConnected = false;
  clearTimers();
  onlineUidSet.clear();
  if (socket) {
    try {
      socket.close();
    } catch {
      // ignore
    }
    socket = null;
  }
}

export function subscribeRealtime(listener: RealtimeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function sendRealtimeTyping(
  conversationId: string,
  isTyping: boolean,
  _senderId?: string,
  _senderName?: string
): void {
  if (!conversationId) return;
  if (socket && socket.readyState === WebSocket.OPEN) {
    try {
      socket.send(JSON.stringify({ type: 'typing', conversationId, isTyping }));
    } catch {
      // ignore
    }
  }
}
