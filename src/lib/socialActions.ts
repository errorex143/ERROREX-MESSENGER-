import { FriendRequest, Friendship, UserProfile } from '../types';
import { apiRequest } from './apiClient';
import { getCollectionData, mergeCollectionByKey, saveCollectionData } from './standaloneApi';
import { generateUUID, getDeterministicFriendshipId, isLegacyTestAccount } from './userPresence';
import { isPermanentOwnerAccount } from './privacyUtils';
import { chatStore } from './chatStore';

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
  }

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
        bio: ownerProfile.bio || 'Official ERROREX Admin',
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
  await apiRequest(`/api/friends/requests/${req.id}/respond`, {
    method: 'POST',
    body: JSON.stringify({ action: 'accept' })
  });

  const nowIso = new Date().toISOString();
  const isIncomingToMe = req.receiverId === currentUserId;
  const partnerUid = isIncomingToMe ? req.senderId : req.receiverId;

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
  saveCollectionData('friendRequests', nextReqs);

  const sortedPair = [req.senderId, req.receiverId].sort();
  const allFriendships = getCollectionData<Friendship>('friendships');
  const exists = allFriendships.some(f => {
    const pair = [f.user1Id, f.user2Id].filter(Boolean).sort();
    return (
      (pair[0] === sortedPair[0] && pair[1] === sortedPair[1]) ||
      (Array.isArray(f.users) && f.users.includes(req.senderId) && f.users.includes(req.receiverId))
    );
  });

  if (!exists) {
    const friendship: Friendship = {
      id: getDeterministicFriendshipId(sortedPair[0], sortedPair[1]),
      user1Id: sortedPair[0],
      user2Id: sortedPair[1],
      users: sortedPair,
      createdAt: nowIso
    };
    saveCollectionData('friendships', [...allFriendships, friendship]);
  }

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
}

export async function respondToFriendRequest(
  requestId: string,
  action: 'accept' | 'reject' | 'cancel'
): Promise<void> {
  await apiRequest(`/api/friends/requests/${requestId}/respond`, {
    method: 'POST',
    body: JSON.stringify({ action })
  });

  const nextStatus =
    action === 'accept' ? 'accepted' : action === 'reject' ? 'rejected' : 'cancelled';
  const nextReqs = getCollectionData<FriendRequest>('friendRequests').map(r =>
    r.id === requestId ? { ...r, status: nextStatus, updatedAt: new Date().toISOString() } : r
  );
  saveCollectionData('friendRequests', nextReqs);
}

export async function sendFriendRequestOnce(params: {
  senderId: string;
  senderName: string;
  senderUsername: string;
  senderPhoto?: string;
  receiverUser: UserProfile;
}): Promise<{ outcome: 'sent' | 'already_pending' | 'already_friends' | 'auto_accepted' }> {
  const { senderId, receiverUser } = params;
  const receiverId = receiverUser.uid;
  if (!senderId || !receiverId || senderId === receiverId) {
    return { outcome: 'already_friends' };
  }

  if (isPermanentOwnerAccount(receiverUser)) {
    await ensurePermanentOwnerFriendship(senderId, [receiverUser]);
    return { outcome: 'already_friends' };
  }

  const res = await apiRequest<{
    outcome: 'sent' | 'already_pending' | 'already_friends' | 'auto_accepted';
    request?: FriendRequest;
  }>('/api/friends/requests', {
    method: 'POST',
    body: JSON.stringify({ receiverId })
  });

  if (res.request) {
    mergeCollectionByKey('friendRequests', [res.request], 'id', false);
  } else if (res.outcome === 'auto_accepted') {
    const friendsRes = await apiRequest<{ friendships: any[] }>('/api/friends').catch(() => null);
    if (friendsRes?.friendships) {
      mergeCollectionByKey('friendships', friendsRes.friendships, 'id', true);
    }
    const reqsRes = await apiRequest<{ requests: any[] }>('/api/friends/requests').catch(() => null);
    if (reqsRes?.requests) {
      mergeCollectionByKey('friendRequests', reqsRes.requests, 'id', true);
    }
  } else if (res.outcome === 'sent') {
    const nowIso = new Date().toISOString();
    const fallbackReq: FriendRequest = {
      id: generateUUID(),
      senderId,
      senderName: params.senderName || 'User',
      senderUsername: params.senderUsername || 'member',
      senderPhoto: params.senderPhoto || '',
      receiverId,
      status: 'pending',
      createdAt: nowIso
    };
    mergeCollectionByKey('friendRequests', [fallbackReq], 'id', false);
  }

  return { outcome: res.outcome };
}
