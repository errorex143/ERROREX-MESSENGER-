import { DurableObject } from 'cloudflare:workers';
import { sha256Hex } from './crypto';
import type { Env } from './types';

interface WsAttachment {
  uid: string;
  displayName: string;
}

export class RealtimeHubDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', JSON.stringify({ type: 'pong' })));
  }

  private getOnlineUidSet(): Set<string> {
    const uids = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (att?.uid) uids.add(att.uid);
    }
    return uids;
  }

  private broadcastAll(payload: unknown, excludeWs?: WebSocket): void {
    const encoded = typeof payload === 'string' ? payload : JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      if (excludeWs && ws === excludeWs) continue;
      try {
        ws.send(encoded);
      } catch {
        // stale socket ignored; webSocketClose/Error handles cleanup
      }
    }
  }

  private sendToUids(targetUids: string[], payload: unknown): number {
    if (!targetUids.length) return 0;
    const encoded = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const targetSet = new Set(targetUids);
    let delivered = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (att?.uid && targetSet.has(att.uid)) {
        try {
          ws.send(encoded);
          delivered += 1;
        } catch {
          // ignore
        }
      }
    }
    return delivered;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);

    // Internal control calls from Worker API routes
    if (url.pathname === '/internal/emit' && req.method === 'POST') {
      const body = (await req.json().catch(() => ({}))) as {
        mode?: 'broadcast' | 'users';
        targetUids?: string[];
        payload?: unknown;
      };
      if (body.mode === 'broadcast') {
        this.broadcastAll(body.payload);
        return Response.json({ ok: true, onlineCount: this.getOnlineUidSet().size });
      }
      if (body.mode === 'users' && Array.isArray(body.targetUids)) {
        const count = this.sendToUids(body.targetUids, body.payload);
        return Response.json({ ok: true, delivered: count });
      }
      return Response.json({ ok: false }, { status: 400 });
    }

    if (url.pathname === '/internal/online' && req.method === 'GET') {
      return Response.json({ onlineUids: Array.from(this.getOnlineUidSet()) });
    }

    // Authenticated WebSocket Upgrade (/ws)
    if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const token =
      url.searchParams.get('token')?.trim() ||
      (req.headers.get('Authorization')?.startsWith('Bearer ')
        ? req.headers.get('Authorization')!.slice(7).trim()
        : '') ||
      '';

    if (!token) {
      return new Response('Unauthorized WebSocket', { status: 401 });
    }

    const tokenHash = await sha256Hex(token);
    const sessionUser = await this.env.DB.prepare(
      `SELECT u.uid, u.display_name, u.is_banned, s.expires_at
       FROM sessions s
       JOIN users u ON u.uid = s.user_uid
       WHERE s.token_hash = ?1
       LIMIT 1`
    )
      .bind(tokenHash)
      .first<{ uid: string; display_name: string; is_banned: number; expires_at: string }>();

    if (
      !sessionUser ||
      sessionUser.is_banned ||
      new Date(sessionUser.expires_at).getTime() <= Date.now()
    ) {
      return new Response('Session expired or banned', { status: 401 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    const attachment: WsAttachment = {
      uid: sessionUser.uid,
      displayName: sessionUser.display_name || 'Member'
    };

    const wasOnline = this.getOnlineUidSet().has(sessionUser.uid);
    this.ctx.acceptWebSocket(server, [sessionUser.uid]);
    server.serializeAttachment(attachment);

    const nowIso = new Date().toISOString();
    const onlineList = Array.from(this.getOnlineUidSet());

    // Send initial state to new client
    try {
      server.send(
        JSON.stringify({
          type: 'connected',
          uid: sessionUser.uid,
          onlineUids: onlineList
        })
      );
      server.send(
        JSON.stringify({
          type: 'presence:sync',
          onlineUids: onlineList
        })
      );
    } catch {
      // ignore
    }

    if (!wasOnline) {
      await this.env.DB.prepare('UPDATE users SET is_online = 1, last_seen = ?1 WHERE uid = ?2')
        .bind(nowIso, sessionUser.uid)
        .run()
        .catch(() => {});

      this.broadcastAll(
        {
          type: 'presence',
          uid: sessionUser.uid,
          isOnline: true,
          lastSeen: nowIso
        },
        server
      );
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (!att?.uid) return;

    try {
      const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed.type !== 'string') return;

      if (parsed.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }

      if (parsed.type === 'typing' && typeof parsed.conversationId === 'string' && parsed.conversationId) {
        const conv = await this.env.DB.prepare(
          'SELECT participants FROM conversations WHERE id = ?1 LIMIT 1'
        )
          .bind(parsed.conversationId)
          .first<{ participants: string }>()
          .catch(() => null);
        if (!conv) return;
        const participants = JSON.parse(conv.participants || '[]') as string[];
        if (!Array.isArray(participants) || !participants.includes(att.uid)) return;

        const targetUids = participants.filter(id => id !== att.uid);
        this.sendToUids(targetUids, {
          type: 'typing',
          conversationId: parsed.conversationId,
          senderId: att.uid,
          senderName: att.displayName,
          isTyping: Boolean(parsed.isTyping)
        });
      }
    } catch {
      // ignore malformed frames
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    await this.handleDisconnect(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.handleDisconnect(ws);
  }

  private async handleDisconnect(ws: WebSocket): Promise<void> {
    const att = ws.deserializeAttachment() as WsAttachment | null;
    try {
      ws.close();
    } catch {
      // ignore already closed
    }
    if (!att?.uid) return;

    // Check remaining open sockets for this user
    let stillConnected = false;
    for (const sock of this.ctx.getWebSockets()) {
      if (sock === ws) continue;
      const other = sock.deserializeAttachment() as WsAttachment | null;
      if (other?.uid === att.uid) {
        stillConnected = true;
        break;
      }
    }

    if (!stillConnected) {
      const nowIso = new Date().toISOString();
      await this.env.DB.prepare('UPDATE users SET is_online = 0, last_seen = ?1 WHERE uid = ?2')
        .bind(nowIso, att.uid)
        .run()
        .catch(() => {});

      this.broadcastAll({
        type: 'presence',
        uid: att.uid,
        isOnline: false,
        lastSeen: nowIso
      });
    }
  }
}

export async function emitRealtimeToUsers(
  env: Env,
  targetUids: string[],
  payload: unknown
): Promise<void> {
  const unique = Array.from(new Set(targetUids.filter(Boolean)));
  if (!unique.length) return;
  try {
    const id = env.REALTIME_HUB.idFromName('global');
    const stub = env.REALTIME_HUB.get(id);
    await stub.fetch('https://realtime-hub/internal/emit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'users', targetUids: unique, payload })
    });
  } catch {
    // quiet if DO unavailable
  }
}

export async function emitRealtimeBroadcast(env: Env, payload: unknown): Promise<void> {
  try {
    const id = env.REALTIME_HUB.idFromName('global');
    const stub = env.REALTIME_HUB.get(id);
    await stub.fetch('https://realtime-hub/internal/emit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'broadcast', payload })
    });
  } catch {
    // quiet
  }
}

export async function emitRealtimeToConversation(
  env: Env,
  participants: string[],
  payload: unknown
): Promise<void> {
  await emitRealtimeToUsers(env, participants, payload);
}
