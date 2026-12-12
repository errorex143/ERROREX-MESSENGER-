import React, { useState, useEffect, useRef } from 'react';
import { Conversation, Friendship, UserProfile } from '../../types';
import { chatStore } from '../../lib/chatStore';
import { getCollectionData, collection, onSnapshot } from '../../lib/standaloneApi';
import { isPermanentOwnerAccount } from '../../lib/privacyUtils';
import { formatChatPreviewText } from '../common/CustomStickers';
import { OwnerBadge } from '../common/OwnerBadge';
import { AvatarCropModal } from '../common/AvatarCropModal';
import { uploadDataUrlAsMedia } from '../../lib/apiClient';
import {
  Layers,
  Plus,
  Users,
  MessageSquare,
  X,
  Check,
  Lock,
  Globe,
  RefreshCw,
  Settings,
  Camera,
  Trash2,
  LogOut,
  UserPlus,
  Search
} from 'lucide-react';

interface GroupsViewProps {
  currentUserId: string;
  currentUserProfile: UserProfile | null;
  onOpenGroupChat: (conversationId: string) => void;
  friends: UserProfile[];
  initialOpenCreate?: boolean;
  onConsumeInitialCreate?: () => void;
  embedded?: boolean;
}

export const GroupsView: React.FC<GroupsViewProps> = ({
  currentUserId,
  currentUserProfile,
  onOpenGroupChat,
  friends,
  initialOpenCreate = false,
  onConsumeInitialCreate,
  embedded = false
}) => {
  const [groups, setGroups] = useState<Conversation[]>([]);
  const [publicGroups, setPublicGroups] = useState<Conversation[]>(() => chatStore.getPublicGroups());
  const [isRefreshingPublic, setIsRefreshingPublic] = useState(false);
  const [joiningGroupId, setJoiningGroupId] = useState<string | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [groupSearch, setGroupSearch] = useState('');
  const [directoryProfiles, setDirectoryProfiles] = useState<UserProfile[]>(() =>
    getCollectionData<UserProfile>('userProfiles')
  );
  const [storedFriendships, setStoredFriendships] = useState<Friendship[]>(() =>
    getCollectionData<Friendship>('friendships')
  );

  // Create group modal state
  const [isCreatingGroup, setIsCreatingGroup] = useState(false);
  const [createMode, setCreateMode] = useState<'personal' | 'friends'>('friends');
  const [groupVisibility, setGroupVisibility] = useState<'public' | 'private'>('private');
  const [groupName, setGroupName] = useState('');
  const [groupDescription, setGroupDescription] = useState('');
  const [groupPhoto, setGroupPhoto] = useState('');
  const [selectedFriendIds, setSelectedFriendIds] = useState<string[]>([]);
  const [createFriendSearch, setCreateFriendSearch] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [recentlyCreatedGroupId, setRecentlyCreatedGroupId] = useState<string | null>(null);

  // Edit / manage group modal state
  const [editingGroup, setEditingGroup] = useState<Conversation | null>(null);
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editPhoto, setEditPhoto] = useState('');
  const [editVisibility, setEditVisibility] = useState<'public' | 'private'>('private');
  const [editMemberIds, setEditMemberIds] = useState<string[]>([]);
  const [editFriendSearch, setEditFriendSearch] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Shared crop state ('create' | 'edit')
  const [cropTarget, setCropTarget] = useState<'create' | 'edit' | null>(null);
  const [cropSourceUrl, setCropSourceUrl] = useState<string | null>(null);
  const createPhotoInputRef = useRef<HTMLInputElement>(null);
  const editPhotoInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const unsubProfiles = onSnapshot(collection(null, 'userProfiles'), (snap: any) => {
      setDirectoryProfiles(snap.docs.map((d: any) => d.data() as UserProfile));
    });
    const unsubFriends = onSnapshot(collection(null, 'friendships'), (snap: any) => {
      setStoredFriendships(snap.docs.map((d: any) => d.data() as Friendship));
    });
    return () => {
      unsubProfiles();
      unsubFriends();
    };
  }, []);

  useEffect(() => {
    if (!currentUserId) return;
    chatStore.ensurePersonalGroup(currentUserProfile || { uid: currentUserId });
    chatStore.refreshPublicGroups().catch(() => {});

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
      setPublicGroups(chatStore.getPublicGroups());
    };

    syncGroups();
    return chatStore.subscribe(syncGroups);
  }, [currentUserId, currentUserProfile?.uid, currentUserProfile?.displayName, currentUserProfile?.photoURL]);

  // Build complete available friend choices (Friends prop + Friendships store + Permanent Owner ERROREX at top)
  const friendUidSet = new Set<string>();
  storedFriendships.forEach(f => {
    const users = Array.isArray(f.users) ? f.users : [f.user1Id, f.user2Id].filter(Boolean);
    if (users.includes(currentUserId)) {
      const other = users.find(u => u && u !== currentUserId);
      if (other) friendUidSet.add(other);
    }
  });

  const friendPoolMap = new Map<string, UserProfile>();
  friends.forEach(f => {
    if (f?.uid && f.uid !== currentUserId) friendPoolMap.set(f.uid, f);
  });
  directoryProfiles.forEach(p => {
    if (!p?.uid || p.uid === currentUserId) return;
    if ((friendUidSet.has(p.uid) || isPermanentOwnerAccount(p)) && !friendPoolMap.has(p.uid)) {
      friendPoolMap.set(p.uid, p);
    }
  });
  // Fallback from direct conversations if a friend profile isn't cached in directoryProfiles yet
  chatStore.getConversations(currentUserId).forEach(conv => {
    if (conv.isGroup) return;
    conv.participants.forEach(pid => {
      if (!pid || pid === currentUserId || !friendUidSet.has(pid) || friendPoolMap.has(pid)) return;
      const detail = conv.participantDetails?.[pid];
      if (detail) {
        friendPoolMap.set(pid, {
          uid: pid,
          email: '',
          displayName: detail.displayName || 'Friend',
          username: detail.username || 'friend',
          photoURL: detail.photoURL || '',
          bio: detail.bio || 'Available on ERROREX',
          isOnline: false,
          lastSeen: conv.updatedAt,
          createdAt: conv.createdAt,
          updatedAt: conv.updatedAt
        });
      }
    });
  });

  const availableFriends: UserProfile[] = Array.from(friendPoolMap.values()).sort((a, b) => {
    const aOwner = isPermanentOwnerAccount(a);
    const bOwner = isPermanentOwnerAccount(b);
    if (aOwner && !bOwner) return -1;
    if (!aOwner && bOwner) return 1;
    return (a.displayName || '').localeCompare(b.displayName || '');
  });

  const toggleSelectFriend = (uid: string) => {
    setSelectedFriendIds(prev =>
      prev.includes(uid) ? prev.filter(id => id !== uid) : [...prev, uid]
    );
  };

  const toggleEditMember = (uid: string) => {
    if (uid === currentUserId) return;
    setEditMemberIds(prev =>
      prev.includes(uid) ? prev.filter(id => id !== uid) : [...prev, uid]
    );
  };

  const handlePhotoFilePick = (
    e: React.ChangeEvent<HTMLInputElement>,
    target: 'create' | 'edit'
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onloadend = () => {
      setCropTarget(target);
      setCropSourceUrl(reader.result as string);
    };
  };

  const handleOpenCreateModal = (
    mode: 'personal' | 'friends' = 'friends',
    visibility: 'public' | 'private' = 'private'
  ) => {
    setCreateMode(mode);
    setGroupVisibility(mode === 'personal' ? 'private' : visibility);
    setGroupName(mode === 'personal' ? 'My Personal Group' : '');
    setGroupDescription(
      mode === 'personal'
        ? 'Private personal group · Save notes, media & invite friends anytime.'
        : ''
    );
    setGroupPhoto('');
    setSelectedFriendIds([]);
    setCreateFriendSearch('');
    setIsCreatingGroup(true);
  };

  useEffect(() => {
    if (initialOpenCreate) {
      handleOpenCreateModal('friends', 'private');
      onConsumeInitialCreate?.();
    }
  }, [initialOpenCreate, onConsumeInitialCreate]);

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!groupName.trim()) return;

    setIsSubmitting(true);
    try {
      const effectiveVisibility: 'public' | 'private' =
        createMode === 'personal' ? 'private' : groupVisibility;
      const chosenIds = createMode === 'personal' ? [] : selectedFriendIds;
      const chosenMembers = availableFriends.filter(f => chosenIds.includes(f.uid));
      const created = chatStore.createGroupConversation({
        groupName: groupName.trim(),
        groupDescription: groupDescription.trim(),
        groupPhoto,
        isPersonalGroup: effectiveVisibility === 'private' && createMode === 'personal',
        groupVisibility: effectiveVisibility,
        creatorId: currentUserId,
        creatorProfile: currentUserProfile,
        members: chosenMembers
      });

      setIsCreatingGroup(false);
      setGroupName('');
      setGroupDescription('');
      setGroupPhoto('');
      setGroupVisibility('private');
      setSelectedFriendIds([]);
      setGroupSearch('');
      setRecentlyCreatedGroupId(created.id);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleOpenEditModal = (grp: Conversation) => {
    setEditingGroup(grp);
    setEditName(grp.groupName || 'Group Conversation');
    setEditDescription(grp.groupDescription || '');
    setEditPhoto(grp.groupPhoto || '');
    setEditVisibility(grp.groupVisibility === 'public' ? 'public' : 'private');
    setEditMemberIds(grp.participants.filter(p => p !== currentUserId));
    setEditFriendSearch('');
    setConfirmDeleteId(null);
  };

  const handleSaveGroupEdits = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingGroup || !editName.trim()) return;

    const nextParticipants = Array.from(new Set([currentUserId, ...editMemberIds]));
    const nextDetails: Record<string, any> = {};

    const myProf = currentUserProfile || chatStore.getUserProfile();
    const actorName = myProf?.displayName || 'Admin';
    nextDetails[currentUserId] = {
      ...(editingGroup.participantDetails?.[currentUserId] || {}),
      displayName: actorName,
      username: myProf?.username || 'admin',
      photoURL: myProf?.photoURL || '',
      isPermanentOwner: isPermanentOwnerAccount(myProf)
    };

    nextParticipants.forEach(uid => {
      if (uid === currentUserId) return;
      const fromFriend = availableFriends.find(f => f.uid === uid) ||
        directoryProfiles.find(p => p.uid === uid);
      const prevDetail = editingGroup.participantDetails?.[uid];
      nextDetails[uid] = {
        ...(prevDetail || {}),
        displayName: fromFriend?.displayName || prevDetail?.displayName || 'Member',
        username: fromFriend?.username || prevDetail?.username || 'member',
        photoURL: fromFriend?.photoURL || prevDetail?.photoURL || '',
        bio: fromFriend?.bio || prevDetail?.bio || 'Available on ERROREX',
        isPermanentOwner: fromFriend
          ? isPermanentOwnerAccount(fromFriend)
          : prevDetail?.isPermanentOwner
      };
    });

    const trimmedName = editName.trim();
    const prevVisibility = editingGroup.groupVisibility === 'public' ? 'public' : 'private';
    const visibilityChanged = editVisibility !== prevVisibility;
    const nameChanged = trimmedName !== (editingGroup.groupName || '');
    const photoChanged = editPhoto !== (editingGroup.groupPhoto || '');
    const membersChanged =
      nextParticipants.length !== editingGroup.participants.length ||
      nextParticipants.some(p => !editingGroup.participants.includes(p));

    const systemNote = visibilityChanged
      ? `${actorName} set group privacy to ${
          editVisibility === 'public' ? 'Public (Anyone can join)' : 'Private (Added members only)'
        }`
      : nameChanged
      ? `${actorName} changed group name to "${trimmedName}"`
      : photoChanged
      ? `${actorName} updated the group DP`
      : membersChanged
      ? `${actorName} updated group members (${nextParticipants.length} total)`
      : undefined;

    chatStore.updateGroupConversation(editingGroup.id, {
      groupName: trimmedName,
      groupDescription: editDescription.trim(),
      groupPhoto: editPhoto,
      groupVisibility: editVisibility,
      isPersonalGroup: editVisibility === 'private' && nextParticipants.length <= 1,
      participants: nextParticipants,
      participantDetails: nextDetails,
      systemNote,
      actorName
    });

    setEditingGroup(null);
  };

  const handleRefreshPublicGroups = async () => {
    setIsRefreshingPublic(true);
    setJoinError(null);
    try {
      await chatStore.refreshPublicGroups();
      setPublicGroups(chatStore.getPublicGroups());
    } finally {
      setIsRefreshingPublic(false);
    }
  };

  const handleJoinPublicGroup = async (grp: Conversation) => {
    setJoiningGroupId(grp.id);
    setJoinError(null);
    try {
      const res = await chatStore.joinPublicGroup(
        grp.id,
        currentUserProfile || { uid: currentUserId }
      );
      if (!res.ok) {
        setJoinError(res.error || 'Could not join group.');
        return;
      }
      setRecentlyCreatedGroupId(grp.id);
      onOpenGroupChat(grp.id);
    } finally {
      setJoiningGroupId(null);
    }
  };

  const handleDeleteOrLeaveGroup = (grp: Conversation) => {
    const isAdminOrOwner =
      grp.ownerId === currentUserId ||
      (Array.isArray(grp.adminIds) && grp.adminIds.includes(currentUserId)) ||
      chatStore.isPersonalGroup(grp, currentUserId);

    if (isAdminOrOwner) {
      chatStore.deleteConversation(grp.id);
    } else {
      const myProf = currentUserProfile || chatStore.getUserProfile();
      chatStore.leaveGroupConversation(grp.id, currentUserId, myProf?.displayName);
    }
    setConfirmDeleteId(null);
    setEditingGroup(null);
  };

  const hasAnyPersonalGroup = groups.some(g => chatStore.isPersonalGroup(g, currentUserId));
  const queryLower = groupSearch.trim().toLowerCase();
  const filteredGroups = queryLower
    ? groups.filter(g => {
        return (
          (g.groupName || '').toLowerCase().includes(queryLower) ||
          (g.groupDescription || '').toLowerCase().includes(queryLower)
        );
      })
    : groups;
  const discoverablePublicGroups = publicGroups.filter(g => {
    if (!g.isGroup || g.groupVisibility !== 'public') return false;
    if (Array.isArray(g.participants) && g.participants.includes(currentUserId)) return false;
    if (!queryLower) return true;
    return (
      (g.groupName || '').toLowerCase().includes(queryLower) ||
      (g.groupDescription || '').toLowerCase().includes(queryLower)
    );
  });

  return (
    <div
      className={
        embedded
          ? 'w-full text-[var(--text-main)] select-none'
          : 'flex-1 min-w-0 h-full flex flex-col bg-[var(--bg-window)] text-[var(--text-main)] select-none p-2.5 sm:p-5 md:p-6 pb-4 sm:pb-6 overflow-y-auto transition-colors'
      }
    >
      <div className={embedded ? 'w-full flex flex-col min-w-0' : 'w-full max-w-6xl mx-auto flex flex-col flex-1 min-w-0'}>
        {/* Top Header */}
        <div
          className={
            embedded
              ? 'flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-2.5'
              : 'flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-3 sm:pb-4 border-b border-neutral-200 dark:border-white/5'
          }
        >
          <div className="min-w-0">
            {embedded ? (
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                <span>Personal &amp; Friends Groups ({groups.length})</span>
              </h2>
            ) : (
              <>
                <h1 className="text-sm sm:text-lg font-display font-bold gold-gradient-text flex items-center gap-1.5">
                  <Lock className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
                  <span>Personal &amp; Friends Groups</span>
                </h1>
                <p className="text-[11px] sm:text-xs text-[var(--text-muted)]">
                  Create a personal group or add friends with custom group name &amp; DP.
                </p>
              </>
            )}
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 w-full sm:w-auto shrink-0">
            {!hasAnyPersonalGroup && (
              <button
                type="button"
                onClick={() => {
                  const created = chatStore.ensurePersonalGroup(
                    currentUserProfile || { uid: currentUserId },
                    true
                  );
                  if (created) setRecentlyCreatedGroupId(created.id);
                }}
                className="min-h-[34px] sm:min-h-[38px] py-1 px-2.5 sm:px-3 rounded-xl bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[11px] sm:text-xs font-bold text-[var(--accent-primary)] flex items-center justify-center gap-1.5 cursor-pointer flex-1 sm:flex-none whitespace-nowrap"
              >
                <Lock className="w-3.5 h-3.5" />
                <span>Create My Personal Group</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => handleOpenCreateModal('friends')}
              className="min-h-[34px] sm:min-h-[38px] py-1.5 px-3 sm:px-3.5 rounded-xl gold-button-accent text-[11px] sm:text-xs font-bold text-black uppercase tracking-wider flex items-center justify-center gap-1.5 hover:gold-glow-sm flex-1 sm:flex-none shrink-0 cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
              <span>Create Group</span>
            </button>
          </div>
        </div>

        {/* Groups List */}
        <div className={embedded ? 'space-y-4' : 'mt-4 sm:mt-6 space-y-5'}>
          {(groups.length > 2 || publicGroups.length > 0) && (
            <div className="relative max-w-sm">
              <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
              <input
                type="text"
                value={groupSearch}
                onChange={e => setGroupSearch(e.target.value)}
                placeholder="Search my groups or public groups..."
                className="w-full pl-8 pr-3 py-2 text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
              />
            </div>
          )}

          {groups.length === 0 ? (
            <div className={`${embedded ? 'py-6' : 'py-12'} text-center text-neutral-500 space-y-3`}>
              <Layers className="w-9 h-9 mx-auto opacity-30 text-[var(--accent-primary)]" />
              <p className="text-xs">No groups joined yet. Create a Private or Public group, or join a Public group below.</p>
              <div className="flex items-center justify-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => handleOpenCreateModal('friends', 'private')}
                  className="px-4 py-2 rounded-xl gold-button-accent text-xs font-bold text-black cursor-pointer"
                >
                  Create Group
                </button>
              </div>
            </div>
          ) : filteredGroups.length === 0 ? (
            <p className="text-xs text-[var(--text-muted)] py-4 text-center">No joined groups match "{groupSearch}".</p>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5 sm:gap-3">
              {filteredGroups.map(grp => {
                const isPersonal = chatStore.isPersonalGroup(grp, currentUserId);
                const isPublic = grp.groupVisibility === 'public';
                const isSolo = grp.participants.length <= 1;
                const isAdminOrOwner =
                  grp.ownerId === currentUserId ||
                  (Array.isArray(grp.adminIds) && grp.adminIds.includes(currentUserId)) ||
                  isPersonal;
                const otherNames = grp.participants
                  .filter(pid => pid !== currentUserId)
                  .map(pid => {
                    const prof = directoryProfiles.find(p => p.uid === pid);
                    return prof?.displayName || grp.participantDetails?.[pid]?.displayName || 'Member';
                  });
                const membersLine = isSolo && !isPublic
                  ? 'Only You · Personal'
                  : `${grp.participants.length} ${grp.participants.length === 1 ? 'member' : 'members'}${
                      otherNames.length > 0
                        ? ` · You, ${otherNames.slice(0, 2).join(', ')}${otherNames.length > 2 ? ` +${otherNames.length - 2}` : ''}`
                        : ''
                    }`;

                const isNew = recentlyCreatedGroupId === grp.id;
                const unreadCount = grp.unreadCount || 0;

                return (
                  <div
                    key={grp.id}
                    className={`p-3.5 sm:p-4 rounded-2xl bg-[var(--bg-card)] border transition-all flex flex-col justify-between shadow-sm min-w-0 ${
                      isNew
                        ? 'border-[var(--accent-primary)] ring-2 ring-[var(--accent-primary)]/40'
                        : isPersonal
                        ? 'border-[var(--accent-primary)]/50 hover:border-[var(--accent-primary)]'
                        : 'border-[var(--accent-border)] hover:border-[var(--accent-primary)]'
                    }`}
                  >
                    <div className="flex items-start gap-3 min-w-0">
                      <div
                        onClick={() => onOpenGroupChat(grp.id)}
                        className="w-11 h-11 sm:w-12 sm:h-12 rounded-2xl bg-[var(--accent-surface)] border border-[var(--accent-border)] flex items-center justify-center text-[var(--accent-primary)] font-bold text-sm shrink-0 overflow-hidden cursor-pointer"
                      >
                        {grp.groupPhoto ? (
                          <img
                            src={grp.groupPhoto}
                            alt={grp.groupName || 'Group'}
                            className="w-full h-full object-cover"
                          />
                        ) : isPublic ? (
                          <Globe className="w-5 h-5" />
                        ) : isPersonal ? (
                          <Lock className="w-5 h-5" />
                        ) : (
                          <Users className="w-5 h-5" />
                        )}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-1.5 min-w-0">
                          <h2
                            onClick={() => onOpenGroupChat(grp.id)}
                            className="text-xs sm:text-sm font-bold text-[var(--text-main)] truncate cursor-pointer hover:text-[var(--accent-primary)]"
                          >
                            {grp.groupName || 'Personal Group'}
                          </h2>
                          {unreadCount > 0 && (
                            <span className="px-1.5 py-0.5 rounded-full bg-[var(--accent-primary)] text-black text-[9px] font-mono font-bold tabular-nums shrink-0">
                              {unreadCount > 99 ? '99+' : unreadCount}
                            </span>
                          )}
                        </div>
                        <p className="text-[10px] text-[var(--accent-primary)] font-mono mt-0.5 truncate tabular-nums flex items-center gap-1">
                          {isPublic ? (
                            <Globe className="w-2.5 h-2.5 text-emerald-400 shrink-0" />
                          ) : (
                            <Lock className="w-2.5 h-2.5 text-[var(--accent-primary)] shrink-0" />
                          )}
                          <span className={isPublic ? 'text-emerald-400 font-semibold shrink-0' : 'shrink-0'}>
                            {isPublic ? 'Public' : isPersonal ? 'Personal' : 'Private'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="truncate">{membersLine}</span>
                        </p>
                        {grp.groupDescription && (
                          <p className="text-[10.5px] text-[var(--text-muted)] line-clamp-1 mt-0.5">
                            {grp.groupDescription}
                          </p>
                        )}
                        <p className="text-[11px] text-[var(--text-muted)] truncate mt-1">
                          {grp.lastMessageText
                            ? formatChatPreviewText(grp.lastMessageText)
                            : 'No messages yet'}
                        </p>
                      </div>
                    </div>

                    <div className="mt-3 pt-2.5 border-t border-neutral-200 dark:border-white/5 flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1">
                        {isAdminOrOwner ? (
                          <button
                            type="button"
                            onClick={() => handleOpenEditModal(grp)}
                            className="min-h-[36px] px-2.5 py-1.5 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-[11px] font-semibold text-[var(--text-main)] flex items-center gap-1 cursor-pointer"
                            title="Group settings, privacy (Public/Private), name, DP & members"
                          >
                            <Settings className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                            <span>Settings</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleDeleteOrLeaveGroup(grp)}
                            className="min-h-[36px] px-2.5 py-1.5 rounded-xl bg-rose-950/20 border border-rose-500/30 hover:border-rose-500 text-[11px] font-semibold text-rose-400 flex items-center gap-1 cursor-pointer"
                            title="Leave this group"
                          >
                            <LogOut className="w-3.5 h-3.5" />
                            <span>Leave</span>
                          </button>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => onOpenGroupChat(grp.id)}
                        className="min-h-[36px] py-1.5 px-3 rounded-xl gold-button-accent text-[11px] font-bold text-black flex items-center gap-1.5 hover:gold-glow-sm cursor-pointer"
                      >
                        <MessageSquare className="w-3.5 h-3.5" />
                        <span>Open Chat</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Explore Public Groups (Anyone Can Join) */}
          <div className="pt-3 border-t border-neutral-200 dark:border-white/5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] flex items-center gap-1.5">
                  <Globe className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span>Public Groups · Anyone Can Join ({discoverablePublicGroups.length})</span>
                </h3>
              </div>
              <button
                type="button"
                onClick={handleRefreshPublicGroups}
                disabled={isRefreshingPublic}
                className="min-h-[32px] px-2.5 py-1 rounded-xl bg-[var(--bg-card)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-[11px] font-semibold text-[var(--text-main)] flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-60"
                title="Refresh public groups"
              >
                <RefreshCw className={`w-3 h-3 ${isRefreshingPublic ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>

            {joinError && (
              <p className="text-xs text-rose-400 bg-rose-950/25 border border-rose-500/30 rounded-xl px-3 py-2">
                {joinError}
              </p>
            )}

            {discoverablePublicGroups.length === 0 ? (
              <p className="text-[11px] text-[var(--text-muted)] py-2">
                {queryLower
                  ? `No public groups match "${groupSearch}".`
                  : 'No open public groups to join right now. Set any group setting to Public so anyone on ERROREX can join.'}
              </p>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5 sm:gap-3">
                {discoverablePublicGroups.map(pubGrp => {
                  const ownerDetail = pubGrp.ownerId ? pubGrp.participantDetails?.[pubGrp.ownerId] : undefined;
                  const ownerProf = pubGrp.ownerId
                    ? directoryProfiles.find(p => p.uid === pubGrp.ownerId)
                    : undefined;
                  const ownerName = ownerProf?.displayName || ownerDetail?.displayName || 'ERROREX Member';
                  const isJoining = joiningGroupId === pubGrp.id;
                  return (
                    <div
                      key={pubGrp.id}
                      className="p-3.5 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] hover:border-emerald-500/50 transition-all flex flex-col justify-between shadow-sm min-w-0"
                    >
                      <div className="flex items-start gap-3 min-w-0">
                        <div className="w-11 h-11 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400 font-bold text-sm shrink-0 overflow-hidden">
                          {pubGrp.groupPhoto ? (
                            <img
                              src={pubGrp.groupPhoto}
                              alt={pubGrp.groupName || 'Public Group'}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <Globe className="w-5 h-5" />
                          )}
                        </div>
                        <div className="flex-1 min-w-0">
                          <h4 className="text-xs sm:text-sm font-bold text-[var(--text-main)] truncate">
                            {pubGrp.groupName || 'Public Group'}
                          </h4>
                          <p className="text-[10px] font-mono text-emerald-400 mt-0.5 truncate tabular-nums">
                            Public · {pubGrp.participants.length} {pubGrp.participants.length === 1 ? 'member' : 'members'} · by {ownerName}
                          </p>
                          {pubGrp.groupDescription && (
                            <p className="text-[10.5px] text-[var(--text-muted)] line-clamp-2 mt-1">
                              {pubGrp.groupDescription}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="mt-3 pt-2.5 border-t border-neutral-200 dark:border-white/5 flex items-center justify-end">
                        <button
                          type="button"
                          disabled={isJoining}
                          onClick={() => handleJoinPublicGroup(pubGrp)}
                          className="w-full min-h-[38px] py-1.5 px-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60"
                        >
                          <Globe className="w-3.5 h-3.5" />
                          <span>{isJoining ? 'Joining...' : 'Join Public Group'}</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Create Personal / Friends / Public Group Modal */}
      {isCreatingGroup && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/85 backdrop-blur-md overflow-y-auto"
          onClick={() => setIsCreatingGroup(false)}
        >
          <form
            onSubmit={handleCreateGroup}
            onClick={e => e.stopPropagation()}
            className="w-full sm:max-w-md max-h-[92dvh] overflow-y-auto p-4 sm:p-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] rounded-t-3xl sm:rounded-3xl bg-[var(--bg-sidebar)] border-t sm:border border-[var(--accent-border)] gold-glow shadow-2xl flex flex-col space-y-3.5 text-[var(--text-main)]"
          >
            <div className="sm:hidden w-10 h-1 rounded-full bg-neutral-400/40 mx-auto -mt-1" />

            <div className="flex items-center justify-between pb-2 border-b border-neutral-200 dark:border-white/5">
              <h2 className="text-sm font-display font-bold gold-gradient-text">
                {createMode === 'personal'
                  ? 'Create Personal Group'
                  : groupVisibility === 'public'
                  ? 'Create Public Group'
                  : 'Create Private Group'}
              </h2>
              <button
                type="button"
                onClick={() => setIsCreatingGroup(false)}
                aria-label="Close modal"
                className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Mode Selector: Personal Solo vs Multi-Member Group */}
            <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-[var(--bg-card)] border border-[var(--accent-border)]">
              <button
                type="button"
                onClick={() => {
                  setCreateMode('personal');
                  setGroupVisibility('private');
                }}
                className={`min-h-[38px] py-1.5 px-2 rounded-lg text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                  createMode === 'personal'
                    ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--accent-primary)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
                }`}
              >
                <Lock className="w-3.5 h-3.5" />
                <span>Only Me (Personal)</span>
              </button>
              <button
                type="button"
                onClick={() => setCreateMode('friends')}
                className={`min-h-[38px] py-1.5 px-2 rounded-lg text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                  createMode === 'friends'
                    ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--accent-primary)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
                }`}
              >
                <Users className="w-3.5 h-3.5" />
                <span>Friends / Community</span>
              </button>
            </div>

            {/* Group Privacy Setting: Private vs Public */}
            <div className="p-2.5 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--text-main)]">
                  Group Access Setting
                </span>
                <span className="text-[10px] font-mono text-[var(--text-muted)]">
                  {groupVisibility === 'public' ? 'Anyone can join' : 'Only added members'}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)]">
                <button
                  type="button"
                  onClick={() => setGroupVisibility('private')}
                  className={`min-h-[36px] py-1.5 px-2 rounded-lg text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                    groupVisibility === 'private'
                      ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--accent-primary)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
                  }`}
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>Private (Personal)</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setGroupVisibility('public');
                    if (createMode === 'personal') setCreateMode('friends');
                  }}
                  className={`min-h-[36px] py-1.5 px-2 rounded-lg text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                    groupVisibility === 'public'
                      ? 'bg-emerald-500/15 border border-emerald-500 text-emerald-400'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
                  }`}
                >
                  <Globe className="w-3.5 h-3.5" />
                  <span>Public</span>
                </button>
              </div>
              <p className="text-[10.5px] text-[var(--text-muted)] leading-snug">
                {groupVisibility === 'public'
                  ? 'Public: Visible to all ERROREX users — anyone can join directly.'
                  : 'Private: Hidden from public search — only members you add can join.'}
              </p>
            </div>

            {/* Group Photo Uploader */}
            <div className="flex items-center gap-3 p-2.5 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)]">
              <input
                type="file"
                ref={createPhotoInputRef}
                onChange={e => handlePhotoFilePick(e, 'create')}
                accept="image/*"
                className="hidden"
              />
              <button
                type="button"
                onClick={() => createPhotoInputRef.current?.click()}
                className="relative w-12 h-12 rounded-2xl bg-[var(--accent-surface)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] flex items-center justify-center text-[var(--accent-primary)] overflow-hidden shrink-0 cursor-pointer"
                title="Set group DP photo"
              >
                {groupPhoto ? (
                  <img src={groupPhoto} alt="Group" className="w-full h-full object-cover" />
                ) : (
                  <Camera className="w-5 h-5" />
                )}
              </button>
              <div className="flex-1 min-w-0">
                <p className="text-xs font-semibold text-[var(--text-main)]">Group DP / Photo</p>
                <p className="text-[10px] text-[var(--text-muted)] truncate">
                  {groupPhoto ? 'Custom DP ready' : 'Set any custom group photo'}
                </p>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => createPhotoInputRef.current?.click()}
                  className="px-2.5 py-1.5 rounded-lg bg-[var(--accent-surface)] border border-[var(--accent-primary)]/40 text-[10.5px] font-bold text-[var(--accent-primary)] hover:border-[var(--accent-primary)] cursor-pointer"
                >
                  {groupPhoto ? 'Change' : 'Set DP'}
                </button>
                {groupPhoto && (
                  <button
                    type="button"
                    onClick={() => setGroupPhoto('')}
                    className="p-1.5 rounded-lg text-rose-400 hover:bg-rose-500/10 text-[10px] font-semibold cursor-pointer"
                  >
                    Remove
                  </button>
                )}
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-[var(--text-main)] mb-1">
                Group Name
              </label>
              <input
                type="text"
                required
                value={groupName}
                onChange={e => setGroupName(e.target.value)}
                placeholder={createMode === 'personal' ? 'e.g. My Personal Vault' : 'e.g. Private Circle'}
                className="w-full px-3.5 py-2 text-sm sm:text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[var(--text-main)] mb-1">
                Description / Bio <span className="text-[var(--text-muted)] font-normal">(optional)</span>
              </label>
              <input
                type="text"
                value={groupDescription}
                onChange={e => setGroupDescription(e.target.value)}
                placeholder="Notes, updates, or group purpose..."
                className="w-full px-3.5 py-2 text-sm sm:text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
              />
            </div>

            {/* Member selection when 'Invite Friends' mode is active */}
            {createMode === 'friends' && (
              <div>
                <label className="block text-xs font-medium text-[var(--text-main)] mb-1.5">
                  Select Members ({selectedFriendIds.length} selected)
                </label>
                {availableFriends.length > 0 && (
                  <div className="relative mb-2">
                    <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
                    <input
                      type="text"
                      value={createFriendSearch}
                      onChange={e => setCreateFriendSearch(e.target.value)}
                      placeholder="Search friend name or @username..."
                      className="w-full pl-8 pr-3 py-1.5 text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
                    />
                  </div>
                )}
                {availableFriends.length === 0 ? (
                  <p className="text-xs text-[var(--text-muted)] italic p-3 bg-[var(--bg-card)] border border-[var(--accent-border)] rounded-xl">
                    No friends added yet. You can create a Personal Group first and add friends later.
                  </p>
                ) : (
                  <div className="max-h-40 overflow-y-auto space-y-1.5 p-1">
                    {(() => {
                      const q = createFriendSearch.trim().toLowerCase();
                      const filteredCreateFriends = availableFriends.filter(f => {
                        if (!q) return true;
                        return (
                          (f.displayName || '').toLowerCase().includes(q) ||
                          (f.username || '').toLowerCase().includes(q)
                        );
                      });
                      if (filteredCreateFriends.length === 0) {
                        return (
                          <p className="text-[11px] text-[var(--text-muted)] text-center py-3">
                            No friends match &ldquo;{createFriendSearch.trim()}&rdquo;.
                          </p>
                        );
                      }
                      return filteredCreateFriends.map(f => {
                        const isSelected = selectedFriendIds.includes(f.uid);
                        const isOwnerFriend = isPermanentOwnerAccount(f);
                        return (
                          <div
                            key={f.uid}
                            onClick={() => toggleSelectFriend(f.uid)}
                            className={`p-2 rounded-xl border flex items-center justify-between cursor-pointer transition-colors ${
                              isSelected
                                ? 'bg-[var(--accent-surface)] border-[var(--accent-primary)]'
                                : 'bg-[var(--bg-card)] border-[var(--accent-border)] hover:border-[var(--accent-primary)]'
                            }`}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <div className="w-8 h-8 rounded-full bg-[var(--accent-surface)] flex items-center justify-center text-xs text-[var(--accent-primary)] font-bold shrink-0 overflow-hidden">
                                {f.photoURL ? (
                                  <img src={f.photoURL} alt={f.displayName} className="w-full h-full object-cover" />
                                ) : (
                                  f.displayName.slice(0, 1).toUpperCase()
                                )}
                              </div>
                              <div className="min-w-0">
                                <div className="flex items-center gap-1 min-w-0">
                                  <p className="text-xs font-medium text-[var(--text-main)] truncate">{f.displayName}</p>
                                  {isOwnerFriend && <OwnerBadge compact />}
                                </div>
                                <p className="text-[10px] font-mono text-[var(--accent-primary)] truncate">@{f.username}</p>
                              </div>
                            </div>
                            <div
                              className={`w-5 h-5 rounded flex items-center justify-center shrink-0 ${
                                isSelected ? 'bg-[var(--accent-primary)] text-black' : 'border border-[var(--accent-border)]'
                              }`}
                            >
                              {isSelected && <Check className="w-3.5 h-3.5 stroke-[3]" />}
                            </div>
                          </div>
                        );
                      });
                    })()}
                  </div>
                )}
              </div>
            )}

            <button
              type="submit"
              disabled={isSubmitting || !groupName.trim()}
              className="w-full min-h-[42px] py-2.5 rounded-xl gold-button-accent text-xs font-bold text-black uppercase tracking-wider disabled:opacity-50 cursor-pointer"
            >
              {isSubmitting ? 'Creating Group...' : createMode === 'personal' ? 'Create Personal Group' : 'Create Group'}
            </button>
          </form>
        </div>
      )}

      {/* Manage / Edit Group Modal */}
      {editingGroup && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/85 backdrop-blur-md overflow-y-auto"
          onClick={() => setEditingGroup(null)}
        >
          <form
            onSubmit={handleSaveGroupEdits}
            onClick={e => e.stopPropagation()}
            className="w-full sm:max-w-md max-h-[92dvh] overflow-y-auto p-4 sm:p-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] rounded-t-3xl sm:rounded-3xl bg-[var(--bg-sidebar)] border-t sm:border border-[var(--accent-border)] gold-glow shadow-2xl flex flex-col space-y-3.5 text-[var(--text-main)]"
          >
            <div className="sm:hidden w-10 h-1 rounded-full bg-neutral-400/40 mx-auto -mt-1" />

            <div className="flex items-center justify-between pb-2 border-b border-neutral-200 dark:border-white/5">
              <div className="flex items-center gap-2 min-w-0">
                <h2 className="text-sm font-display font-bold gold-gradient-text truncate">
                  Group Settings
                </h2>
                <span className={`text-[10.5px] font-mono font-semibold flex items-center gap-1 shrink-0 ${
                  editVisibility === 'public' ? 'text-emerald-400' : 'text-[var(--accent-primary)]'
                }`}>
                  {editVisibility === 'public' ? <Globe className="w-3 h-3" /> : <Lock className="w-3 h-3" />}
                  <span>{editVisibility === 'public' ? 'Public' : 'Private'}</span>
                </span>
              </div>
              <button
                type="button"
                onClick={() => setEditingGroup(null)}
                aria-label="Close modal"
                className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Edit Photo */}
            <div className="flex items-center gap-3 p-2.5 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)]">
              <input
                type="file"
                ref={editPhotoInputRef}
                onChange={e => handlePhotoFilePick(e, 'edit')}
                accept="image/*"
                className="hidden"
              />
              <button
                type="button"
                onClick={() => editPhotoInputRef.current?.click()}
                className="w-12 h-12 rounded-2xl bg-[var(--accent-surface)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] flex items-center justify-center text-[var(--accent-primary)] overflow-hidden shrink-0 cursor-pointer"
                title="Change group DP photo"
              >
                {editPhoto ? (
                  <img src={editPhoto} alt="Group" className="w-full h-full object-cover" />
                ) : (
                  <Camera className="w-5 h-5" />
                )}
              </button>
              <div className="flex-1 min-w-0">
                <p className="text-xs font-semibold text-[var(--text-main)]">Group DP / Photo</p>
                <p className="text-[10px] text-[var(--text-muted)] truncate">
                  Set or crop any custom group photo
                </p>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => editPhotoInputRef.current?.click()}
                  className="px-2.5 py-1.5 rounded-lg bg-[var(--accent-surface)] border border-[var(--accent-primary)]/40 text-[10.5px] font-bold text-[var(--accent-primary)] hover:border-[var(--accent-primary)] cursor-pointer"
                >
                  {editPhoto ? 'Change' : 'Set DP'}
                </button>
                {editPhoto && (
                  <button
                    type="button"
                    onClick={() => setEditPhoto('')}
                    className="p-1.5 rounded-lg text-rose-400 hover:bg-rose-500/10 text-[10px] font-semibold cursor-pointer"
                  >
                    Remove
                  </button>
                )}
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-[var(--text-main)] mb-1">
                Group Name
              </label>
              <input
                type="text"
                required
                value={editName}
                onChange={e => setEditName(e.target.value)}
                className="w-full px-3.5 py-2 text-sm sm:text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[var(--text-main)] mb-1">
                Group Description / Bio
              </label>
              <input
                type="text"
                value={editDescription}
                onChange={e => setEditDescription(e.target.value)}
                placeholder="Private notes, circle updates..."
                className="w-full px-3.5 py-2 text-sm sm:text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
              />
            </div>

            {/* Group Access Setting: Private vs Public */}
            <div className="p-2.5 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--text-main)]">
                  Group Access Setting
                </span>
                <span className="text-[10px] font-mono text-[var(--text-muted)]">
                  {editVisibility === 'public' ? 'Anyone can join' : 'Only added members'}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)]">
                <button
                  type="button"
                  onClick={() => setEditVisibility('private')}
                  className={`min-h-[36px] py-1.5 px-2 rounded-lg text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                    editVisibility === 'private'
                      ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--accent-primary)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
                  }`}
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>Private (Personal)</span>
                </button>
                <button
                  type="button"
                  onClick={() => setEditVisibility('public')}
                  className={`min-h-[36px] py-1.5 px-2 rounded-lg text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                    editVisibility === 'public'
                      ? 'bg-emerald-500/15 border border-emerald-500 text-emerald-400'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
                  }`}
                >
                  <Globe className="w-3.5 h-3.5" />
                  <span>Public</span>
                </button>
              </div>
              <p className="text-[10.5px] text-[var(--text-muted)] leading-snug">
                {editVisibility === 'public'
                  ? 'Public: Any ERROREX member can find and join this group.'
                  : 'Private: Only members added by admins can be in this group.'}
              </p>
            </div>

            {/* Add / Remove Members */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs font-medium text-[var(--text-main)] flex items-center gap-1">
                  <UserPlus className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                  <span>
                    Members ({editMemberIds.length === 0 ? 'Only You · Personal' : `${editMemberIds.length + 1} total`})
                  </span>
                </label>
                {editMemberIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setEditMemberIds([])}
                    className="text-[10.5px] font-semibold text-[var(--accent-primary)] hover:underline cursor-pointer"
                  >
                    Make Solo (Only Me)
                  </button>
                )}
              </div>

              {availableFriends.length > 0 && (
                <div className="relative mb-2">
                  <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
                  <input
                    type="text"
                    value={editFriendSearch}
                    onChange={e => setEditFriendSearch(e.target.value)}
                    placeholder="Search friend name or @username..."
                    className="w-full pl-8 pr-3 py-1.5 text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
                  />
                </div>
              )}

              {availableFriends.length === 0 ? (
                <p className="text-[11px] text-[var(--text-muted)] italic p-2.5 bg-[var(--bg-card)] border border-[var(--accent-border)] rounded-xl">
                  Only you are in this personal group.
                </p>
              ) : (
                <div className="max-h-40 overflow-y-auto space-y-1.5 p-1">
                  {(() => {
                    const q = editFriendSearch.trim().toLowerCase();
                    const filteredEditFriends = availableFriends.filter(f => {
                      if (!q) return true;
                      return (
                        (f.displayName || '').toLowerCase().includes(q) ||
                        (f.username || '').toLowerCase().includes(q)
                      );
                    });
                    if (filteredEditFriends.length === 0) {
                      return (
                        <p className="text-[11px] text-[var(--text-muted)] text-center py-3">
                          No friends match &ldquo;{editFriendSearch.trim()}&rdquo;.
                        </p>
                      );
                    }
                    return filteredEditFriends.map(f => {
                      const isMember = editMemberIds.includes(f.uid);
                      const isOwnerFriend = isPermanentOwnerAccount(f);
                      return (
                        <div
                          key={f.uid}
                          onClick={() => toggleEditMember(f.uid)}
                          className={`p-2 rounded-xl border flex items-center justify-between cursor-pointer transition-colors ${
                            isMember
                              ? 'bg-[var(--accent-surface)] border-[var(--accent-primary)]'
                              : 'bg-[var(--bg-card)] border-[var(--accent-border)] hover:border-[var(--accent-primary)]'
                          }`}
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <div className="w-7 h-7 rounded-full bg-[var(--accent-surface)] flex items-center justify-center text-[11px] text-[var(--accent-primary)] font-bold shrink-0 overflow-hidden">
                              {f.photoURL ? (
                                <img src={f.photoURL} alt={f.displayName} className="w-full h-full object-cover" />
                              ) : (
                                f.displayName.slice(0, 1).toUpperCase()
                              )}
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1 min-w-0">
                                <p className="text-xs font-medium text-[var(--text-main)] truncate">{f.displayName}</p>
                                {isOwnerFriend && <OwnerBadge compact />}
                              </div>
                              <p className="text-[10px] font-mono text-[var(--accent-primary)] truncate">@{f.username}</p>
                            </div>
                          </div>
                          <div
                            className={`w-5 h-5 rounded flex items-center justify-center shrink-0 ${
                              isMember ? 'bg-[var(--accent-primary)] text-black' : 'border border-[var(--accent-border)]'
                            }`}
                          >
                            {isMember && <Check className="w-3.5 h-3.5 stroke-[3]" />}
                          </div>
                        </div>
                      );
                    });
                  })()}
                </div>
              )}
            </div>

            {(() => {
              const isEditingAdminOrOwner =
                editingGroup.ownerId === currentUserId ||
                (Array.isArray(editingGroup.adminIds) && editingGroup.adminIds.includes(currentUserId)) ||
                chatStore.isPersonalGroup(editingGroup, currentUserId);
              return (
                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="submit"
                    disabled={!editName.trim()}
                    className="flex-1 min-h-[40px] py-2 rounded-xl gold-button-accent text-xs font-bold text-black uppercase tracking-wider disabled:opacity-50 cursor-pointer"
                  >
                    Save Changes
                  </button>

                  {confirmDeleteId === editingGroup.id ? (
                    <button
                      type="button"
                      onClick={() => handleDeleteOrLeaveGroup(editingGroup)}
                      className="min-h-[40px] px-3 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold flex items-center gap-1 cursor-pointer shrink-0"
                    >
                      {isEditingAdminOrOwner ? <Trash2 className="w-3.5 h-3.5" /> : <LogOut className="w-3.5 h-3.5" />}
                      <span>{isEditingAdminOrOwner ? 'Confirm Delete' : 'Confirm Leave'}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(editingGroup.id)}
                      className="min-h-[40px] px-3 py-2 rounded-xl bg-rose-950/30 border border-rose-500/40 text-rose-400 hover:bg-rose-950/50 text-xs font-semibold flex items-center gap-1 cursor-pointer shrink-0"
                      title="Delete or leave group"
                    >
                      {isEditingAdminOrOwner ? (
                        <>
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Delete</span>
                        </>
                      ) : (
                        <>
                          <LogOut className="w-3.5 h-3.5" />
                          <span>Leave</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
              );
            })()}
          </form>
        </div>
      )}

      {/* Crop Modal for Group Photo */}
      {cropSourceUrl && (
        <AvatarCropModal
          imageSrc={cropSourceUrl}
          title="Crop Group DP"
          confirmLabel="Apply Group DP"
          outputWidth={360}
          outputHeight={360}
          onCancel={() => {
            setCropSourceUrl(null);
            setCropTarget(null);
          }}
          onConfirm={async cropped => {
            const target = cropTarget;
            setCropSourceUrl(null);
            setCropTarget(null);
            try {
              const uploadedUrl = await uploadDataUrlAsMedia(cropped, 'group_dp.jpg', 'group');
              if (target === 'create') {
                setGroupPhoto(uploadedUrl);
              } else if (target === 'edit') {
                setEditPhoto(uploadedUrl);
              }
            } catch {
              // keep existing photo on upload failure
            }
          }}
        />
      )}
    </div>
  );
};
