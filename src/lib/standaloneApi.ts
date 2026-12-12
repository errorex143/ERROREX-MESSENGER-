// CLOUDFLARE WORKERS + D1 + DURABLE OBJECTS REACTIVE API STORE FOR ERROREX
import { apiRequest, getFreshAccessToken, getStoredSessionToken, setStoredSessionToken } from './apiClient';
import {
  connectRealtime,
  disconnectRealtime,
  subscribeRealtime
} from './realtimeClient';
import { generateUUID, isLegacyTestAccount, sanitizeSlimUrl } from './userPresence';

export interface StandaloneUser {
  uid: string;
  email: string | null;
  username?: string;
  displayName: string | null;
  photoURL: string | null;
  bio?: string;
  role?: 'admin' | 'member';
  isPermanentOwner?: boolean;
  hasPin?: boolean;
  emailVerified: boolean;
  getIdToken: () => Promise<string>;
}

export interface DocumentSnapshot<T = any> {
  id: string;
  exists: () => boolean;
  data: () => T | undefined;
}

export interface QuerySnapshot<T = any> {
  size: number;
  empty: boolean;
  docs: DocumentSnapshot<T>[];
  forEach: (callback: (doc: DocumentSnapshot<T>) => void) => void;
}

export type Unsubscribe = () => void;

type Listener = () => void;
const listeners = new Map<string, Set<Listener>>();

function emitChange(collectionName: string) {
  const set = listeners.get(collectionName);
  if (set) {
    set.forEach(cb => {
      try {
        cb();
      } catch (err) {
        console.warn('Listener callback error:', err);
      }
    });
  }
}

function addListener(collectionName: string, cb: Listener): Unsubscribe {
  if (!listeners.has(collectionName)) {
    listeners.set(collectionName, new Set());
  }
  const set = listeners.get(collectionName)!;
  set.add(cb);
  return () => {
    set.delete(cb);
  };
}

const DB_PREFIX = 'errorex_standalone_db_';

export function getCollectionData<T = any>(collectionName: string): T[] {
  try {
    const raw = localStorage.getItem(`${DB_PREFIX}${collectionName}`);
    if (raw) return JSON.parse(raw);
  } catch (e) {
    console.warn(`Failed to read collection ${collectionName}:`, e);
  }
  return [];
}

export function saveCollectionData<T = any>(collectionName: string, data: T[]): void {
  try {
    localStorage.setItem(`${DB_PREFIX}${collectionName}`, JSON.stringify(data));
    emitChange(collectionName);
  } catch (e) {
    console.warn(`Failed to save collection ${collectionName}:`, e);
  }
}

function getPairKey(item: any, collectionName: string): string | null {
  if (collectionName === 'friendships') {
    const u1 = item.user1Id || item.user_a || item.users?.[0];
    const u2 = item.user2Id || item.user_b || item.users?.[1];
    if (u1 && u2) return [String(u1), String(u2)].sort().join('::');
  }
  return null;
}

export function mergeCollectionByKey(
  collectionName: string,
  incoming: any[],
  keyField = 'id',
  replaceRemoteOwned = false
) {
  if (!Array.isArray(incoming)) return;
  const existing = getCollectionData<any>(collectionName);
  const map = new Map<string, any>();

  if (!replaceRemoteOwned) {
    existing.forEach(item => {
      const k = getPairKey(item, collectionName) || item[keyField] || item.uid || item.id;
      if (k && !isLegacyTestAccount(item.uid, item.username, item.displayName)) {
        map.set(k, item);
      }
    });
  } else {
    const incomingKeys = new Set(
      incoming
        .map(item => getPairKey(item, collectionName) || item[keyField] || item.uid || item.id)
        .filter(Boolean)
    );
    const nowMs = Date.now();
    existing.forEach(item => {
      const k = getPairKey(item, collectionName) || item[keyField] || item.uid || item.id;
      if (!k || isLegacyTestAccount(item.uid, item.username, item.displayName)) return;
      const tsMs = item.updatedAt
        ? new Date(item.updatedAt).getTime()
        : item.createdAt
        ? new Date(item.createdAt).getTime()
        : 0;
      const isFreshOptimistic =
        (collectionName === 'friendRequests' || collectionName === 'friendships') &&
        tsMs > 0 &&
        nowMs - tsMs < 15000;
      if (incomingKeys.has(k) || isFreshOptimistic) {
        map.set(k, item);
      }
    });
  }

  incoming.forEach(item => {
    const k = getPairKey(item, collectionName) || item[keyField] || item.uid || item.id;
    if (k && !isLegacyTestAccount(item.uid, item.username, item.displayName)) {
      const prev = map.get(k);
      map.set(k, prev ? { ...prev, ...item } : item);
    }
  });

  saveCollectionData(collectionName, Array.from(map.values()));
}

export async function syncUserToDirectory(profile: any): Promise<boolean> {
  if (!profile || !profile.uid) return false;
  if (isLegacyTestAccount(profile.uid, profile.username, profile.displayName)) return false;

  const slimPhoto = sanitizeSlimUrl(profile.photoURL || '');
  mergeCollectionByKey('userProfiles', [{ ...profile, photoURL: slimPhoto, id: profile.uid }], 'uid', false);

  try {
    const res = await apiRequest<{ user: any }>('/api/users/me', {
      method: 'PATCH',
      body: JSON.stringify({
        displayName: profile.displayName,
        username: profile.username,
        photoURL: slimPhoto,
        bio: profile.bio !== undefined ? profile.bio : 'Available on ERROREX',
        privacySettings: profile.privacySettings,
        isOnline: profile.isOnline !== false
      })
    });
    if (res?.user) {
      mergeCollectionByKey('userProfiles', [{ ...res.user, id: res.user.uid }], 'uid', false);
    }
    return true;
  } catch {
    return false;
  }
}

let realtimeSubscribedUid: string | null = null;
let realtimeUnsubscribe: (() => void) | null = null;
let socialPollTimer: ReturnType<typeof setInterval> | null = null;
let lastSocialPullMs = 0;
let activeSocialPullPromise: Promise<void> | null = null;

async function pullSocialFromBackend(uid: string, force = false): Promise<void> {
  if (!uid) return;
  const now = Date.now();
  if (!force && now - lastSocialPullMs < 10000) {
    return activeSocialPullPromise || Promise.resolve();
  }
  if (activeSocialPullPromise) return activeSocialPullPromise;

  lastSocialPullMs = now;
  activeSocialPullPromise = (async () => {
    try {
      const [usersRes, reqsRes, friendsRes, statusesRes] = await Promise.all([
        apiRequest<{ users: any[] }>('/api/users').catch(() => null),
        apiRequest<{ requests: any[] }>('/api/friends/requests').catch(() => null),
        apiRequest<{ friendships: any[] }>('/api/friends').catch(() => null),
        apiRequest<{ statuses: any[] }>('/api/statuses').catch(() => null)
      ]);

      if (usersRes && Array.isArray(usersRes.users)) {
        mergeCollectionByKey(
          'userProfiles',
          usersRes.users.map(u => ({ ...u, id: u.uid })),
          'uid',
          true
        );
      }
      if (reqsRes && Array.isArray(reqsRes.requests)) {
        mergeCollectionByKey('friendRequests', reqsRes.requests, 'id', true);
      }
      if (friendsRes && Array.isArray(friendsRes.friendships)) {
        mergeCollectionByKey('friendships', friendsRes.friendships, 'id', true);
        const friendProfiles = friendsRes.friendships
          .map(f => f.friendProfile)
          .filter(Boolean)
          .map(p => ({ ...p, id: p.uid }));
        if (friendProfiles.length > 0) {
          mergeCollectionByKey('userProfiles', friendProfiles, 'uid', false);
        }
      }
      if (statusesRes && Array.isArray(statusesRes.statuses)) {
        mergeCollectionByKey('statuses', statusesRes.statuses, 'id', true);
      }
    } catch (err) {
      console.warn('[Backend Hydrate] Notice:', err);
    } finally {
      activeSocialPullPromise = null;
    }
  })();

  return activeSocialPullPromise;
}

export async function hydrateStandaloneFromBackend(uid: string, force = false): Promise<void> {
  if (!uid) return;
  connectRealtime(uid);
  await pullSocialFromBackend(uid, force);

  if (realtimeSubscribedUid !== uid) {
    if (realtimeUnsubscribe) {
      realtimeUnsubscribe();
      realtimeUnsubscribe = null;
    }
    if (socialPollTimer) {
      clearInterval(socialPollTimer);
      socialPollTimer = null;
    }

    realtimeSubscribedUid = uid;
    realtimeUnsubscribe = subscribeRealtime(event => {
      if (event.type === 'presence:sync' && Array.isArray(event.onlineUids)) {
        const set = new Set<string>(event.onlineUids);
        const current = getCollectionData<any>('userProfiles');
        let changed = false;
        const next = current.map(p => {
          const onlineNow = set.has(p.uid);
          if (Boolean(p.isOnline) !== onlineNow) {
            changed = true;
            return { ...p, isOnline: onlineNow, lastSeen: onlineNow ? new Date().toISOString() : p.lastSeen };
          }
          return p;
        });
        if (changed) saveCollectionData('userProfiles', next);
      } else if ((event.type === 'user:update' || event.type === 'profile:updated') && event.user?.uid) {
        mergeCollectionByKey('userProfiles', [{ ...event.user, id: event.user.uid }], 'uid', false);
      } else if (event.type === 'presence' && event.uid) {
        const current = getCollectionData<any>('userProfiles');
        const idx = current.findIndex(p => p.uid === event.uid);
        if (idx !== -1) {
          current[idx] = {
            ...current[idx],
            isOnline: Boolean(event.isOnline),
            lastSeen: event.lastSeen || new Date().toISOString()
          };
          saveCollectionData('userProfiles', current);
        }
      } else if (event.type === 'friend_request:update' && event.request?.id) {
        mergeCollectionByKey('friendRequests', [event.request], 'id', false);
      } else if (
        event.type === 'friends:refresh' ||
        event.type === 'social:updated' ||
        event.type === 'friend_request'
      ) {
        pullSocialFromBackend(uid, true).catch(() => {});
      } else if ((event.type === 'status:new' || event.type === 'status:update') && event.status?.id) {
        mergeCollectionByKey('statuses', [event.status], 'id', false);
      } else if ((event.type === 'status:delete' || event.type === 'status:deleted') && (event.id || event.statusId)) {
        const targetStatusId = event.id || event.statusId;
        const next = getCollectionData<any>('statuses').filter(s => s.id !== targetStatusId);
        saveCollectionData('statuses', next);
      } else if ((event.type === 'user:delete' || event.type === 'user:deleted') && event.uid) {
        saveCollectionData(
          'userProfiles',
          getCollectionData<any>('userProfiles').filter(p => p.uid !== event.uid)
        );
        saveCollectionData(
          'friendships',
          getCollectionData<any>('friendships').filter(
            f => !Array.isArray(f.users) || !f.users.includes(event.uid)
          )
        );
        saveCollectionData(
          'friendRequests',
          getCollectionData<any>('friendRequests').filter(
            r => r.senderId !== event.uid && r.receiverId !== event.uid
          )
        );
        saveCollectionData(
          'statuses',
          getCollectionData<any>('statuses').filter(s => s.userId !== event.uid)
        );
      }
    });

    // Lightweight background sync backup in case a WebSocket tab slept
    socialPollTimer = setInterval(() => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      pullSocialFromBackend(uid).catch(() => {});
    }, 30000);
  }
}

export function stopStandaloneRealtime(): void {
  if (realtimeUnsubscribe) {
    realtimeUnsubscribe();
    realtimeUnsubscribe = null;
  }
  realtimeSubscribedUid = null;
  if (socialPollTimer) {
    clearInterval(socialPollTimer);
    socialPollTimer = null;
  }
  disconnectRealtime();
}

function cleanLegacyData() {
  try {
    localStorage.removeItem('errorex_registered_users');
    const saved = localStorage.getItem('errorex_standalone_user');
    if (saved) {
      const u = JSON.parse(saved);
      if (isLegacyTestAccount(u.uid, u.username, u.displayName)) {
        localStorage.removeItem('errorex_standalone_user');
      }
    }
    const oldProfiles = getCollectionData('userProfiles');
    const filteredProfiles = oldProfiles.filter(
      (p: any) => !isLegacyTestAccount(p.uid, p.username, p.displayName)
    );
    if (filteredProfiles.length !== oldProfiles.length) {
      saveCollectionData('userProfiles', filteredProfiles);
    }
  } catch {
    // quiet
  }
}
cleanLegacyData();

function mapServerUserToStandalone(serverUser: any): StandaloneUser {
  return {
    uid: serverUser.uid,
    email: serverUser.email || null,
    username: serverUser.username || undefined,
    displayName: serverUser.displayName || serverUser.username || 'Member',
    photoURL: serverUser.photoURL || '',
    bio: serverUser.bio || 'Available on ERROREX',
    role: serverUser.role === 'admin' ? 'admin' : 'member',
    isPermanentOwner: Boolean(serverUser.isPermanentOwner || serverUser.role === 'admin'),
    hasPin: Boolean(serverUser.hasPin),
    emailVerified: true,
    getIdToken: async () => (await getFreshAccessToken()) || serverUser.uid
  };
}

class StandaloneAuthService {
  private _currentUser: StandaloneUser | null = null;
  private authListeners = new Set<(user: StandaloneUser | null) => void>();

  constructor() {
    this.loadUserFromStorage();
  }

  private loadUserFromStorage() {
    try {
      const saved = localStorage.getItem('errorex_standalone_user');
      if (saved) {
        const u = JSON.parse(saved);
        if (isLegacyTestAccount(u.uid, u.username, u.displayName)) {
          localStorage.removeItem('errorex_standalone_user');
          this._currentUser = null;
          return;
        }
        this._currentUser = {
          ...u,
          getIdToken: async () => (await getFreshAccessToken()) || getStoredSessionToken() || u.uid
        };
      } else {
        this._currentUser = null;
      }
    } catch {
      this._currentUser = null;
    }
  }

  get currentUser(): StandaloneUser | null {
    return this._currentUser;
  }

  onAuthStateChanged(callback: (user: StandaloneUser | null) => void): Unsubscribe {
    this.authListeners.add(callback);
    setTimeout(() => {
      callback(this._currentUser);
    }, 0);
    return () => {
      this.authListeners.delete(callback);
    };
  }

  public setCurrentUser(user: StandaloneUser | null) {
    this._currentUser = user;
    if (user) {
      const serializable = {
        uid: user.uid,
        email: user.email,
        username: user.username,
        displayName: user.displayName,
        photoURL: user.photoURL,
        bio: user.bio,
        role: user.role,
        isPermanentOwner: user.isPermanentOwner,
        hasPin: user.hasPin,
        emailVerified: user.emailVerified
      };
      localStorage.setItem('errorex_standalone_user', JSON.stringify(serializable));
    } else {
      localStorage.removeItem('errorex_standalone_user');
    }
    this.emitAuthChange();
  }

  public emitAuthChange() {
    this.authListeners.forEach(cb => {
      try {
        cb(this._currentUser);
      } catch (e) {
        console.warn('Auth listener error:', e);
      }
    });
  }

  private cacheProfileLocally(serverUser: any) {
    if (!serverUser?.uid) return;
    mergeCollectionByKey('userProfiles', [{ ...serverUser, id: serverUser.uid }], 'uid', false);
  }

  async restoreSession(): Promise<StandaloneUser | null> {
    try {
      const res = await apiRequest<{ user: any }>('/api/auth/me');
      if (res?.user?.uid) {
        this.cacheProfileLocally(res.user);
        const suUser = mapServerUserToStandalone(res.user);
        this.setCurrentUser(suUser);
        return suUser;
      }
    } catch {
      setStoredSessionToken(null);
      this.setCurrentUser(null);
    }
    return null;
  }

  async bootstrapAdminAccount(
    email: string,
    password: string,
    displayName?: string
  ): Promise<{ user: StandaloneUser }> {
    const res = await apiRequest<{ user: any; token?: string }>('/api/admin/bootstrap', {
      method: 'POST',
      body: JSON.stringify({
        email: email.trim().toLowerCase(),
        password,
        displayName: (displayName || '').trim() || undefined
      })
    });
    if (res.token) setStoredSessionToken(res.token);
    this.cacheProfileLocally(res.user);
    const suUser = mapServerUserToStandalone(res.user);
    this.setCurrentUser(suUser);
    return { user: suUser };
  }

  async signInWithEmailAndPassword(identifier: string, password: string): Promise<{ user: StandaloneUser }> {
    const res = await apiRequest<{ user: any; token?: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        identifier: identifier.trim(),
        email: identifier.trim().toLowerCase(),
        password
      })
    });
    if (res.token) setStoredSessionToken(res.token);
    this.cacheProfileLocally(res.user);
    const suUser = mapServerUserToStandalone(res.user);
    this.setCurrentUser(suUser);
    return { user: suUser };
  }

  async createUserWithEmailAndPassword(
    email: string,
    password: string,
    customDisplayName?: string
  ): Promise<{ user: StandaloneUser }> {
    const res = await apiRequest<{ user: any; token?: string }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: email.trim().toLowerCase(),
        password,
        displayName: (customDisplayName || '').trim() || undefined
      })
    });
    if (res.token) setStoredSessionToken(res.token);
    this.cacheProfileLocally(res.user);
    const suUser = mapServerUserToStandalone(res.user);
    this.setCurrentUser(suUser);
    return { user: suUser };
  }

  async completePasswordReset(params: {
    email: string;
    pin?: string;
    resetToken?: string;
    newPassword: string;
  }): Promise<{ user: StandaloneUser }> {
    const res = await apiRequest<{ user: any; token?: string }>('/api/auth/complete-reset', {
      method: 'POST',
      body: JSON.stringify(params)
    });
    if (res.token) setStoredSessionToken(res.token);
    this.cacheProfileLocally(res.user);
    const suUser = mapServerUserToStandalone(res.user);
    this.setCurrentUser(suUser);
    return { user: suUser };
  }

  async signOut(): Promise<void> {
    stopStandaloneRealtime();
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
    } catch {
      // always clear local session
    }
    setStoredSessionToken(null);
    this._currentUser = null;
    localStorage.removeItem('errorex_standalone_user');
    this.emitAuthChange();
  }

  async updateProfile(
    user: StandaloneUser,
    updates: { displayName?: string; photoURL?: string; bio?: string }
  ): Promise<void> {
    if (this._currentUser && this._currentUser.uid === user.uid) {
      this._currentUser = {
        ...this._currentUser,
        displayName: updates.displayName !== undefined ? updates.displayName : this._currentUser.displayName,
        photoURL: updates.photoURL !== undefined ? updates.photoURL : this._currentUser.photoURL,
        bio: updates.bio !== undefined ? updates.bio : this._currentUser.bio
      };
      this.setCurrentUser(this._currentUser);
    }
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    await apiRequest('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword })
    });
  }

  async verifyCurrentCredentials(_user: StandaloneUser, email: string, password: string): Promise<void> {
    await apiRequest('/api/auth/verify-credentials', {
      method: 'POST',
      body: JSON.stringify({
        email: (email || '').trim().toLowerCase(),
        password
      })
    });
  }

  async permanentlyDeleteAccount(user: StandaloneUser, email: string, password: string): Promise<void> {
    const uid = user.uid;
    await apiRequest('/api/auth/account', {
      method: 'DELETE',
      body: JSON.stringify({
        email: (email || user.email || '').trim().toLowerCase(),
        password
      })
    });

    stopStandaloneRealtime();
    setStoredSessionToken(null);

    try {
      saveCollectionData(
        'userProfiles',
        getCollectionData<any>('userProfiles').filter(p => p.uid !== uid && p.id !== uid)
      );
      saveCollectionData(
        'friendRequests',
        getCollectionData<any>('friendRequests').filter(
          r => r.senderId !== uid && r.receiverId !== uid
        )
      );
      saveCollectionData(
        'friendships',
        getCollectionData<any>('friendships').filter(
          f => !Array.isArray(f.users) || !f.users.includes(uid)
        )
      );
      saveCollectionData(
        'statuses',
        getCollectionData<any>('statuses').filter(s => s.userId !== uid)
      );

      localStorage.removeItem(`errorex_pin_set_${uid}`);
      localStorage.removeItem(`errorex_unlocked_${uid}`);
      localStorage.removeItem('errorex_standalone_user');
      localStorage.removeItem('errorex_last_uid');
    } catch {
      // quiet
    }

    this._currentUser = null;
    this.emitAuthChange();
  }
}

export const standaloneAuth = new StandaloneAuthService();
export const auth = standaloneAuth;

export function signInWithEmailAndPassword(_authInstance: any, email: string, password: string) {
  return standaloneAuth.signInWithEmailAndPassword(email, password);
}

export function createUserWithEmailAndPassword(
  _authInstance: any,
  email: string,
  password: string,
  displayName?: string
) {
  return standaloneAuth.createUserWithEmailAndPassword(email, password, displayName);
}

export function fbSignOut(_authInstance: any) {
  return standaloneAuth.signOut();
}

export async function changeUserPassword(currentPassword: string, newPassword: string) {
  return standaloneAuth.changePassword(currentPassword, newPassword);
}

// --- REACTIVE QUERY LAYER ---
export class StandaloneCollectionRef {
  constructor(public collectionName: string) {}
}

export class StandaloneDocRef {
  constructor(public collectionName: string, public id: string) {}
}

export interface QueryFilter {
  field: string;
  op: '==' | '!=' | '<' | '<=' | '>' | '>=' | 'array-contains';
  val: any;
}

export interface QueryOrderBy {
  field: string;
  direction: 'asc' | 'desc';
}

export class StandaloneQuery {
  public filters: QueryFilter[] = [];
  public orderBys: QueryOrderBy[] = [];

  constructor(public collectionName: string) {}

  addFilter(filter: QueryFilter) {
    this.filters.push(filter);
  }

  addOrderBy(order: QueryOrderBy) {
    this.orderBys.push(order);
  }

  execute<T = any>(): T[] {
    let items = getCollectionData<any>(this.collectionName);

    for (const f of this.filters) {
      items = items.filter(item => {
        const itemVal = item[f.field];
        if (f.op === '==') return itemVal === f.val;
        if (f.op === '!=') return itemVal !== f.val;
        if (f.op === '<') return itemVal < f.val;
        if (f.op === '<=') return itemVal <= f.val;
        if (f.op === '>') return itemVal > f.val;
        if (f.op === '>=') return itemVal >= f.val;
        if (f.op === 'array-contains') {
          return Array.isArray(itemVal) && itemVal.includes(f.val);
        }
        return true;
      });
    }

    for (const ord of this.orderBys) {
      items.sort((a, b) => {
        const valA = a[ord.field];
        const valB = b[ord.field];
        if (valA < valB) return ord.direction === 'asc' ? -1 : 1;
        if (valA > valB) return ord.direction === 'asc' ? 1 : -1;
        return 0;
      });
    }

    return items;
  }
}

export const standaloneDb = {
  name: 'errorex_cloudflare_d1_store'
};
export const db = standaloneDb;

export function collection(_db: any, collectionName: string): StandaloneCollectionRef {
  return new StandaloneCollectionRef(collectionName);
}

export function doc(_db: any, collectionName: string, id: string): StandaloneDocRef {
  return new StandaloneDocRef(collectionName, id);
}

export function query(
  colOrQuery: StandaloneCollectionRef | StandaloneQuery,
  ...constraints: any[]
): StandaloneQuery {
  const collectionName = colOrQuery.collectionName;
  const q = new StandaloneQuery(collectionName);

  if (colOrQuery instanceof StandaloneQuery) {
    q.filters = [...colOrQuery.filters];
    q.orderBys = [...colOrQuery.orderBys];
  }

  for (const c of constraints) {
    if (c && c.type === 'where') {
      q.addFilter({ field: c.field, op: c.op, val: c.val });
    } else if (c && c.type === 'orderBy') {
      q.addOrderBy({ field: c.field, direction: c.direction });
    }
  }

  return q;
}

export function where(field: string, op: any, val: any) {
  return { type: 'where', field, op, val };
}

export function orderBy(field: string, direction: 'asc' | 'desc' = 'asc') {
  return { type: 'orderBy', field, direction };
}

export function onSnapshot(
  target: StandaloneCollectionRef | StandaloneDocRef | StandaloneQuery,
  onNext: (snap: any) => void,
  onError?: (error: any) => void
): Unsubscribe {
  const collectionName = target.collectionName;

  const trigger = () => {
    try {
      if (target instanceof StandaloneDocRef) {
        const items = getCollectionData<any>(collectionName);
        const matched = items.find(i => i.id === target.id || i.uid === target.id);
        const docSnap: DocumentSnapshot = {
          id: target.id,
          exists: () => Boolean(matched),
          data: () => matched
        };
        onNext(docSnap);
      } else {
        const q = target instanceof StandaloneQuery ? target : new StandaloneQuery(collectionName);
        const results = q.execute();
        const docs: DocumentSnapshot[] = results.map(item => ({
          id: item.id || item.uid || '',
          exists: () => true,
          data: () => item
        }));
        const querySnap: QuerySnapshot = {
          size: docs.length,
          empty: docs.length === 0,
          docs,
          forEach: cb => docs.forEach(cb)
        };
        onNext(querySnap);
      }
    } catch (err) {
      if (onError) onError(err);
    }
  };

  setTimeout(trigger, 0);
  return addListener(collectionName, trigger);
}

export async function getDoc(docRef: StandaloneDocRef): Promise<DocumentSnapshot> {
  const items = getCollectionData<any>(docRef.collectionName);
  const matched = items.find(i => i.id === docRef.id || i.uid === docRef.id);
  return {
    id: docRef.id,
    exists: () => Boolean(matched),
    data: () => matched
  };
}

export async function getDocs(target: StandaloneCollectionRef | StandaloneQuery): Promise<QuerySnapshot> {
  const q = target instanceof StandaloneQuery ? target : new StandaloneQuery(target.collectionName);
  const results = q.execute();
  const docs: DocumentSnapshot[] = results.map(item => ({
    id: item.id || item.uid || '',
    exists: () => true,
    data: () => item
  }));
  return {
    size: docs.length,
    empty: docs.length === 0,
    docs,
    forEach: cb => docs.forEach(cb)
  };
}

export async function setDoc(docRef: StandaloneDocRef, data: any, options?: { merge?: boolean }): Promise<void> {
  const items = getCollectionData<any>(docRef.collectionName);
  const existingIndex = items.findIndex(i => (i.id && i.id === docRef.id) || (i.uid && i.uid === docRef.id));

  const record = {
    ...data,
    id: docRef.id,
    uid: data.uid || docRef.id,
    updatedAt: new Date().toISOString()
  };

  if (existingIndex !== -1) {
    items[existingIndex] = options?.merge ? { ...items[existingIndex], ...record } : record;
  } else {
    items.push(record);
  }
  saveCollectionData(docRef.collectionName, items);

  if (docRef.collectionName === 'userProfiles') {
    await syncUserToDirectory(existingIndex !== -1 ? items[existingIndex] : record);
  }
}

export async function updateDoc(docRef: StandaloneDocRef, updates: any): Promise<void> {
  const items = getCollectionData<any>(docRef.collectionName);
  const existingIndex = items.findIndex(i => (i.id && i.id === docRef.id) || (i.uid && i.uid === docRef.id));

  let savedRecord: any;
  if (existingIndex !== -1) {
    items[existingIndex] = {
      ...items[existingIndex],
      ...updates,
      updatedAt: new Date().toISOString()
    };
    savedRecord = items[existingIndex];
  } else {
    savedRecord = {
      ...updates,
      id: docRef.id,
      uid: updates.uid || docRef.id,
      updatedAt: new Date().toISOString()
    };
    items.push(savedRecord);
  }
  saveCollectionData(docRef.collectionName, items);

  if (docRef.collectionName === 'userProfiles') {
    await syncUserToDirectory(savedRecord);
  } else if (docRef.collectionName === 'friendRequests' && updates?.status) {
    const actionMap: Record<string, 'accept' | 'reject' | 'cancel'> = {
      accepted: 'accept',
      rejected: 'reject',
      cancelled: 'cancel'
    };
    const action = actionMap[updates.status];
    if (action) {
      await apiRequest(`/api/friends/requests/${docRef.id}/respond`, {
        method: 'POST',
        body: JSON.stringify({ action })
      }).catch(() => {});
    }
  } else if (docRef.collectionName === 'statuses' && Array.isArray(updates?.viewers)) {
    await apiRequest(`/api/statuses/${docRef.id}/view`, { method: 'POST' }).catch(() => {});
  }
}

export async function deleteDoc(docRef: StandaloneDocRef): Promise<void> {
  const items = getCollectionData<any>(docRef.collectionName);
  const filtered = items.filter(i => i.id !== docRef.id && i.uid !== docRef.id);
  saveCollectionData(docRef.collectionName, filtered);

  if (docRef.collectionName === 'statuses') {
    await apiRequest(`/api/statuses/${docRef.id}`, { method: 'DELETE' }).catch(() => {});
  }
}

export async function addDoc(colRef: StandaloneCollectionRef, data: any): Promise<StandaloneDocRef> {
  if (colRef.collectionName === 'statuses') {
    const res = await apiRequest<{ status: any }>('/api/statuses', {
      method: 'POST',
      body: JSON.stringify({
        type: data.type || 'text',
        text: data.text || '',
        mediaUrl: data.mediaUrl || '',
        bgColor: data.bgColor || '#18181B',
        caption: data.caption || '',
        expiresAt: data.expiresAt
      })
    });
    if (res?.status?.id) {
      mergeCollectionByKey('statuses', [res.status], 'id', false);
      return new StandaloneDocRef(colRef.collectionName, res.status.id);
    }
  }

  const id = generateUUID();
  const docRef = new StandaloneDocRef(colRef.collectionName, id);
  await setDoc(docRef, { ...data, id });
  return docRef;
}
