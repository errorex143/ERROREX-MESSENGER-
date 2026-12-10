import { Conversation, ChatMessage, ContactItem, PrivacySettings, UserProfile } from '../types';
import { supabase, isSupabaseConfigured, initSupabaseRuntime, getSupabaseCredentials } from './supabase';
import { triggerPushNotificationForUsers, syncServiceWorkerState } from './notifications';
import { isPermanentOwnerAccount } from './privacyUtils';
import {
  generateUUID,
  isValidUUID,
  getDeterministicDirectConversationId,
  getSelfConversationId,
  getPersonalGroupId,
  isLegacyTestAccount,
  isUserCurrentlyOnline,
  upsertSupabaseConversation,
  fetchSupabaseConversations,
  fetchSupabaseConversationsResult,
  fetchSupabaseConversationById,
  deleteSupabaseConversation,
  upsertSupabaseMessage,
  fetchSupabaseMessages
} from './supabaseSync';

const CONVERSATIONS_STORAGE_KEY = 'errorex_conversations_v5';
const MESSAGES_STORAGE_KEY_PREFIX = 'errorex_messages_v5_';
const CONTACTS_STORAGE_KEY = 'errorex_contacts_v5';
const PRIVACY_STORAGE_KEY = 'errorex_privacy_v5';
const PROFILE_STORAGE_KEY = 'errorex_profile_v5';
const LOCAL_READ_AT_STORAGE_KEY = 'errorex_local_read_at_v5';

// Purge legacy mock data / test users on startup for a 100% fresh app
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
let typingSupabaseChannel: any = null;
let typingBroadcastChannel: BroadcastChannel | null = null;
let typingPruneTimer: any = null;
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

let chatRealtimeChannel: any = null;
let chatRealtimeUid: string | null = null;
let chatPollTimer: any = null;
let lastBackgroundPollMs = 0;
let activeHydratePromise: Promise<void> | null = null;
const initialHydrationDoneUids = new Set<string>();
let cleanupWakeListeners: (() => void) | null = null;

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

    if (typingSupabaseChannel) {
      try {
        typingSupabaseChannel.send({
          type: 'broadcast',
          event: 'typing',
          payload
        });
      } catch {
        // quiet
      }
    }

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
    if (chatRealtimeChannel && supabase) {
      try {
        supabase.removeChannel(chatRealtimeChannel);
      } catch {
        // ignore
      }
    }
    if (typingSupabaseChannel && supabase) {
      try {
        supabase.removeChannel(typingSupabaseChannel);
      } catch {
        // ignore
      }
    }
    chatRealtimeChannel = null;
    typingSupabaseChannel = null;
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

    const toMarkDelivered: ChatMessage[] = [];
    const newlyArrived: ChatMessage[] = [];
    const browserOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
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

      // Once a recipient has consumed/started a 1x voice message, never re-hydrate playable audio URL
      if (
        currentUid &&
        mergedMsg.senderId !== currentUid &&
        mergedMsg.mediaType === 'audio' &&
        (mergedMsg.text || '').trim().startsWith('[ONCE_VOICE]') &&
        this.isOneTimeVoiceConsumed(mergedMsg.id, currentUid, mergedMsg.reactions)
      ) {
        mergedMsg.mediaUrl = undefined;
      }

      // If this client is the recipient and online, upgrade 'sent' -> 'delivered' so sender gets double grey ticks
      if (
        currentUid &&
        browserOnline &&
        mergedMsg.senderId !== currentUid &&
        mergedMsg.senderId !== 'system' &&
        mergedMsg.deliveryStatus === 'sent'
      ) {
        mergedMsg.deliveryStatus = 'delivered';
        toMarkDelivered.push(mergedMsg);
      }

      // Detect brand-new incoming message from another user (including ones received while offline/closed)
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

    // Update parent conversation summary & unread count for currentUid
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

    if (toMarkDelivered.length > 0) {
      toMarkDelivered.forEach(m => {
        upsertSupabaseMessage(m).catch(() => {});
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
        const isFreshOptimistic = !Number.isNaN(lastTouchMs) && nowMs - lastTouchMs < 25000;

        // If Supabase fetch succeeded and this cloud-synced group is no longer in user's remote conversations
        // (e.g. deleted remotely or user was removed from group), prune stale local cache unless freshly created.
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

      const computedUnread = prev?.isBlocked
        ? 0
        : localMsgs.length > 0
        ? computeUnreadCountForUser(localMsgs, currentUid, rc.id)
        : rc.lastMessageSenderId &&
          rc.lastMessageSenderId !== currentUid &&
          rc.lastMessageSenderId !== 'system' &&
          (!localReadAtMs || lastMsgMs > localReadAtMs)
        ? Math.max(prev?.unreadCount || 0, 1)
        : 0;

      convMap.set(rc.id, {
        ...(prev || {}),
        ...rc,
        // Preserve per-device user preferences
        isPinned: prev?.isPinned ?? rc.isPinned,
        isMuted: prev?.isMuted ?? rc.isMuted,
        isArchived: prev?.isArchived ?? rc.isArchived,
        isBlocked: prev?.isBlocked ?? rc.isBlocked,
        unreadCount: computedUnread
      });
    });

    this.saveConversations(Array.from(convMap.values()));
  },

  async pullRemoteChats(uid: string) {
    if (!isSupabaseConfigured || !supabase || !uid) return;
    if (activeHydratePromise) return activeHydratePromise;

    const isInitialHydration = !initialHydrationDoneUids.has(uid);

    activeHydratePromise = (async () => {
      try {
        const res = await fetchSupabaseConversationsResult(uid);
        if (res.ok) {
          this.mergeRemoteConversations(res.data, uid, true);

          if (res.data.length > 0) {
            await Promise.all(
              res.data.map(async rc => {
                const remoteMsgs = await fetchSupabaseMessages(rc.id);
                if (remoteMsgs.length > 0) {
                  this.mergeRemoteMessages(rc.id, remoteMsgs, uid, isInitialHydration);
                }
              })
            );
          }
        }
      } catch (err) {
        console.warn('[ChatStore] Supabase hydrate notice:', err);
      } finally {
        initialHydrationDoneUids.add(uid);
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(`${NOTIF_HYDRATED_PREFIX}${uid}`, '1');
          }
        } catch {
          // quiet
        }
        const creds = getSupabaseCredentials();
        syncServiceWorkerState({
          uid,
          supabaseUrl: creds.url,
          supabaseAnonKey: creds.anonKey,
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

  // --- Supabase Cloud Hydration & Realtime Sync ---
  async hydrateFromSupabase(uid: string) {
    if (!uid) return;
    await initSupabaseRuntime();
    if (!isSupabaseConfigured || !supabase) return;

    await this.pullRemoteChats(uid);

    // Subscribe to realtime messages & conversations once per UID
    if (chatRealtimeUid !== uid) {
      if (chatRealtimeChannel) {
        try {
          supabase.removeChannel(chatRealtimeChannel);
        } catch {
          // ignore
        }
      }
      if (chatPollTimer) {
        clearInterval(chatPollTimer);
        chatPollTimer = null;
      }

      chatRealtimeUid = uid;
      try {
        chatRealtimeChannel = supabase
          .channel(`errorex_chat_${uid}`)
          .on('postgres_changes', { event: '*', schema: 'public', table: 'conversations' }, async payload => {
            if (payload.eventType === 'DELETE') {
              const oldId = (payload.old as any)?.id;
              if (oldId) {
                const filtered = this.getAllConversations().filter(c => c.id !== oldId);
                this.saveConversations(filtered);
              }
              return;
            }
            const prevSnapshotMap = new Map(
              this.getAllConversations().map(c => [c.id, c.lastMessageAt || ''])
            );
            const res = await fetchSupabaseConversationsResult(uid);
            if (res.ok) {
              this.mergeRemoteConversations(res.data, uid, true);
              // Pull messages for new conversations or any conversation with a newer lastMessageAt
              for (const rc of res.data) {
                const localMsgs = this.getMessages(rc.id);
                const prevLastAt = prevSnapshotMap.get(rc.id) || '';
                const remoteLastAt = rc.lastMessageAt || '';
                const hasNewerTimestamp =
                  Boolean(remoteLastAt) &&
                  (!prevLastAt || new Date(remoteLastAt).getTime() > new Date(prevLastAt).getTime());
                if (localMsgs.length === 0 || hasNewerTimestamp) {
                  const remoteMsgs = await fetchSupabaseMessages(rc.id);
                  if (remoteMsgs.length > 0) {
                    this.mergeRemoteMessages(rc.id, remoteMsgs, uid, false);
                  }
                }
              }
            }
          })
          .on('postgres_changes', { event: '*', schema: 'public', table: 'messages' }, async payload => {
            const row = (payload.new || payload.old) as any;
            if (!row?.conversation_id) return;

            let myConvs = this.getConversations(uid);
            if (!myConvs.some(c => c.id === row.conversation_id)) {
              // Brand-new conversation might have just been created on another device!
              const newConv = await fetchSupabaseConversationById(row.conversation_id);
              if (!newConv || !Array.isArray(newConv.participants) || !newConv.participants.includes(uid)) {
                return;
              }
              this.mergeRemoteConversations([newConv], uid);
              myConvs = this.getConversations(uid);
            }

            const targetConv = myConvs.find(c => c.id === row.conversation_id);
            if (targetConv?.isBlocked && row.sender_id !== uid) {
              return;
            }

            const remoteMsgs = await fetchSupabaseMessages(row.conversation_id);
            if (remoteMsgs.length > 0) {
              this.mergeRemoteMessages(row.conversation_id, remoteMsgs, uid, false);
            }
          })
          .subscribe();

        if (typingSupabaseChannel) {
          try {
            supabase.removeChannel(typingSupabaseChannel);
          } catch {
            // ignore
          }
        }
        typingSupabaseChannel = supabase
          .channel('errorex_typing_global', {
            config: { broadcast: { self: false } }
          })
          .on('broadcast', { event: 'typing' }, ({ payload }) => {
            if (payload && payload.senderId && payload.senderId !== uid) {
              applyIncomingTypingEvent(payload);
            }
          })
          .subscribe();
      } catch {
        // quiet
      }

      // 4s foreground poll + 12s background poll so minimized/mobile/tablet tabs still receive live alerts
      chatPollTimer = setInterval(() => {
        if (typeof navigator !== 'undefined' && !navigator.onLine) return;
        const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
        const now = Date.now();
        if (isHidden) {
          if (now - lastBackgroundPollMs < 11000) return;
          lastBackgroundPollMs = now;
        }
        this.pullRemoteChats(uid).catch(() => {});
      }, 4000);

      if (cleanupWakeListeners) {
        cleanupWakeListeners();
        cleanupWakeListeners = null;
      }
      if (typeof window !== 'undefined' && typeof document !== 'undefined') {
        const handleWake = () => {
          if (document.visibilityState === 'visible' && navigator.onLine) {
            this.pullRemoteChats(uid).catch(() => {});
          }
        };
        document.addEventListener('visibilitychange', handleWake);
        window.addEventListener('online', handleWake);
        window.addEventListener('focus', handleWake);
        cleanupWakeListeners = () => {
          document.removeEventListener('visibilitychange', handleWake);
          window.removeEventListener('online', handleWake);
          window.removeEventListener('focus', handleWake);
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

    await initSupabaseRuntime();
    if (!isSupabaseConfigured || !supabase) return null;

    try {
      const remoteConvs = await fetchSupabaseConversations(myId);
      if (remoteConvs.length > 0) {
        this.mergeRemoteConversations(remoteConvs, myId);
        const remoteMatch = remoteConvs.find(
          c => !c.isGroup && Array.isArray(c.participants) && c.participants.includes(myId) && c.participants.includes(targetUid)
        );
        if (remoteMatch) {
          const remoteMsgs = await fetchSupabaseMessages(remoteMatch.id);
          if (remoteMsgs.length > 0) {
            this.mergeRemoteMessages(remoteMatch.id, remoteMsgs, myId);
          }
          return remoteMatch;
        }
      }
      const detId = getDeterministicDirectConversationId(myId, targetUid);
      const detConv = await fetchSupabaseConversationById(detId);
      if (detConv && Array.isArray(detConv.participants) && detConv.participants.includes(myId)) {
        this.mergeRemoteConversations([detConv], myId);
        const remoteMsgs = await fetchSupabaseMessages(detConv.id);
        if (remoteMsgs.length > 0) {
          this.mergeRemoteMessages(detConv.id, remoteMsgs, myId);
        }
        return detConv;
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
      if (saved) {
        return JSON.parse(saved);
      }
    } catch (e) {
      console.warn('Could not read saved conversations:', e);
    }
    return [];
  },

  // STRICT PRIVATE ISOLATION: A user ONLY sees conversations where they are a participant
  getConversations(forUserId?: string): Conversation[] {
    const all = this.getAllConversations();
    if (!forUserId) {
      return all;
    }
    return all.filter(c => Array.isArray(c.participants) && c.participants.includes(forUserId));
  },

  isSelfConversation(conv: Conversation, forUserId?: string): boolean {
    if (!conv || conv.isGroup) return false;
    if (conv.id === 'conv_vault') return true;
    if (forUserId && conv.id === getSelfConversationId(forUserId)) return true;
    const parts = Array.isArray(conv.participants) ? conv.participants : [];
    if (parts.length === 0) return false;
    if (parts.includes('vault_secure')) return true;
    if (forUserId) {
      return parts.every(p => p === forUserId);
    }
    return parts.length === 1;
  },

  ensureSelfConversation(profile?: Partial<UserProfile> | null): Conversation | null {
    const stored = this.getUserProfile();
    const uid = profile?.uid || stored.uid;
    if (!uid) return null;

    const selfId = getSelfConversationId(uid);
    const displayName = (profile?.displayName || stored.displayName || stored.username || 'You').trim() || 'You';
    const username = (profile?.username || stored.username || 'you').trim() || 'you';
    const photoURL = profile?.photoURL !== undefined ? profile.photoURL : stored.photoURL || '';
    const bio = profile?.bio !== undefined ? profile.bio : stored.bio || 'Personal Space · Message Yourself';
    const privacy = profile?.privacySettings || stored.privacySettings || this.getPrivacySettings();
    const isOwner = isPermanentOwnerAccount({
      uid,
      email: profile?.email || stored.email,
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

    const selfConv: Conversation = {
      id: selfId,
      participants: [uid],
      participantDetails: {
        [uid]: {
          displayName,
          username,
          photoURL: photoURL || '',
          bio: bio || 'Personal Space · Message Yourself',
          privacy,
          isPermanentOwner: isOwner
        }
      },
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
    if (typeof navigator === 'undefined' || navigator.onLine) {
      upsertSupabaseConversation(selfConv).catch(() => {});
    }
    return selfConv;
  },

  isPersonalGroup(conv?: Conversation | null, uid?: string): boolean {
    if (!conv || !conv.isGroup) return false;
    if (conv.isPersonalGroup) return true;
    if (uid && conv.id === getPersonalGroupId(uid)) return true;
    if (uid && conv.ownerId === uid) return true;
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
    const photoURL = profile?.photoURL !== undefined ? profile.photoURL : stored.photoURL || '';
    const privacy = profile?.privacySettings || stored.privacySettings || this.getPrivacySettings();
    const isOwner = isPermanentOwnerAccount({
      uid,
      email: profile?.email || stored.email,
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
    if (typeof navigator === 'undefined' || navigator.onLine) {
      upsertSupabaseConversation(personalGroup).catch(() => {});
    }
    return personalGroup;
  },

  createGroupConversation(params: {
    groupName: string;
    groupDescription?: string;
    groupPhoto?: string;
    isPersonalGroup?: boolean;
    creatorId: string;
    creatorProfile?: Partial<UserProfile> | null;
    members?: UserProfile[];
  }): Conversation {
    const {
      groupName,
      groupDescription = '',
      groupPhoto = '',
      isPersonalGroup = false,
      creatorId,
      creatorProfile,
      members = []
    } = params;

    const stored = this.getUserProfile();
    const privacy = creatorProfile?.privacySettings || stored.privacySettings || this.getPrivacySettings();
    const isOwner = isPermanentOwnerAccount({
      uid: creatorId,
      email: creatorProfile?.email || stored.email,
      isPermanentOwner: creatorProfile?.isPermanentOwner ?? stored.isPermanentOwner
    });

    const participantIds = Array.from(
      new Set([creatorId, ...members.map(m => m.uid).filter(Boolean)])
    );

    const participantDetails: Conversation['participantDetails'] = {
      [creatorId]: {
        displayName: creatorProfile?.displayName || stored.displayName || 'Admin',
        username: creatorProfile?.username || stored.username || 'admin',
        photoURL: creatorProfile?.photoURL || stored.photoURL || '',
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
        photoURL: m.photoURL || '',
        bio: m.bio || 'Available on ERROREX',
        privacy: m.privacySettings,
        isPermanentOwner: isPermanentOwnerAccount(m)
      };
    });

    const nowIso = new Date().toISOString();
    const soloMode = participantIds.length <= 1;
    const creatorLabel = creatorProfile?.displayName || stored.displayName || 'Admin';
    const summaryText = soloMode
      ? `Personal group "${groupName.trim()}" created · Only you`
      : `Group "${groupName.trim()}" created by ${creatorLabel} (${participantIds.length} members)`;
    const newGroup: Conversation = {
      id: generateUUID(),
      participants: participantIds,
      participantDetails,
      isGroup: true,
      isPersonalGroup: isPersonalGroup || soloMode,
      groupName: groupName.trim(),
      groupDescription: groupDescription.trim(),
      groupPhoto: groupPhoto || '',
      ownerId: creatorId,
      adminIds: [creatorId],
      lastMessageText: summaryText,
      lastMessageSenderId: 'system',
      lastMessageAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
      unreadCount: 0
    };

    const welcomeMsg: ChatMessage = {
      id: generateUUID(),
      conversationId: newGroup.id,
      senderId: 'system',
      senderName: creatorLabel,
      text: summaryText,
      mediaType: 'none',
      deliveryStatus: 'read',
      readBy: participantIds,
      createdAt: nowIso
    };

    const allConvs = this.getAllConversations();
    allConvs.unshift(newGroup);
    this.saveMessages(newGroup.id, [welcomeMsg]);
    this.saveConversations(allConvs);
    if (typeof navigator === 'undefined' || navigator.onLine) {
      upsertSupabaseConversation(newGroup).then(saved => {
        if (saved) {
          upsertSupabaseMessage(welcomeMsg, newGroup).catch(() => {});
        }
      }).catch(() => {});
    }
    return newGroup;
  },

  updateGroupConversation(
    conversationId: string,
    updates: {
      groupName?: string;
      groupDescription?: string;
      groupPhoto?: string;
      isPersonalGroup?: boolean;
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
    const updated: Conversation = {
      ...current,
      ...(updates.groupName !== undefined ? { groupName: updates.groupName.trim() } : {}),
      ...(updates.groupDescription !== undefined ? { groupDescription: updates.groupDescription.trim() } : {}),
      ...(updates.groupPhoto !== undefined ? { groupPhoto: updates.groupPhoto } : {}),
      ...(updates.isPersonalGroup !== undefined ? { isPersonalGroup: updates.isPersonalGroup } : {}),
      ...(updates.participants !== undefined ? { participants: updates.participants } : {}),
      ...(updates.participantDetails !== undefined ? { participantDetails: updates.participantDetails } : {}),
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

    let noteMsg: ChatMessage | null = null;
    if (noteText) {
      noteMsg = {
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
    if (typeof navigator === 'undefined' || navigator.onLine) {
      upsertSupabaseConversation(updated)
        .then(saved => {
          if (saved && noteMsg) {
            upsertSupabaseMessage(noteMsg, updated).catch(() => {});
          }
        })
        .catch(() => {});
    }
    return updated;
  },

  leaveGroupConversation(conversationId: string, userId: string, memberName?: string) {
    const allConvs = this.getAllConversations();
    const idx = allConvs.findIndex(c => c.id === conversationId);
    if (idx === -1) return;
    const conv = allConvs[idx];
    const leavingLabel =
      memberName ||
      conv.participantDetails?.[userId]?.displayName ||
      conv.participantDetails?.[userId]?.username ||
      'A member';
    const remaining = (conv.participants || []).filter(p => p !== userId);
    if (remaining.length === 0) {
      this.deleteConversation(conversationId);
      return;
    }
    const nextDetails = { ...(conv.participantDetails || {}) };
    delete nextDetails[userId];
    const nextAdmins = (conv.adminIds || []).filter(id => id !== userId);
    if (nextAdmins.length === 0 && remaining[0]) {
      nextAdmins.push(remaining[0]);
    }
    const nowIso = new Date().toISOString();
    const leaveText = `${leavingLabel} left the group`;
    const updated: Conversation = {
      ...conv,
      participants: remaining,
      participantDetails: nextDetails,
      adminIds: nextAdmins,
      ownerId: conv.ownerId === userId ? remaining[0] : conv.ownerId,
      lastMessageText: leaveText,
      lastMessageSenderId: 'system',
      lastMessageAt: nowIso,
      updatedAt: nowIso
    };
    const leaveMsg: ChatMessage = {
      id: generateUUID(),
      conversationId,
      senderId: 'system',
      senderName: leavingLabel,
      text: leaveText,
      mediaType: 'none',
      deliveryStatus: 'read',
      readBy: remaining,
      createdAt: nowIso
    };
    // Remove group from leaving user's local list immediately, while syncing updated participants to Supabase
    const localRemainingConvs = allConvs.filter(c => c.id !== conversationId);
    this.saveConversations(localRemainingConvs);
    try {
      localStorage.removeItem(MESSAGES_STORAGE_KEY_PREFIX + conversationId);
    } catch {
      // quiet
    }
    if (typeof navigator === 'undefined' || navigator.onLine) {
      upsertSupabaseConversation(updated)
        .then(saved => {
          if (saved) {
            upsertSupabaseMessage(leaveMsg, updated).catch(() => {});
          }
        })
        .catch(() => {});
    }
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
      if (saved) {
        return JSON.parse(saved);
      }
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
      console.warn('Blocked conversation: message cannot be sent or received.');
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
    const contacts = this.getContacts();
    const otherUsername = targetConv?.participantDetails?.[otherParticipantId || '']?.username;
    const recipientContact = contacts.find(
      c => c.id === otherParticipantId || (otherUsername && c.username.toLowerCase() === otherUsername.toLowerCase())
    );

    let directoryProfiles: UserProfile[] = [];
    try {
      const rawProfiles = localStorage.getItem('errorex_standalone_db_userProfiles');
      if (rawProfiles) directoryProfiles = JSON.parse(rawProfiles);
    } catch {
      // quiet
    }
    const liveDirectoryUser = directoryProfiles.find(p => p.uid === otherParticipantId);
    const browserOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;

    const isVaultOrLocalOnly =
      otherParticipantId === 'vault_secure' ||
      conversationId === 'conv_vault' ||
      (!liveDirectoryUser && Boolean(otherParticipantId?.startsWith('user_17')));

    const isSoloPersonalSpace = Boolean(
      (targetConv?.isGroup && targetConv.participants.length <= 1 && targetConv.participants.includes(senderId)) ||
        (targetConv && this.isSelfConversation(targetConv, senderId))
    );

    const isRecipientOnline = !browserOnline
      ? false
      : targetConv?.isGroup
      ? true
      : otherParticipantId === 'vault_secure' || conversationId === 'conv_vault'
      ? true
      : liveDirectoryUser
      ? isUserCurrentlyOnline(liveDirectoryUser)
      : recipientContact
      ? recipientContact.isOnline !== false
      : false;

    const initialDeliveryStatus: 'sent' | 'delivered' | 'read' =
      senderId === 'system' || isSoloPersonalSpace
        ? 'read'
        : isRecipientOnline
        ? 'delivered'
        : 'sent';

    const newMsg: ChatMessage = {
      id: generateUUID(),
      conversationId,
      senderId,
      senderName,
      text,
      mediaUrl,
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

    if (targetConv) {
      const isCustomMediaSticker =
        text.trim().startsWith('[PHOTO_STICKER]') ||
        text.trim().startsWith('[VIDEO_STICKER]');
      const isOnceVoice = text.trim().startsWith('[ONCE_VOICE]');
      targetConv.lastMessageText =
        isCustomMediaSticker
          ? text
          : mediaType === 'image'
          ? '📷 Photo'
          : mediaType === 'audio'
          ? isOnceVoice
            ? '① 1x Voice Memo'
            : '🎤 Voice Memo'
          : text;
      targetConv.lastMessageSenderId = senderId;
      targetConv.lastMessageAt = nowIso;
      targetConv.updatedAt = nowIso;
      targetConv.unreadCount = 0;

      // Mirror sender's current display profile, bio & privacy settings inside participantDetails
      if (senderId !== 'system') {
        const myProfile = this.getUserProfile();
        const myPrivacy = this.getPrivacySettings();
        const isOwner = isPermanentOwnerAccount(myProfile);
        targetConv.participantDetails = {
          ...(targetConv.participantDetails || {}),
          [senderId]: {
            ...(targetConv.participantDetails?.[senderId] || {}),
            displayName: myProfile.displayName || senderName,
            username: myProfile.username || targetConv.participantDetails?.[senderId]?.username || 'user',
            photoURL: myProfile.photoURL ?? targetConv.participantDetails?.[senderId]?.photoURL ?? '',
            bio: myProfile.bio ?? targetConv.participantDetails?.[senderId]?.bio ?? 'Available on ERROREX',
            privacy: myPrivacy,
            ...(isOwner ? { isPermanentOwner: true } : {})
          }
        };
      }

      this.saveConversations([...convs]);

      if (browserOnline) {
        // Sequential sync: upsert parent conversation first, then message, then Web Push to recipients!
        upsertSupabaseConversation(targetConv).then(() => {
          upsertSupabaseMessage(newMsg, targetConv).then(() => {
            if (senderId !== 'system' && Array.isArray(targetConv.participants)) {
              const recipients = targetConv.participants.filter(
                p => p && p !== senderId && p !== 'vault_secure'
              );
              if (recipients.length > 0) {
                triggerPushNotificationForUsers(recipients, {
                  alertType: 'message',
                  conversationId,
                  tag: `calc-msg-${conversationId}`
                }).catch(() => {});
              }
            }
          });
        });
      }
    } else if (browserOnline) {
      upsertSupabaseMessage(newMsg);
    }

    // Only simulate instant read for Vault / non-cloud local placeholder chats;
    // real cloud members mark 'read' authentically via markAsRead -> Supabase Realtime!
    if (isRecipientOnline && isVaultOrLocalOnly && !isSupabaseConfigured) {
      setTimeout(() => {
        const currentMsgs = this.getMessages(conversationId);
        const targetMsg = currentMsgs.find(m => m.id === newMsg.id);
        if (targetMsg && targetMsg.deliveryStatus === 'delivered') {
          targetMsg.deliveryStatus = 'read';
          if (!targetMsg.readBy) targetMsg.readBy = [];
          if (otherParticipantId && !targetMsg.readBy.includes(otherParticipantId)) {
            targetMsg.readBy.push(otherParticipantId);
          }
          this.saveMessages(conversationId, currentMsgs);
          if (typeof navigator === 'undefined' || navigator.onLine) {
            upsertSupabaseMessage(targetMsg, targetConv);
          }
        }
      }, 1800);
    }

    return newMsg;
  },

  async syncPendingToSupabase(uid: string) {
    await initSupabaseRuntime();
    if (!isSupabaseConfigured || !uid) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    const convs = this.getConversations(uid);
    for (const conv of convs) {
      await upsertSupabaseConversation(conv);
      const msgs = this.getMessages(conv.id);
      for (const m of msgs) {
        await upsertSupabaseMessage(m, conv);
      }
    }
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
      const toSync: ChatMessage[] = [];
      messages.forEach(m => {
        if (!m.readBy) m.readBy = [];

        if (sendReadReceipt) {
          const needsReadBy = !m.readBy.includes(userId);
          const needsReadStatus =
            m.senderId !== userId &&
            m.senderId !== 'system' &&
            m.deliveryStatus !== 'read';

          if (needsReadBy) {
            m.readBy.push(userId);
            msgsChanged = true;
          }
          if (needsReadStatus) {
            m.deliveryStatus = 'read';
            msgsChanged = true;
          }
          if ((needsReadBy || needsReadStatus) && m.senderId !== userId && m.senderId !== 'system') {
            toSync.push(m);
          }
        } else {
          // Read receipts OFF: never send 'read' or push viewer into readBy; only confirm 'delivered' if online
          const browserOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
          if (
            browserOnline &&
            m.senderId !== userId &&
            m.senderId !== 'system' &&
            m.deliveryStatus === 'sent'
          ) {
            m.deliveryStatus = 'delivered';
            msgsChanged = true;
            toSync.push(m);
          }
        }
      });

      if (msgsChanged) {
        this.saveMessages(conversationId, messages);
      }
      if (toSync.length > 0 && (typeof navigator === 'undefined' || navigator.onLine)) {
        toSync.forEach(m => {
          upsertSupabaseMessage(m, conv).catch(() => {});
        });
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
  },

  deleteMessage(conversationId: string, messageId: string) {
    this.deleteMessageForEveryone(conversationId, messageId);
  },

  deleteMessageForEveryone(conversationId: string, messageId: string) {
    const messages = this.getMessages(conversationId);
    const msg = messages.find(m => m.id === messageId);
    const convs = this.getAllConversations();
    const targetConv = convs.find(c => c.id === conversationId);

    if (msg) {
      msg.text = '🚫 This message was deleted';
      msg.isDeleted = true;
      msg.deletedForEveryone = true;
      msg.mediaUrl = undefined;
      msg.mediaType = 'none';
      this.saveMessages(conversationId, messages);
      upsertSupabaseMessage(msg, targetConv);

      if (targetConv && targetConv.lastMessageText) {
        const lastMsg = messages[messages.length - 1];
        if (lastMsg && lastMsg.id === messageId) {
          targetConv.lastMessageText = '🚫 This message was deleted';
          this.saveConversations([...convs]);
          upsertSupabaseConversation(targetConv);
        }
      }
    }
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
    const updatedMsgs: ChatMessage[] = [];

    messages.forEach(msg => {
      if (idSet.has(msg.id)) {
        msg.text = '🚫 This message was deleted';
        msg.isDeleted = true;
        msg.deletedForEveryone = true;
        msg.mediaUrl = undefined;
        msg.mediaType = 'none';
        updatedMsgs.push(msg);
      }
    });

    if (updatedMsgs.length > 0) {
      this.saveMessages(conversationId, messages);
      updatedMsgs.forEach(m => {
        upsertSupabaseMessage(m, targetConv).catch(() => {});
      });

      const lastMsg = messages[messages.length - 1];
      if (targetConv && lastMsg && idSet.has(lastMsg.id)) {
        targetConv.lastMessageText = '🚫 This message was deleted';
        this.saveConversations([...convs]);
        upsertSupabaseConversation(targetConv);
      }
    }
  },

  deleteMessagesForMe(conversationId: string, messageIds: string[], userId: string) {
    if (!Array.isArray(messageIds) || messageIds.length === 0) return;
    const idSet = new Set(messageIds);
    const messages = this.getMessages(conversationId);
    const targetConv = this.getAllConversations().find(c => c.id === conversationId);
    const updatedMsgs: ChatMessage[] = [];

    messages.forEach(msg => {
      if (idSet.has(msg.id)) {
        if (!msg.deletedFor) msg.deletedFor = [];
        if (!msg.deletedFor.includes(userId)) {
          msg.deletedFor.push(userId);
        }
        updatedMsgs.push(msg);
      }
    });

    if (updatedMsgs.length > 0) {
      this.saveMessages(conversationId, messages);
      updatedMsgs.forEach(m => {
        upsertSupabaseMessage(m, targetConv).catch(() => {});
      });
    }
  },

  clearMessages(conversationId: string) {
    this.saveMessages(conversationId, []);
    const currentConvs = this.getAllConversations();
    const conv = currentConvs.find(c => c.id === conversationId);
    if (conv) {
      conv.lastMessageText = 'Messages cleared';
      this.saveConversations([...currentConvs]);
      upsertSupabaseConversation(conv);
    }
  },

  editMessage(conversationId: string, messageId: string, newText: string) {
    const messages = this.getMessages(conversationId);
    const msg = messages.find(m => m.id === messageId);
    const targetConv = this.getAllConversations().find(c => c.id === conversationId);
    if (msg) {
      msg.text = newText;
      msg.isEdited = true;
      this.saveMessages(conversationId, messages);
      upsertSupabaseMessage(msg, targetConv);
    }
  },

  reactToMessage(conversationId: string, messageId: string, emoji: string, userId: string) {
    const messages = this.getMessages(conversationId);
    const msg = messages.find(m => m.id === messageId);
    const targetConv = this.getAllConversations().find(c => c.id === conversationId);
    if (msg) {
      msg.reactions = { ...(msg.reactions || {}), [userId]: emoji };
      this.saveMessages(conversationId, messages);
      upsertSupabaseMessage(msg, targetConv);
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
    if (reactions && Boolean(reactions[`__once_${userId}`])) {
      return true;
    }
    return readConsumedOnceVoiceSet().has(`${messageId}::${userId}`);
  },

  consumeOneTimeVoice(conversationId: string, messageId: string, userId: string) {
    if (!conversationId || !messageId || !userId) return;
    markOnceVoiceConsumedLocally(messageId, userId);

    const messages = this.getMessages(conversationId);
    const msg = messages.find(m => m.id === messageId);
    const targetConv = this.getAllConversations().find(c => c.id === conversationId);
    if (msg) {
      msg.reactions = {
        ...(msg.reactions || {}),
        [`__once_${userId}`]: new Date().toISOString()
      };
      // Permanently clear playable audio blob from recipient's local store once listened
      if (msg.senderId !== userId) {
        msg.mediaUrl = undefined;
      }
      this.saveMessages(conversationId, messages);
      upsertSupabaseMessage(msg, targetConv).catch(() => {});
    }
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

    // Try resolving real targetUid from directoryProfiles if caller didn't pass one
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
    const myPhoto = creatorDetails?.photoURL || myProfile.photoURL || '';
    const myBio = myProfile.bio || 'Available on ERROREX';

    // Reuse existing 1-on-1 conversation if present locally
    if (!isGroup && resolvedTargetUid && resolvedTargetUid !== 'vault_secure') {
      const existing = allConvs.find(
        c =>
          !c.isGroup &&
          Array.isArray(c.participants) &&
          c.participants.includes(myId) &&
          c.participants.includes(resolvedTargetUid!)
      );
      if (existing) {
        return existing;
      }
    }

    // Use deterministic UUID for 1-on-1 DMs so Cloudflare Pages peers share the exact same row
    const id =
      !isGroup && resolvedTargetUid && resolvedTargetUid !== 'vault_secure'
        ? getDeterministicDirectConversationId(myId, resolvedTargetUid)
        : generateUUID();

    const newConv: Conversation = {
      id,
      participants: [myId, contactUid],
      participantDetails: {
        [contactUid]: {
          displayName: name,
          username: uName,
          photoURL: customPhoto || '',
          bio: customBio || 'Available on ERROREX'
        },
        [myId]: {
          displayName: myDisplayName,
          username: myUsername,
          photoURL: myPhoto,
          bio: myBio,
          privacy: myPrivacy
        }
      },
      isGroup,
      groupName: isGroup ? name : undefined,
      lastMessageText: 'Conversation started',
      lastMessageSenderId: myId,
      lastMessageAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
      unreadCount: 0
    };

    allConvs.unshift(newConv);
    this.saveConversations(allConvs);

    // Ensure parent conversation row hits Supabase BEFORE initial system message
    upsertSupabaseConversation(newConv).then(() => {
      this.sendMessage(id, 'system', name, `Private dialogue started with ${name} (@${uName}).`);
    });

    this.addContact({
      name,
      username: uName,
      bio: customBio || 'Encrypted ERROREX Contact',
      photoURL: customPhoto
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
    deleteSupabaseConversation(conversationId);
    try {
      localStorage.removeItem(MESSAGES_STORAGE_KEY_PREFIX + conversationId);
    } catch {
      // quiet
    }
  },

  togglePin(conversationId: string): boolean {
    const convs = this.getAllConversations();
    const conv = convs.find(c => c.id === conversationId);
    if (!conv) return false;
    conv.isPinned = !conv.isPinned;
    this.saveConversations([...convs]);
    return Boolean(conv.isPinned);
  },

  toggleMute(conversationId: string): boolean {
    const convs = this.getAllConversations();
    const conv = convs.find(c => c.id === conversationId);
    if (!conv) return false;
    conv.isMuted = !conv.isMuted;
    this.saveConversations([...convs]);
    return Boolean(conv.isMuted);
  },

  toggleArchive(conversationId: string): boolean {
    const convs = this.getAllConversations();
    const conv = convs.find(c => c.id === conversationId);
    if (!conv) return false;
    conv.isArchived = !conv.isArchived;
    this.saveConversations([...convs]);
    return Boolean(conv.isArchived);
  },

  toggleBlock(conversationId: string): boolean {
    const convs = this.getAllConversations();
    const conv = convs.find(c => c.id === conversationId);
    if (!conv) return false;
    conv.isBlocked = !conv.isBlocked;
    this.saveConversations([...convs]);
    return Boolean(conv.isBlocked);
  },

  // --- Contacts Book ---
  getContacts(): ContactItem[] {
    try {
      const saved = localStorage.getItem(CONTACTS_STORAGE_KEY);
      if (saved) {
        return JSON.parse(saved);
      }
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
      if (saved) {
        return { ...defaults, ...JSON.parse(saved) };
      }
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

      // Mirror privacy into conversation participantDetails so peers reflect changes immediately
      const allConvs = this.getAllConversations();
      let convsDirty = false;
      allConvs.forEach(c => {
        if (c.participants.includes(currentProfile.uid)) {
          c.participantDetails = {
            ...(c.participantDetails || {}),
            [currentProfile.uid]: {
              ...(c.participantDetails?.[currentProfile.uid] || {
                displayName: currentProfile.displayName,
                username: currentProfile.username
              }),
              privacy: settings
            }
          };
          convsDirty = true;
          if (typeof navigator === 'undefined' || navigator.onLine) {
            upsertSupabaseConversation(c).catch(() => {});
          }
        }
      });
      if (convsDirty) {
        localStorage.setItem(CONVERSATIONS_STORAGE_KEY, JSON.stringify(allConvs));
      }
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
      email: profileUpdates.email !== undefined ? profileUpdates.email : current.email,
      isPermanentOwner:
        profileUpdates.isPermanentOwner !== undefined
          ? profileUpdates.isPermanentOwner
          : current.isPermanentOwner
    });
    const updated: UserProfile = {
      ...current,
      uid: profileUpdates.uid !== undefined ? profileUpdates.uid : current.uid,
      email: profileUpdates.email !== undefined ? profileUpdates.email : current.email,
      isPermanentOwner: isOwner,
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
              photoURL: updated.photoURL || '',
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

