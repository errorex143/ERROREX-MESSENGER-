import React, { createContext, useContext, useEffect, useState } from 'react';
import { apiRequest } from '../lib/apiClient';
import {
  StandaloneUser,
  standaloneAuth,
  hydrateStandaloneFromBackend,
  syncUserToDirectory,
  stopStandaloneRealtime
} from '../lib/standaloneApi';
import { isLegacyTestAccount, sendOfflineBeacon } from '../lib/userPresence';
import { chatStore } from '../lib/chatStore';
import { ensurePermanentOwnerFriendship } from '../lib/socialActions';
import { UserProfile } from '../types';

interface AuthContextType {
  user: StandaloneUser | null;
  userProfile: UserProfile | null;
  hasPin: boolean | null;
  isUnlocked: boolean;
  loading: boolean;
  verifyPin: (pin: string) => Promise<{ unlocked: boolean; cooldown?: boolean; remainingSeconds?: number }>;
  setupPin: (pin: string) => Promise<{ success: boolean; error?: string }>;
  lockMessenger: () => void;
  logout: () => Promise<void>;
  updateUserProfile: (updates: Partial<UserProfile>) => Promise<void>;
  refreshProfile: () => Promise<void>;
  verifyAccountForDeletion: (email: string, password: string) => Promise<void>;
  permanentlyDeleteAccount: (email: string, password: string) => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<StandaloneUser | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [hasPin, setHasPin] = useState<boolean | null>(null);
  const [isUnlocked, setIsUnlocked] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);

  const hydrateUserSession = async (currentUser: StandaloneUser) => {
    try {
      const meRes = await apiRequest<{ user: UserProfile }>('/api/auth/me').catch(() => null);
      const serverUser = meRes?.user || null;

      const effectivePrivacy =
        serverUser?.privacySettings || chatStore.getPrivacySettings();
      const activeProfile: UserProfile = {
        uid: currentUser.uid,
        username: serverUser?.username || currentUser.username || 'member',
        displayName: serverUser?.displayName || currentUser.displayName || 'Member',
        email: serverUser?.email || currentUser.email || '',
        role: serverUser?.role || currentUser.role || 'member',
        isPermanentOwner: Boolean(
          serverUser?.isPermanentOwner || serverUser?.role === 'admin' || currentUser.isPermanentOwner
        ),
        hasPin: Boolean(serverUser?.hasPin ?? currentUser.hasPin),
        photoURL: serverUser?.photoURL ?? currentUser.photoURL ?? '',
        bio: serverUser?.bio || currentUser.bio || 'Available on ERROREX',
        privacySettings: effectivePrivacy,
        isOnline: true,
        lastSeen: serverUser?.lastSeen || new Date().toISOString(),
        createdAt: serverUser?.createdAt || new Date().toISOString()
      };

      setUserProfile(activeProfile);
      chatStore.saveUserProfile(activeProfile);
      chatStore.ensureSelfConversation(activeProfile);
      if (effectivePrivacy) {
        localStorage.setItem('errorex_privacy_v5', JSON.stringify(effectivePrivacy));
      }
      localStorage.setItem('errorex_last_uid', currentUser.uid);

      await Promise.all([
        hydrateStandaloneFromBackend(currentUser.uid),
        chatStore.hydrateFromBackend(currentUser.uid)
      ]);
      await ensurePermanentOwnerFriendship(currentUser.uid);
      chatStore.ensureSelfConversation(activeProfile);
    } catch (err) {
      console.warn('[Auth] Profile hydrate notice:', err);
    }
  };

  const checkHasPin = async (currentUser: StandaloneUser) => {
    try {
      const res = await apiRequest<{ hasPin: boolean }>('/api/pin/status');
      const has = Boolean(res.hasPin);

      setHasPin(has);
      if (has) {
        localStorage.setItem(`errorex_pin_set_${currentUser.uid}`, 'true');
      } else {
        localStorage.removeItem(`errorex_pin_set_${currentUser.uid}`);
      }
      return;
    } catch {
      const localFlag = localStorage.getItem(`errorex_pin_set_${currentUser.uid}`) === 'true';
      setHasPin(currentUser.hasPin ?? localFlag);
    }
  };

  useEffect(() => {
    const oldSession = localStorage.getItem('errorex_session');
    if (oldSession && isLegacyTestAccount(oldSession)) {
      localStorage.removeItem('errorex_session');
    }

    let isMounted = true;

    const handleUserChange = async (currentUser: StandaloneUser | null) => {
      if (!isMounted) return;
      if (currentUser) {
        setUser(currentUser);
        await Promise.all([hydrateUserSession(currentUser), checkHasPin(currentUser)]);
        if (!isMounted) return;
        const isSessionUnlocked = localStorage.getItem(`errorex_unlocked_${currentUser.uid}`) === 'true';
        setIsUnlocked(isSessionUnlocked);
        if (isMounted) setLoading(false);
      } else {
        setUser(null);
        setUserProfile(null);
        setHasPin(null);
        setIsUnlocked(false);
      }
    };

    const unsubscribe = standaloneAuth.onAuthStateChanged(u => {
      void handleUserChange(u);
    });

    standaloneAuth
      .restoreSession()
      .then(restored => {
        if (!isMounted) return;
        if (!restored) {
          setUser(null);
          setUserProfile(null);
          setHasPin(null);
          setIsUnlocked(false);
          setLoading(false);
        }
      })
      .catch(() => {
        if (isMounted) setLoading(false);
      });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, []);

  // Durable Objects WebSocket carries instant online/offline presence; DB sync throttled >= 60s
  useEffect(() => {
    if (!user) return;
    let lastDbPresenceSync = 0;

    const markPresence = async (online: boolean, forceDb = false) => {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      setUserProfile(prev => (prev ? { ...prev, isOnline: online, lastSeen: nowIso } : prev));

      if (!forceDb && nowMs - lastDbPresenceSync < 60000) return;
      lastDbPresenceSync = nowMs;

      try {
        await apiRequest('/api/users/me', {
          method: 'PATCH',
          body: JSON.stringify({ isOnline: online })
        });
      } catch {
        // quiet when offline
      }
    };

    void markPresence(typeof navigator !== 'undefined' ? navigator.onLine : true, true);

    const handleOnline = async () => {
      await markPresence(true);
      await Promise.all([
        hydrateStandaloneFromBackend(user.uid).catch(() => {}),
        chatStore.hydrateFromBackend(user.uid).catch(() => {})
      ]);
    };

    const handleOffline = () => {
      void markPresence(false, true);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        const onlineNow = typeof navigator !== 'undefined' ? navigator.onLine : true;
        void markPresence(onlineNow);
        if (onlineNow) {
          hydrateStandaloneFromBackend(user.uid).catch(() => {});
          chatStore.hydrateFromBackend(user.uid).catch(() => {});
        }
      } else if (document.visibilityState === 'hidden') {
        void markPresence(false, true);
        sendOfflineBeacon(user.uid);
      }
    };

    const handleUnload = () => {
      sendOfflineBeacon(user.uid);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handleUnload);
    window.addEventListener('beforeunload', handleUnload);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handleUnload);
      window.removeEventListener('beforeunload', handleUnload);
    };
  }, [user?.uid]);

  const verifyPin = async (pin: string) => {
    const cleanPin = pin.trim();
    if (!/^\d{8}$/.test(cleanPin) || !user) {
      return { unlocked: false };
    }

    try {
      const data = await apiRequest<{
        unlocked: boolean;
        cooldown?: boolean;
        remainingSeconds?: number;
      }>('/api/pin/verify', {
        method: 'POST',
        body: JSON.stringify({ pin: cleanPin })
      });

      if (data.unlocked) {
        setIsUnlocked(true);
        localStorage.setItem(`errorex_unlocked_${user.uid}`, 'true');
        return { unlocked: true };
      }
      return {
        unlocked: false,
        cooldown: data.cooldown,
        remainingSeconds: data.remainingSeconds
      };
    } catch (err: any) {
      if (err?.status === 429 && err?.data) {
        return {
          unlocked: false,
          cooldown: true,
          remainingSeconds: err.data.remainingSeconds
        };
      }
      return { unlocked: false };
    }
  };

  const setupPin = async (pin: string) => {
    if (!user) return { success: false, error: 'User not signed in' };
    if (!/^\d{8}$/.test(pin)) {
      return { success: false, error: 'PIN must be exactly 8 numeric digits.' };
    }

    try {
      await apiRequest('/api/pin/set', {
        method: 'POST',
        body: JSON.stringify({ pin })
      });

      localStorage.setItem(`errorex_pin_set_${user.uid}`, 'true');
      localStorage.setItem(`errorex_unlocked_${user.uid}`, 'true');
      localStorage.setItem('errorex_last_uid', user.uid);
      setHasPin(true);
      setIsUnlocked(true);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to save secret PIN.' };
    }
  };

  const lockMessenger = () => {
    if (user) {
      localStorage.removeItem(`errorex_unlocked_${user.uid}`);
    }
    setIsUnlocked(false);
  };

  const logout = async () => {
    chatStore.stopRealtime();
    stopStandaloneRealtime();
    if (user) {
      localStorage.removeItem(`errorex_unlocked_${user.uid}`);
    }
    await standaloneAuth.signOut();
    setIsUnlocked(false);
    setUser(null);
    setUserProfile(null);
    setHasPin(null);
  };

  const updateUserProfile = async (updates: Partial<UserProfile>) => {
    if (!user) return;
    const mergedProfile: UserProfile = {
      ...(userProfile || ({} as UserProfile)),
      ...updates,
      uid: user.uid,
      email: user.email || '',
      role: userProfile?.role || user.role || 'member',
      isPermanentOwner: Boolean(userProfile?.isPermanentOwner || userProfile?.role === 'admin'),
      privacySettings:
        updates.privacySettings || userProfile?.privacySettings || chatStore.getPrivacySettings(),
      updatedAt: new Date().toISOString()
    };

    await syncUserToDirectory(mergedProfile);
    setUserProfile(prev => (prev ? { ...prev, ...updates } : mergedProfile));
    chatStore.saveUserProfile(mergedProfile);
    await standaloneAuth.updateProfile(user, {
      displayName: updates.displayName,
      photoURL: updates.photoURL,
      bio: updates.bio
    });
  };

  const refreshProfile = async () => {
    if (user) {
      await hydrateUserSession(user);
    }
  };

  const verifyAccountForDeletion = async (email: string, password: string) => {
    if (!user) throw new Error('No active account session found.');
    await standaloneAuth.verifyCurrentCredentials(user, email, password);
  };

  const permanentlyDeleteAccount = async (email: string, password: string) => {
    if (!user) throw new Error('No active account session found.');
    const uid = user.uid;
    await standaloneAuth.permanentlyDeleteAccount(user, email, password);
    chatStore.clearUserData(uid);
    setIsUnlocked(false);
    setUser(null);
    setUserProfile(null);
    setHasPin(null);
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        userProfile,
        hasPin,
        isUnlocked,
        loading,
        verifyPin,
        setupPin,
        lockMessenger,
        logout,
        updateUserProfile,
        refreshProfile,
        verifyAccountForDeletion,
        permanentlyDeleteAccount
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
