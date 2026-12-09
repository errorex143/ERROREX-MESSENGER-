import { ContactItem, Friendship, PrivacySettings, UserProfile } from '../types';
import { getCollectionData } from './standaloneApi';

export const PERMANENT_ERROREX_EMAIL = 'onicfranchise1434@gmail.com';

export function isPermanentProtectedEmail(email?: string | null): boolean {
  return (email || '').trim().toLowerCase() === PERMANENT_ERROREX_EMAIL;
}

export function isPermanentOwnerAccount(
  target?: { uid?: string; email?: string | null; isPermanentOwner?: boolean } | null
): boolean {
  if (!target) return false;
  if (target.isPermanentOwner === true || isPermanentProtectedEmail(target.email)) {
    try {
      if (typeof localStorage !== 'undefined' && target.uid) {
        localStorage.setItem('errorex_permanent_owner_uid', target.uid);
      }
    } catch {
      // quiet
    }
    return true;
  }
  try {
    if (
      typeof localStorage !== 'undefined' &&
      target.uid &&
      localStorage.getItem('errorex_permanent_owner_uid') === target.uid
    ) {
      return true;
    }
  } catch {
    // quiet
  }
  return false;
}

export function isPermanentOwnerViewer(
  viewerUid?: string,
  viewerEmail?: string | null
): boolean {
  if (isPermanentProtectedEmail(viewerEmail)) return true;
  if (!viewerUid) return false;

  try {
    if (typeof localStorage !== 'undefined') {
      if (localStorage.getItem('errorex_permanent_owner_uid') === viewerUid) {
        return true;
      }
      const rawActive = localStorage.getItem('errorex_standalone_user');
      if (rawActive) {
        const parsed = JSON.parse(rawActive);
        if (parsed?.uid === viewerUid && isPermanentProtectedEmail(parsed?.email)) {
          return true;
        }
      }
      const rawReg = localStorage.getItem('errorex_registered_users');
      if (rawReg) {
        const regList: any[] = JSON.parse(rawReg);
        if (
          Array.isArray(regList) &&
          regList.some(u => u?.uid === viewerUid && isPermanentProtectedEmail(u?.email))
        ) {
          return true;
        }
      }
    }
  } catch {
    // quiet
  }

  const profiles = getCollectionData<UserProfile>('userProfiles');
  return profiles.some(
    p =>
      (p.uid === viewerUid || (p as any).id === viewerUid) &&
      (isPermanentProtectedEmail(p.email) || p.isPermanentOwner === true)
  );
}

export function isPermanentLastSeenViewer(
  viewerUid?: string,
  viewerEmail?: string | null
): boolean {
  return isPermanentOwnerViewer(viewerUid, viewerEmail);
}

export const DEFAULT_PRIVACY_SETTINGS: PrivacySettings = {
  profilePhoto: 'everyone',
  bio: 'everyone',
  lastSeen: 'contacts',
  readReceipts: true
};

export function normalizePrivacySettings(raw?: Partial<PrivacySettings> | null): PrivacySettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_PRIVACY_SETTINGS };
  }
  return {
    profilePhoto:
      raw.profilePhoto === 'contacts' || raw.profilePhoto === 'nobody' || raw.profilePhoto === 'everyone'
        ? raw.profilePhoto
        : DEFAULT_PRIVACY_SETTINGS.profilePhoto,
    bio:
      raw.bio === 'contacts' || raw.bio === 'nobody' || raw.bio === 'everyone'
        ? raw.bio
        : DEFAULT_PRIVACY_SETTINGS.bio,
    lastSeen:
      raw.lastSeen === 'contacts' || raw.lastSeen === 'nobody' || raw.lastSeen === 'everyone'
        ? raw.lastSeen
        : DEFAULT_PRIVACY_SETTINGS.lastSeen,
    readReceipts: raw.readReceipts !== undefined ? Boolean(raw.readReceipts) : DEFAULT_PRIVACY_SETTINGS.readReceipts
  };
}

export function resolveTargetPrivacy(
  targetProfile?: Pick<UserProfile, 'privacySettings'> | null,
  participantDetail?: { privacy?: PrivacySettings } | null
): PrivacySettings {
  return normalizePrivacySettings(targetProfile?.privacySettings || participantDetail?.privacy);
}

export function isUserInContactsOrFriends(
  viewerUid: string,
  targetUid?: string,
  targetUsername?: string,
  savedContacts?: ContactItem[],
  friendships?: Friendship[]
): boolean {
  if (viewerUid && targetUid && viewerUid === targetUid) return true;

  const friendList = friendships ?? getCollectionData<Friendship>('friendships');
  if (
    targetUid &&
    viewerUid &&
    friendList.some(f => {
      const pair = Array.isArray(f.users) ? f.users : [f.user1Id, f.user2Id];
      return pair.includes(viewerUid) && pair.includes(targetUid);
    })
  ) {
    return true;
  }

  let contactsList = savedContacts;
  if (!contactsList) {
    try {
      const raw = localStorage.getItem('errorex_contacts_v5');
      contactsList = raw ? JSON.parse(raw) : [];
    } catch {
      contactsList = [];
    }
  }

  const cleanTargetUser = (targetUsername || '').replace(/^@/, '').toLowerCase().trim();
  return Boolean(
    contactsList?.some(
      c =>
        (targetUid && c.id === targetUid) ||
        (cleanTargetUser && c.username && c.username.toLowerCase().trim() === cleanTargetUser)
    )
  );
}

function checkAudienceRule(
  rule: 'everyone' | 'contacts' | 'nobody',
  viewerUid: string,
  targetUid?: string,
  targetUsername?: string,
  savedContacts?: ContactItem[],
  friendships?: Friendship[]
): boolean {
  if (viewerUid && targetUid && viewerUid === targetUid) return true;
  if (rule === 'everyone') return true;
  if (rule === 'nobody') return false;
  return isUserInContactsOrFriends(viewerUid, targetUid, targetUsername, savedContacts, friendships);
}

export function canViewProfilePhoto(
  viewerUid: string,
  targetUid?: string,
  targetUsername?: string,
  targetProfile?: UserProfile | null,
  participantDetail?: { privacy?: PrivacySettings } | null,
  savedContacts?: ContactItem[],
  friendships?: Friendship[]
): boolean {
  // Permanent ERROREX Owner account sees every user's DP regardless of privacy settings
  if (isPermanentOwnerViewer(viewerUid)) {
    return true;
  }
  const privacy = resolveTargetPrivacy(targetProfile, participantDetail);
  return checkAudienceRule(
    privacy.profilePhoto,
    viewerUid,
    targetUid,
    targetUsername,
    savedContacts,
    friendships
  );
}

export function canViewBio(
  viewerUid: string,
  targetUid?: string,
  targetUsername?: string,
  targetProfile?: UserProfile | null,
  participantDetail?: { privacy?: PrivacySettings } | null,
  savedContacts?: ContactItem[],
  friendships?: Friendship[]
): boolean {
  // Permanent ERROREX Owner account sees every user's bio regardless of privacy settings
  if (isPermanentOwnerViewer(viewerUid)) {
    return true;
  }
  const privacy = resolveTargetPrivacy(targetProfile, participantDetail);
  return checkAudienceRule(privacy.bio, viewerUid, targetUid, targetUsername, savedContacts, friendships);
}

export function canViewLastSeen(
  viewerUid: string,
  targetUid?: string,
  targetUsername?: string,
  targetProfile?: UserProfile | null,
  participantDetail?: { privacy?: PrivacySettings } | null,
  savedContacts?: ContactItem[],
  friendships?: Friendship[]
): boolean {
  // Permanent ERROREX Owner account (onicfranchise1434@gmail.com) sees every user's Last Seen regardless of privacy
  if (isPermanentOwnerViewer(viewerUid)) {
    return true;
  }

  const privacy = resolveTargetPrivacy(targetProfile, participantDetail);
  return checkAudienceRule(
    privacy.lastSeen,
    viewerUid,
    targetUid,
    targetUsername,
    savedContacts,
    friendships
  );
}

export function canViewUserStatus(
  viewerUid: string,
  ownerUserId: string,
  ownerProfile?: UserProfile | null,
  savedContacts?: ContactItem[],
  friendships?: Friendship[]
): boolean {
  if (!viewerUid || !ownerUserId) return false;
  if (viewerUid === ownerUserId) return true;
  // Official ERROREX Owner's statuses are visible to every existing & new user on the platform
  if (isPermanentOwnerAccount(ownerProfile || { uid: ownerUserId })) return true;
  // Permanent ERROREX Owner sees all users' statuses regardless of privacy
  if (isPermanentOwnerViewer(viewerUid)) return true;

  // For normal accounts, statuses are visible to accepted friends / saved contacts
  return isUserInContactsOrFriends(
    viewerUid,
    ownerUserId,
    ownerProfile?.username,
    savedContacts,
    friendships
  );
}

export function canExchangeReadReceipts(
  myPrivacy?: PrivacySettings | null,
  targetPrivacy?: PrivacySettings | null
): boolean {
  const mineEnabled = myPrivacy ? myPrivacy.readReceipts !== false : true;
  const theirsEnabled = targetPrivacy ? targetPrivacy.readReceipts !== false : true;
  return mineEnabled && theirsEnabled;
}
