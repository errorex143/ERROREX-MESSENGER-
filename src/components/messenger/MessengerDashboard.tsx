import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../../context/AuthContext';
import { Sidebar, MobileBottomNav, MessengerTab } from './Sidebar';
import { ChatList } from './ChatList';
import { ChatWindow } from './ChatWindow';
import { ContactsView } from './ContactsView';
import { StatusView } from './StatusView';
import { ErrorexAiView } from './ErrorexAiView';
import { ProfileView } from './ProfileView';
import { SettingsView } from './SettingsView';
import { SettingsModal } from './SettingsModal';
import { Conversation, UserProfile } from '../../types';
import { chatStore } from '../../lib/chatStore';
import {
  db,
  collection,
  query,
  where,
  onSnapshot,
  getDocs
} from '../../lib/firebase';
import { isSupabaseConfigured, initSupabaseRuntime } from '../../lib/supabase';
import { fetchSupabaseUserProfiles, isLegacyTestAccount } from '../../lib/supabaseSync';
import { getCollectionData } from '../../lib/standaloneApi';
import { sendFriendRequestOnce, acceptFriendRequestComplete, ensurePermanentOwnerFriendship } from '../../lib/socialActions';
import { FriendRequest, Friendship } from '../../types';
import { CrownLogo } from '../common/CrownLogo';
import { formatChatPreviewText } from '../common/CustomStickers';
import { NotificationToastOverlay } from '../common/NotificationToastOverlay';
import { NotificationSettingsCard } from '../common/NotificationSettingsCard';
import { OwnerBadge } from '../common/OwnerBadge';
import { canViewProfilePhoto, isPermanentOwnerAccount } from '../../lib/privacyUtils';
import {
  IncomingToastAlert,
  BrowserPermissionState,
  getBrowserNotificationPermission,
  requestBrowserNotificationPermission,
  subscribeBrowserToWebPush,
  ensureAudioUnlocked,
  playMessageNotificationChime,
  triggerDeviceVibration,
  dispatchSystemNotification,
  getNotificationPrefs
} from '../../lib/notifications';
import {
  MessageSquare,
  X,
  UserPlus,
  AtSign,
  Lock,
  Clock,
  Check,
  Bell
} from 'lucide-react';

export const MessengerDashboard: React.FC = () => {
  const { user, userProfile, lockMessenger } = useAuth();
  const storedProfile = chatStore.getUserProfile();
  const currentUserId = user?.uid || storedProfile.uid || 'user_active';
  const currentUserName = userProfile?.displayName || storedProfile.displayName || user?.displayName || 'User';

  const [activeTab, setActiveTab] = useState<MessengerTab>('chats');
  const [conversations, setConversations] = useState<Conversation[]>(() =>
    chatStore.getConversations(currentUserId)
  );

  // Default to null so user first sees the complete WhatsApp Chat List with all details
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);

  // Friends & Requests state
  const [friends, setFriends] = useState<UserProfile[]>([]);
  const [pendingRequestsCount, setPendingRequestsCount] = useState(0);
  const [friendGateNotice, setFriendGateNotice] = useState<string | null>(null);

  // New Direct Chat modal state
  const [isNewChatModalOpen, setIsNewChatModalOpen] = useState(false);
  const [newChatNameInput, setNewChatNameInput] = useState('');
  const [newChatUsernameInput, setNewChatUsernameInput] = useState('');
  const [newChatGateInfo, setNewChatGateInfo] = useState<{
    message: string;
    targetMember?: UserProfile;
    incomingReqId?: string;
    isPendingOutgoing?: boolean;
  } | null>(null);

  // Settings function modal state (from sidebar Settings button)
  const [isSettingsModalOpen, setIsSettingsModalOpen] = useState(false);

  // Live toast notifications & cross-device OS permission prompt state
  const [toastAlerts, setToastAlerts] = useState<IncomingToastAlert[]>([]);
  const [notifPermission, setNotifPermission] = useState<BrowserPermissionState>(() =>
    getBrowserNotificationPermission()
  );
  const [notifPromptDismissed, setNotifPromptDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('errorex_notif_prompt_dismissed') === '1';
    } catch {
      return false;
    }
  });

  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const activeConversationIdRef = useRef(activeConversationId);
  activeConversationIdRef.current = activeConversationId;
  const activeGroupIdRef = useRef(activeGroupId);
  activeGroupIdRef.current = activeGroupId;
  const seenPendingReqIdsRef = useRef<Set<string> | null>(null);
  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const dismissToastAlert = (id: string) => {
    const timer = toastTimersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToastAlerts(prev => prev.filter(a => a.id !== id));
  };

  const pushToastAlert = (alert: IncomingToastAlert) => {
    setToastAlerts(prev => {
      const filtered = prev.filter(a => a.id !== alert.id);
      return [alert, ...filtered].slice(0, 3);
    });
    const existing = toastTimersRef.current.get(alert.id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      toastTimersRef.current.delete(alert.id);
      setToastAlerts(prev => prev.filter(a => a.id !== alert.id));
    }, 6500);
    toastTimersRef.current.set(alert.id, timer);
  };

  useEffect(() => {
    return () => {
      toastTimersRef.current.forEach(t => clearTimeout(t));
      toastTimersRef.current.clear();
    };
  }, []);

  // Sync browser notification permission & Web Push subscription when window regains focus
  useEffect(() => {
    ensureAudioUnlocked();
    const syncPerm = () => {
      const p = getBrowserNotificationPermission();
      setNotifPermission(p);
      if (p === 'granted' && currentUserId) {
        subscribeBrowserToWebPush(currentUserId).catch(() => {});
      }
    };
    syncPerm();
    window.addEventListener('focus', syncPerm);
    document.addEventListener('visibilitychange', syncPerm);
    return () => {
      window.removeEventListener('focus', syncPerm);
      document.removeEventListener('visibilitychange', syncPerm);
    };
  }, [currentUserId]);

  // Open specific conversation or group if user tapped a system notification
  useEffect(() => {
    const openFromNotification = (convId: string) => {
      if (!convId) return;
      chatStore.markAsRead(convId, currentUserId);
      const targetConv = chatStore.getConversations(currentUserId).find(c => c.id === convId);
      if (targetConv?.isGroup) {
        setActiveGroupId(convId);
        setActiveTab('status');
      } else {
        setActiveConversationId(convId);
        setActiveTab('chats');
      }
    };

    try {
      const pendingConv = localStorage.getItem('errorex_pending_open_conv');
      if (pendingConv) {
        localStorage.removeItem('errorex_pending_open_conv');
        openFromNotification(pendingConv);
      }
    } catch {
      // quiet
    }

    const handleCustomOpen = (e: Event) => {
      const detail = (e as CustomEvent<{ conversationId?: string; alertType?: string }>).detail;
      if (detail?.alertType === 'friend_request') {
        setActiveTab('requests');
      } else if (detail?.conversationId) {
        openFromNotification(detail.conversationId);
      }
    };

    window.addEventListener('errorex-open-conversation', handleCustomOpen);
    return () => window.removeEventListener('errorex-open-conversation', handleCustomOpen);
  }, [currentUserId]);

  // 1. Subscribe to chatStore updates for currentUserId (private isolation)
  useEffect(() => {
    const updateFromStore = () => {
      const convs = chatStore.getConversations(currentUserId);
      setConversations(convs);
    };

    updateFromStore();
    const unsub = chatStore.subscribe(updateFromStore);
    return () => unsub();
  }, [currentUserId]);

  // Ensure personal (You) self-chat & default Personal Group exist for the active account
  useEffect(() => {
    const activeProfile = userProfile || chatStore.getUserProfile();
    if (currentUserId && activeProfile) {
      const normalized = {
        ...activeProfile,
        uid: currentUserId,
        displayName: currentUserName || activeProfile.displayName || 'User'
      };
      chatStore.ensureSelfConversation(normalized);
      chatStore.ensurePersonalGroup(normalized);
    }
  }, [
    currentUserId,
    currentUserName,
    userProfile?.displayName,
    userProfile?.username,
    userProfile?.photoURL,
    userProfile?.bio,
    userProfile?.isPermanentOwner
  ]);

  // Reset active conversation, active group & seen requests when user changes
  useEffect(() => {
    setActiveConversationId(null);
    setActiveGroupId(null);
    seenPendingReqIdsRef.current = null;
  }, [currentUserId]);

  // Clear activeConversationId / activeGroupId if deleted, left, or removed remotely
  useEffect(() => {
    if (activeConversationId && !conversations.some(c => !c.isGroup && c.id === activeConversationId)) {
      setActiveConversationId(null);
    }
    if (activeGroupId && !conversations.some(c => c.isGroup && c.id === activeGroupId)) {
      setActiveGroupId(null);
    }
  }, [activeConversationId, activeGroupId, conversations]);

  // 2. Listen for pending incoming friend requests & fire complete alerts on new arrivals
  useEffect(() => {
    if (!currentUserId) return;
    try {
      const q = query(
        collection(db, 'friendRequests'),
        where('receiverId', '==', currentUserId),
        where('status', '==', 'pending')
      );
      const unsub = onSnapshot(q, snap => {
        setPendingRequestsCount(snap.size);

        const incomingIds = new Set<string>();
        const newReqs: FriendRequest[] = [];
        snap.forEach((d: any) => {
          const req = { id: d.id, ...(d.data() as Omit<FriendRequest, 'id'>) } as FriendRequest;
          incomingIds.add(req.id);
          if (seenPendingReqIdsRef.current && !seenPendingReqIdsRef.current.has(req.id)) {
            newReqs.push(req);
          }
        });

        if (seenPendingReqIdsRef.current === null) {
          seenPendingReqIdsRef.current = incomingIds;
          return;
        }
        seenPendingReqIdsRef.current = incomingIds;

        newReqs.forEach(req => {
          playMessageNotificationChime();
          triggerDeviceVibration();
          const senderName = req.senderName || 'New Member';
          const senderUsername = req.senderUsername || 'member';
          pushToastAlert({
            id: `req_${req.id}`,
            type: 'friend_request',
            senderName,
            senderUsername,
            senderPhoto: req.senderPhoto || null,
            previewText: `${senderName} (@${senderUsername}) sent you a friend request`,
            createdAt: req.createdAt || new Date().toISOString()
          });
          dispatchSystemNotification({
            title: `Friend Request · ${senderName}`,
            body: `@${senderUsername} wants to connect with you on ERROREX`,
            icon: req.senderPhoto || null,
            tag: `errorex-req-${req.id}`,
            type: 'friend_request',
            onClickFallback: () => setActiveTab('requests')
          });
        });
      });
      return () => unsub();
    } catch (e) {
      console.warn('Firestore friend requests listener:', e);
    }
  }, [currentUserId]);

  // 3. Load friends list for direct chat launch (local + Supabase fallback + Permanent Owner auto-friend)
  useEffect(() => {
    if (!currentUserId) return;
    let isMounted = true;

    const refreshFriends = async (snapDocs?: any[]) => {
      try {
        const friendIds: string[] = [];
        if (snapDocs) {
          snapDocs.forEach((d: any) => {
            const data = d.data() as any;
            const users = Array.isArray(data.users)
              ? (data.users as string[])
              : [data.user1Id, data.user2Id].filter(Boolean);
            const other = users.find(u => u !== currentUserId);
            if (other) friendIds.push(other);
          });
        } else {
          getCollectionData<Friendship>('friendships').forEach(f => {
            const users = Array.isArray(f.users) ? f.users : [f.user1Id, f.user2Id].filter(Boolean);
            if (users.includes(currentUserId)) {
              const other = users.find(u => u !== currentUserId);
              if (other) friendIds.push(other);
            }
          });
        }

        const uSnap = await getDocs(collection(db, 'userProfiles'));
        const allLocalProfiles: UserProfile[] = [];
        const profileMap = new Map<string, UserProfile>();
        uSnap.forEach((d: any) => {
          const pData = d.data() as UserProfile;
          const key = pData?.uid || d.id;
          if (!key) return;
          const normalized = { ...pData, uid: key };
          allLocalProfiles.push(normalized);
          if (friendIds.includes(d.id) || friendIds.includes(key)) {
            profileMap.set(key, normalized);
          }
        });

        // Always ensure permanent ERROREX Owner is automatically a friend of every existing & new user
        const ownerProfile = await ensurePermanentOwnerFriendship(currentUserId, allLocalProfiles);
        if (ownerProfile && ownerProfile.uid !== currentUserId) {
          profileMap.set(ownerProfile.uid, ownerProfile);
        }

        if (profileMap.size < friendIds.length) {
          await initSupabaseRuntime();
          if (isSupabaseConfigured) {
            const suUsers = await fetchSupabaseUserProfiles();
            suUsers.forEach(u => {
              if ((friendIds.includes(u.uid) || isPermanentOwnerAccount(u)) && u.uid !== currentUserId && !profileMap.has(u.uid)) {
                profileMap.set(u.uid, u);
              }
            });
          }
        }

        const sortedFriends = Array.from(profileMap.values()).sort((a, b) => {
          const aOwner = isPermanentOwnerAccount(a);
          const bOwner = isPermanentOwnerAccount(b);
          if (aOwner && !bOwner) return -1;
          if (!aOwner && bOwner) return 1;
          return (a.displayName || '').localeCompare(b.displayName || '');
        });

        if (isMounted) setFriends(sortedFriends);
      } catch (e) {
        console.warn('Friends load notice:', e);
      }
    };

    try {
      const q = query(
        collection(db, 'friendships'),
        where('users', 'array-contains', currentUserId)
      );
      const unsub = onSnapshot(q, snap => {
        void refreshFriends(snap.docs);
      });
      const unsubProfiles = onSnapshot(collection(db, 'userProfiles'), () => {
        void refreshFriends();
      });

      return () => {
        isMounted = false;
        unsub();
        unsubProfiles();
      };
    } catch (e) {
      console.warn('Firestore friendships listener:', e);
    }
  }, [currentUserId]);

  // Verify whether target user has an accepted friendship with currentUserId
  const isUserAcceptedFriend = (targetUid?: string, targetUsername?: string): boolean => {
    if (targetUid === 'vault_secure') return true;
    const cleanTargetUsername = targetUsername?.replace(/^@/, '').toLowerCase();

    if (targetUid && isPermanentOwnerAccount({ uid: targetUid })) {
      return true;
    }

    if (
      friends.some(
        f =>
          (targetUid && f.uid === targetUid) ||
          (cleanTargetUsername && f.username?.toLowerCase() === cleanTargetUsername)
      )
    ) {
      return true;
    }

    const allFriendships = getCollectionData<Friendship>('friendships');
    const allProfiles = getCollectionData<UserProfile>('userProfiles');

    const matchedProfile = allProfiles.find(
      p =>
        (targetUid && p.uid === targetUid) ||
        (cleanTargetUsername && p.username?.toLowerCase() === cleanTargetUsername)
    );
    if (matchedProfile && isPermanentOwnerAccount(matchedProfile)) {
      return true;
    }

    const resolvedUid = targetUid || matchedProfile?.uid;
    if (!resolvedUid) return false;
    return allFriendships.some(
      f => Array.isArray(f.users) && f.users.includes(currentUserId) && f.users.includes(resolvedUid)
    );
  };

  // Start direct conversation ONLY with an accepted friend (strict request -> accept -> message rule)
  const handleStartChatWithUser = async (
    targetUser: UserProfile | { displayName: string; uid?: string; username?: string; photoURL?: string; bio?: string }
  ) => {
    if (!isUserAcceptedFriend(targetUser.uid, targetUser.username)) {
      const msg = `Send a friend request first! You can only message ${targetUser.displayName} after they accept your request.`;
      setFriendGateNotice(msg);
      if (isNewChatModalOpen) {
        setNewChatGateInfo({ message: msg });
      } else {
        setActiveTab('directory');
      }
      return;
    }

    setFriendGateNotice(null);
    setNewChatGateInfo(null);

    const cleanTargetUsername = targetUser.username?.replace(/^@/, '').toLowerCase();
    const resolvedTargetUid =
      targetUser.uid ||
      friends.find(f => cleanTargetUsername && f.username?.toLowerCase() === cleanTargetUsername)?.uid ||
      getCollectionData<UserProfile>('userProfiles').find(
        p => p.uid !== currentUserId && cleanTargetUsername && p.username?.toLowerCase() === cleanTargetUsername
      )?.uid;

    const existing = conversations.find(
      c =>
        !c.isGroup &&
        ((resolvedTargetUid && c.participants.includes(resolvedTargetUid)) ||
          (cleanTargetUsername &&
            c.participantDetails &&
            Object.values(c.participantDetails).some(
              p => p.username?.toLowerCase() === cleanTargetUsername
            )))
    );

    if (existing) {
      setActiveConversationId(existing.id);
      setActiveTab('chats');
      setIsNewChatModalOpen(false);
      return;
    }

    if (resolvedTargetUid) {
      const remoteExisting = await chatStore.findExistingDirectConversation(currentUserId, resolvedTargetUid);
      if (remoteExisting) {
        setActiveConversationId(remoteExisting.id);
        setActiveTab('chats');
        setIsNewChatModalOpen(false);
        return;
      }
    }

    const newConv = chatStore.createConversation(
      targetUser.displayName,
      false,
      targetUser.username,
      targetUser.photoURL,
      targetUser.bio,
      currentUserId,
      {
        displayName: currentUserName,
        username: userProfile?.username || storedProfile.username || 'user',
        photoURL: userProfile?.photoURL || storedProfile.photoURL || ''
      },
      resolvedTargetUid
    );
    setActiveConversationId(newConv.id);
    setActiveTab('chats');
    setIsNewChatModalOpen(false);
  };

  // Look up registered member by name or username and enforce accepted friendship before opening chat
  const handleCreateCustomChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newChatNameInput.trim()) return;
    setNewChatGateInfo(null);

    const cleanName = newChatNameInput.trim();
    const customUsername = newChatUsernameInput.trim()
      ? newChatUsernameInput.trim().replace(/^@/, '').toLowerCase()
      : undefined;

    let matchedMember: UserProfile | undefined;
    try {
      const uSnap = await getDocs(collection(db, 'userProfiles'));
      const memberMap = new Map<string, UserProfile>();
      uSnap.forEach((d: any) => {
        const p = d.data() as UserProfile;
        if (p?.uid && !isLegacyTestAccount(p.uid, p.username, p.displayName)) {
          memberMap.set(p.uid, p);
        }
      });

      await initSupabaseRuntime();
      if (isSupabaseConfigured) {
        const suUsers = await fetchSupabaseUserProfiles();
        suUsers.forEach(p => {
          if (
            p?.uid &&
            !isLegacyTestAccount(p.uid, p.username, p.displayName) &&
            !memberMap.has(p.uid)
          ) {
            memberMap.set(p.uid, p);
          }
        });
      }

      const members = Array.from(memberMap.values());
      matchedMember = members.find(
        m =>
          m.uid !== currentUserId &&
          ((customUsername && m.username?.toLowerCase() === customUsername) ||
            m.displayName?.toLowerCase() === cleanName.toLowerCase())
      );
    } catch {
      // ignore lookup error
    }

    if (!matchedMember) {
      setNewChatGateInfo({
        message: 'No accepted friend found with that name or @username. Open Find Members to send a friend request first.'
      });
      return;
    }

    if (isUserAcceptedFriend(matchedMember.uid, matchedMember.username)) {
      handleStartChatWithUser(matchedMember);
      setNewChatNameInput('');
      setNewChatUsernameInput('');
      return;
    }

    const allReqs = getCollectionData<FriendRequest>('friendRequests');
    const outgoingPending = allReqs.find(
      r => r.senderId === currentUserId && r.receiverId === matchedMember!.uid && r.status === 'pending'
    );
    const incomingPending = allReqs.find(
      r => r.senderId === matchedMember!.uid && r.receiverId === currentUserId && r.status === 'pending'
    );

    if (incomingPending) {
      setNewChatGateInfo({
        message: `${matchedMember.displayName} (@${matchedMember.username}) sent you a friend request. Accept it first to start messaging.`,
        targetMember: matchedMember,
        incomingReqId: incomingPending.id
      });
    } else if (outgoingPending) {
      setNewChatGateInfo({
        message: `Friend request already sent to ${matchedMember.displayName}. You can message once they accept your request.`,
        targetMember: matchedMember,
        isPendingOutgoing: true
      });
    } else {
      setNewChatGateInfo({
        message: `You cannot message ${matchedMember.displayName} yet. Send a friend request and wait for acceptance first.`,
        targetMember: matchedMember
      });
    }
  };

  const handleSendRequestFromModal = async (targetMember: UserProfile) => {
    try {
      const res = await sendFriendRequestOnce({
        senderId: currentUserId,
        senderName: currentUserName,
        senderUsername: userProfile?.username || storedProfile.username || 'member',
        senderPhoto: userProfile?.photoURL || storedProfile.photoURL || '',
        receiverUser: targetMember
      });
      if (res.outcome === 'auto_accepted' || res.outcome === 'already_friends') {
        await handleStartChatWithUser(targetMember);
        setNewChatNameInput('');
        setNewChatUsernameInput('');
        return;
      }
      setNewChatGateInfo({
        message: `Friend request sent to ${targetMember.displayName}! Messaging unlocks once they accept.`,
        targetMember,
        isPendingOutgoing: true
      });
    } catch (err) {
      console.warn('Error sending friend request:', err);
    }
  };

  const handleAcceptRequestFromModal = async (reqId: string, targetMember: UserProfile) => {
    try {
      const allReqs = getCollectionData<FriendRequest>('friendRequests');
      const matchedReq = allReqs.find(r => r.id === reqId) || {
        id: reqId,
        senderId: targetMember.uid,
        senderName: targetMember.displayName,
        senderUsername: targetMember.username,
        senderPhoto: targetMember.photoURL || '',
        receiverId: currentUserId,
        status: 'pending' as const,
        createdAt: new Date().toISOString()
      };
      await acceptFriendRequestComplete(matchedReq, currentUserId, targetMember);
      await handleStartChatWithUser(targetMember);
      setNewChatNameInput('');
      setNewChatUsernameInput('');
    } catch (err) {
      console.warn('Error accepting friend request:', err);
    }
  };

  const handleOpenNewChatModal = () => {
    setNewChatGateInfo(null);
    setIsNewChatModalOpen(true);
  };

  const directConversations = conversations.filter(c => !c.isGroup);
  const groupConversations = conversations.filter(c => c.isGroup);
  const activeConversation = directConversations.find(c => c.id === activeConversationId);
  const contacts = chatStore.getContacts();
  const isMobileFullScreenChat =
    (activeTab === 'chats' && Boolean(activeConversationId)) ||
    (activeTab === 'status' && Boolean(activeGroupId));
  const unreadDirectTotal = directConversations.reduce((acc, c) => acc + (c.unreadCount || 0), 0);
  const unreadGroupsTotal = groupConversations.reduce((acc, c) => acc + (c.unreadCount || 0), 0);
  const unreadTotal = unreadDirectTotal + unreadGroupsTotal;
  const unreadConversations = conversations.filter(c => (c.unreadCount || 0) > 0);
  const totalAlertsCount = unreadTotal + pendingRequestsCount;

  // Sync browser tab title with live alert count (stealth Calculator disguise when tab is hidden)
  useEffect(() => {
    const syncTitle = () => {
      const prefs = getNotificationPrefs();
      const isHidden = typeof document !== 'undefined' && document.hidden;
      if (isHidden && prefs.stealthCalculatorMode) {
        document.title = 'Calculator';
        return;
      }
      const baseTitle = 'ERROREX';
      document.title = totalAlertsCount > 0 ? `(${totalAlertsCount}) ${baseTitle}` : baseTitle;
    };
    syncTitle();
    document.addEventListener('visibilitychange', syncTitle);
    return () => {
      document.removeEventListener('visibilitychange', syncTitle);
      document.title = 'ERROREX';
    };
  }, [totalAlertsCount]);

  // Complete Real-Time Incoming Message Notification Engine (Mobile, Tablet & Laptop)
  useEffect(() => {
    if (!currentUserId) return;

    const unsubIncoming = chatStore.subscribeIncomingMessages(({ message, conversation }) => {
      if (!conversation || conversation.isMuted || conversation.isBlocked) return;

      const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      const isFocused = typeof document !== 'undefined' && document.hasFocus();
      const isActivelyReadingThisChat =
        !isHidden &&
        isFocused &&
        ((activeTabRef.current === 'chats' &&
          activeConversationIdRef.current === message.conversationId) ||
          (activeTabRef.current === 'status' &&
            activeGroupIdRef.current === message.conversationId));

      if (isActivelyReadingThisChat) {
        return;
      }

      const prefs = getNotificationPrefs();
      const profiles = getCollectionData<UserProfile>('userProfiles');
      const savedContacts = chatStore.getContacts();
      const friendships = getCollectionData<Friendship>('friendships');
      const senderProfile = profiles.find(p => p.uid === message.senderId);
      const senderDetail = conversation.participantDetails?.[message.senderId];
      const senderUsername = senderProfile?.username || senderDetail?.username || '';
      const contactMatch = savedContacts.find(
        c =>
          c.id === message.senderId ||
          (senderUsername && c.username.toLowerCase() === senderUsername.toLowerCase())
      );

      const senderName =
        senderProfile?.displayName ||
        contactMatch?.name ||
        senderDetail?.displayName ||
        message.senderName ||
        'Private Contact';

      const allowPhoto = canViewProfilePhoto(
        currentUserId,
        message.senderId,
        senderUsername,
        senderProfile,
        senderDetail,
        savedContacts,
        friendships
      );
      const rawPhoto = senderProfile?.photoURL || contactMatch?.photoURL || senderDetail?.photoURL || null;
      const visiblePhoto = allowPhoto ? rawPhoto : null;

      const previewText =
        message.mediaType === 'image' && !message.text?.startsWith('[PHOTO_STICKER]')
          ? '📷 Sent a photo'
          : message.mediaType === 'video' && !message.text?.startsWith('[VIDEO_STICKER]')
          ? '🎥 Sent a video'
          : message.mediaType === 'audio'
          ? message.text?.startsWith('[ONCE_VOICE]')
            ? '① 1x Voice Memo'
            : '🎤 Voice Memo'
          : message.mediaType === 'file'
          ? '📎 Sent an attachment'
          : formatChatPreviewText(message.text);

      playMessageNotificationChime();
      triggerDeviceVibration();

      // Always display complete floating toast when user is inside Messenger on any screen/other chat
      pushToastAlert({
        id: `msg_${message.id}`,
        type: 'message',
        conversationId: message.conversationId,
        senderName,
        senderUsername,
        senderPhoto: visiblePhoto,
        previewText: prefs.showMessagePreview ? previewText : 'New encrypted message received',
        createdAt: message.createdAt,
        isGroup: conversation.isGroup,
        groupName: conversation.groupName
      });

      // Dispatch OS / Browser System Notification for Mobile, Tablet & Laptop
      const sysTitle = conversation.isGroup
        ? `${conversation.groupName || 'Group'} · ${senderName}`
        : senderName;

      dispatchSystemNotification({
        title: sysTitle,
        body: prefs.showMessagePreview ? previewText : 'You received a new encrypted message.',
        icon: visiblePhoto,
        tag: `errorex-msg-${message.conversationId}`,
        conversationId: message.conversationId,
        type: 'message',
        onClickFallback: () => {
          chatStore.markAsRead(message.conversationId, currentUserId);
          if (conversation.isGroup) {
            setActiveGroupId(message.conversationId);
            setActiveTab('status');
          } else {
            setActiveConversationId(message.conversationId);
            setActiveTab('chats');
          }
        }
      });
    });

    return () => unsubIncoming();
  }, [currentUserId]);

  return (
    <div className="h-[100dvh] w-full flex flex-col bg-[var(--bg-page)] text-[var(--text-main)] overflow-hidden relative font-sans transition-colors">
      {/* Top Header: Hidden on mobile when inside an active full-screen chat so ChatWindow header gets maximum height */}
      <header
        className={`w-full h-11 sm:h-13 border-b border-[var(--accent-border)] bg-[var(--bg-sidebar)]/95 backdrop-blur-md items-center justify-between px-2.5 sm:px-6 shrink-0 z-30 shadow-sm select-none ${
          isMobileFullScreenChat ? 'hidden md:flex' : 'flex'
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <CrownLogo size="sm" showWordmark={true} className="sm:scale-105 origin-left" />
          <span className="hidden sm:inline text-xs text-[var(--text-muted)] truncate">
            · Private Messenger
          </span>
        </div>

        {/* Desktop & Mobile Header Quick Controls + Unread Notification Bell */}
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab('notifications')}
            className={`relative w-8 h-8 sm:min-w-[40px] sm:min-h-[40px] sm:px-2.5 rounded-xl border flex items-center justify-center gap-1 cursor-pointer active:scale-95 transition-all ${
              activeTab === 'notifications' || totalAlertsCount > 0
                ? 'bg-[var(--accent-surface)] border-[var(--accent-primary)]/60 text-[var(--accent-primary)]'
                : 'bg-[var(--bg-card)] border-[var(--accent-border)] text-[var(--text-muted)] hover:text-[var(--accent-primary)]'
            }`}
            title="Message & Friend Notifications"
            aria-label={`Notifications (${totalAlertsCount} unread)`}
          >
            <Bell className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
            {totalAlertsCount > 0 && (
              <span className="px-1 py-0.5 rounded-full bg-[var(--accent-primary)] text-black text-[9px] sm:text-[10px] font-mono tabular-nums font-bold leading-none">
                {totalAlertsCount > 99 ? '99+' : totalAlertsCount}
              </span>
            )}
          </button>

          <div className="flex md:hidden items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={lockMessenger}
              className="h-8 py-1 px-2.5 rounded-xl bg-[var(--accent-surface)] border border-[var(--accent-border)] text-[11px] font-semibold text-[var(--accent-primary)] flex items-center gap-1 cursor-pointer active:scale-95 transition-transform whitespace-nowrap"
              title="Lock to Calculator"
            >
              <Lock className="w-3 h-3 shrink-0" />
              <span>Lock</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Workspace Area (Sidebar + Active View) */}
      <div className="flex-1 min-h-0 w-full flex overflow-hidden">
        {/* Desktop & Tablet Left Navigation */}
        <Sidebar
          activeTab={activeTab}
          onSelectTab={tab => {
            if (tab === 'status' && activeTab === 'status' && activeGroupId) {
              setActiveGroupId(null);
            }
            setActiveTab(tab);
          }}
          unreadMessagesCount={unreadDirectTotal}
          unreadGroupsCount={unreadGroupsTotal}
          pendingRequestsCount={pendingRequestsCount}
          onOpenSettingsModal={() => setIsSettingsModalOpen(true)}
        />

        {/* Content Container */}
        <div className="flex-1 min-w-0 h-full flex flex-col overflow-hidden">
        {notifPermission === 'default' && !notifPromptDismissed && !isMobileFullScreenChat && (
          <div className="px-2.5 sm:px-3.5 py-1 sm:py-1.5 bg-[var(--accent-surface)] border-b border-[var(--accent-border)] flex items-center justify-between gap-2 text-[11px] sm:text-xs shrink-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <Bell className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
              <span className="text-[10.5px] sm:text-xs font-medium text-[var(--text-main)] truncate">
                Enable alerts for live message notifications &amp; vibration.
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0 ml-auto">
              <button
                type="button"
                onClick={async () => {
                  const res = await requestBrowserNotificationPermission(currentUserId);
                  setNotifPermission(res);
                  if (res === 'granted') {
                    playMessageNotificationChime();
                    triggerDeviceVibration();
                    dispatchSystemNotification({
                      title: 'Calculator',
                      body: 'Calculation ready · 1',
                      tag: 'errorex-welcome-notif'
                    });
                  }
                }}
                className="min-h-[28px] sm:min-h-[34px] px-2.5 sm:px-3 py-1 rounded-lg gold-button-accent text-black font-bold text-[10px] sm:text-[11px] cursor-pointer whitespace-nowrap"
              >
                Enable Alerts
              </button>
              <button
                type="button"
                onClick={() => {
                  setNotifPromptDismissed(true);
                  try {
                    localStorage.setItem('errorex_notif_prompt_dismissed', '1');
                  } catch {
                    // quiet
                  }
                }}
                className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
                aria-label="Dismiss notification prompt"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
        {friendGateNotice && (
          <div className="px-3.5 py-2.5 bg-amber-500/10 border-b border-amber-500/30 flex items-center justify-between gap-2 text-xs text-amber-600 dark:text-amber-300 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <Lock className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate font-medium">{friendGateNotice}</span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setActiveTab('directory');
                  setFriendGateNotice(null);
                }}
                className="px-2.5 py-1 rounded-lg bg-[var(--accent-primary)] text-black font-bold text-[11px] cursor-pointer"
              >
                Find Members
              </button>
              <button
                type="button"
                onClick={() => setFriendGateNotice(null)}
                className="p-1 text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
                aria-label="Dismiss notice"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
        <div className="flex-1 min-h-0 min-w-0 w-full flex overflow-hidden">
        {/* Chats Tab: Split Screen */}
        {activeTab === 'chats' && (
          <div className="w-full h-full flex overflow-hidden">
            {/* Conversation list: on mobile, hidden if a chat is active */}
            <div
              className={`w-full md:w-72 lg:w-80 xl:w-96 h-full flex-col min-w-0 ${
                activeConversationId ? 'hidden md:flex' : 'flex'
              }`}
            >
              <ChatList
                conversations={directConversations}
                activeConversationId={activeConversationId}
                onSelectConversation={id => {
                  chatStore.markAsRead(id, currentUserId);
                  setActiveConversationId(id);
                }}
                onOpenNewChat={handleOpenNewChatModal}
                currentUserId={currentUserId}
              />
            </div>

            {/* Chat Window */}
            <div
              className={`flex-1 h-full flex-col min-w-0 ${
                activeConversationId ? 'flex' : 'hidden md:flex'
              }`}
            >
              {activeConversation ? (
                <ChatWindow
                  key={activeConversation.id}
                  conversation={activeConversation}
                  currentUserId={currentUserId}
                  currentUserName={currentUserName}
                  onCloseMobileChat={() => setActiveConversationId(null)}
                />
              ) : (
                <div className="flex-1 h-full flex flex-col items-center justify-center p-8 text-center text-neutral-500 bg-[var(--bg-window)] select-none transition-colors">
                  <CrownLogo size="lg" showWordmark={true} className="mb-4 opacity-50" />
                  <h2 className="text-sm font-semibold text-[var(--text-main)] tracking-wider uppercase mb-1">
                    ERROREX Encrypted Messenger
                  </h2>
                  <p className="text-xs text-[var(--text-muted)] max-w-sm leading-relaxed mb-6">
                    Select a conversation from the left to view messages and voice notes, or start a new private dialogue.
                  </p>
                  <button
                    onClick={handleOpenNewChatModal}
                    className="py-2.5 px-5 rounded-xl gold-button-accent text-xs font-semibold uppercase tracking-wider hover:gold-glow-sm transition-all cursor-pointer"
                  >
                    Start New Dialogue
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Unified Contacts Book & Social Circle View */}
        {(activeTab === 'contacts' ||
          activeTab === 'friends' ||
          activeTab === 'requests' ||
          activeTab === 'directory') && (
          <ContactsView
            currentUserId={currentUserId}
            currentUserProfile={userProfile}
            onStartChatWithUser={handleStartChatWithUser}
            initialSubTab={
              activeTab === 'directory'
                ? 'directory'
                : activeTab === 'requests'
                ? 'requests'
                : activeTab === 'friends'
                ? 'friends'
                : 'saved'
            }
          />
        )}

        {/* Status / Stories & Groups View */}
        {activeTab === 'status' && (
          <StatusView
            currentUserId={currentUserId}
            currentUserProfile={userProfile}
            activeGroupId={activeGroupId}
            onSelectGroupId={id => {
              if (id) chatStore.markAsRead(id, currentUserId);
              setActiveGroupId(id);
            }}
            friends={friends}
          />
        )}

        {/* ERROREX AI Multilingual Chat View */}
        {activeTab === 'errorex_ai' && (
          <ErrorexAiView />
        )}

        {/* Notifications View */}
        {activeTab === 'notifications' && (
          <div className="flex-1 h-full p-2.5 sm:p-6 pb-4 sm:pb-6 bg-[var(--bg-window)] overflow-y-auto">
            <div className="max-w-lg mx-auto space-y-3 sm:space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h1 className="text-sm sm:text-lg font-display font-bold gold-gradient-text flex items-center gap-1.5 sm:gap-2">
                  <Bell className="w-4 h-4 sm:w-5 sm:h-5 text-[var(--accent-primary)]" />
                  <span>Alerts & Unread Messages</span>
                </h1>
                {unreadConversations.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      unreadConversations.forEach(c => chatStore.markAsRead(c.id, currentUserId));
                    }}
                    className="px-3 py-1.5 rounded-xl bg-[var(--accent-surface)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-[11px] font-semibold text-[var(--accent-primary)] cursor-pointer"
                  >
                    Mark all read
                  </button>
                )}
              </div>

              <NotificationSettingsCard
                compact
                onTestToast={() =>
                  pushToastAlert({
                    id: `test_${Date.now()}`,
                    type: 'message',
                    senderName: 'ERROREX Alerts',
                    senderUsername: 'system',
                    previewText: 'Sample message notification — alerts work on Mobile, Tablet & Laptop!',
                    createdAt: new Date().toISOString()
                  })
                }
              />

              <div className="space-y-2.5">
                {pendingRequestsCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setActiveTab('requests')}
                    className="w-full p-4 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] cursor-pointer flex items-center justify-between shadow-sm text-left"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-10 h-10 rounded-full bg-[var(--accent-surface)] flex items-center justify-center text-[var(--accent-primary)] shrink-0">
                        <UserPlus className="w-5 h-5" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-[var(--text-main)]">Pending Friend Requests</p>
                        <p className="text-[11px] text-[var(--text-muted)]">
                          {pendingRequestsCount} request awaiting your approval.
                        </p>
                      </div>
                    </div>
                    <span className="text-xs font-bold text-[var(--accent-primary)] shrink-0">Review →</span>
                  </button>
                )}

                {unreadConversations.map(conv => {
                  const otherId = conv.participants.find(p => p !== currentUserId) || conv.participants[0];
                  const details = otherId ? conv.participantDetails?.[otherId] : undefined;
                  const chatName = conv.isGroup
                    ? conv.groupName || 'Group Conversation'
                    : details?.displayName || conv.groupName || 'Private Chat';
                  const chatPhoto = conv.isGroup ? conv.groupPhoto : details?.photoURL;

                  return (
                    <button
                      key={conv.id}
                      type="button"
                      onClick={() => {
                        chatStore.markAsRead(conv.id, currentUserId);
                        if (conv.isGroup) {
                          setActiveGroupId(conv.id);
                          setActiveTab('status');
                        } else {
                          setActiveConversationId(conv.id);
                          setActiveTab('chats');
                        }
                      }}
                      className="w-full p-3.5 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-primary)]/40 hover:border-[var(--accent-primary)] cursor-pointer flex items-center justify-between gap-3 shadow-sm text-left"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="relative w-10 h-10 rounded-full bg-[var(--accent-surface)] border border-[var(--accent-border)] flex items-center justify-center text-[var(--accent-primary)] font-bold text-xs shrink-0 overflow-hidden">
                          {chatPhoto ? (
                            <img src={chatPhoto} alt={chatName} className="w-full h-full object-cover" />
                          ) : (
                            chatName.slice(0, 1).toUpperCase()
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <p className="text-xs font-bold text-[var(--text-main)] truncate">{chatName}</p>
                            <span className="px-1.5 py-0.5 rounded-full bg-[var(--accent-primary)] text-black text-[10px] font-mono font-bold">
                              {conv.unreadCount} new
                            </span>
                          </div>
                          <p className="text-[11px] text-[var(--text-muted)] truncate mt-0.5">
                            {conv.lastMessageText ? formatChatPreviewText(conv.lastMessageText) : 'New message'}
                          </p>
                        </div>
                      </div>
                      <span className="text-xs font-bold text-[var(--accent-primary)] shrink-0">Open →</span>
                    </button>
                  );
                })}

                {pendingRequestsCount === 0 && unreadConversations.length === 0 && (
                  <div className="p-6 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] text-center text-[var(--text-muted)] text-xs">
                    All caught up — no unread messages or pending requests.
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Profile View (DP change, Name change, Bio change, Username locked) */}
        {activeTab === 'profile' && <ProfileView />}

        {/* Settings View (3 modes, 8 luxury colors, WhatsApp privacy, Secret PIN) */}
        {activeTab === 'settings' && <SettingsView />}
        </div>
        </div>
      </div>

      {/* Mobile Bottom Navigation Bar (hidden inside active chat so keyboard & chat get 100% height) */}
      {!isMobileFullScreenChat && (
        <MobileBottomNav
          activeTab={activeTab}
          onSelectTab={tab => {
            if (tab === 'status' && activeTab === 'status' && activeGroupId) {
              setActiveGroupId(null);
            }
            setActiveTab(tab);
          }}
          unreadMessagesCount={unreadDirectTotal}
          unreadGroupsCount={unreadGroupsTotal}
          pendingRequestsCount={pendingRequestsCount}
          onOpenSettingsModal={() => setIsSettingsModalOpen(true)}
        />
      )}

      {/* New Private Chat Modal (Native mobile bottom sheet -> centered dialog on sm+) */}
      {isNewChatModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/80 backdrop-blur-md"
          onClick={() => setIsNewChatModalOpen(false)}
        >
          <div
            className="w-full sm:max-w-md p-5 sm:p-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] rounded-t-3xl sm:rounded-3xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] gold-glow shadow-2xl flex flex-col space-y-4 max-h-[90dvh] overflow-y-auto"
            onClick={e => e.stopPropagation()}
          >
            <div className="w-10 h-1 rounded-full bg-neutral-400/40 mx-auto sm:hidden shrink-0" />
            <div className="flex items-center justify-between pb-2.5 border-b border-neutral-200 dark:border-white/5">
              <h2 className="text-sm font-display font-bold gold-gradient-text flex items-center gap-2">
                <MessageSquare className="w-4 h-4 text-[var(--accent-primary)]" />
                <span>Start New Private Chat</span>
              </h2>
              <button
                type="button"
                onClick={() => setIsNewChatModalOpen(false)}
                className="w-9 h-9 rounded-full bg-neutral-200/60 dark:bg-neutral-800/60 flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Direct Name and Username Input */}
            <form onSubmit={handleCreateCustomChat} className="space-y-3">
              <div>
                <label className="text-xs font-semibold text-[var(--text-muted)] block mb-1">
                  Contact Display Name
                </label>
                <input
                  type="text"
                  required
                  value={newChatNameInput}
                  onChange={e => setNewChatNameInput(e.target.value)}
                  placeholder="e.g. Sarah Connor, Dr. Vance..."
                  className="w-full px-3.5 py-2.5 text-base sm:text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] placeholder-neutral-500 focus:outline-none"
                  autoFocus
                />
              </div>

              <div>
                <label className="text-xs font-semibold text-[var(--text-muted)] block mb-1">
                  Unique Username (@handle)
                </label>
                <div className="relative">
                  <AtSign className="w-4 h-4 absolute left-3 top-3 sm:top-2.5 text-neutral-500" />
                  <input
                    type="text"
                    value={newChatUsernameInput}
                    onChange={e => setNewChatUsernameInput(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))}
                    placeholder="e.g. sarah_connor (optional)"
                    className="w-full pl-9 pr-3 py-2.5 text-base sm:text-xs font-mono rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] placeholder-neutral-500 focus:outline-none"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={!newChatNameInput.trim()}
                className="w-full min-h-[44px] py-2.5 rounded-xl gold-button-accent text-xs font-bold text-black uppercase tracking-wider disabled:opacity-50 hover:gold-glow-sm transition-all cursor-pointer"
              >
                Open Encrypted Dialogue
              </button>

              {newChatGateInfo && (
                <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-700 dark:text-amber-300 space-y-2.5">
                  <div className="flex items-start gap-2">
                    <Lock className="w-4 h-4 shrink-0 mt-0.5 text-[var(--accent-primary)]" />
                    <p className="leading-relaxed font-medium">{newChatGateInfo.message}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {newChatGateInfo.targetMember && newChatGateInfo.incomingReqId && (
                      <button
                        type="button"
                        onClick={() =>
                          handleAcceptRequestFromModal(
                            newChatGateInfo.incomingReqId!,
                            newChatGateInfo.targetMember!
                          )
                        }
                        className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-[11px] flex items-center gap-1 cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>Accept & Start Chat</span>
                      </button>
                    )}
                    {newChatGateInfo.targetMember &&
                      !newChatGateInfo.incomingReqId &&
                      !newChatGateInfo.isPendingOutgoing && (
                        <button
                          type="button"
                          onClick={() => handleSendRequestFromModal(newChatGateInfo.targetMember!)}
                          className="px-3 py-1.5 rounded-lg gold-button-accent text-black font-bold text-[11px] flex items-center gap-1 cursor-pointer"
                        >
                          <UserPlus className="w-3.5 h-3.5" />
                          <span>Send Friend Request</span>
                        </button>
                      )}
                    {newChatGateInfo.isPendingOutgoing && (
                      <span className="px-3 py-1.5 rounded-lg bg-amber-500/15 border border-amber-500/30 text-[11px] font-semibold flex items-center gap-1">
                        <Clock className="w-3.5 h-3.5" />
                        <span>Request Pending</span>
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setIsNewChatModalOpen(false);
                        setNewChatGateInfo(null);
                        setActiveTab('directory');
                      }}
                      className="px-3 py-1.5 rounded-lg bg-[var(--bg-card)] border border-[var(--accent-border)] text-[var(--text-main)] font-semibold text-[11px] cursor-pointer"
                    >
                      Go to Find Members
                    </button>
                  </div>
                </div>
              )}
            </form>

            {/* Accepted Friends & Saved Contacts List */}
            <div>
              <p className="text-[11px] font-semibold text-[var(--text-muted)] mb-2 flex items-center justify-between">
                <span>Accepted Friends (Ready to Chat):</span>
                <span className="text-[10px] font-mono text-[var(--accent-primary)]">{friends.length} friends</span>
              </p>
              <div className="max-h-48 overflow-y-auto space-y-1.5 scrollbar-none">
                {(() => {
                  const directoryProfiles = getCollectionData<UserProfile>('userProfiles');
                  const pinnedOwnerProfile = directoryProfiles.find(
                    p =>
                      p.uid !== currentUserId &&
                      isPermanentOwnerAccount(p) &&
                      !friends.some(f => f.uid === p.uid)
                  );
                  return (
                    <>
                      {pinnedOwnerProfile && (
                        <button
                          key={`owner_${pinnedOwnerProfile.uid}`}
                          type="button"
                          onClick={() => handleStartChatWithUser(pinnedOwnerProfile)}
                          className="w-full p-2.5 rounded-xl bg-[var(--accent-surface)]/45 border border-[var(--accent-primary)]/70 hover:border-[var(--accent-primary)] text-left flex items-center justify-between transition-colors cursor-pointer group"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className="w-8 h-8 rounded-full bg-[var(--accent-surface)] text-[var(--accent-primary)] flex items-center justify-center font-bold text-xs shrink-0 overflow-hidden">
                              {pinnedOwnerProfile.photoURL ? (
                                <img
                                  src={pinnedOwnerProfile.photoURL}
                                  alt={pinnedOwnerProfile.displayName}
                                  className="w-full h-full object-cover"
                                />
                              ) : (
                                (pinnedOwnerProfile.displayName || 'E').slice(0, 1).toUpperCase()
                              )}
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1 min-w-0">
                                <p className="text-xs font-bold text-[var(--text-main)] truncate">
                                  {pinnedOwnerProfile.displayName}
                                </p>
                                <OwnerBadge compact />
                              </div>
                              <p className="text-[10px] font-mono text-[var(--accent-primary)] truncate">
                                @{pinnedOwnerProfile.username} • Ready to Chat
                              </p>
                            </div>
                          </div>
                          <MessageSquare className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
                        </button>
                      )}
                      {friends.length === 0 ? (
                        <div className="p-3 rounded-xl bg-[var(--bg-card)] border border-[var(--accent-border)] text-center space-y-2">
                          <p className="text-[11px] text-[var(--text-muted)]">
                            No accepted friends yet. Send a friend request in Find Members and wait for approval before messaging.
                          </p>
                          <button
                            type="button"
                            onClick={() => {
                              setIsNewChatModalOpen(false);
                              setNewChatGateInfo(null);
                              setActiveTab('directory');
                            }}
                            className="px-3 py-1.5 rounded-lg gold-button-accent text-black font-bold text-[11px] inline-flex items-center gap-1.5 cursor-pointer"
                          >
                            <UserPlus className="w-3.5 h-3.5" />
                            <span>Find Members</span>
                          </button>
                        </div>
                      ) : (
                        friends.map(f => {
                          const isOwnerFriend = isPermanentOwnerAccount(f);
                          return (
                            <button
                              key={f.uid}
                              type="button"
                              onClick={() => handleStartChatWithUser(f)}
                              className={`w-full p-2.5 rounded-xl border hover:border-[var(--accent-primary)] text-left flex items-center justify-between transition-colors group cursor-pointer ${
                                isOwnerFriend
                                  ? 'bg-[var(--accent-surface)]/45 border-[var(--accent-primary)]/70'
                                  : 'bg-[var(--bg-card)] border-[var(--accent-border)]'
                              }`}
                            >
                              <div className="flex items-center gap-2.5 min-w-0">
                                <div className="w-8 h-8 rounded-full bg-[var(--accent-surface)] text-[var(--accent-primary)] flex items-center justify-center font-bold text-xs shrink-0 overflow-hidden">
                                  {f.photoURL ? (
                                    <img src={f.photoURL} alt={f.displayName} className="w-full h-full object-cover" />
                                  ) : (
                                    f.displayName.slice(0, 1).toUpperCase()
                                  )}
                                </div>
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1 min-w-0">
                                    <p className="text-xs font-bold text-[var(--text-main)] truncate">{f.displayName}</p>
                                    {isOwnerFriend && <OwnerBadge compact />}
                                  </div>
                                  <p className="text-[10px] font-mono text-[var(--accent-primary)] truncate">@{f.username}</p>
                                </div>
                              </div>
                              <MessageSquare className="w-4 h-4 text-neutral-400 group-hover:text-[var(--accent-primary)] shrink-0 transition-colors" />
                            </button>
                          );
                        })
                      )}
                    </>
                  );
                })()}

                {contacts
                  .filter(c => !isUserAcceptedFriend(undefined, c.username))
                  .map(c => {
                    const matched = getCollectionData<UserProfile>('userProfiles').find(
                      p => p.uid === c.id || (c.username && p.username?.toLowerCase() === c.username.toLowerCase())
                    );
                    const isOwnerContact = isPermanentOwnerAccount(matched);
                    return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() =>
                        handleStartChatWithUser({
                          displayName: c.name,
                          username: c.username,
                          photoURL: c.photoURL,
                          bio: c.bio
                        })
                      }
                      className="w-full p-2.5 rounded-xl bg-[var(--bg-card)]/60 border border-[var(--accent-border)]/60 text-left flex items-center justify-between transition-colors opacity-80 cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="w-8 h-8 rounded-full bg-[var(--accent-surface)] text-[var(--accent-primary)] flex items-center justify-center font-bold text-xs shrink-0 overflow-hidden">
                          {c.photoURL ? (
                            <img src={c.photoURL} alt={c.name} className="w-full h-full object-cover" />
                          ) : (
                            c.name.slice(0, 1).toUpperCase()
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1 min-w-0">
                            <p className="text-xs font-bold text-[var(--text-main)] truncate">{c.name}</p>
                            {isOwnerContact && <OwnerBadge compact />}
                          </div>
                          <p className="text-[10px] font-mono text-[var(--text-muted)] truncate">
                            @{c.username} • Request required
                          </p>
                        </div>
                      </div>
                      <Lock className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                    </button>
                    );
                  })}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Universal Settings Modal triggered by Sidebar / Header Settings button */}
      <SettingsModal
        isOpen={isSettingsModalOpen}
        onClose={() => setIsSettingsModalOpen(false)}
      />

      {/* Live Complete Notification Toast Overlay (Mobile, Tablet & Laptop) */}
      <NotificationToastOverlay
        alerts={toastAlerts}
        onDismissAlert={dismissToastAlert}
        onOpenAlert={alert => {
          dismissToastAlert(alert.id);
          if (alert.type === 'friend_request') {
            setActiveTab('requests');
          } else if (alert.conversationId) {
            chatStore.markAsRead(alert.conversationId, currentUserId);
            if (alert.isGroup) {
              setActiveGroupId(alert.conversationId);
              setActiveTab('status');
            } else {
              setActiveConversationId(alert.conversationId);
              setActiveTab('chats');
            }
          }
        }}
      />
    </div>
  );
};
