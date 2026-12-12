import { Conversation, ChatMessage, ContactItem, PrivacySettings, UserProfile } from '../types';
import { apiRequest } from './apiClient';
import { connectRealtime, sendRealtimeTyping, subscribeRealtime } from './realtimeClient';
import { syncServiceWorkerState } from './notifications';
import { isPermanentOwnerAccount } from './privacyUtils';
import {
  generateUUID,
  isValidUUID,
  getDeterministicDirectConversationId,
  getSelfConversationId,
  getPersonalGroupId,
  isLegacyTestAccount,
  isUserCurrentlyOnline,
  sanitizeParticipantDetails,
  sanitizeSlimUrl
} from './userPresence';

const CONVERSATIONS_STORAGE_KEY = 'errorex_conversations_v5';
const PUBLIC_GROUPS_STORAGE_KEY = 'errorex_public_groups_v1';
const MESSAGES_STORAGE_KEY_PREFIX = 'errorex_messages_v5_';
const CONTACTS_STORAGE_KEY = 'errorex_contacts_v5';
const PRIVACY_STORAGE_KEY = 'errorex_privacy_v5';
const PROFILE_STORAGE_KEY = 'errorex_profile_v5';
const LOCAL_READ_AT_STORAGE_KEY = 'errorex_local_read_at_v5';
const INITIAL_MSG_BATCH_LIMIT = 40;
const INITIAL_CONV_HYDRATE_LIMIT = 15;

try {
  const legacyKeys = [
    'errorex_conversations_v4',
    'errorex_contacts_v4',
    'errorex_messages_v4_conv_test_user',
    'errorex_messages_v4_conv_vault',
    'errorex_session'
  ];
  legacyKeys.forEach(k => localStorage.removeItem(k));
} catch {
  // quiet
}

const initialContacts: ContactItem[] = [];
const initialMessages: Record<string, ChatMessage[]> = {};

export interface IncomingMessageEvent {
  message: ChatMessage;
  conversation?: Conversation;
}

type Listener = () => void;
type IncomingListener = (event: IncomingMessageEvent) => void;
const listeners: Listener[] = [];
const incomingMessageListeners: IncomingListener[] = [];

const NOTIFIED_IDS_STORAGE_KEY = 'errorex_notified_msg_ids_v2';
const NOTIF_HYDRATED_PREFIX = 'errorex_notif_hydrated_';
const notifiedMessageIds = new Set<string>();
try {
  if (typeof localStorage !== 'undefined') {
    const raw = localStorage.getItem(NOTIFIED_IDS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) parsed.forEach(id => notifiedMessageIds.add(String(id)));
    }
  }
} catch {
  // quiet
}

function markMessageNotified(msgId: string) {
  notifiedMessageIds.add(msgId);
  try {
    if (typeof localStorage !== 'undefined') {
      const arr = Array.from(notifiedMessageIds).slice(-300);
      localStorage.setItem(NOTIFIED_IDS_STORAGE_KEY, JSON.stringify(arr));
    }
  } catch {
    // quiet
  }
}

const ONCE_VOICE_CONSUMED_KEY = 'errorex_once_voice_consumed_v1';
const ONCE_VOICE_STARTED_KEY = 'errorex_once_voice_started_v1';

function readOnceVoiceSet(key: string): Set<string> {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return new Set(parsed.map(String));
      }
    }
  } catch {
    // quiet
  }
  return new Set();
}

function readConsumedOnceVoiceSet(): Set<string> {
  return readOnceVoiceSet(ONCE_VOICE_CONSUMED_KEY);
}

function markOnceVoiceKeyLocally(storageKey: string, messageId: string, userId: string): void {
  if (!messageId || !userId) return;
  try {
    if (typeof localStorage !== 'undefined') {
      const set = readOnceVoiceSet(storageKey);
      set.add(`${messageId}::${userId}`);
      const arr = Array.from(set).slice(-500);
      localStorage.setItem(storageKey, JSON.stringify(arr));
    }
  } catch {
    // quiet
  }
}

function markOnceVoiceConsumedLocally(messageId: string, userId: string): void {
  markOnceVoiceKeyLocally(ONCE_VOICE_CONSUMED_KEY, messageId, userId);
}

function notifyListeners() {
  listeners.forEach(fn => {
    try {
      fn();
    } catch {
      // quiet
    }
  });
}

function emitIncomingMessage(event: IncomingMessageEvent) {
  incomingMessageListeners.forEach(fn => {
    try {
      fn(event);
    } catch {
      // quiet
    }
  });
}

export interface TypingUserInfo {
  userId: string;
  name: string;
  expiresAt: number;
}

const typingStateMap = new Map<string, Map<string, TypingUserInfo>>();
const typingListeners = new Set<() => void>();
let typingBroadcastChannel: BroadcastChannel | null = null;
let typingPruneTimer: ReturnType<typeof setInterval> | null = null;
const TYPING_STORAGE_EVT_KEY = 'errorex_typing_evt_v1';

function notifyTypingListeners() {
  typingListeners.forEach(fn => {
    try {
      fn();
    } catch {
      // quiet
    }
  });
}

function scheduleTypingPrune() {
  if (typingPruneTimer) return;
  typingPruneTimer = setInterval(() => {
    const now = Date.now();
    let changed = false;
    typingStateMap.forEach((usersMap, convId) => {
      usersMap.forEach((info, uid) => {
        if (info.expiresAt <= now) {
          usersMap.delete(uid);
          changed = true;
        }
      });
      if (usersMap.size === 0) {
        typingStateMap.delete(convId);
      }
    });
    if (typingStateMap.size === 0 && typingPruneTimer) {
      clearInterval(typingPruneTimer);
      typingPruneTimer = null;
    }
    if (changed) notifyTypingListeners();
  }, 1000);
}

function applyIncomingTypingEvent(payload: {
  conversationId?: string;
  senderId?: string;
  senderName?: string;
  isTyping?: boolean;
}) {
  const { conversationId, senderId, senderName, isTyping } = payload || {};
  if (!conversationId || !senderId) return;

  let usersMap = typingStateMap.get(conversationId);
  if (isTyping) {
    if (!usersMap) {
      usersMap = new Map();
      typingStateMap.set(conversationId, usersMap);
    }
    usersMap.set(senderId, {
      userId: senderId,
      name: senderName || 'User',
      expiresAt: Date.now() + 4500
    });
    scheduleTypingPrune();
  } else if (usersMap) {
    usersMap.delete(senderId);
    if (usersMap.size === 0) {
      typingStateMap.delete(conversationId);
    }
  }
  notifyTypingListeners();
}

function ensureLocalTypingChannels() {
  if (typeof window === 'undefined') return;
  if (!typingBroadcastChannel && typeof BroadcastChannel !== 'undefined') {
    try {
      typingBroadcastChannel = new BroadcastChannel('errorex_typing_bc');
      typingBroadcastChannel.onmessage = event => {
        if (event?.data) applyIncomingTypingEvent(event.data);
      };
    } catch {
      // quiet
    }
  }
}

if (typeof window !== 'undefined') {
  ensureLocalTypingChannels();
  window.addEventListener('storage', e => {
    if (e.key === TYPING_STORAGE_EVT_KEY && e.newValue) {
      try {
        applyIncomingTypingEvent(JSON.parse(e.newValue));
      } catch {
        // quiet
      }
    }
  });
}

let chatRealtimeUnsub: (() => void) | null = null;
let chatRealtimeUid: string | null = null;
let chatPollTimer: ReturnType<typeof setInterval> | null = null;
let lastPullMs = 0;
let lastPublicGroupsPullMs = 0;
let lastWakeSyncMs = 0;
let activeHydratePromise: Promise<void> | null = null;
const initialHydrationDoneUids = new Set<string>();
let cleanupWakeListeners: (() => void) | null = null;
const convCreationChains = new Map<string, Promise<any>>();

function enqueueConversationOp<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
  const prev = convCreationChains.get(conversationId) || Promise.resolve();
  const next = prev.then(fn, fn);
  convCreationChains.set(conversationId, next);
  next.finally(() => {
    if (convCreationChains.get(conversationId) === next) {
      convCreationChains.delete(conversationId);
    }
  });
  return next;
}

function getLocalReadAtMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(LOCAL_READ_AT_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function setLocalReadAt(conversationId: string, iso: string) {
  try {
    const map = getLocalReadAtMap();
    map[conversationId] = iso;
    localStorage.setItem(LOCAL_READ_AT_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // quiet
  }
}

function computeUnreadCountForUser(messages: ChatMessage[], uid: string, conversationId?: string): number {
  if (!uid) return 0;
  const readAtIso = conversationId ? getLocalReadAtMap()[conversationId] : undefined;
  const readAtMs = readAtIso ? new Date(readAtIso).getTime() : 0;

  return messages.filter(m => {
    if (m.senderId === uid || m.senderId === 'system') return false;
    if (m.isDeleted || m.deletedFor?.includes(uid)) return false;
    if (Array.isArray(m.readBy) && m.readBy.includes(uid)) return false;
    if (readAtMs && new Date(m.createdAt).getTime() <= readAtMs) return false;
    return true;
  }).length;
}

export const chatStore = {
  subscribe(fn: Listener) {
    listeners.push(fn);
    return () => {
      const idx = listeners.indexOf(fn);
      if (idx !== -1) listeners.splice(idx, 1);
    };
  },

  subscribeIncomingMessages(fn: IncomingListener) {
    incomingMessageListeners.push(fn);
    return () => {
      const idx = incomingMessageListeners.indexOf(fn);
      if (idx !== -1) incomingMessageListeners.splice(idx, 1);
    };
  },

  subscribeTyping(fn: () => void) {
    ensureLocalTypingChannels();
    typingListeners.add(fn);
    return () => {
      typingListeners.delete(fn);
    };
  },

  getTypingUsers(conversationId: string, excludeUserId?: string): TypingUserInfo[] {
    const usersMap = typingStateMap.get(conversationId);
    if (!usersMap) return [];
    const now = Date.now();
    const active: TypingUserInfo[] = [];
    usersMap.forEach(info => {
      if (info.expiresAt > now && (!excludeUserId || info.userId !== excludeUserId)) {
        active.push(info);
      }
    });
    return active;
  },

  emitTypingStatus(conversationId: string, senderId: string, senderName: string, isTyping: boolean) {
    if (!conversationId || !senderId) return;
    ensureLocalTypingChannels();
    const payload = {
      conversationId,
      senderId,
      senderName: senderName || 'User',
      isTyping,
      ts: Date.now()
    };

    sendRealtimeTyping(conversationId, isTyping, senderId, senderName);

    if (typingBroadcastChannel) {
      try {
        typingBroadcastChannel.postMessage(payload);
      } catch {
        // quiet
      }
    }

    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(TYPING_STORAGE_EVT_KEY, JSON.stringify(payload));
      }
    } catch {
      // quiet
    }
  },

  stopRealtime() {
    if (chatRealtimeUnsub) {
      chatRealtimeUnsub();
      chatRealtimeUnsub = null;
    }
    chatRealtimeUid = null;
    if (chatPollTimer) {
      clearInterval(chatPollTimer);
      chatPollTimer = null;
    }
    if (cleanupWakeListeners) {
      cleanupWakeListeners();
      cleanupWakeListeners = null;
    }
  },

  mergeRemoteMessages(
    conversationId: string,
    remoteMsgs: ChatMessage[],
    currentUid?: string,
    suppressHistorical: boolean = false
  ) {
    const localMsgs = this.getMessages(conversationId);
    const msgMap = new Map<string, ChatMessage>();
    localMsgs.forEach(m => msgMap.set(m.id, m));

    const newlyArrived: ChatMessage[] = [];
    const readAtIso = getLocalReadAtMap()[conversationId];
    const readAtMs = readAtIso ? new Date(readAtIso).getTime() : 0;

    remoteMsgs.forEach(rm => {
      const prev = msgMap.get(rm.id);
      const mergedReactions = {
        ...(prev?.reactions || {}),
        ...(rm.reactions || {})
      };
      const mergedMsg: ChatMessage = prev
        ? {
            ...prev,
            ...rm,
            reactions: mergedReactions,
            readBy: Array.from(new Set([...(prev.readBy || []), ...(rm.readBy || [])])),
            deliveryStatus:
              rm.deliveryStatus === 'read' || prev.deliveryStatus === 'read'
                ? 'read'
                : rm.deliveryStatus === 'delivered' || prev.deliveryStatus === 'delivered'
                ? 'delivered'
                : rm.deliveryStatus || prev.deliveryStatus || 'sent'
          }
        : rm;

      if (
        currentUid &&
        mergedMsg.senderId !== currentUid &&
        mergedMsg.mediaType === 'audio' &&
        (mergedMsg.text || '').trim().startsWith('[ONCE_VOICE]') &&
        this.isOneTimeVoiceConsumed(mergedMsg.id, currentUid, mergedMsg.reactions)
      ) {
        mergedMsg.mediaUrl = undefined;
      }

      if (
        !prev &&
        currentUid &&
        mergedMsg.senderId !== currentUid &&
        mergedMsg.senderId !== 'system' &&
        !mergedMsg.isDeleted &&
        !mergedMsg.deletedForEveryone &&
        !mergedMsg.deletedFor?.includes(currentUid) &&
        !(Array.isArray(mergedMsg.readBy) && mergedMsg.readBy.includes(currentUid)) &&
        !notifiedMessageIds.has(mergedMsg.id)
      ) {
        const msgTimeMs = new Date(mergedMsg.createdAt).getTime();
        const isAfterRead = !readAtMs || msgTimeMs > readAtMs;
        let hasPriorHydration = false;
        try {
          hasPriorHydration =
            typeof localStorage !== 'undefined' &&
            localStorage.getItem(`${NOTIF_HYDRATED_PREFIX}${currentUid}`) === '1';
        } catch {
          hasPriorHydration = false;
        }
        const isRecentOnFirstLogin = !Number.isNaN(msgTimeMs) && Date.now() - msgTimeMs < 180000;
        if (isAfterRead && (!suppressHistorical || hasPriorHydration || isRecentOnFirstLogin)) {
          newlyArrived.push(mergedMsg);
        }
        markMessageNotified(mergedMsg.id);
      }

      msgMap.set(rm.id, mergedMsg);
    });

    const sorted = Array.from(msgMap.values()).sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    );
    this.saveMessages(conversationId, sorted);

    let parentConv: Conversation | undefined;
    if (sorted.length > 0 && currentUid) {
      const last = sorted[sorted.length - 1];
      const allConvs = this.getAllConversations();
      const idx = allConvs.findIndex(c => c.id === conversationId);
      if (idx !== -1) {
        const conv = allConvs[idx];
        const isCustomMediaSticker =
          last.text?.trim().startsWith('[PHOTO_STICKER]') ||
          last.text?.trim().startsWith('[VIDEO_STICKER]');
        const preview =
          last.isDeleted || last.deletedForEveryone
            ? '🚫 This message was deleted'
            : isCustomMediaSticker
            ? last.text
            : last.mediaType === 'image'
            ? '📷 Photo'
            : last.mediaType === 'video'
            ? '🎥 Video'
            : last.mediaType === 'audio'
            ? '🎤 Voice Memo'
            : last.text;
        conv.lastMessageText = preview;
        conv.lastMessageSenderId = last.senderId;
        conv.lastMessageAt = last.createdAt;
        conv.unreadCount = conv.isBlocked ? 0 : computeUnreadCountForUser(sorted, currentUid, conversationId);
        allConvs[idx] = conv;
        parentConv = conv;
        this.saveConversations(allConvs);
      }
    } else {
      parentConv = this.getAllConversations().find(c => c.id === conversationId);
    }

    if (newlyArrived.length > 0 && !parentConv?.isBlocked) {
      newlyArrived.forEach(msg => {
        emitIncomingMessage({ message: msg, conversation: parentConv });
      });
    }
  },

  mergeRemoteConversations(remoteConvs: Conversation[], currentUid: string, reconcileRemoved = false) {
    const localConvs = this.getAllConversations();
    const convMap = new Map<string, Conversation>();
    const remoteIdSet = new Set(remoteConvs.map(rc => rc.id));
    const nowMs = Date.now();

    localConvs.forEach(c => {
      if (reconcileRemoved && c.participants?.includes(currentUid)) {
        const isRemoteSyncedType = isValidUUID(c.id) && c.id !== 'conv_vault';
        const lastTouchMs = Math.max(
          c.updatedAt ? new Date(c.updatedAt).getTime() : 0,
          c.createdAt ? new Date(c.createdAt).getTime() : 0
        );
        const isFreshOptimistic = !Number.isNaN(lastTouchMs) && nowMs - lastTouchMs < 15000;

        if (c.isGroup && isRemoteSyncedType && !remoteIdSet.has(c.id) && !isFreshOptimistic) {
          return;
        }
      }
      convMap.set(c.id, c);
    });

    remoteConvs.forEach(rc => {
      const prev = convMap.get(rc.id);
      const localMsgs = this.getMessages(rc.id);
      const localReadAtIso = getLocalReadAtMap()[rc.id];
      const localReadAtMs = localReadAtIso ? new Date(localReadAtIso).getTime() : 0;
      const lastMsgMs = rc.lastMessageAt ? new Date(rc.lastMessageAt).getTime() : 0;

      const computedUnread = rc.isBlocked ?? prev?.isBlocked
        ? 0
        : localMsgs.length > 0
        ? computeUnreadCountForUser(localMsgs, currentUid, rc.id)
        : rc.unreadCount !== undefined
        ? rc.unreadCount
        : rc.lastMessageSenderId &&
          rc.lastMessageSenderId !== currentUid &&
          rc.lastMessageSenderId !== 'system' &&
          (!localReadAtMs || lastMsgMs > localReadAtMs)
        ? Math.max(prev?.unreadCount || 0, 1)
        : 0;

      convMap.set(rc.id, {
        ...(prev || {}),
        ...rc,
        isPinned: rc.isPinned ?? prev?.isPinned,
        isMuted: rc.isMuted ?? prev?.isMuted,
        isArchived: rc.isArchived ?? prev?.isArchived,
        isBlocked: rc.isBlocked ?? prev?.isBlocked,
        unreadCount: computedUnread
      });
    });

    this.saveConversations(Array.from(convMap.values()));
  },

  async loadOlderMessages(conversationId: string, uid: string): Promise<number> {
    if (!conversationId) return 0;
    const localMsgs = this.getMessages(conversationId);
    const oldestIso = localMsgs[0]?.createdAt || new Date().toISOString();

    try {
      const res = await apiRequest<{ messages: ChatMessage[] }>(
        `/api/conversations/${encodeURIComponent(conversationId)}/messages?before=${encodeURIComponent(
          oldestIso
        )}&limit=${INITIAL_MSG_BATCH_LIMIT}`
      );
      const msgs = Array.isArray(res?.messages) ? res.messages : [];
      if (msgs.length === 0) return 0;
      this.mergeRemoteMessages(conversationId, msgs, uid, true);
      return msgs.length;
    } catch {
      return 0;
    }
  },

  async pullRemoteChats(uid: string, force = false) {
    if (!uid) return;
    const nowMs = Date.now();
    if (!force && nowMs - lastPullMs < 10000) {
      return activeHydratePromise || Promise.resolve();
    }
    if (activeHydratePromise) return activeHydratePromise;

    lastPullMs = nowMs;
    const isInitialHydration = !initialHydrationDoneUids.has(uid);

    activeHydratePromise = (async () => {
      try {
        const res = await apiRequest<{ conversations: Conversation[] }>('/api/conversations');
        if (res && Array.isArray(res.conversations)) {
          this.mergeRemoteConversations(res.conversations, uid, true);
          const targetConvs = res.conversations.slice(0, INITIAL_CONV_HYDRATE_LIMIT);
          await Promise.all(
            targetConvs.map(async rc => {
              try {
                const msgRes = await apiRequest<{ messages: ChatMessage[] }>(
                  `/api/conversations/${encodeURIComponent(rc.id)}/messages?limit=${INITIAL_MSG_BATCH_LIMIT}`
                );
                if (Array.isArray(msgRes?.messages)) {
                  this.mergeRemoteMessages(rc.id, msgRes.messages, uid, isInitialHydration);
                }
              } catch {
                // ignore
              }
            })
          );
        }
        if (force || nowMs - lastPublicGroupsPullMs > 60000) {
          await this.refreshPublicGroups(force);
        }
      } catch (err) {
        console.warn('[ChatStore] Backend hydrate notice:', err);
      } finally {
        initialHydrationDoneUids.add(uid);
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(`${NOTIF_HYDRATED_PREFIX}${uid}`, '1');
          }
        } catch {
          // quiet
        }
        syncServiceWorkerState({
          uid,
          seenIds: Array.from(notifiedMessageIds).slice(-150)
        }).catch(() => {});
      }
    })();

    try {
      await activeHydratePromise;
    } finally {
      activeHydratePromise = null;
    }
  },

  async hydrateFromBackend(uid: string) {
    if (!uid) return;
    connectRealtime(uid);
    await this.pullRemoteChats(uid, false);

    if (chatRealtimeUid !== uid) {
      if (chatRealtimeUnsub) {
        chatRealtimeUnsub();
        chatRealtimeUnsub = null;
      }
      if (chatPollTimer) {
        clearInterval(chatPollTimer);
        chatPollTimer = null;
      }

      chatRealtimeUid = uid;
      chatRealtimeUnsub = subscribeRealtime(async event => {
        if (event.type === 'ws:open') {
          if (Date.now() - lastWakeSyncMs > 15000) {
            lastWakeSyncMs = Date.now();
            this.pullRemoteChats(uid, false).catch(() => {});
          }
          return;
        }
        if (event.type === 'typing' && event.senderId && event.senderId !== uid) {
          applyIncomingTypingEvent(event as any);
          return;
        }
        if (
          (event.type === 'conversation:update' || event.type === 'conversation:upsert') &&
          event.conversation?.id
        ) {
          const conv = event.conversation as Conversation;
          if (Array.isArray(conv.participants) && conv.participants.includes(uid)) {
            this.mergeRemoteConversations([conv], uid, false);
          }
          this.syncGroupIntoPublicCache(conv);
          return;
        }
        if (
          (event.type === 'conversation:delete' || event.type === 'conversation:deleted') &&
          (event.id || event.conversationId)
        ) {
          const targetId = event.id || event.conversationId;
          const filtered = this.getAllConversations().filter(c => c.id !== targetId);
          this.saveConversations(filtered);
          this.removeGroupFromPublicCache(targetId);
          return;
        }
        if ((event.type === 'message:new' || event.type === 'message:update') && event.message) {
          const targetConvId = event.conversationId || event.message.conversationId;
          if (!targetConvId) return;
          const myConvs = this.getConversations(uid);
          if (!myConvs.some(c => c.id === targetConvId)) {
            await this.pullRemoteChats(uid, true);
            return;
          }
          const targetConv = myConvs.find(c => c.id === targetConvId);
          if (targetConv?.isBlocked && event.message.senderId !== uid) return;
          this.mergeRemoteMessages(targetConvId, [event.message], uid, false);
          return;
        }
        if (event.type === 'messages:deleted' && event.conversationId) {
          if (event.scope === 'clear') {
            this.saveMessages(event.conversationId, []);
            return;
          }
          const idSet = new Set<string>(Array.isArray(event.messageIds) ? event.messageIds : []);
          if (idSet.size === 0) return;
          const msgs = this.getMessages(event.conversationId);
          let changed = false;
          msgs.forEach(m => {
            if (!idSet.has(m.id)) return;
            if (event.scope === 'everyone') {
              m.text = '🚫 This message was deleted';
              m.isDeleted = true;
              m.deletedForEveryone = true;
              m.mediaUrl = undefined;
              m.mediaType = 'none';
              changed = true;
            } else if (event.userId) {
              if (!m.deletedFor) m.deletedFor = [];
              if (!m.deletedFor.includes(event.userId)) {
                m.deletedFor.push(event.userId);
                changed = true;
              }
            }
          });
          if (changed) this.saveMessages(event.conversationId, msgs);
          return;
        }
        if (event.type === 'messages:delivered' && event.conversationId && Array.isArray(event.messageIds)) {
          const idSet = new Set<string>(event.messageIds);
          const msgs = this.getMessages(event.conversationId);
          let changed = false;
          msgs.forEach(m => {
            if (idSet.has(m.id) && m.deliveryStatus === 'sent') {
              m.deliveryStatus = 'delivered';
              changed = true;
            }
          });
          if (changed) this.saveMessages(event.conversationId, msgs);
          return;
        }
        if (event.type === 'messages:read' && event.conversationId && Array.isArray(event.messageIds)) {
          const idSet = new Set<string>(event.messageIds);
          const readerId = event.readerId;
          const msgs = this.getMessages(event.conversationId);
          let changed = false;
          msgs.forEach(m => {
            if (idSet.has(m.id)) {
              if (!m.readBy) m.readBy = [];
              if (readerId && !m.readBy.includes(readerId)) {
                m.readBy.push(readerId);
                changed = true;
              }
              if (readerId !== m.senderId && m.deliveryStatus !== 'read') {
                m.deliveryStatus = 'read';
                changed = true;
              }
            }
          });
          if (changed) this.saveMessages(event.conversationId, msgs);
        }
      });

      // Fallback periodic reconciliation when WebSocket slept on mobile
      chatPollTimer = setInterval(() => {
        if (typeof navigator !== 'undefined' && !navigator.onLine) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        this.pullRemoteChats(uid, false).catch(() => {});
      }, 30000);

      if (cleanupWakeListeners) {
        cleanupWakeListeners();
        cleanupWakeListeners = null;
      }
      if (typeof window !== 'undefined' && typeof document !== 'undefined') {
        const handleWake = () => {
          const now = Date.now();
          if (document.visibilityState === 'visible' && navigator.onLine && now - lastWakeSyncMs > 30000) {
            lastWakeSyncMs = now;
            this.pullRemoteChats(uid, false).catch(() => {});
          }
        };
        document.addEventListener('visibilitychange', handleWake);
        window.addEventListener('online', handleWake);
        cleanupWakeListeners = () => {
          document.removeEventListener('visibilitychange', handleWake);
          window.removeEventListener('online', handleWake);
        };
      }
    }
  },

  async findExistingDirectConversation(myId: string, targetUid: string): Promise<Conversation | null> {
    if (!myId || !targetUid) return null;
    const localMatch = this.getAllConversations().find(
      c => !c.isGroup && Array.isArray(c.participants) && c.participants.includes(myId) && c.participants.includes(targetUid)
    );
    if (localMatch) return localMatch;

    try {
      const res = await apiRequest<{ conversations: Conversation[] }>('/api/conversations');
      if (Array.isArray(res?.conversations)) {
        this.mergeRemoteConversations(res.conversations, myId);
        const match = res.conversations.find(
          c => !c.isGroup && Array.isArray(c.participants) && c.participants.includes(myId) && c.participants.includes(targetUid)
        );
        if (match) {
          const msgRes = await apiRequest<{ messages: ChatMessage[] }>(
            `/api/conversations/${encodeURIComponent(match.id)}/messages`
          ).catch(() => null);
          if (msgRes?.messages) {
            this.mergeRemoteMessages(match.id, msgRes.messages, myId);
          }
          return match;
        }
      }
    } catch {
      // quiet
    }
    return null;
  },

  // --- Conversations ---
  getAllConversations(): Conversation[] {
    try {
      const saved = localStorage.getItem(CONVERSATIONS_STORAGE_KEY);
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.warn('Could not read saved conversations:', e);
    }
    return [];
  },

  getConversations(forUserId?: string): Conversation[] {
    const all = this.getAllConversations();
    if (!forUserId) return all;
    return all.filter(c => Array.isArray(c.participants) && c.participants.includes(forUserId));
  },

  isSelfConversation(conv: Conversation, forUserId?: string): boolean {
    if (!conv || conv.isGroup) return false;
    if (conv.id === 'conv_vault') return true;
    if (forUserId && conv.id === getSelfConversationId(forUserId)) return true;
    const parts = Array.isArray(conv.participants) ? conv.participants : [];
    if (parts.length === 0) return false;
    if (forUserId) return parts.every(p => p === forUserId);
    return parts.length === 1;
  },

  ensureSelfConversation(profile?: Partial<UserProfile> | null): Conversation | null {
    const stored = this.getUserProfile();
    const uid = profile?.uid || stored.uid;
    if (!uid) return null;

    const selfId = getSelfConversationId(uid);
    const displayName = (profile?.displayName || stored.displayName || stored.username || 'You').trim() || 'You';
    const username = (profile?.username || stored.username || 'you').trim() || 'you';
    const photoURL = sanitizeSlimUrl(profile?.photoURL !== undefined ? profile.photoURL : stored.photoURL || '');
    const bio = profile?.bio !== undefined ? profile.bio : stored.bio || 'Personal Space · Message Yourself';
    const privacy = profile?.privacySettings || stored.privacySettings || this.getPrivacySettings();
    const isOwner = isPermanentOwnerAccount({
      uid,
      role: profile?.role ?? stored.role,
      isPermanentOwner: profile?.isPermanentOwner ?? stored.isPermanentOwner
    });

    const allConvs = this.getAllConversations();
    const existingIdx = allConvs.findIndex(c => c.id === selfId);
    const nowIso = new Date().toISOString();

    if (existingIdx !== -1) {
      const existing = allConvs[existingIdx];
      const updated: Conversation = {
        ...existing,
        participants: [uid],
        participantDetails: {
          ...(existing.participantDetails || {}),
          [uid]: {
            ...(existing.participantDetails?.[uid] || {}),
            displayName,
            username,
            photoURL: photoURL || '',
            bio: bio || 'Personal Space · Message Yourself',
            privacy,
            isPermanentOwner: isOwner
          }
        },
        isGroup: false
      };
      allConvs[existingIdx] = updated;
      localStorage.setItem(CONVERSATIONS_STORAGE_KEY, JSON.stringify(allConvs));
      notifyListeners();
      return updated;
    }

    const detail = {
      [uid]: {
        displayName,
        username,
        photoURL: photoURL || '',
        bio: bio || 'Personal Space · Message Yourself',
        privacy,
        isPermanentOwner: isOwner
      }
    };

    const selfConv: Conversation = {
      id: selfId,
      participants: [uid],
      participantDetails: detail,
      isGroup: false,
      lastMessageText: 'Personal notes & saved messages (You)',
      lastMessageSenderId: uid,
      lastMessageAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
      unreadCount: 0
    };

    allConvs.unshift(selfConv);
    this.saveConversations(allConvs);

    apiRequest('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ isGroup: false, targetUid: uid })
    }).catch(() => {});
    return selfConv;
  },

  isPersonalGroup(conv?: Conversation | null, uid?: string): boolean {
    if (!conv || !conv.isGroup) return false;
    if (conv.groupVisibility === 'public') return false;
    if (conv.isPersonalGroup) return true;
    if (uid && conv.id === getPersonalGroupId(uid)) return true;
    if (uid && Array.isArray(conv.participants) && conv.participants.length === 1 && conv.participants[0] === uid) {
      return true;
    }
    return false;
  },

  ensurePersonalGroup(
    profile?: Partial<UserProfile> | null,
    forceCreate: boolean = false
  ): Conversation | null {
    const stored = this.getUserProfile();
    const uid = profile?.uid || stored.uid;
    if (!uid) return null;

    const deletedFlagKey = `errorex_personal_group_deleted_${uid}`;
    if (!forceCreate) {
      try {
        if (typeof localStorage !== 'undefined' && localStorage.getItem(deletedFlagKey) === '1') {
          return null;
        }
      } catch {
        // quiet
      }
    } else {
      try {
        if (typeof localStorage !== 'undefined') localStorage.removeItem(deletedFlagKey);
      } catch {
        // quiet
      }
    }

    const personalGroupId = getPersonalGroupId(uid);
    const allConvs = this.getAllConversations();
    const existing = allConvs.find(
      c => c.id === personalGroupId || (c.isGroup && this.isPersonalGroup(c, uid) && c.participants.includes(uid))
    );
    if (existing) {
      return existing;
    }

    const displayName = (profile?.displayName || stored.displayName || stored.username || 'Member').trim() || 'Member';
    const username = (profile?.username || stored.username || 'member').trim() || 'member';
    const photoURL = sanitizeSlimUrl(profile?.photoURL !== undefined ? profile.photoURL : stored.photoURL || '');
    const privacy = profile?.privacySettings || stored.privacySettings || this.getPrivacySettings();
    const isOwner = isPermanentOwnerAccount({
      uid,
      role: profile?.role ?? stored.role,
      isPermanentOwner: profile?.isPermanentOwner ?? stored.isPermanentOwner
    });
    const nowIso = new Date().toISOString();

    const personalGroup: Conversation = {
      id: personalGroupId,
      participants: [uid],
      participantDetails: {
        [uid]: {
          displayName,
          username,
          photoURL: photoURL || '',
          bio: profile?.bio || stored.bio || 'Group Creator',
          privacy,
          isPermanentOwner: isOwner
        }
      },
      isGroup: true,
      isPersonalGroup: true,
      groupVisibility: 'private',
      groupName: 'My Personal Group',
      groupDescription: 'Private personal group · Save notes, media or invite trusted friends anytime.',
      groupPhoto: photoURL || '',
      ownerId: uid,
      adminIds: [uid],
      lastMessageText: 'Personal group ready · Only you',
      lastMessageSenderId: uid,
      lastMessageAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
      unreadCount: 0
    };

    allConvs.unshift(personalGroup);
    this.saveConversations(allConvs);
    if (forceCreate) {
      this.createGroupConversation({
        groupName: 'My Personal Group',
        groupDescription: personalGroup.groupDescription,
        groupPhoto: photoURL || '',
        isPersonalGroup: true,
        groupVisibility: 'private',
        creatorId: uid,
        creatorProfile: profile
      });
    }
    return personalGroup;
  },

  getPublicGroups(): Conversation[] {
    try {
      const saved = localStorage.getItem(PUBLIC_GROUPS_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        return Array.isArray(parsed)
          ? parsed.filter((c: Conversation) => c && c.isGroup && c.groupVisibility === 'public')
          : [];
      }
    } catch {
      // quiet
    }
    return [];
  },

  savePublicGroups(groups: Conversation[]) {
    try {
      localStorage.setItem(PUBLIC_GROUPS_STORAGE_KEY, JSON.stringify(groups));
    } catch {
      // quiet
    }
    notifyListeners();
  },

  syncGroupIntoPublicCache(group: Conversation) {
    if (!group?.id) return;
    const current = this.getPublicGroups().filter(c => c.id !== group.id);
    if (group.isGroup && group.groupVisibility === 'public') {
      this.savePublicGroups([group, ...current]);
    } else {
      this.savePublicGroups(current);
    }
  },

  removeGroupFromPublicCache(conversationId: string) {
    if (!conversationId) return;
    const current = this.getPublicGroups();
    if (current.some(c => c.id === conversationId)) {
      this.savePublicGroups(current.filter(c => c.id !== conversationId));
    }
  },

  async refreshPublicGroups(force = false): Promise<Conversation[]> {
    const now = Date.now();
    if (!force && now - lastPublicGroupsPullMs < 20000) {
      return this.getPublicGroups();
    }
    lastPublicGroupsPullMs = now;

    try {
      const res = await apiRequest<{ groups: Conversation[] }>('/api/groups/public');
      if (Array.isArray(res?.groups)) {
        this.savePublicGroups(res.groups);
        return res.groups;
      }
    } catch {
      // fallback to cache
    }
    return this.getPublicGroups();
  },

  async joinPublicGroup(
    conversationId: string,
    joiningProfile?: Partial<UserProfile> | null
  ): Promise<{ ok: boolean; error?: string; conversation?: Conversation }> {
    const stored = this.getUserProfile();
    const uid = joiningProfile?.uid || stored.uid;
    if (!uid) {
      return { ok: false, error: 'Please sign in to join a group.' };
    }

    try {
      const res = await apiRequest<{ conversation: Conversation }>(
        `/api/groups/${encodeURIComponent(conversationId)}/join`,
        { method: 'POST' }
      );
      if (res?.conversation) {
        const remaining = this.getAllConversations().filter(c => c.id !== res.conversation.id);
        this.saveConversations([res.conversation, ...remaining]);
        this.syncGroupIntoPublicCache(res.conversation);
        const msgsRes = await apiRequest<{ messages: ChatMessage[] }>(
          `/api/conversations/${encodeURIComponent(res.conversation.id)}/messages`
        ).catch(() => null);
        if (msgsRes?.messages) {
          this.mergeRemoteMessages(res.conversation.id, msgsRes.messages, uid, true);
        }
        return { ok: true, conversation: res.conversation };
      }
      return { ok: false, error: 'Could not join group.' };
    } catch (err: any) {
      this.removeGroupFromPublicCache(conversationId);
      return { ok: false, error: err?.message || 'Could not join group.' };
    }
  },

  createGroupConversation(params: {
    groupName: string;
    groupDescription?: string;
    groupPhoto?: string;
    isPersonalGroup?: boolean;
    groupVisibility?: 'public' | 'private';
    creatorId: string;
    creatorProfile?: Partial<UserProfile> | null;
    members?: UserProfile[];
  }): Conversation {
    const {
      groupName,
      groupDescription = '',
      groupPhoto = '',
      isPersonalGroup = false,
      groupVisibility = 'private',
      creatorId,
      creatorProfile,
      members = []
    } = params;

    const stored = this.getUserProfile();
    const privacy = creatorProfile?.privacySettings || stored.privacySettings || this.getPrivacySettings();
    const isOwner = isPermanentOwnerAccount({
      uid: creatorId,
      role: creatorProfile?.role ?? stored.role,
      isPermanentOwner: creatorProfile?.isPermanentOwner ?? stored.isPermanentOwner
    });

    const participantIds = Array.from(new Set([creatorId, ...members.map(m => m.uid).filter(Boolean)]));
    const participantDetails: Conversation['participantDetails'] = {
      [creatorId]: {
        displayName: creatorProfile?.displayName || stored.displayName || 'Admin',
        username: creatorProfile?.username || stored.username || 'admin',
        photoURL: sanitizeSlimUrl(creatorProfile?.photoURL || stored.photoURL || ''),
        bio: creatorProfile?.bio || stored.bio || 'Available on ERROREX',
        privacy,
        isPermanentOwner: isOwner
      }
    };

    members.forEach(m => {
      if (!m.uid) return;
      participantDetails[m.uid] = {
        displayName: m.displayName || m.username || 'Member',
        username: m.username || 'member',
        photoURL: sanitizeSlimUrl(m.photoURL || ''),
        bio: m.bio || 'Available on ERROREX',
        privacy: m.privacySettings,
        isPermanentOwner: isPermanentOwnerAccount(m)
      };
    });

    const nowIso = new Date().toISOString();
    const visibility: 'public' | 'private' = groupVisibility === 'public' ? 'public' : 'private';
    const soloMode = visibility === 'private' && participantIds.length <= 1;
    const creatorLabel = creatorProfile?.displayName || stored.displayName || 'Admin';
    const summaryText =
      visibility === 'public'
        ? `Public group "${groupName.trim()}" created by ${creatorLabel} (${participantIds.length} ${participantIds.length === 1 ? 'member' : 'members'})`
        : soloMode
        ? `Personal group "${groupName.trim()}" created · Only you`
        : `Private group "${groupName.trim()}" created by ${creatorLabel} (${participantIds.length} members)`;

    const groupId = generateUUID();
    const cleanGroupPhoto = sanitizeSlimUrl(groupPhoto);
    const optimisticGroup: Conversation = {
      id: groupId,
      participants: participantIds,
      participantDetails,
      isGroup: true,
      isPersonalGroup: visibility === 'public' ? false : Boolean(isPersonalGroup || soloMode),
      groupVisibility: visibility,
      groupName: groupName.trim(),
      groupDescription: groupDescription.trim(),
      groupPhoto: cleanGroupPhoto,
      ownerId: creatorId,
      adminIds: [creatorId],
      lastMessageText: summaryText,
      lastMessageSenderId: 'system',
      lastMessageAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
      unreadCount: 0
    };

    const allConvs = this.getAllConversations();
    allConvs.unshift(optimisticGroup);
    this.saveConversations(allConvs);
    this.syncGroupIntoPublicCache(optimisticGroup);

    apiRequest<{ conversation: Conversation }>('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({
        isGroup: true,
        isPersonalGroup: optimisticGroup.isPersonalGroup,
        groupVisibility: visibility,
        groupName: optimisticGroup.groupName,
        groupDescription: optimisticGroup.groupDescription,
        groupPhoto: cleanGroupPhoto,
        memberIds: participantIds.filter(id => id !== creatorId)
      })
    })
      .then(res => {
        if (!res?.conversation) return;
        const created = res.conversation;
        const curMsgs = this.getMessages(groupId);
        if (curMsgs.length > 0) {
          this.saveMessages(
            created.id,
            curMsgs.map(m => ({ ...m, conversationId: created.id }))
          );
          try {
            localStorage.removeItem(MESSAGES_STORAGE_KEY_PREFIX + groupId);
          } catch {
            // quiet
          }
        }
        const replaced = this.getAllConversations().map(c => (c.id === groupId ? created : c));
        this.saveConversations(replaced);
        this.removeGroupFromPublicCache(groupId);
        this.syncGroupIntoPublicCache(created);
      })
      .catch(() => {});

    return optimisticGroup;
  },

  updateGroupConversation(
    conversationId: string,
    updates: {
      groupName?: string;
      groupDescription?: string;
      groupPhoto?: string;
      isPersonalGroup?: boolean;
      groupVisibility?: 'public' | 'private';
      participants?: string[];
      participantDetails?: Conversation['participantDetails'];
      adminIds?: string[];
      systemNote?: string;
      actorName?: string;
    }
  ): Conversation | null {
    const allConvs = this.getAllConversations();
    const idx = allConvs.findIndex(c => c.id === conversationId);
    if (idx === -1) return null;

    const current = allConvs[idx];
    const nowIso = new Date().toISOString();
    const noteText = updates.systemNote?.trim();
    const nextVisibility: 'public' | 'private' =
      updates.groupVisibility !== undefined
        ? updates.groupVisibility
        : current.groupVisibility === 'public'
        ? 'public'
        : 'private';
    const nextIsPersonal =
      nextVisibility === 'public'
        ? false
        : updates.isPersonalGroup !== undefined
        ? updates.isPersonalGroup
        : current.isPersonalGroup;

    const cleanGroupPhoto =
      updates.groupPhoto !== undefined ? sanitizeSlimUrl(updates.groupPhoto) : current.groupPhoto;

    const updated: Conversation = {
      ...current,
      ...(updates.groupName !== undefined ? { groupName: updates.groupName.trim() } : {}),
      ...(updates.groupDescription !== undefined ? { groupDescription: updates.groupDescription.trim() } : {}),
      ...(updates.groupPhoto !== undefined ? { groupPhoto: cleanGroupPhoto } : {}),
      isPersonalGroup: nextIsPersonal,
      groupVisibility: nextVisibility,
      ...(updates.participants !== undefined ? { participants: updates.participants } : {}),
      ...(updates.participantDetails !== undefined
        ? { participantDetails: sanitizeParticipantDetails(updates.participantDetails) }
        : {}),
      ...(updates.adminIds !== undefined ? { adminIds: updates.adminIds } : {}),
      ...(noteText
        ? {
            lastMessageText: noteText,
            lastMessageSenderId: 'system',
            lastMessageAt: nowIso
          }
        : {}),
      updatedAt: nowIso
    };

    if (noteText) {
      const noteMsg: ChatMessage = {
        id: generateUUID(),
        conversationId,
        senderId: 'system',
        senderName: updates.actorName || 'Group Admin',
        text: noteText,
        mediaType: 'none',
        deliveryStatus: 'read',
        readBy: updated.participants || [],
        createdAt: nowIso
      };
      const existingMsgs = this.getMessages(conversationId);
      this.saveMessages(conversationId, [...existingMsgs, noteMsg]);
    }

    allConvs[idx] = updated;
    this.saveConversations([...allConvs]);
    this.syncGroupIntoPublicCache(updated);

    apiRequest<{ conversation: Conversation }>(`/api/conversations/${encodeURIComponent(conversationId)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        groupName: updates.groupName,
        groupDescription: updates.groupDescription,
        groupPhoto: cleanGroupPhoto,
        groupVisibility: updates.groupVisibility,
        isPersonalGroup: updates.isPersonalGroup,
        participants: updates.participants,
        participantDetails: updates.participantDetails
          ? sanitizeParticipantDetails(updates.participantDetails)
          : undefined,
        adminIds: updates.adminIds,
        systemNote: updates.systemNote
      })
    })
      .then(res => {
        if (res?.conversation) {
          const list = this.getAllConversations().map(c => (c.id === res.conversation.id ? res.conversation : c));
          this.saveConversations(list);
          this.syncGroupIntoPublicCache(res.conversation);
        }
      })
      .catch(() => {});

    return updated;
  },

  leaveGroupConversation(conversationId: string, _userId: string, _memberName?: string) {
    const localRemainingConvs = this.getAllConversations().filter(c => c.id !== conversationId);
    this.saveConversations(localRemainingConvs);
    this.removeGroupFromPublicCache(conversationId);
    try {
      localStorage.removeItem(MESSAGES_STORAGE_KEY_PREFIX + conversationId);
    } catch {
      // quiet
    }

    apiRequest(`/api/groups/${encodeURIComponent(conversationId)}/leave`, {
      method: 'POST'
    }).catch(() => {});
  },

  saveConversations(conversations: Conversation[]) {
    localStorage.setItem(CONVERSATIONS_STORAGE_KEY, JSON.stringify(conversations));
    notifyListeners();
  },

  // --- Messages ---
  getMessages(conversationId: string): ChatMessage[] {
    try {
      const key = MESSAGES_STORAGE_KEY_PREFIX + conversationId;
      const saved = localStorage.getItem(key);
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.warn('Could not read messages:', e);
    }

    const def = initialMessages[conversationId] || [];
    localStorage.setItem(MESSAGES_STORAGE_KEY_PREFIX + conversationId, JSON.stringify(def));
    return def;
  },

  saveMessages(conversationId: string, messages: ChatMessage[]) {
    localStorage.setItem(MESSAGES_STORAGE_KEY_PREFIX + conversationId, JSON.stringify(messages));
    notifyListeners();
  },

  sendMessage(
    conversationId: string,
    senderId: string,
    senderName: string,
    text: string,
    mediaUrl?: string,
    mediaType: 'none' | 'image' | 'video' | 'file' | 'audio' = 'none',
    replyTo?: { id: string; text: string },
    audioDuration?: number
  ): ChatMessage {
    const messages = this.getMessages(conversationId);
    const nowIso = new Date().toISOString();

    const convs = this.getAllConversations();
    const targetConv = convs.find(c => c.id === conversationId);

    if (targetConv?.isBlocked && senderId !== 'system') {
      return {
        id: generateUUID(),
        conversationId,
        senderId,
        senderName,
        text: '🚫 Message blocked: You have blocked this user.',
        deliveryStatus: 'sent',
        createdAt: nowIso
      };
    }

    const otherParticipantId = targetConv?.participants.find(p => p !== senderId);
    let directoryProfiles: UserProfile[] = [];
    try {
      const rawProfiles = localStorage.getItem('errorex_standalone_db_userProfiles');
      if (rawProfiles) directoryProfiles = JSON.parse(rawProfiles);
    } catch {
      // quiet
    }
    const liveDirectoryUser = directoryProfiles.find(p => p.uid === otherParticipantId);
    const browserOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;

    const isSoloPersonalSpace = Boolean(
      (targetConv?.isGroup && targetConv.participants.length <= 1 && targetConv.participants.includes(senderId)) ||
        (targetConv && this.isSelfConversation(targetConv, senderId))
    );

    const isRecipientOnline = !browserOnline
      ? false
      : targetConv?.isGroup
      ? true
      : liveDirectoryUser
      ? isUserCurrentlyOnline(liveDirectoryUser)
      : false;

    const initialDeliveryStatus: 'sent' | 'delivered' | 'read' =
      senderId === 'system' || isSoloPersonalSpace
        ? 'read'
        : isRecipientOnline
        ? 'delivered'
        : 'sent';

    const cleanMediaUrl = mediaUrl ? sanitizeSlimUrl(mediaUrl) || mediaUrl : undefined;

    const newMsg: ChatMessage = {
      id: generateUUID(),
      conversationId,
      senderId,
      senderName,
      text,
      mediaUrl: cleanMediaUrl,
      mediaType,
      ...(typeof audioDuration === 'number' && audioDuration > 0 ? { audioDuration } : {}),
      createdAt: nowIso,
      readBy: senderId === 'system' ? [] : [senderId],
      deliveryStatus: initialDeliveryStatus,
      ...(replyTo && {
        replyToMessageId: replyTo.id,
        replyToText: replyTo.text
      })
    };

    messages.push(newMsg);
    this.saveMessages(conversationId, messages);

    let lastPreviewText = text;
    const isCustomMediaSticker =
      text.trim().startsWith('[PHOTO_STICKER]') ||
      text.trim().startsWith('[VIDEO_STICKER]');
    const isOnceVoice = text.trim().startsWith('[ONCE_VOICE]');
    lastPreviewText =
      isCustomMediaSticker
        ? text
        : mediaType === 'image'
        ? '📷 Photo'
        : mediaType === 'video'
        ? '🎥 Video'
        : mediaType === 'audio'
        ? isOnceVoice
          ? '① 1x Voice Memo'
          : '🎤 Voice Memo'
        : text;

    if (targetConv) {
      targetConv.lastMessageText = lastPreviewText;
      targetConv.lastMessageSenderId = senderId;
      targetConv.lastMessageAt = nowIso;
      targetConv.updatedAt = nowIso;
      targetConv.unreadCount = 0;
      this.saveConversations([...convs]);
    }

    if (senderId !== 'system') {
      enqueueConversationOp(conversationId, () =>
        apiRequest<{ message: ChatMessage }>(
          `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
          {
            method: 'POST',
            body: JSON.stringify({
              id: newMsg.id,
              text: newMsg.text,
              mediaType: newMsg.mediaType || 'none',
              mediaUrl: newMsg.mediaUrl || null,
              audioDuration: newMsg.audioDuration ?? null,
              replyToMessageId: newMsg.replyToMessageId || null,
              replyToText: newMsg.replyToText || null
            })
          }
        )
      )
        .then(res => {
          if (res?.message) {
            this.mergeRemoteMessages(conversationId, [res.message], senderId, true);
          }
        })
        .catch(() => {});
    }

    return newMsg;
  },

  markAsRead(conversationId: string, userId?: string) {
    const convs = this.getAllConversations();
    const conv = convs.find(c => c.id === conversationId);
    let convChanged = false;

    if (conv && (conv.unreadCount || 0) > 0) {
      conv.unreadCount = 0;
      convChanged = true;
    }

    const privacy = this.getPrivacySettings();
    const sendReadReceipt = privacy.readReceipts !== false;

    const messages = this.getMessages(conversationId);
    const latestIncoming = [...messages]
      .reverse()
      .find(m => m.senderId !== userId && m.senderId !== 'system');
    setLocalReadAt(conversationId, latestIncoming?.createdAt || new Date().toISOString());

    if (userId) {
      let msgsChanged = false;
      messages.forEach(m => {
        if (!m.readBy) m.readBy = [];
        if (sendReadReceipt) {
          if (!m.readBy.includes(userId)) {
            m.readBy.push(userId);
            msgsChanged = true;
          }
          if (m.senderId !== userId && m.senderId !== 'system' && m.deliveryStatus !== 'read') {
            m.deliveryStatus = 'read';
            msgsChanged = true;
          }
        }
      });

      if (msgsChanged) {
        this.saveMessages(conversationId, messages);
      }

      if (sendReadReceipt && msgsChanged) {
        apiRequest(`/api/conversations/${encodeURIComponent(conversationId)}/read`, {
          method: 'POST'
        }).catch(() => {});
      }
    }

    if (convChanged && conv) {
      this.saveConversations([...convs]);
    }
  },

  markAsUnread(conversationId: string) {
    const convs = this.getAllConversations();
    const conv = convs.find(c => c.id === conversationId);
    if (!conv) return;
    conv.unreadCount = Math.max(conv.unreadCount || 0, 1);
    try {
      const map = getLocalReadAtMap();
      delete map[conversationId];
      localStorage.setItem(LOCAL_READ_AT_STORAGE_KEY, JSON.stringify(map));
    } catch {
      // quiet
    }
    this.saveConversations([...convs]);

    apiRequest(`/api/conversations/${encodeURIComponent(conversationId)}/prefs`, {
      method: 'PATCH',
      body: JSON.stringify({ forceUnread: true })
    }).catch(() => {});
  },

  deleteMessage(conversationId: string, messageId: string) {
    this.deleteMessageForEveryone(conversationId, messageId);
  },

  deleteMessageForEveryone(conversationId: string, messageId: string) {
    this.deleteMessagesForEveryone(conversationId, [messageId]);
  },

  deleteMessageForMe(conversationId: string, messageId: string, userId: string) {
    this.deleteMessagesForMe(conversationId, [messageId], userId);
  },

  deleteMessagesForEveryone(conversationId: string, messageIds: string[]) {
    if (!Array.isArray(messageIds) || messageIds.length === 0) return;
    const idSet = new Set(messageIds);
    const messages = this.getMessages(conversationId);
    const convs = this.getAllConversations();
    const targetConv = convs.find(c => c.id === conversationId);
    let updatedCount = 0;

    messages.forEach(msg => {
      if (idSet.has(msg.id)) {
        msg.text = '🚫 This message was deleted';
        msg.isDeleted = true;
        msg.deletedForEveryone = true;
        msg.mediaUrl = undefined;
        msg.mediaType = 'none';
        updatedCount += 1;
      }
    });

    if (updatedCount > 0) {
      this.saveMessages(conversationId, messages);
      const lastMsg = messages[messages.length - 1];
      if (targetConv && lastMsg && idSet.has(lastMsg.id)) {
        targetConv.lastMessageText = '🚫 This message was deleted';
        this.saveConversations([...convs]);
      }

      apiRequest('/api/messages/delete', {
        method: 'POST',
        body: JSON.stringify({ conversationId, messageIds, scope: 'everyone' })
      }).catch(() => {});
    }
  },

  deleteMessagesForMe(conversationId: string, messageIds: string[], userId: string) {
    if (!Array.isArray(messageIds) || messageIds.length === 0) return;
    const idSet = new Set(messageIds);
    const messages = this.getMessages(conversationId);
    let updatedCount = 0;

    messages.forEach(msg => {
      if (idSet.has(msg.id)) {
        if (!msg.deletedFor) msg.deletedFor = [];
        if (!msg.deletedFor.includes(userId)) {
          msg.deletedFor.push(userId);
        }
        updatedCount += 1;
      }
    });

    if (updatedCount > 0) {
      this.saveMessages(conversationId, messages);
      apiRequest('/api/messages/delete', {
        method: 'POST',
        body: JSON.stringify({ conversationId, messageIds, scope: 'me' })
      }).catch(() => {});
    }
  },

  clearMessages(conversationId: string) {
    this.saveMessages(conversationId, []);
    const currentConvs = this.getAllConversations();
    const conv = currentConvs.find(c => c.id === conversationId);
    if (conv) {
      conv.lastMessageText = 'Messages cleared';
      this.saveConversations([...currentConvs]);
    }
    apiRequest(`/api/conversations/${encodeURIComponent(conversationId)}/clear`, {
      method: 'POST'
    }).catch(() => {});
  },

  editMessage(conversationId: string, messageId: string, newText: string) {
    const messages = this.getMessages(conversationId);
    const msg = messages.find(m => m.id === messageId);
    if (msg) {
      msg.text = newText;
      msg.isEdited = true;
      this.saveMessages(conversationId, messages);
      apiRequest(`/api/messages/${encodeURIComponent(messageId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ text: newText })
      }).catch(() => {});
    }
  },

  reactToMessage(conversationId: string, messageId: string, emoji: string, userId: string) {
    const messages = this.getMessages(conversationId);
    const msg = messages.find(m => m.id === messageId);
    if (msg) {
      const nextReactions = { ...(msg.reactions || {}) };
      if (nextReactions[userId] === emoji) {
        delete nextReactions[userId];
      } else {
        nextReactions[userId] = emoji;
      }
      msg.reactions = nextReactions;
      this.saveMessages(conversationId, messages);

      apiRequest(`/api/messages/${encodeURIComponent(messageId)}/react`, {
        method: 'POST',
        body: JSON.stringify({ emoji })
      }).catch(() => {});
    }
  },

  markOneTimeVoiceStarted(messageId: string, userId: string) {
    if (!messageId || !userId) return;
    markOnceVoiceKeyLocally(ONCE_VOICE_STARTED_KEY, messageId, userId);
  },

  wasOneTimeVoiceStarted(messageId: string, userId: string): boolean {
    if (!messageId || !userId) return false;
    return readOnceVoiceSet(ONCE_VOICE_STARTED_KEY).has(`${messageId}::${userId}`);
  },

  isOneTimeVoiceConsumed(messageId: string, userId: string, reactions?: Record<string, string>): boolean {
    if (!messageId || !userId) return false;
    if (reactions && (Boolean(reactions[`__once_${userId}`]) || reactions[userId] === '🎙️✓')) {
      return true;
    }
    return readConsumedOnceVoiceSet().has(`${messageId}::${userId}`);
  },

  consumeOneTimeVoice(conversationId: string, messageId: string, userId: string) {
    if (!conversationId || !messageId || !userId) return;
    markOnceVoiceConsumedLocally(messageId, userId);

    const messages = this.getMessages(conversationId);
    const msg = messages.find(m => m.id === messageId);
    if (msg) {
      msg.reactions = {
        ...(msg.reactions || {}),
        [`__once_${userId}`]: new Date().toISOString(),
        [userId]: '🎙️✓'
      };
      if (msg.senderId !== userId) {
        msg.mediaUrl = undefined;
      }
      this.saveMessages(conversationId, messages);
    }

    apiRequest(`/api/messages/${encodeURIComponent(messageId)}/consume-voice`, {
      method: 'POST'
    }).catch(() => {});
  },

  createConversation(
    name: string,
    isGroup: boolean = false,
    customUsername?: string,
    customPhoto?: string,
    customBio?: string,
    creatorId?: string,
    creatorDetails?: { displayName: string; username: string; photoURL?: string },
    targetUid?: string
  ): Conversation {
    const allConvs = this.getAllConversations();
    const nowIso = new Date().toISOString();
    const uName = customUsername || name.toLowerCase().replace(/\s+/g, '_');

    let resolvedTargetUid = targetUid;
    if (!resolvedTargetUid && uName) {
      try {
        const rawProfiles = localStorage.getItem('errorex_standalone_db_userProfiles');
        if (rawProfiles) {
          const profiles: UserProfile[] = JSON.parse(rawProfiles);
          const matched = profiles.find(
            p => p.uid !== creatorId && p.username?.toLowerCase() === uName.toLowerCase()
          );
          if (matched) resolvedTargetUid = matched.uid;
        }
      } catch {
        // quiet
      }
    }
    const contactUid = resolvedTargetUid || `user_${Date.now()}`;

    const myProfile = this.getUserProfile();
    const myPrivacy = this.getPrivacySettings();
    const myId = creatorId || myProfile.uid || 'current_user';
    const myDisplayName = creatorDetails?.displayName || myProfile.displayName || 'You';
    const myUsername = creatorDetails?.username || myProfile.username || 'user';
    const myPhoto = sanitizeSlimUrl(creatorDetails?.photoURL || myProfile.photoURL || '');
    const myBio = myProfile.bio || 'Available on ERROREX';

    if (!isGroup && resolvedTargetUid) {
      const existing = allConvs.find(
        c =>
          !c.isGroup &&
          Array.isArray(c.participants) &&
          c.participants.includes(myId) &&
          c.participants.includes(resolvedTargetUid!)
      );
      if (existing) return existing;
    }

    const id = !isGroup && resolvedTargetUid
      ? getDeterministicDirectConversationId(myId, resolvedTargetUid)
      : generateUUID();

    const cleanTargetPhoto = sanitizeSlimUrl(customPhoto || '');
    const participantDetails: Conversation['participantDetails'] = {
      [contactUid]: {
        displayName: name,
        username: uName,
        photoURL: cleanTargetPhoto,
        bio: customBio || 'Available on ERROREX'
      },
      [myId]: {
        displayName: myDisplayName,
        username: myUsername,
        photoURL: myPhoto,
        bio: myBio,
        privacy: myPrivacy
      }
    };

    const newConv: Conversation = {
      id,
      participants: [myId, contactUid],
      participantDetails,
      isGroup,
      groupName: isGroup ? name : undefined,
      lastMessageText: 'Encrypted dialogue ready',
      lastMessageSenderId: myId,
      lastMessageAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
      unreadCount: 0
    };

    allConvs.unshift(newConv);
    this.saveConversations(allConvs);

    if (!isGroup && resolvedTargetUid) {
      enqueueConversationOp(id, () =>
        apiRequest<{ conversation: Conversation }>('/api/conversations', {
          method: 'POST',
          body: JSON.stringify({ isGroup: false, targetUid: resolvedTargetUid })
        })
      )
        .then(res => {
          if (res?.conversation) {
            const list = this.getAllConversations().map(c => (c.id === id ? res.conversation : c));
            this.saveConversations(list);
          }
        })
        .catch(() => {});
    }

    this.addContact({
      name,
      username: uName,
      bio: customBio || 'Encrypted ERROREX Contact',
      photoURL: cleanTargetPhoto
    });

    return newConv;
  },

  deleteConversation(conversationId: string) {
    const existing = this.getAllConversations().find(c => c.id === conversationId);
    const myUid = this.getUserProfile().uid;
    if (existing && myUid && (existing.id === getPersonalGroupId(myUid) || existing.isPersonalGroup)) {
      try {
        if (typeof localStorage !== 'undefined' && existing.id === getPersonalGroupId(myUid)) {
          localStorage.setItem(`errorex_personal_group_deleted_${myUid}`, '1');
        }
      } catch {
        // quiet
      }
    }
    const convs = this.getAllConversations().filter(c => c.id !== conversationId);
    this.saveConversations(convs);
    this.removeGroupFromPublicCache(conversationId);
    try {
      localStorage.removeItem(MESSAGES_STORAGE_KEY_PREFIX + conversationId);
    } catch {
      // quiet
    }

    apiRequest(`/api/conversations/${encodeURIComponent(conversationId)}`, {
      method: 'DELETE'
    }).catch(() => {});
  },

  togglePin(conversationId: string): boolean {
    const convs = this.getAllConversations();
    const conv = convs.find(c => c.id === conversationId);
    if (!conv) return false;
    conv.isPinned = !conv.isPinned;
    this.saveConversations([...convs]);
    apiRequest(`/api/conversations/${encodeURIComponent(conversationId)}/prefs`, {
      method: 'PATCH',
      body: JSON.stringify({ isPinned: conv.isPinned })
    }).catch(() => {});
    return Boolean(conv.isPinned);
  },

  toggleMute(conversationId: string): boolean {
    const convs = this.getAllConversations();
    const conv = convs.find(c => c.id === conversationId);
    if (!conv) return false;
    conv.isMuted = !conv.isMuted;
    this.saveConversations([...convs]);
    apiRequest(`/api/conversations/${encodeURIComponent(conversationId)}/prefs`, {
      method: 'PATCH',
      body: JSON.stringify({ isMuted: conv.isMuted })
    }).catch(() => {});
    return Boolean(conv.isMuted);
  },

  toggleArchive(conversationId: string): boolean {
    const convs = this.getAllConversations();
    const conv = convs.find(c => c.id === conversationId);
    if (!conv) return false;
    conv.isArchived = !conv.isArchived;
    this.saveConversations([...convs]);
    apiRequest(`/api/conversations/${encodeURIComponent(conversationId)}/prefs`, {
      method: 'PATCH',
      body: JSON.stringify({ isArchived: conv.isArchived })
    }).catch(() => {});
    return Boolean(conv.isArchived);
  },

  toggleBlock(conversationId: string): boolean {
    const convs = this.getAllConversations();
    const conv = convs.find(c => c.id === conversationId);
    if (!conv) return false;
    conv.isBlocked = !conv.isBlocked;
    this.saveConversations([...convs]);
    apiRequest(`/api/conversations/${encodeURIComponent(conversationId)}/prefs`, {
      method: 'PATCH',
      body: JSON.stringify({ isBlocked: conv.isBlocked })
    }).catch(() => {});
    return Boolean(conv.isBlocked);
  },

  // --- Contacts Book ---
  getContacts(): ContactItem[] {
    try {
      const saved = localStorage.getItem(CONTACTS_STORAGE_KEY);
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.warn('Could not read contacts:', e);
    }
    localStorage.setItem(CONTACTS_STORAGE_KEY, JSON.stringify(initialContacts));
    return initialContacts;
  },

  saveContacts(contacts: ContactItem[]) {
    localStorage.setItem(CONTACTS_STORAGE_KEY, JSON.stringify(contacts));
    notifyListeners();
  },

  addContact(contact: { name: string; username: string; bio?: string; photoURL?: string }): ContactItem {
    const contacts = this.getContacts();
    const cleanUsername = contact.username.replace(/^@/, '').toLowerCase().trim();

    const existing = contacts.find(c => c.username.toLowerCase() === cleanUsername);
    if (existing) {
      existing.name = contact.name;
      if (contact.bio) existing.bio = contact.bio;
      if (contact.photoURL) existing.photoURL = contact.photoURL;
      this.saveContacts(contacts);
      return existing;
    }

    const newContact: ContactItem = {
      id: `contact_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      name: contact.name.trim(),
      username: cleanUsername,
      bio: contact.bio || 'Encrypted contact • Active on ERROREX',
      photoURL: contact.photoURL || '',
      isOnline: true,
      createdAt: new Date().toISOString()
    };

    contacts.unshift(newContact);
    this.saveContacts(contacts);
    return newContact;
  },

  deleteContact(id: string) {
    const contacts = this.getContacts().filter(c => c.id !== id);
    this.saveContacts(contacts);
  },

  toggleContactOnline(contactIdOrUsername: string, forceOnline?: boolean): boolean {
    const contacts = this.getContacts();
    const contact = contacts.find(
      c => c.id === contactIdOrUsername || c.username.toLowerCase() === contactIdOrUsername.toLowerCase()
    );
    if (!contact) return false;

    contact.isOnline = forceOnline !== undefined ? forceOnline : !contact.isOnline;
    this.saveContacts(contacts);
    return contact.isOnline;
  },

  // --- Privacy Settings ---
  getPrivacySettings(): PrivacySettings {
    const defaults: PrivacySettings = {
      profilePhoto: 'everyone',
      bio: 'everyone',
      lastSeen: 'contacts',
      readReceipts: true
    };
    try {
      const saved = localStorage.getItem(PRIVACY_STORAGE_KEY);
      if (saved) return { ...defaults, ...JSON.parse(saved) };
    } catch (e) {
      console.warn('Could not read privacy settings:', e);
    }
    return defaults;
  },

  savePrivacySettings(settings: PrivacySettings) {
    localStorage.setItem(PRIVACY_STORAGE_KEY, JSON.stringify(settings));
    const currentProfile = this.getUserProfile();
    if (currentProfile.uid) {
      const updatedProfile: UserProfile = {
        ...currentProfile,
        privacySettings: settings,
        updatedAt: new Date().toISOString()
      };
      localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(updatedProfile));
      apiRequest('/api/users/me', {
        method: 'PATCH',
        body: JSON.stringify({ privacySettings: settings })
      }).catch(() => {});
    }
    notifyListeners();
  },

  // --- User Profile ---
  getUserProfile(): UserProfile {
    const defaults: UserProfile = {
      uid: '',
      displayName: '',
      username: '',
      bio: 'Encrypted Sovereign Account Active',
      photoURL: '',
      isOnline: true,
      createdAt: new Date().toISOString()
    };
    try {
      const saved = localStorage.getItem(PROFILE_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (isLegacyTestAccount(parsed.uid, parsed.username, parsed.displayName)) {
          localStorage.removeItem(PROFILE_STORAGE_KEY);
          return defaults;
        }
        return { ...defaults, ...parsed };
      }
    } catch (e) {
      console.warn('Could not read user profile:', e);
    }
    return defaults;
  },

  saveUserProfile(profileUpdates: Partial<UserProfile>): UserProfile {
    const current = this.getUserProfile();
    const isOwner = isPermanentOwnerAccount({
      uid: profileUpdates.uid !== undefined ? profileUpdates.uid : current.uid,
      role: profileUpdates.role !== undefined ? profileUpdates.role : current.role,
      isPermanentOwner:
        profileUpdates.isPermanentOwner !== undefined
          ? profileUpdates.isPermanentOwner
          : current.isPermanentOwner
    });
    const updated: UserProfile = {
      ...current,
      uid: profileUpdates.uid !== undefined ? profileUpdates.uid : current.uid,
      email: profileUpdates.email !== undefined ? profileUpdates.email : current.email,
      role: profileUpdates.role !== undefined ? profileUpdates.role : current.role,
      isPermanentOwner: isOwner,
      hasPin: profileUpdates.hasPin !== undefined ? profileUpdates.hasPin : current.hasPin,
      displayName: profileUpdates.displayName !== undefined ? profileUpdates.displayName : current.displayName,
      bio: profileUpdates.bio !== undefined ? profileUpdates.bio : current.bio,
      photoURL: profileUpdates.photoURL !== undefined ? profileUpdates.photoURL : current.photoURL,
      username: profileUpdates.username !== undefined ? profileUpdates.username : current.username,
      privacySettings:
        profileUpdates.privacySettings !== undefined ? profileUpdates.privacySettings : current.privacySettings,
      updatedAt: new Date().toISOString()
    };
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(updated));

    if (updated.uid) {
      const allConvs = this.getAllConversations();
      let convsDirty = false;
      allConvs.forEach(c => {
        if (c.participants.includes(updated.uid)) {
          c.participantDetails = {
            ...(c.participantDetails || {}),
            [updated.uid]: {
              ...(c.participantDetails?.[updated.uid] || {}),
              displayName: updated.displayName,
              username: updated.username,
              photoURL: sanitizeSlimUrl(updated.photoURL || ''),
              bio: updated.bio || '',
              privacy: updated.privacySettings || this.getPrivacySettings(),
              isPermanentOwner: isOwner
            }
          };
          convsDirty = true;
        }
      });
      if (convsDirty) {
        localStorage.setItem(CONVERSATIONS_STORAGE_KEY, JSON.stringify(allConvs));
      }
      this.ensureSelfConversation(updated);
    }

    notifyListeners();
    return updated;
  },

  clearUserData(uid: string) {
    this.stopRealtime();
    try {
      const allConvs = this.getAllConversations();
      const remaining = allConvs.filter(c => c.isGroup || !c.participants.includes(uid));
      const removedIds = allConvs
        .filter(c => !c.isGroup && c.participants.includes(uid))
        .map(c => c.id);
      localStorage.setItem(CONVERSATIONS_STORAGE_KEY, JSON.stringify(remaining));
      removedIds.forEach(cid => {
        localStorage.removeItem(`${MESSAGES_STORAGE_KEY_PREFIX}${cid}`);
      });
      const currentProfile = this.getUserProfile();
      if (!currentProfile.uid || currentProfile.uid === uid) {
        localStorage.removeItem(PROFILE_STORAGE_KEY);
      }
    } catch {
      // quiet
    }
    notifyListeners();
  }
};
