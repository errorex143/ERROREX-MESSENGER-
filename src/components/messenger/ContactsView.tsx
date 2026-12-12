import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { ContactItem, FriendRequest, Friendship, UserProfile } from '../../types';
import { chatStore } from '../../lib/chatStore';
import { db, collection, onSnapshot, getCollectionData } from '../../lib/standaloneApi';
import { isUserCurrentlyOnline, formatLastSeenStatus } from '../../lib/userPresence';
import { uploadDataUrlAsMedia } from '../../lib/apiClient';
import { sendFriendRequestOnce, acceptFriendRequestComplete } from '../../lib/socialActions';
import {
  canViewLastSeen,
  canViewProfilePhoto,
  canViewBio,
  isPermanentOwnerAccount
} from '../../lib/privacyUtils';
import { AvatarPreviewModal, AvatarPreviewTarget } from '../common/AvatarPreviewModal';
import { AvatarCropModal } from '../common/AvatarCropModal';
import { OwnerBadge } from '../common/OwnerBadge';
import { FriendsView } from './FriendsView';
import {
  Search,
  UserPlus,
  MessageSquare,
  X,
  Check,
  Trash2,
  AtSign,
  User,
  FileText,
  Camera,
  Crop,
  Clock
} from 'lucide-react';

export type ContactsSubTab = 'saved' | 'friends' | 'requests' | 'directory';

interface ContactsViewProps {
  currentUserId: string;
  currentUserProfile: UserProfile | null;
  onStartChatWithUser: (
    targetUser: UserProfile | { displayName: string; uid?: string; username?: string; photoURL?: string; bio?: string }
  ) => void;
  initialSubTab?: ContactsSubTab;
}

export const ContactsView: React.FC<ContactsViewProps> = ({
  currentUserId,
  currentUserProfile,
  onStartChatWithUser,
  initialSubTab = 'saved'
}) => {
  const [subTab, setSubTab] = useState<ContactsSubTab>(initialSubTab);
  const [contacts, setContacts] = useState<ContactItem[]>(() => chatStore.getContacts());
  const [searchQuery, setSearchQuery] = useState('');
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [contactToDelete, setContactToDelete] = useState<{ id: string; name: string } | null>(null);
  const [busyOwnerIds, setBusyOwnerIds] = useState<Record<string, boolean>>({});
  const [circleCounts, setCircleCounts] = useState({
    friendsCount: 0,
    incomingCount: 0,
    membersCount: 0
  });

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

  const handleCountsChange = useCallback(
    (counts: { friendsCount: number; incomingCount: number; membersCount: number }) => {
      setCircleCounts(counts);
    },
    []
  );

  // New Contact form fields
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const [bio, setBio] = useState('Hey there! I am using ERROREX.');
  const [photoURL, setPhotoURL] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dpPreviewTarget, setDpPreviewTarget] = useState<AvatarPreviewTarget | null>(null);
  const [cropSourceUrl, setCropSourceUrl] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  // Subscribe to contact & social directory updates in real time
  const [liveProfiles, setLiveProfiles] = useState<UserProfile[]>(() =>
    getCollectionData<UserProfile>('userProfiles')
  );
  const [friendshipsList, setFriendshipsList] = useState<Friendship[]>(() =>
    getCollectionData<Friendship>('friendships')
  );
  const [friendRequestsList, setFriendRequestsList] = useState<FriendRequest[]>(() =>
    getCollectionData<FriendRequest>('friendRequests')
  );
  const [, setPresenceTick] = useState(0);

  useEffect(() => {
    setContacts(chatStore.getContacts());
    setLiveProfiles(getCollectionData<UserProfile>('userProfiles'));
    setFriendshipsList(getCollectionData<Friendship>('friendships'));
    setFriendRequestsList(getCollectionData<FriendRequest>('friendRequests'));

    const unsubStore = chatStore.subscribe(() => {
      setContacts(chatStore.getContacts());
      setLiveProfiles(getCollectionData<UserProfile>('userProfiles'));
    });
    const unsubProfiles = onSnapshot(collection(db, 'userProfiles'), snap => {
      const list: UserProfile[] = [];
      snap.forEach((d: any) => list.push(d.data() as UserProfile));
      setLiveProfiles(list);
    });
    const unsubFriendships = onSnapshot(collection(db, 'friendships'), snap => {
      const list: Friendship[] = [];
      snap.forEach((d: any) => list.push({ id: d.id, ...(d.data() as Omit<Friendship, 'id'>) }));
      setFriendshipsList(list);
    });
    const unsubReqs = onSnapshot(collection(db, 'friendRequests'), snap => {
      const list: FriendRequest[] = [];
      snap.forEach((d: any) => list.push({ id: d.id, ...(d.data() as Omit<FriendRequest, 'id'>) }));
      setFriendRequestsList(list);
    });
    const timer = setInterval(() => {
      setLiveProfiles(getCollectionData<UserProfile>('userProfiles'));
      setPresenceTick(t => t + 1);
    }, 15000);
    return () => {
      unsubStore();
      unsubProfiles();
      unsubFriendships();
      unsubReqs();
      clearInterval(timer);
    };
  }, []);

  const handlePhotoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onloadend = () => {
      setCropSourceUrl(reader.result as string);
    };
  };

  const handleAddContact = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError('Contact name is required.');
      return;
    }
    if (!username.trim()) {
      setError('Username is required.');
      return;
    }

    const cleanUsername = username.replace(/^@/, '').toLowerCase().trim();
    chatStore.addContact({
      name: name.trim(),
      username: cleanUsername,
      bio: bio.trim(),
      photoURL: photoURL || undefined
    });

    setNotice(`Contact @${cleanUsername} added successfully!`);
    setName('');
    setUsername('');
    setBio('Hey there! I am using ERROREX.');
    setPhotoURL('');
    setIsAddModalOpen(false);
    setSubTab('saved');
    setTimeout(() => setNotice(null), 3500);
  };

  const confirmDeleteContact = () => {
    if (!contactToDelete) return;
    chatStore.deleteContact(contactToDelete.id);
    setNotice(`${contactToDelete.name} removed from contacts.`);
    setContactToDelete(null);
    setTimeout(() => setNotice(null), 3000);
  };

  // Ensure official ERROREX OWNER is always visible to every user and pinned at #1 in Contacts
  const allSavedContacts = useMemo(() => {
    const ownerProfile = liveProfiles.find(
      p => p.uid !== currentUserId && isPermanentOwnerAccount(p)
    );

    const list: Array<ContactItem & { isOfficialPinnedOwner?: boolean }> = contacts.map(c => ({
      ...c
    }));

    if (ownerProfile) {
      const existingIdx = list.findIndex(
        c =>
          c.id === ownerProfile.uid ||
          (ownerProfile.username &&
            c.username?.toLowerCase() === ownerProfile.username.toLowerCase())
      );
      if (existingIdx === -1) {
        list.unshift({
          id: ownerProfile.uid,
          name: ownerProfile.displayName || 'ERROREX',
          username: ownerProfile.username || 'errorex',
          bio: ownerProfile.bio || 'Official ERROREX Owner',
          photoURL: ownerProfile.photoURL || undefined,
          isOnline: isUserCurrentlyOnline(ownerProfile),
          lastSeen: ownerProfile.lastSeen,
          createdAt: ownerProfile.createdAt || new Date().toISOString(),
          isOfficialPinnedOwner: true
        });
      } else {
        list[existingIdx] = {
          ...list[existingIdx],
          name: ownerProfile.displayName || list[existingIdx].name,
          photoURL: ownerProfile.photoURL || list[existingIdx].photoURL,
          bio: ownerProfile.bio || list[existingIdx].bio,
          lastSeen: ownerProfile.lastSeen || list[existingIdx].lastSeen,
          isOfficialPinnedOwner: true
        };
      }
    }

    // Always pin permanent Owner at index 0 (first)
    return list.sort((a, b) => {
      const matchA = liveProfiles.find(
        p =>
          p.uid === a.id ||
          (a.username && p.username?.toLowerCase() === a.username.replace(/^@/, '').toLowerCase())
      );
      const matchB = liveProfiles.find(
        p =>
          p.uid === b.id ||
          (b.username && p.username?.toLowerCase() === b.username.replace(/^@/, '').toLowerCase())
      );
      const aOwner = Boolean(a.isOfficialPinnedOwner || isPermanentOwnerAccount(matchA));
      const bOwner = Boolean(b.isOfficialPinnedOwner || isPermanentOwnerAccount(matchB));
      if (aOwner && !bOwner) return -1;
      if (!aOwner && bOwner) return 1;
      return 0;
    });
  }, [contacts, liveProfiles, currentUserId]);

  const filteredContacts = allSavedContacts.filter(
    c =>
      c.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      c.username.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (c.bio && c.bio.toLowerCase().includes(searchQuery.toLowerCase()))
  );

  const handleQuickSendRequest = async (targetProfile: UserProfile) => {
    if (busyOwnerIds[targetProfile.uid]) return;
    setBusyOwnerIds(prev => ({ ...prev, [targetProfile.uid]: true }));
    try {
      const res = await sendFriendRequestOnce({
        senderId: currentUserId,
        senderName: currentUserProfile?.displayName || 'User',
        senderUsername: currentUserProfile?.username || 'member',
        senderPhoto: currentUserProfile?.photoURL || '',
        receiverUser: targetProfile
      });
      if (res.outcome === 'auto_accepted' || res.outcome === 'already_friends') {
        setNotice(`You and ${targetProfile.displayName} are now connected!`);
      } else if (res.outcome === 'already_pending') {
        setNotice(`Friend request already sent to ${targetProfile.displayName}.`);
      } else {
        setNotice(`Friend request sent to ${targetProfile.displayName}!`);
      }
      setTimeout(() => setNotice(null), 3500);
    } finally {
      setBusyOwnerIds(prev => ({ ...prev, [targetProfile.uid]: false }));
    }
  };

  const handleQuickAcceptRequest = async (req: FriendRequest, targetProfile: UserProfile) => {
    if (busyOwnerIds[req.id]) return;
    setBusyOwnerIds(prev => ({ ...prev, [req.id]: true }));
    try {
      await acceptFriendRequestComplete(req, currentUserId, targetProfile);
      setNotice(`You are now friends with ${targetProfile.displayName}! Ready to chat.`);
      setTimeout(() => setNotice(null), 3500);
    } finally {
      setBusyOwnerIds(prev => ({ ...prev, [req.id]: false }));
    }
  };

  return (
    <div className="flex-1 min-w-0 h-full flex flex-col bg-[var(--bg-window)] text-[var(--text-main)] select-none p-2.5 sm:p-5 md:p-6 pb-4 sm:pb-6 overflow-y-auto transition-colors">
      <div className="w-full max-w-6xl mx-auto flex flex-col flex-1 min-w-0">
      {/* Unified Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2 sm:gap-4 pb-2.5 sm:pb-4 border-b border-neutral-200 dark:border-white/5">
        <div className="min-w-0">
          <h1 className="text-sm sm:text-lg font-display font-bold gold-gradient-text flex items-baseline gap-2 flex-wrap">
            <span>Contacts Book & Social Circle</span>
          </h1>
          <p className="text-[11px] sm:text-xs text-[var(--text-muted)]">
            Manage saved contacts, friends, friend requests, and member discovery in one place.
          </p>
        </div>

        <button
          type="button"
          onClick={() => setIsAddModalOpen(true)}
          className="min-h-[34px] sm:min-h-[40px] py-1.5 sm:py-2 px-3 sm:px-4 rounded-xl gold-button-accent text-[11px] sm:text-xs font-bold flex items-center justify-center gap-1.5 hover:gold-glow-sm transition-all w-full lg:w-auto shrink-0 cursor-pointer"
        >
          <UserPlus className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
          <span>Add New Contact</span>
        </button>
      </div>

      {/* Unified Sub-Tabs */}
      <div className="mt-2.5 flex items-center gap-1 p-1 bg-neutral-200/70 dark:bg-black/60 rounded-xl border border-neutral-300 dark:border-white/5 overflow-x-auto scrollbar-none w-full shrink-0">
        <button
          type="button"
          onClick={() => setSubTab('saved')}
          className={`min-h-[32px] sm:min-h-[38px] py-1.5 sm:py-2 px-2.5 sm:px-3 rounded-lg text-[11px] sm:text-xs font-semibold transition-all whitespace-nowrap shrink-0 flex-1 sm:flex-initial tabular-nums cursor-pointer ${
            subTab === 'saved'
              ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--text-main)] shadow-sm'
              : 'text-neutral-600 dark:text-neutral-400 hover:text-[var(--text-main)]'
          }`}
        >
          Saved Contacts ({allSavedContacts.length})
        </button>
        <button
          type="button"
          onClick={() => setSubTab('friends')}
          className={`min-h-[32px] sm:min-h-[38px] py-1.5 sm:py-2 px-2.5 sm:px-3 rounded-lg text-[11px] sm:text-xs font-semibold transition-all whitespace-nowrap shrink-0 flex-1 sm:flex-initial tabular-nums cursor-pointer ${
            subTab === 'friends'
              ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--text-main)] shadow-sm'
              : 'text-neutral-600 dark:text-neutral-400 hover:text-[var(--text-main)]'
          }`}
        >
          Friends{circleCounts.friendsCount > 0 ? ` (${circleCounts.friendsCount})` : ''}
        </button>
        <button
          type="button"
          onClick={() => setSubTab('requests')}
          className={`min-h-[32px] sm:min-h-[38px] py-1.5 sm:py-2 px-2.5 sm:px-3 rounded-lg text-[11px] sm:text-xs font-semibold transition-all relative whitespace-nowrap shrink-0 flex-1 sm:flex-initial tabular-nums cursor-pointer ${
            subTab === 'requests'
              ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--text-main)] shadow-sm'
              : 'text-neutral-600 dark:text-neutral-400 hover:text-[var(--text-main)]'
          }`}
        >
          <span>Requests</span>
          {circleCounts.incomingCount > 0 && (
            <span className="ml-1 px-1.5 py-0.5 rounded-full text-[9px] font-bold bg-[var(--accent-primary)] text-black">
              {circleCounts.incomingCount}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => setSubTab('directory')}
          className={`min-h-[32px] sm:min-h-[38px] py-1.5 sm:py-2 px-2.5 sm:px-3 rounded-lg text-[11px] sm:text-xs font-semibold transition-all whitespace-nowrap shrink-0 flex-1 sm:flex-initial tabular-nums cursor-pointer ${
            subTab === 'directory'
              ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--text-main)] shadow-sm'
              : 'text-neutral-600 dark:text-neutral-400 hover:text-[var(--text-main)]'
          }`}
        >
          Find Members{circleCounts.membersCount > 0 ? ` (${circleCounts.membersCount})` : ''}
        </button>
      </div>

      {notice && (
        <div className="my-3 p-3 rounded-xl bg-emerald-950/40 border border-emerald-500/40 text-emerald-300 text-xs flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 min-w-0">
            <Check className="w-4 h-4 text-emerald-400 shrink-0" />
            <span className="truncate">{notice}</span>
          </span>
          <button type="button" onClick={() => setNotice(null)} className="text-neutral-400 hover:text-white shrink-0">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Keep FriendsView mounted inside Contacts Book so live badges stay synced and transitions are instant */}
      <div className={subTab === 'saved' ? 'hidden' : 'flex-1 flex flex-col min-w-0'}>
        <FriendsView
          embedded
          externalSubTab={subTab === 'saved' ? 'friends' : subTab}
          currentUserId={currentUserId}
          currentUserProfile={currentUserProfile}
          onStartChatWithUser={onStartChatWithUser}
          onCountsChange={handleCountsChange}
        />
      </div>

      {subTab === 'saved' && (
        <>
          {/* Search Bar */}
          <div className="mt-2.5 mb-2.5 sm:mt-4 sm:mb-4 relative w-full sm:max-w-md">
            <Search className="w-3.5 h-3.5 sm:w-4 sm:h-4 absolute left-3 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder="Search by name, @username, or status..."
              className="w-full min-h-[34px] sm:min-h-[40px] pl-9 pr-3 py-1.5 sm:py-2 text-[12.5px] sm:text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] placeholder-neutral-500 focus:outline-none transition-colors"
            />
          </div>

          {/* Contacts List */}
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2 sm:gap-3">
            {filteredContacts.length === 0 ? (
              <div className="col-span-full py-16 text-center text-neutral-500">
                <User className="w-10 h-10 mx-auto mb-2 opacity-30 text-[var(--accent-primary)]" />
                <p className="text-xs">No saved contacts match your query.</p>
                <div className="mt-3 flex items-center justify-center gap-3 flex-wrap">
                  <button
                    type="button"
                    onClick={() => setIsAddModalOpen(true)}
                    className="text-xs text-[var(--accent-primary)] hover:underline cursor-pointer"
                  >
                    Add a new contact
                  </button>
                  <span className="text-neutral-600">·</span>
                  <button
                    type="button"
                    onClick={() => setSubTab('directory')}
                    className="text-xs text-[var(--accent-primary)] hover:underline cursor-pointer"
                  >
                    Browse Find Members
                  </button>
                </div>
              </div>
            ) : (
              filteredContacts.map(contact => {
                const matchedProfile = liveProfiles.find(
                  p =>
                    p.uid === contact.id ||
                    (contact.username &&
                      p.username?.toLowerCase() === contact.username.replace(/^@/, '').toLowerCase())
                );
                const isContactOwner = Boolean(
                  contact.isOfficialPinnedOwner || isPermanentOwnerAccount(matchedProfile)
                );
                const allowPhoto = matchedProfile
                  ? canViewProfilePhoto(
                      currentUserId,
                      matchedProfile.uid,
                      matchedProfile.username,
                      matchedProfile,
                      undefined,
                      contacts,
                      friendshipsList
                    )
                  : true;
                const allowBio = matchedProfile
                  ? canViewBio(
                      currentUserId,
                      matchedProfile.uid,
                      matchedProfile.username,
                      matchedProfile,
                      undefined,
                      contacts,
                      friendshipsList
                    )
                  : true;
                const allowOnline = matchedProfile
                  ? canViewLastSeen(
                      currentUserId,
                      matchedProfile.uid,
                      matchedProfile.username,
                      matchedProfile,
                      undefined,
                      contacts,
                      friendshipsList
                    )
                  : true;
                const contactOnline = allowOnline
                  ? matchedProfile
                    ? isUserCurrentlyOnline(matchedProfile)
                    : Boolean(contact.isOnline)
                  : false;
                const contactLastSeen = matchedProfile?.lastSeen || contact.lastSeen || null;
                const visiblePhoto = allowPhoto ? (matchedProfile?.photoURL || contact.photoURL) : undefined;
                const visibleBio = allowBio ? (matchedProfile?.bio || contact.bio || 'Encrypted contact') : null;

                const isAlreadyFriend = isContactOwner
                  ? true
                  : matchedProfile
                  ? friendshipsList.some(f => {
                      const pair = Array.isArray(f.users) ? f.users : [f.user1Id, f.user2Id];
                      return pair.includes(currentUserId) && pair.includes(matchedProfile.uid);
                    })
                  : true;
                const incomingReq = matchedProfile
                  ? friendRequestsList.find(
                      r =>
                        r.senderId === matchedProfile.uid &&
                        r.receiverId === currentUserId &&
                        r.status === 'pending'
                    )
                  : undefined;
                const outgoingReq = matchedProfile
                  ? friendRequestsList.find(
                      r =>
                        r.senderId === currentUserId &&
                        r.receiverId === matchedProfile.uid &&
                        r.status === 'pending'
                    )
                  : undefined;

                return (
                <div
                  key={contact.id}
                  className={`p-2.5 sm:p-3.5 rounded-xl sm:rounded-2xl flex items-center justify-between gap-2 transition-all shadow-sm group min-w-0 border ${
                    isContactOwner
                      ? 'bg-[var(--accent-surface)]/45 border-[var(--accent-primary)]/70 hover:border-[var(--accent-primary)]'
                      : 'bg-[var(--bg-card)] border-[var(--accent-border)] hover:border-[var(--accent-primary)]'
                  }`}
                >
                  <div className="flex items-center gap-2.5 sm:gap-3 min-w-0 flex-1">
                    {/* Contact DP (Click to view full size) */}
                    <button
                      type="button"
                      onClick={() =>
                        setDpPreviewTarget({
                          displayName: contact.name,
                          username: contact.username,
                          photoURL: visiblePhoto || null,
                          bio: visibleBio,
                          isOnline: contactOnline,
                          lastSeen: contactLastSeen,
                          showOnlineStatus: allowOnline,
                          photoHiddenByPrivacy: !allowPhoto,
                          bioHiddenByPrivacy: !allowBio,
                          isPermanentOwner: isContactOwner
                        })
                      }
                      className="relative shrink-0 cursor-pointer hover:scale-105 transition-transform"
                      title="Tap to view DP & Bio"
                    >
                      <div className="w-9 h-9 sm:w-11 sm:h-11 rounded-full bg-neutral-200 dark:bg-neutral-900 border border-[var(--accent-border)] hover:border-[var(--accent-primary)] flex items-center justify-center text-[var(--accent-primary)] font-bold text-xs sm:text-sm shrink-0 overflow-hidden shadow-inner">
                        {visiblePhoto ? (
                          <img src={visiblePhoto} alt={contact.name} className="w-full h-full object-cover" />
                        ) : (
                          contact.name.slice(0, 1).toUpperCase()
                        )}
                      </div>
                      {allowOnline && (
                        <span
                          title={contactOnline ? 'Online' : formatLastSeenStatus(contactLastSeen)}
                          className={`w-2.5 h-2.5 rounded-full border-2 border-[var(--bg-card)] absolute bottom-0 right-0 ${
                            contactOnline ? 'bg-emerald-500' : 'bg-neutral-500'
                          }`}
                        />
                      )}
                    </button>

                    {/* Details */}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1 min-w-0">
                        <h3 className="text-[12px] sm:text-xs font-bold text-[var(--text-main)] truncate">
                          {contact.name}
                        </h3>
                        {isContactOwner && <OwnerBadge compact />}
                      </div>
                      <p className="text-[10.5px] sm:text-[11px] font-mono text-[var(--accent-primary)] truncate">
                        @{contact.username}
                      </p>
                      {visibleBio ? (
                        <p className="text-[10px] text-[var(--text-muted)] line-clamp-1 sm:line-clamp-2 break-words mt-0.5 leading-snug">
                          {visibleBio}
                        </p>
                      ) : (
                        <p className="text-[10px] text-neutral-500 italic truncate mt-0.5">
                          Bio hidden by privacy
                        </p>
                      )}
                      {allowOnline && (matchedProfile || contactLastSeen) && (
                        <span className="text-[9px] text-neutral-500 dark:text-neutral-400 flex items-center gap-1 mt-0.5 font-mono">
                          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${contactOnline ? 'bg-emerald-500' : 'bg-neutral-500'}`} />
                          <span className={contactOnline ? 'text-emerald-600 dark:text-emerald-400 font-semibold' : ''}>
                            {contactOnline ? 'Online' : formatLastSeenStatus(contactLastSeen)}
                          </span>
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Action Buttons */}
                  <div className="flex items-center gap-1 shrink-0">
                    {isAlreadyFriend || !matchedProfile ? (
                      <button
                        type="button"
                        onClick={() =>
                          onStartChatWithUser(
                            matchedProfile || {
                              displayName: contact.name,
                              username: contact.username,
                              photoURL: contact.photoURL,
                              bio: contact.bio
                            }
                          )
                        }
                        className="min-h-[32px] sm:min-h-[38px] py-1.5 px-2.5 sm:px-3.5 rounded-xl gold-button text-[11px] sm:text-xs font-semibold text-[var(--accent-primary)] hover:gold-glow-sm flex items-center gap-1 transition-all cursor-pointer"
                        title={`Start Chat with ${contact.name}`}
                      >
                        <MessageSquare className="w-3.5 h-3.5" />
                        <span>Chat</span>
                      </button>
                    ) : incomingReq ? (
                      <button
                        type="button"
                        disabled={Boolean(busyOwnerIds[incomingReq.id])}
                        onClick={() => handleQuickAcceptRequest(incomingReq, matchedProfile)}
                        className="min-h-[32px] sm:min-h-[38px] py-1 px-2.5 sm:px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-[11px] sm:text-xs font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>{busyOwnerIds[incomingReq.id] ? 'Accepting...' : 'Accept'}</span>
                      </button>
                    ) : outgoingReq ? (
                      <span className="min-h-[32px] sm:min-h-[38px] inline-flex items-center gap-1 text-[10.5px] sm:text-[11px] font-medium text-[var(--text-muted)] bg-neutral-200/80 dark:bg-neutral-800/80 px-2.5 sm:px-3 rounded-xl">
                        <Clock className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0" />
                        <span>Pending</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={Boolean(busyOwnerIds[matchedProfile.uid])}
                        onClick={() => handleQuickSendRequest(matchedProfile)}
                        className="min-h-[32px] sm:min-h-[38px] py-1 px-2.5 sm:px-3 rounded-xl gold-button border border-[var(--accent-border)] text-[11px] sm:text-xs font-semibold text-[var(--accent-primary)] flex items-center gap-1 hover:gold-glow-sm disabled:opacity-60 cursor-pointer"
                      >
                        <UserPlus className="w-3.5 h-3.5" />
                        <span>{busyOwnerIds[matchedProfile.uid] ? 'Sending...' : 'Add Friend'}</span>
                      </button>
                    )}

                    {!isContactOwner && (
                      <button
                        type="button"
                        onClick={() => setContactToDelete({ id: contact.id, name: contact.name })}
                        aria-label={`Delete ${contact.name}`}
                        className="min-w-[32px] min-h-[32px] sm:min-w-[38px] sm:min-h-[38px] rounded-xl text-neutral-400 hover:text-rose-500 flex items-center justify-center transition-colors opacity-90 md:opacity-0 md:group-hover:opacity-100 cursor-pointer"
                        title="Delete Contact"
                      >
                        <Trash2 className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                      </button>
                    )}
                  </div>
                </div>
                );
              })
            )}
          </div>
        </>
      )}
      </div>

      {/* Delete Contact Confirmation Modal */}
      {contactToDelete && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/80 backdrop-blur-sm"
          onClick={() => setContactToDelete(null)}
        >
          <div
            onClick={e => e.stopPropagation()}
            className="w-full sm:max-w-sm rounded-t-3xl sm:rounded-3xl bg-[var(--bg-sidebar)] border-t sm:border border-[var(--accent-border)] p-5 sm:p-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] gold-glow shadow-2xl space-y-4 text-[var(--text-main)]"
          >
            <div className="sm:hidden w-10 h-1 rounded-full bg-neutral-400/40 mx-auto -mt-1" />
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-2xl bg-rose-500/10 border border-rose-500/30 flex items-center justify-center text-rose-500 shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-[var(--text-main)]">Remove Contact?</h3>
                <p className="text-xs text-[var(--text-muted)]">
                  Remove {contactToDelete.name} from your saved contacts?
                </p>
              </div>
            </div>
            <div className="flex gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setContactToDelete(null)}
                className="flex-1 min-h-[44px] py-2.5 rounded-xl border border-[var(--accent-border)] text-xs font-semibold text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={confirmDeleteContact}
                className="flex-1 min-h-[44px] py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer"
              >
                Remove
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add New Contact Modal */}
      {isAddModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/80 backdrop-blur-md overflow-y-auto"
          onClick={() => setIsAddModalOpen(false)}
        >
          <div
            onClick={e => e.stopPropagation()}
            className="w-full sm:max-w-md max-h-[92dvh] overflow-y-auto p-5 sm:p-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] rounded-t-3xl sm:rounded-3xl bg-[var(--bg-sidebar)] border-t sm:border border-[var(--accent-border)] gold-glow shadow-2xl flex flex-col space-y-4"
          >
            <div className="sm:hidden w-10 h-1 rounded-full bg-neutral-400/40 mx-auto -mt-1" />

            <div className="flex items-center justify-between pb-2 border-b border-neutral-200 dark:border-white/5">
              <h2 className="text-sm font-display font-bold gold-gradient-text flex items-center gap-2">
                <UserPlus className="w-4 h-4 text-[var(--accent-primary)]" />
                <span>Add Private Contact</span>
              </h2>
              <button
                type="button"
                onClick={() => setIsAddModalOpen(false)}
                aria-label="Close modal"
                className="w-9 h-9 rounded-full flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {error && (
              <div className="p-2.5 rounded-xl bg-rose-950/40 border border-rose-500/40 text-rose-300 text-xs">
                {error}
              </div>
            )}

            <form onSubmit={handleAddContact} className="space-y-4">
              {/* DP Selection */}
              <div className="flex items-center gap-4">
                <div className="relative group cursor-pointer" onClick={() => fileInputRef.current?.click()}>
                  <div className="w-16 h-16 rounded-full bg-neutral-200 dark:bg-neutral-900 border border-[var(--accent-border)] flex items-center justify-center text-[var(--accent-primary)] font-bold text-lg overflow-hidden shadow-inner">
                    {photoURL ? (
                      <img src={photoURL} alt="Preview" className="w-full h-full object-cover" />
                    ) : (
                      name ? name.slice(0, 1).toUpperCase() : <Camera className="w-6 h-6 text-neutral-500" />
                    )}
                  </div>
                  <div className="absolute inset-0 bg-black/50 rounded-full opacity-0 group-hover:opacity-100 flex items-center justify-center text-[10px] text-white transition-opacity">
                    Change
                  </div>
                </div>
                <input
                  type="file"
                  ref={fileInputRef}
                  onChange={handlePhotoUpload}
                  accept="image/*"
                  className="hidden"
                />
                <div className="space-y-1">
                  <p className="text-xs font-semibold text-[var(--text-main)]">Contact Profile Picture</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="text-[11px] font-semibold text-[var(--accent-primary)] hover:underline cursor-pointer"
                    >
                      Upload Photo (Optional)
                    </button>
                    {photoURL && (
                      <>
                        <button
                          type="button"
                          onClick={() => setCropSourceUrl(photoURL)}
                          className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--text-main)] hover:text-[var(--accent-primary)] cursor-pointer"
                        >
                          <Crop className="w-3 h-3 text-[var(--accent-primary)]" />
                          <span>Crop DP</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setPhotoURL('')}
                          className="text-[11px] text-[var(--text-muted)] hover:text-rose-400 cursor-pointer"
                        >
                          Remove
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Name */}
              <div>
                <label className="block text-[11px] font-semibold text-[var(--text-muted)] mb-1">
                  Contact Full Name
                </label>
                <div className="relative">
                  <User className="w-4 h-4 absolute left-3 top-2.5 text-neutral-500" />
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={e => setName(e.target.value)}
                    placeholder="e.g. Sarah Connor, Dr. Vance"
                    className="w-full pl-9 pr-3 py-2 text-base sm:text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
                    autoFocus
                  />
                </div>
              </div>

              {/* Username */}
              <div>
                <label className="block text-[11px] font-semibold text-[var(--text-muted)] mb-1">
                  Unique Username (@handle)
                </label>
                <div className="relative">
                  <AtSign className="w-4 h-4 absolute left-3 top-2.5 text-neutral-500" />
                  <input
                    type="text"
                    required
                    value={username}
                    onChange={e => setUsername(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))}
                    placeholder="sarah_connor"
                    className="w-full pl-9 pr-3 py-2 text-base sm:text-xs font-mono rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
                  />
                </div>
                <p className="text-[10px] text-neutral-500 mt-1">
                  Used for sovereign end-to-end addressing.
                </p>
              </div>

              {/* Bio / Status */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-[11px] font-semibold text-[var(--text-muted)]">
                    Bio / About Status
                  </label>
                  <span className="text-[10px] text-neutral-500 font-mono tabular-nums">
                    {bio.length}/100
                  </span>
                </div>
                <div className="relative">
                  <FileText className="w-4 h-4 absolute left-3 top-2.5 text-neutral-500" />
                  <textarea
                    rows={2}
                    maxLength={100}
                    value={bio}
                    onChange={e => setBio(e.target.value.slice(0, 100))}
                    placeholder="e.g. Available, Encrypted only (max 100 chars)"
                    className="w-full pl-9 pr-3 py-2 text-base sm:text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
                  />
                </div>
              </div>

              <div className="pt-2 flex gap-2.5">
                <button
                  type="button"
                  onClick={() => setIsAddModalOpen(false)}
                  className="flex-1 min-h-[44px] py-2.5 rounded-xl border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-xs font-semibold text-[var(--text-muted)] hover:text-[var(--text-main)] transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="flex-1 min-h-[44px] py-2.5 rounded-xl gold-button-accent text-xs font-bold text-black uppercase tracking-wider"
                >
                  Save Contact
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      <AvatarPreviewModal target={dpPreviewTarget} onClose={() => setDpPreviewTarget(null)} />
      <AvatarCropModal
        imageSrc={cropSourceUrl}
        onConfirm={async cropped => {
          setCropSourceUrl(null);
          try {
            const uploadedUrl = await uploadDataUrlAsMedia(cropped, 'contact_dp.jpg', 'avatar');
            setPhotoURL(uploadedUrl);
          } catch {
            // keep existing photo on upload error
          }
        }}
        onCancel={() => setCropSourceUrl(null)}
      />
    </div>
  );
};
