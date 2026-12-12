import React, { useState, useEffect, useRef } from 'react';
import {
  db,
  collection,
  query,
  orderBy,
  onSnapshot,
  addDoc,
  deleteDoc,
  doc,
  getCollectionData,
  hydrateStandaloneFromBackend
} from '../../lib/standaloneApi';
import { uploadMediaFile, apiFetch } from '../../lib/apiClient';
import { UserStatus, UserProfile, Friendship, Conversation } from '../../types';
import { GroupsView } from './GroupsView';
import { ChatWindow } from './ChatWindow';
import { OwnerBadge } from '../common/OwnerBadge';
import { chatStore } from '../../lib/chatStore';
import {
  canViewUserStatus,
  canViewProfilePhoto,
  isPermanentOwnerAccount
} from '../../lib/privacyUtils';
import {
  Plus,
  Trash2,
  ChevronLeft,
  ChevronRight,
  X,
  Sparkles,
  Camera,
  Type,
  Users
} from 'lucide-react';

interface StatusViewProps {
  currentUserId: string;
  currentUserProfile: UserProfile | null;
  onOpenGroupChat?: (conversationId: string) => void;
  activeGroupId?: string | null;
  onSelectGroupId?: (id: string | null) => void;
  friends?: UserProfile[];
}

export const StatusView: React.FC<StatusViewProps> = ({
  currentUserId,
  currentUserProfile,
  onOpenGroupChat,
  activeGroupId,
  onSelectGroupId,
  friends = []
}) => {
  const [activeSubTab, setActiveSubTab] = useState<'status' | 'groups'>('status');
  const [localGroupId, setLocalGroupId] = useState<string | null>(null);
  const [statuses, setStatuses] = useState<UserStatus[]>([]);
  const [groups, setGroups] = useState<Conversation[]>(() =>
    chatStore.getConversations(currentUserId).filter(c => c.isGroup)
  );
  const [activeStoryIndex, setActiveStoryIndex] = useState<number | null>(null);

  // Modal for new status
  const [isCreatingStatus, setIsCreatingStatus] = useState(false);
  const [statusType, setStatusType] = useState<'text' | 'image'>('text');
  const [statusText, setStatusText] = useState('');
  const [statusBgColor, setStatusBgColor] = useState('#18181B');
  const [mediaDataUrl, setMediaDataUrl] = useState<string | null>(null);
  const [statusMediaFile, setStatusMediaFile] = useState<File | null>(null);
  const [caption, setCaption] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [directoryProfiles, setDirectoryProfiles] = useState<UserProfile[]>(() =>
    getCollectionData<UserProfile>('userProfiles')
  );

  const fileInputRef = useRef<HTMLInputElement>(null);

  // Ensure the user's personal group is ready and stay synced with chatStore
  useEffect(() => {
    if (!currentUserId) return;
    chatStore.ensurePersonalGroup(currentUserProfile || { uid: currentUserId });
    const syncGroups = () => {
      const list = chatStore
        .getConversations(currentUserId)
        .filter(c => c.isGroup)
        .sort((a, b) => {
          const aPersonal = chatStore.isPersonalGroup(a, currentUserId);
          const bPersonal = chatStore.isPersonalGroup(b, currentUserId);
          if (aPersonal && !bPersonal) return -1;
          if (!aPersonal && bPersonal) return 1;
          return (
            new Date(b.lastMessageAt || b.updatedAt).getTime() -
            new Date(a.lastMessageAt || a.updatedAt).getTime()
          );
        });
      setGroups(list);
    };
    syncGroups();
    return chatStore.subscribe(syncGroups);
  }, [currentUserId, currentUserProfile?.uid, currentUserProfile?.displayName, currentUserProfile?.photoURL]);

  useEffect(() => {
    let isMounted = true;
    const hydrateDirectory = async () => {
      await hydrateStandaloneFromBackend(currentUserId).catch(() => {});
      const localList = getCollectionData<UserProfile>('userProfiles');
      try {
        const res = await apiFetch('/api/users');
        const contentType = res.headers.get('content-type') || '';
        if (res.ok && contentType.includes('application/json')) {
          const data = await res.json();
          if (Array.isArray(data.users)) {
            const byUid = new Map<string, UserProfile>();
            localList.forEach(p => {
              if (p?.uid) byUid.set(p.uid, p);
            });
            data.users.forEach((p: UserProfile) => {
              if (p?.uid && !byUid.has(p.uid)) byUid.set(p.uid, p);
            });
            if (isMounted) setDirectoryProfiles(Array.from(byUid.values()));
            return;
          }
        }
      } catch {
        // static hosting fallback
      }
      if (isMounted && localList.length > 0) {
        setDirectoryProfiles(localList);
      }
    };

    void hydrateDirectory();

    const unsubProfiles = onSnapshot(collection(db, 'userProfiles'), snap => {
      const list: UserProfile[] = [];
      snap.forEach((d: any) => list.push(d.data() as UserProfile));
      if (isMounted) setDirectoryProfiles(list);
    });
    return () => {
      isMounted = false;
      unsubProfiles();
    };
  }, [currentUserId]);

  // Load active 24-hour statuses
  useEffect(() => {
    const q = query(collection(db, 'statuses'), orderBy('createdAt', 'desc'));
    const unsub = onSnapshot(
      q,
      snap => {
        const nowIso = new Date().toISOString();
        const list: UserStatus[] = [];
        snap.forEach((d: any) => {
          const data = d.data() as UserStatus;
          // Filter 24h expiration
          if (data.expiresAt > nowIso) {
            list.push({ ...data, id: d.id });
          }
        });
        setStatuses(list);
      },
      err => {
        console.warn('Failed to subscribe statuses:', err);
      }
    );
    return () => unsub();
  }, []);

  // Handle file select
  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    if (mediaDataUrl && mediaDataUrl.startsWith('blob:')) {
      URL.revokeObjectURL(mediaDataUrl);
    }
    const previewUrl = URL.createObjectURL(file);
    setStatusMediaFile(file);
    setMediaDataUrl(previewUrl);
    setStatusType('image');
  };

  // Create Status
  const handlePublishStatus = async () => {
    if (statusType === 'text' && !statusText.trim()) return;
    if (statusType === 'image' && !statusMediaFile && !mediaDataUrl) return;

    setIsSubmitting(true);
    const now = new Date();
    const expires = new Date(now.getTime() + 24 * 60 * 60 * 1000); // 24 hours

    try {
      let uploadedMediaUrl = '';
      if (statusType === 'image' && statusMediaFile) {
        const uploaded = await uploadMediaFile(statusMediaFile, 'status');
        uploadedMediaUrl = uploaded.url;
      }

      await addDoc(collection(db, 'statuses'), {
        userId: currentUserId,
        userName: currentUserProfile?.displayName || 'Member',
        userPhoto: currentUserProfile?.photoURL || '',
        type: statusType,
        text: statusText.trim(),
        mediaUrl: uploadedMediaUrl,
        caption: caption.trim(),
        bgColor: statusBgColor,
        viewers: [],
        createdAt: now.toISOString(),
        expiresAt: expires.toISOString()
      });

      if (mediaDataUrl && mediaDataUrl.startsWith('blob:')) {
        URL.revokeObjectURL(mediaDataUrl);
      }

      // Reset
      setIsCreatingStatus(false);
      setStatusText('');
      setStatusMediaFile(null);
      setMediaDataUrl(null);
      setCaption('');
    } catch (err) {
      console.warn('Failed to publish status:', err);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Delete own status
  const handleDeleteStatus = async (statusId: string) => {
    try {
      await deleteDoc(doc(db, 'statuses', statusId));
      if (activeStoryIndex !== null) {
        setActiveStoryIndex(null);
      }
    } catch (err) {
      console.warn('Failed to delete status:', err);
    }
  };

  const savedContacts = chatStore.getContacts();
  const friendships = getCollectionData<Friendship>('friendships');

  const getOwnerProfile = (uid: string): UserProfile | undefined =>
    directoryProfiles.find(p => p.uid === uid) || friends.find(f => f.uid === uid);

  const myStatuses = statuses.filter(s => s.userId === currentUserId);
  const friendsStatuses = statuses
    .filter(s => {
      if (s.userId === currentUserId) return false;
      return canViewUserStatus(
        currentUserId,
        s.userId,
        getOwnerProfile(s.userId),
        savedContacts,
        friendships
      );
    })
    .sort((a, b) => {
      const aOwner = isPermanentOwnerAccount(getOwnerProfile(a.userId) || { uid: a.userId });
      const bOwner = isPermanentOwnerAccount(getOwnerProfile(b.userId) || { uid: b.userId });
      if (aOwner && !bOwner) return -1;
      if (!aOwner && bOwner) return 1;
      return 0;
    });
  const visibleStatuses = [...myStatuses, ...friendsStatuses];

  const resolvedGroupId = activeGroupId !== undefined ? activeGroupId : localGroupId;
  const activeGroupConv = resolvedGroupId
    ? groups.find(g => g.id === resolvedGroupId) ||
      chatStore.getConversations(currentUserId).find(g => g.isGroup && g.id === resolvedGroupId)
    : undefined;

  const handleOpenGroupInsideStatus = (groupId: string | null) => {
    if (groupId) {
      chatStore.markAsRead(groupId, currentUserId);
    }
    if (onSelectGroupId) {
      onSelectGroupId(groupId);
    } else {
      setLocalGroupId(groupId);
    }
    if (groupId && !onSelectGroupId) {
      onOpenGroupChat?.(groupId);
    }
  };

  const groupsUnreadTotal = groups.reduce((acc, g) => acc + (g.unreadCount || 0), 0);

  if (activeGroupConv) {
    return (
      <div className="flex-1 min-w-0 h-full flex flex-col bg-[var(--bg-window)] overflow-hidden">
        <ChatWindow
          key={activeGroupConv.id}
          conversation={activeGroupConv}
          currentUserId={currentUserId}
          currentUserName={currentUserProfile?.displayName || 'Member'}
          alwaysShowBackButton
          onCloseMobileChat={() => handleOpenGroupInsideStatus(null)}
        />
      </div>
    );
  }

  if (activeSubTab === 'groups') {
    return (
      <div className="flex-1 min-w-0 h-full flex flex-col bg-[var(--bg-window)] text-[var(--text-main)] select-none overflow-hidden transition-colors">
        <div className="w-full max-w-6xl mx-auto px-2.5 sm:px-5 md:px-6 pt-2.5 sm:pt-5 md:pt-6 shrink-0">
          {/* Sub-tab Navigation */}
          <div className="flex items-center gap-1.5 pb-2.5 border-b border-neutral-200 dark:border-white/5 overflow-x-auto scrollbar-none">
            <button
              type="button"
              onClick={() => setActiveSubTab('status')}
              className="min-h-[34px] sm:min-h-[40px] py-1.5 px-3 sm:px-4 rounded-xl text-[11px] sm:text-xs font-semibold flex items-center gap-1.5 border transition-all whitespace-nowrap shrink-0 text-[var(--text-muted)] hover:text-[var(--text-main)] border-transparent hover:bg-neutral-200/60 dark:hover:bg-neutral-900 cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Status Stories</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveSubTab('groups')}
              className="min-h-[34px] sm:min-h-[40px] py-1.5 px-3 sm:px-4 rounded-xl text-[11px] sm:text-xs font-semibold flex items-center gap-1.5 border transition-all whitespace-nowrap shrink-0 bg-[var(--accent-surface)] border-[var(--accent-primary)] text-[var(--accent-primary)] shadow-sm cursor-pointer"
            >
              <Users className="w-3.5 h-3.5" />
              <span>Groups{groups.length > 0 ? ` (${groups.length})` : ''}</span>
              {groupsUnreadTotal > 0 && (
                <span className="px-1.5 py-0.5 rounded-full bg-[var(--accent-primary)] text-black text-[9px] font-mono font-bold tabular-nums">
                  {groupsUnreadTotal}
                </span>
              )}
            </button>
          </div>
        </div>

        <GroupsView
          currentUserId={currentUserId}
          currentUserProfile={currentUserProfile}
          onOpenGroupChat={id => handleOpenGroupInsideStatus(id)}
          friends={friends}
        />
      </div>
    );
  }

  return (
    <div className="flex-1 min-w-0 h-full flex flex-col bg-[var(--bg-window)] text-[var(--text-main)] select-none p-2.5 sm:p-5 md:p-6 pb-4 sm:pb-6 overflow-y-auto transition-colors">
      <div className="w-full max-w-6xl mx-auto flex flex-col flex-1 min-w-0">
      {/* Sub-tab Navigation */}
      <div className="flex items-center gap-1.5 pb-2.5 sm:pb-4 mb-3 sm:mb-4 border-b border-neutral-200 dark:border-white/5 overflow-x-auto scrollbar-none shrink-0">
        <button
          type="button"
          onClick={() => setActiveSubTab('status')}
          className="min-h-[34px] sm:min-h-[40px] py-1.5 px-3 sm:px-4 rounded-xl text-[11px] sm:text-xs font-semibold flex items-center gap-1.5 border transition-all whitespace-nowrap shrink-0 bg-[var(--accent-surface)] border-[var(--accent-primary)] text-[var(--accent-primary)] shadow-sm cursor-pointer"
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span>Status Stories</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveSubTab('groups')}
          className="min-h-[34px] sm:min-h-[40px] py-1.5 px-3 sm:px-4 rounded-xl text-[11px] sm:text-xs font-semibold flex items-center gap-1.5 border transition-all whitespace-nowrap shrink-0 text-[var(--text-muted)] hover:text-[var(--text-main)] border-transparent hover:bg-neutral-200/60 dark:hover:bg-neutral-900 cursor-pointer"
        >
          <Users className="w-3.5 h-3.5" />
          <span>Groups{groups.length > 0 ? ` (${groups.length})` : ''}</span>
          {groupsUnreadTotal > 0 && (
            <span className="px-1.5 py-0.5 rounded-full bg-[var(--accent-primary)] text-black text-[9px] font-mono font-bold tabular-nums">
              {groupsUnreadTotal}
            </span>
          )}
        </button>
      </div>

      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-3 pb-3 sm:pb-4 border-b border-neutral-200 dark:border-white/5">
        <div className="min-w-0">
          <h1 className="text-sm sm:text-lg font-display font-bold gold-gradient-text">
            Status Stories
          </h1>
          <p className="text-[11px] sm:text-xs text-[var(--text-muted)]">
            Ephemeral 24-hour visual and text moments shared with friends.
          </p>
        </div>

        <button
          type="button"
          onClick={() => setIsCreatingStatus(true)}
          className="min-h-[34px] sm:min-h-[40px] py-1.5 sm:py-2 px-3 sm:px-4 rounded-xl gold-button-accent text-[11px] sm:text-xs font-bold text-black uppercase tracking-wider flex items-center justify-center gap-1.5 hover:gold-glow-sm w-full sm:w-auto shrink-0 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
          <span>Post Status</span>
        </button>
      </div>

      {/* Grid of Stories */}
      <div className="mt-4 sm:mt-6 space-y-5 sm:space-y-6">
        {/* My Status */}
        <div>
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] mb-3">
            My Status
          </h2>
          {myStatuses.length === 0 ? (
            <div
              onClick={() => setIsCreatingStatus(true)}
              className="p-4 max-w-sm rounded-2xl bg-[var(--bg-card)] border border-dashed border-[var(--accent-border)] hover:border-[var(--accent-primary)] cursor-pointer flex items-center gap-3 transition-colors shadow-sm"
            >
              <div className="w-12 h-12 rounded-full bg-[var(--accent-surface)] border border-[var(--accent-border)] flex items-center justify-center text-[var(--accent-primary)] shrink-0">
                <Plus className="w-5 h-5" />
              </div>
              <div>
                <p className="text-xs font-semibold text-[var(--text-main)]">Add to my status</p>
                <p className="text-[10px] text-[var(--text-muted)]">Disappears in 24 hours</p>
              </div>
            </div>
          ) : (
            <div className="flex gap-2.5 sm:gap-3 overflow-x-auto pb-2">
              {myStatuses.map((st, i) => (
                <div
                  key={st.id}
                  onClick={() => setActiveStoryIndex(i)}
                  className="w-24 h-36 sm:w-32 sm:h-48 rounded-2xl border-2 border-[var(--accent-primary)] overflow-hidden relative cursor-pointer shrink-0 gold-glow-sm"
                  style={{ backgroundColor: st.bgColor || '#18181B' }}
                >
                  {st.mediaUrl ? (
                    <img src={st.mediaUrl} alt="Status" className="w-full h-full object-cover" />
                  ) : (
                    <div className="p-2.5 sm:p-3 w-full h-full flex items-center justify-center text-center text-[11px] sm:text-xs text-white font-medium break-words">
                      {st.text}
                    </div>
                  )}
                  <div className="absolute top-2 left-2 text-[9px] sm:text-[10px] font-mono px-1.5 py-0.5 rounded bg-black/60 text-white">
                    You
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Personal & Friends Groups right inside Status */}
        <GroupsView
          embedded
          currentUserId={currentUserId}
          currentUserProfile={currentUserProfile}
          onOpenGroupChat={id => handleOpenGroupInsideStatus(id)}
          friends={friends}
        />

        {/* Friends' Statuses */}
        <div>
          <h2 className="text-xs font-semibold uppercase tracking-wider text-neutral-400 mb-3">
            Recent Updates
          </h2>
          {friendsStatuses.length === 0 ? (
            <p className="text-xs text-neutral-600">No updates from friends in the last 24 hours.</p>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-2.5 sm:gap-3">
              {friendsStatuses.map((st, idx) => {
                const ownerProfile = getOwnerProfile(st.userId);
                const isOwnerBadge = isPermanentOwnerAccount(ownerProfile || { uid: st.userId });
                return (
                  <div
                    key={st.id}
                    onClick={() => setActiveStoryIndex(myStatuses.length + idx)}
                    className={`h-40 sm:h-52 rounded-2xl border overflow-hidden relative cursor-pointer shadow-md transition-all group ${
                      isOwnerBadge
                        ? 'border-[var(--accent-primary)] ring-1 ring-[var(--accent-primary)]/40'
                        : 'border-[var(--accent-border)] hover:border-[var(--accent-primary)]'
                    }`}
                    style={{ backgroundColor: st.bgColor || '#18181B' }}
                  >
                    {st.mediaUrl ? (
                      <img src={st.mediaUrl} alt="Story" className="w-full h-full object-cover group-hover:scale-105 transition-transform" />
                    ) : (
                      <div className="p-2.5 sm:p-3 w-full h-full flex items-center justify-center text-center text-[11px] sm:text-xs text-white font-medium break-words">
                        {st.text}
                      </div>
                    )}
                    <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-transparent to-black/50 p-2 sm:p-2.5 flex flex-col justify-between">
                      <div className="flex flex-col items-start gap-1 min-w-0">
                        <span className="text-[10.5px] sm:text-[11px] font-bold text-white truncate max-w-full drop-shadow-sm">
                          {ownerProfile?.displayName || st.userName}
                        </span>
                        {isOwnerBadge && <OwnerBadge compact showPermanent />}
                      </div>
                      <span className="text-[9px] font-mono text-[var(--accent-primary)]">
                        {new Date(st.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      </div>

      {/* Story Viewer Modal */}
      {activeStoryIndex !== null && visibleStatuses[activeStoryIndex] && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/95 backdrop-blur-xl">
          {(() => {
            const current = visibleStatuses[activeStoryIndex];
            const ownerProfile = getOwnerProfile(current.userId);
            const isOwnerBadge = isPermanentOwnerAccount(ownerProfile || { uid: current.userId });
            const allowAvatar =
              current.userId === currentUserId ||
              canViewProfilePhoto(
                currentUserId,
                current.userId,
                ownerProfile?.username,
                ownerProfile,
                undefined,
                savedContacts,
                friendships
              );
            const authorAvatar = allowAvatar ? ownerProfile?.photoURL || current.userPhoto : '';
            const authorName = ownerProfile?.displayName || current.userName;
            return (
              <div
                className="relative w-full max-w-sm h-[82dvh] max-h-[600px] min-h-[380px] rounded-3xl border border-[var(--accent-border)] gold-glow flex flex-col justify-between overflow-hidden p-4"
                style={{ backgroundColor: current.bgColor || '#09090B' }}
              >
                {/* Header with progress */}
                <div className="z-10 flex items-center justify-between text-white">
                  <div className="flex items-center gap-2 min-w-0">
                    <div className="w-8 h-8 rounded-full bg-neutral-900 border border-[var(--accent-primary)] flex items-center justify-center font-bold text-xs text-[var(--accent-primary)] overflow-hidden shrink-0">
                      {authorAvatar ? (
                        <img src={authorAvatar} alt={authorName} className="w-full h-full object-cover" />
                      ) : (
                        authorName.slice(0, 1).toUpperCase()
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1 min-w-0">
                        <h3 className="text-xs font-bold truncate">{authorName}</h3>
                        {isOwnerBadge && <OwnerBadge compact showPermanent />}
                      </div>
                      <p className="text-[10px] text-neutral-400">
                        {new Date(current.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {current.userId === currentUserId && (
                      <button
                        type="button"
                        onClick={() => handleDeleteStatus(current.id)}
                        aria-label="Delete story"
                        className="w-10 h-10 rounded-xl bg-black/40 hover:bg-rose-950 flex items-center justify-center text-neutral-300 hover:text-rose-400"
                        title="Delete Story"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setActiveStoryIndex(null)}
                      aria-label="Close story"
                      className="w-10 h-10 rounded-xl bg-black/40 flex items-center justify-center text-neutral-300 hover:text-white"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {/* Content */}
                <div className="flex-1 flex items-center justify-center overflow-hidden my-4 relative">
                  {current.mediaUrl ? (
                    <img src={current.mediaUrl} alt="Story" className="max-h-full max-w-full object-contain rounded-xl" />
                  ) : (
                    <p className="text-lg font-medium text-white text-center px-4 leading-relaxed break-words">
                      {current.text}
                    </p>
                  )}
                </div>

                {/* Caption if image */}
                {current.caption && (
                  <p className="text-center text-xs text-neutral-300 bg-black/60 py-2 px-3 rounded-xl mb-2">
                    {current.caption}
                  </p>
                )}

                {/* Navigation arrows */}
                <div className="flex items-center justify-between text-white">
                  <button
                    type="button"
                    disabled={activeStoryIndex === 0}
                    onClick={() => setActiveStoryIndex(prev => (prev !== null ? prev - 1 : null))}
                    aria-label="Previous story"
                    className="w-10 h-10 rounded-full bg-black/50 hover:bg-black/80 flex items-center justify-center disabled:opacity-30"
                  >
                    <ChevronLeft className="w-5 h-5" />
                  </button>
                  <span className="text-[10px] font-mono tabular-nums text-neutral-400">
                    {activeStoryIndex + 1} of {visibleStatuses.length}
                  </span>
                  <button
                    type="button"
                    disabled={activeStoryIndex === visibleStatuses.length - 1}
                    onClick={() => setActiveStoryIndex(prev => (prev !== null ? prev + 1 : null))}
                    aria-label="Next story"
                    className="w-10 h-10 rounded-full bg-black/50 hover:bg-black/80 flex items-center justify-center disabled:opacity-30"
                  >
                    <ChevronRight className="w-5 h-5" />
                  </button>
                </div>
              </div>
            );
          })()}
        </div>
      )}

      {/* Create Status Modal */}
      {isCreatingStatus && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/85 backdrop-blur-md overflow-y-auto"
          onClick={() => setIsCreatingStatus(false)}
        >
          <div
            className="w-full sm:max-w-md max-h-[92dvh] overflow-y-auto p-5 sm:p-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] rounded-t-3xl sm:rounded-3xl bg-[var(--bg-sidebar)] border-t sm:border border-[var(--accent-border)] gold-glow shadow-2xl flex flex-col space-y-4 text-[var(--text-main)]"
            onClick={e => e.stopPropagation()}
          >
            <div className="sm:hidden w-10 h-1 rounded-full bg-neutral-400/40 mx-auto -mt-1" />

            <div className="flex items-center justify-between pb-2 border-b border-neutral-200 dark:border-white/5">
              <h2 className="text-sm font-display font-bold gold-gradient-text">
                Post 24-Hour Status
              </h2>
              <button
                type="button"
                onClick={() => setIsCreatingStatus(false)}
                aria-label="Close modal"
                className="w-9 h-9 rounded-full flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Type selector */}
            <div className="flex rounded-xl bg-[var(--bg-card)] p-1 border border-[var(--accent-border)]">
              <button
                type="button"
                onClick={() => setStatusType('text')}
                className={`flex-1 min-h-[38px] py-1.5 text-xs font-semibold rounded-lg flex items-center justify-center gap-1.5 transition-colors ${
                  statusType === 'text' ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--text-main)]' : 'text-[var(--text-muted)]'
                }`}
              >
                <Type className="w-3.5 h-3.5" />
                <span>Text Status</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setStatusType('image');
                  fileInputRef.current?.click();
                }}
                className={`flex-1 min-h-[38px] py-1.5 text-xs font-semibold rounded-lg flex items-center justify-center gap-1.5 transition-colors ${
                  statusType === 'image' ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--text-main)]' : 'text-[var(--text-muted)]'
                }`}
              >
                <Camera className="w-3.5 h-3.5" />
                <span>Photo Status</span>
              </button>
            </div>

            {/* Hidden file input */}
            <input
              type="file"
              ref={fileInputRef}
              onChange={handleFileSelect}
              accept="image/*"
              className="hidden"
            />

            {statusType === 'text' ? (
              <div className="space-y-3">
                <textarea
                  rows={4}
                  value={statusText}
                  onChange={e => setStatusText(e.target.value)}
                  placeholder="What's on your mind? (Encrypted story)"
                  className="w-full p-4 text-base sm:text-sm rounded-2xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
                />

                {/* Color pickers */}
                <div className="flex items-center flex-wrap gap-2">
                  <span className="text-xs text-[var(--text-muted)]">Background:</span>
                  {['#18181B', '#7C2D12', '#14532D', '#1E3A8A', '#581C87', '#831843'].map(color => (
                    <button
                      key={color}
                      type="button"
                      onClick={() => setStatusBgColor(color)}
                      aria-label={`Select color ${color}`}
                      className={`w-8 h-8 rounded-full border-2 transition-transform ${
                        statusBgColor === color ? 'scale-110 border-[var(--accent-primary)]' : 'border-transparent'
                      }`}
                      style={{ backgroundColor: color }}
                    />
                  ))}
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                {mediaDataUrl ? (
                  <div className="relative h-44 rounded-2xl overflow-hidden border border-[var(--accent-border)]">
                    <img src={mediaDataUrl} alt="Preview" className="w-full h-full object-cover" />
                    <button
                      type="button"
                      onClick={() => setMediaDataUrl(null)}
                      aria-label="Remove photo"
                      className="w-8 h-8 flex items-center justify-center absolute top-2 right-2 rounded-full bg-black/60 text-white"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="w-full h-36 rounded-2xl border-2 border-dashed border-[var(--accent-border)] hover:border-[var(--accent-primary)] flex flex-col items-center justify-center text-[var(--text-muted)] gap-2"
                  >
                    <Camera className="w-6 h-6 text-[var(--accent-primary)]" />
                    <span className="text-xs">Click to select photo</span>
                  </button>
                )}

                <input
                  type="text"
                  value={caption}
                  onChange={e => setCaption(e.target.value)}
                  placeholder="Add a caption..."
                  className="w-full px-4 py-2.5 text-base sm:text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
                />
              </div>
            )}

            <button
              type="button"
              onClick={handlePublishStatus}
              disabled={isSubmitting}
              className="w-full min-h-[44px] py-3 rounded-xl gold-button-accent text-xs font-bold text-black uppercase tracking-wider disabled:opacity-50"
            >
              {isSubmitting ? 'Publishing...' : 'Share Status'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
