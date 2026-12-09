import { FriendRequest, Friendship, UserProfile } from '../types';
import { getCollectionData, saveCollectionData } from './standaloneApi';
import {
  generateUUID,
  getDeterministicFriendshipId,
  isLegacyTestAccount,
  upsertSupabaseFriendRequest,
  resolvePairSupabaseFriendRequests,
  upsertSupabaseFriendship
} from './supabaseSync';
import { isPermanentOwnerAccount } from './privacyUtils';
import { chatStore } from './chatStore';
import { triggerPushNotificationForUsers } from './notifications';

let lastEnsuredOwnerKey = '';

export async function ensurePermanentOwnerFriendship(
  currentUserId: string,
  candidateProfiles?: UserProfile[]
): Promise<UserProfile | null> {
  if (!currentUserId) return null;
  const profiles =
    Array.isArray(candidateProfiles) && candidateProfiles.length > 0
      ? candidateProfiles
      : getCollectionData<UserProfile>('userProfiles');

  const ownerProfile = profiles.find(
    p =>
      p &&
      p.uid &&
      !isLegacyTestAccount(p.uid, p.username, p.displayName) &&
      isPermanentOwnerAccount(p)
  );

  if (!ownerProfile || ownerProfile.uid === currentUserId) {
    return ownerProfile || null;
  }

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('errorex_permanent_owner_uid', ownerProfile.uid);
    }
  } catch {
    // quiet
  }

  const pairKey = `${currentUserId}::${ownerProfile.uid}`;
  const friendships = getCollectionData<Friendship>('friendships');
  const existingFriendship = friendships.find(f => {
    const pair = Array.isArray(f.users) ? f.users : [f.user1Id, f.user2Id];
    return pair.includes(currentUserId) && pair.includes(ownerProfile.uid);
  });

  if (!existingFriendship) {
    const nowIso = new Date().toISOString();
    const sortedPair = [ownerProfile.uid, currentUserId].sort();
    const ownerFriendship: Friendship = {
      id: getDeterministicFriendshipId(ownerProfile.uid, currentUserId),
      user1Id: sortedPair[0],
      user2Id: sortedPair[1],
      users: sortedPair,
      createdAt: nowIso
    };
    saveCollectionData('friendships', [...friendships, ownerFriendship]);
    upsertSupabaseFriendship(ownerFriendship).catch(() => {});
  } else if (lastEnsuredOwnerKey !== pairKey) {
    upsertSupabaseFriendship(existingFriendship).catch(() => {});
  }

  lastEnsuredOwnerKey = pairKey;

  if (ownerProfile.username) {
    const existingContacts = chatStore.getContacts();
    const cleanOwnerUsername = ownerProfile.username.replace(/^@/, '').toLowerCase();
    const inContacts = existingContacts.some(
      c => c.id === ownerProfile.uid || c.username?.toLowerCase() === cleanOwnerUsername
    );
    if (!inContacts) {
      chatStore.addContact({
        name: ownerProfile.displayName || 'ERROREX',
        username: cleanOwnerUsername,
        bio: ownerProfile.bio || 'Official ERROREX Owner',
        photoURL: ownerProfile.photoURL || undefined
      });
    }
  }

  return ownerProfile;
}

export async function acceptFriendRequestComplete(
  req: FriendRequest,
  currentUserId: string,
  partnerProfile?: Partial<UserProfile> | null
): Promise<void> {
  const nowIso = new Date().toISOString();
  const isIncomingToMe = req.receiverId === currentUserId;
  const partnerUid = isIncomingToMe ? req.senderId : req.receiverId;

  // 1. Resolve this request and any duplicate/reverse pending requests between the same pair immediately
  const allReqs = getCollectionData<FriendRequest>('friendRequests');
  const nextReqs = allReqs.map(r => {
    const isExact = r.id === req.id;
    const isSamePairPending =
      r.status === 'pending' &&
      ((r.senderId === req.senderId && r.receiverId === req.receiverId) ||
        (r.senderId === req.receiverId && r.receiverId === req.senderId));
    if (isExact || isSamePairPending) {
      return { ...r, status: 'accepted' as const, updatedAt: nowIso };
    }
    return r;
  });
  if (!nextReqs.some(r => r.id === req.id)) {
    nextReqs.push({ ...req, status: 'accepted', updatedAt: nowIso });
  }
  saveCollectionData('friendRequests', nextReqs);

  // 2. Ensure a single deduplicated Friendship record exists locally
  const sortedPair = [req.senderId, req.receiverId].sort();
  const allFriendships = getCollectionData<Friendship>('friendships');
  let friendship = allFriendships.find(f => {
    const pair = [f.user1Id, f.user2Id].filter(Boolean).sort();
    return (
      (pair[0] === sortedPair[0] && pair[1] === sortedPair[1]) ||
      (Array.isArray(f.users) && f.users.includes(req.senderId) && f.users.includes(req.receiverId))
    );
  });

  if (!friendship) {
    friendship = {
      id: getDeterministicFriendshipId(sortedPair[0], sortedPair[1]),
      user1Id: sortedPair[0],
      user2Id: sortedPair[1],
      users: sortedPair,
      createdAt: nowIso
    };
    saveCollectionData('friendships', [...allFriendships, friendship]);
  }

  // 3. Ensure partner profile is present in local userProfiles & Contacts Book immediately
  const profiles = getCollectionData<UserProfile>('userProfiles');
  const existingProfile = profiles.find(p => p.uid === partnerUid);
  const resolvedName =
    partnerProfile?.displayName ||
    existingProfile?.displayName ||
    (isIncomingToMe ? req.senderName : '') ||
    'ERROREX Member';
  const resolvedUsername =
    partnerProfile?.username ||
    existingProfile?.username ||
    (isIncomingToMe ? req.senderUsername : '') ||
    `user_${partnerUid.slice(0, 6)}`;
  const resolvedPhoto =
    partnerProfile?.photoURL ??
    existingProfile?.photoURL ??
    (isIncomingToMe ? req.senderPhoto : '') ??
    '';
  const resolvedBio =
    partnerProfile?.bio ||
    existingProfile?.bio ||
    'Encrypted ERROREX Contact';

  if (!existingProfile && partnerUid) {
    saveCollectionData('userProfiles', [
      ...profiles,
      {
        id: partnerUid,
        uid: partnerUid,
        displayName: resolvedName,
        username: resolvedUsername,
        photoURL: resolvedPhoto,
        bio: resolvedBio,
        isOnline: partnerProfile?.isOnline ?? true,
        lastSeen: nowIso,
        createdAt: nowIso
      }
    ]);
  }

  chatStore.addContact({
    name: resolvedName,
    username: resolvedUsername,
    bio: resolvedBio,
    photoURL: resolvedPhoto || undefined
  });

  // 4. Persist completely to Supabase (requests + pair cleanup + friendship)
  await Promise.all([
    upsertSupabaseFriendRequest({ ...req, status: 'accepted' }),
    resolvePairSupabaseFriendRequests(req.senderId, req.receiverId, 'accepted'),
    upsertSupabaseFriendship(friendship)
  ]);
}

export async function sendFriendRequestOnce(params: {
  senderId: string;
  senderName: string;
  senderUsername: string;
  senderPhoto?: string;
  receiverUser: UserProfile;
}): Promise<{ outcome: 'sent' | 'already_pending' | 'already_friends' | 'auto_accepted' }> {
  const { senderId, senderName, senderUsername, senderPhoto, receiverUser } = params;
  const receiverId = receiverUser.uid;
  if (!senderId || !receiverId || senderId === receiverId) {
    return { outcome: 'already_friends' };
  }

  // Permanent ERROREX Owner is automatically friends with everyone
  if (isPermanentOwnerAccount(receiverUser)) {
    await ensurePermanentOwnerFriendship(senderId, [receiverUser]);
    return { outcome: 'already_friends' };
  }

  // 1. Check if already friends
  const friendships = getCollectionData<Friendship>('friendships');
  const isFriend = friendships.some(
    f => Array.isArray(f.users) && f.users.includes(senderId) && f.users.includes(receiverId)
  );
  if (isFriend) {
    return { outcome: 'already_friends' };
  }

  const allReqs = getCollectionData<FriendRequest>('friendRequests');

  // 2. If the other user already sent us a pending request, accept it completely right away
  const incomingPending = allReqs.find(
    r => r.senderId === receiverId && r.receiverId === senderId && r.status === 'pending'
  );
  if (incomingPending) {
    await acceptFriendRequestComplete(incomingPending, senderId, receiverUser);
    return { outcome: 'auto_accepted' };
  }

  // 3. If we already sent a pending request once, ensure it is synced without duplicating
  const existingOutgoing = allReqs.find(
    r => r.senderId === senderId && r.receiverId === receiverId && r.status === 'pending'
  );
  if (existingOutgoing) {
    upsertSupabaseFriendRequest(existingOutgoing).catch(() => {});
    return { outcome: 'already_pending' };
  }

  // 4. Create single canonical friend request & notify recipient via stealth push
  const nowIso = new Date().toISOString();
  const newReq: FriendRequest & { updatedAt?: string } = {
    id: generateUUID(),
    senderId,
    senderName: senderName || 'User',
    senderUsername: senderUsername || 'member',
    senderPhoto: senderPhoto || '',
    receiverId,
    status: 'pending',
    createdAt: nowIso,
    updatedAt: nowIso
  };

  saveCollectionData('friendRequests', [...allReqs, newReq]);
  await upsertSupabaseFriendRequest(newReq);

  triggerPushNotificationForUsers([receiverId], {
    alertType: 'friend_request',
    tag: `calc-req-${newReq.id}`
  }).catch(() => {});

  return { outcome: 'sent' };
}
