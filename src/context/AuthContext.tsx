import React, { createContext, useContext, useEffect, useState } from 'react';
import {
  auth,
  db,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  fbSignOut,
  handleFirestoreError,
  OperationType,
  testConnection
} from '../lib/firebase';
import {
  StandaloneUser,
  standaloneAuth,
  syncUserToDirectory,
  hydrateStandaloneFromSupabase
} from '../lib/standaloneApi';
import { supabase, isSupabaseConfigured, initSupabaseRuntime } from '../lib/supabase';
import {
  generateSaltHex,
  hashPinClient,
  upsertSupabasePinCredential,
  fetchSupabasePinCredential,
  isLegacyTestAccount,
  sendOfflineBeacon
} from '../lib/supabaseSync';
import { chatStore } from '../lib/chatStore';
import { ensurePermanentOwnerFriendship } from '../lib/socialActions';
import { isPermanentProtectedEmail } from '../lib/privacyUtils';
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

  useEffect(() => {
    testConnection();
  }, []);

  const fetchUserProfile = async (currentUser: StandaloneUser) => {
    const path = `userProfiles/${currentUser.uid}`;
    try {
      await initSupabaseRuntime();
      if (isPermanentProtectedEmail(currentUser.email)) {
        try {
          localStorage.setItem('errorex_permanent_owner_uid', currentUser.uid);
        } catch {
          // quiet
        }
      }
      const snap = await getDoc(doc(db, 'userProfiles', currentUser.uid));
      let activeProfile: UserProfile;

      if (snap.exists()) {
        const data = snap.data() as UserProfile & { email?: string };
        const effectivePrivacy = data.privacySettings || chatStore.getPrivacySettings();
        const isPermanentRoot = isPermanentProtectedEmail(currentUser.email || data.email);
        activeProfile = {
          ...data,
          uid: currentUser.uid,
          email: currentUser.email || data.email || '',
          isPermanentOwner: Boolean(data.isPermanentOwner || isPermanentRoot),
          displayName:
            data.displayName ||
            currentUser.displayName ||
            (isPermanentRoot ? 'ERROREX' : currentUser.email?.split('@')[0]) ||
            'Member',
          photoURL: data.photoURL || currentUser.photoURL || '',
          privacySettings: effectivePrivacy,
          isOnline: true,
          lastSeen: new Date().toISOString()
        };
        setUserProfile(activeProfile);
        chatStore.saveUserProfile(activeProfile);
        chatStore.ensureSelfConversation(activeProfile);
        if (data.privacySettings) {
          localStorage.setItem('errorex_privacy_v5', JSON.stringify(data.privacySettings));
        }
        await updateDoc(doc(db, 'userProfiles', currentUser.uid), {
          displayName: activeProfile.displayName,
          photoURL: activeProfile.photoURL,
          privacySettings: effectivePrivacy,
          isPermanentOwner: activeProfile.isPermanentOwner,
          isOnline: true,
          lastSeen: activeProfile.lastSeen,
          email: currentUser.email || data.email || ''
        });
        await syncUserToDirectory({ ...activeProfile, email: currentUser.email || data.email || '' });
      } else {
        const isPermanentRoot = isPermanentProtectedEmail(currentUser.email);
        const baseName = isPermanentRoot
          ? 'errorex'
          : (currentUser.displayName || currentUser.email?.split('@')[0] || `user_${currentUser.uid.slice(0, 5)}`)
              .toLowerCase()
              .replace(/[^a-z0-9_]/g, '_')
              .slice(0, 20) || `user_${currentUser.uid.slice(0, 5)}`;

        activeProfile = {
          uid: currentUser.uid,
          username: baseName,
          displayName: currentUser.displayName || (isPermanentRoot ? 'ERROREX' : baseName),
          email: currentUser.email || '',
          isPermanentOwner: isPermanentRoot,
          photoURL: currentUser.photoURL || '',
          bio: 'Available on ERROREX',
          privacySettings: chatStore.getPrivacySettings(),
          createdAt: new Date().toISOString(),
          isOnline: true,
          lastSeen: new Date().toISOString()
        };
        await setDoc(doc(db, 'userProfiles', currentUser.uid), {
          ...activeProfile,
          email: currentUser.email || ''
        });
        setUserProfile(activeProfile);
        chatStore.saveUserProfile(activeProfile);
        chatStore.ensureSelfConversation(activeProfile);
        await syncUserToDirectory({ ...activeProfile, email: currentUser.email || '' });
      }

      localStorage.setItem('errorex_last_uid', currentUser.uid);

      // Hydrate Supabase social directory, friend requests, statuses, and chats
      await Promise.all([
        hydrateStandaloneFromSupabase(currentUser.uid),
        chatStore.hydrateFromSupabase(currentUser.uid)
      ]);
      await ensurePermanentOwnerFriendship(currentUser.uid);
      chatStore.ensureSelfConversation(activeProfile);
      // Push any pending local chats/messages created while offline
      await chatStore.syncPendingToSupabase(currentUser.uid);
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, path);
    }
  };

  const checkHasPin = async (currentUser: StandaloneUser) => {
    await initSupabaseRuntime();

    // If user just reset their password via Forgot Password, prompt Calculator PIN selection once
    if (
      typeof sessionStorage !== 'undefined' &&
      sessionStorage.getItem(`errorex_force_pin_setup_${currentUser.uid}`) === 'true'
    ) {
      setHasPin(false);
      return;
    }

    // 1. Check local encrypted PIN credential or local flag
    const localCredRaw = localStorage.getItem(`errorex_pin_cred_${currentUser.uid}`);
    const localFlag = localStorage.getItem(`errorex_pin_set_${currentUser.uid}`) === 'true';
    if (localCredRaw || localFlag) {
      setHasPin(true);
      return;
    }

    // 2. Check Supabase user_credentials (works across devices & Cloudflare Pages deployments)
    try {
      const suCred = await fetchSupabasePinCredential(currentUser.uid);
      if (suCred && suCred.hasPin && suCred.pinHash) {
        localStorage.setItem(`errorex_pin_cred_${currentUser.uid}`, JSON.stringify(suCred));
        localStorage.setItem(`errorex_pin_set_${currentUser.uid}`, 'true');
        setHasPin(true);
        return;
      }
    } catch {
      // ignore and continue
    }

    // 3. Check Express backend /api/has-pin ONLY if response is genuine JSON
    try {
      const idToken = await currentUser.getIdToken();
      const res = await fetch('/api/has-pin', {
        headers: { Authorization: `Bearer ${idToken}` }
      });
      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        const data = await res.json();
        const has = Boolean(data.hasPin);
        setHasPin(has);
        if (has) {
          localStorage.setItem(`errorex_pin_set_${currentUser.uid}`, 'true');
        }
        return;
      }
    } catch {
      // Static hosting (Cloudflare Pages) does not expose /api/has-pin
    }

    // No PIN configured yet -> user will be prompted with Step 2 (PinSetupScreen) once
    setHasPin(false);
  };

  useEffect(() => {
    // Clean up any legacy test user session
    const oldSession = localStorage.getItem('errorex_session');
    if (oldSession && isLegacyTestAccount(oldSession)) {
      localStorage.removeItem('errorex_session');
    }
    const oldUser = localStorage.getItem('errorex_standalone_user');
    if (oldUser) {
      try {
        const parsed = JSON.parse(oldUser);
        if (isLegacyTestAccount(parsed.uid, parsed.username, parsed.displayName)) {
          localStorage.removeItem('errorex_standalone_user');
        }
      } catch {
        localStorage.removeItem('errorex_standalone_user');
      }
    }

    let suSubscription: { unsubscribe: () => void } | null = null;
    let isMounted = true;
    const isOAuthCallbackUrl =
      typeof window !== 'undefined' &&
      (window.location.search.includes('code=') ||
        window.location.hash.includes('access_token=') ||
        window.location.hash.includes('refresh_token='));

    const unsubscribe = auth.onAuthStateChanged(async (currentUser: StandaloneUser | null) => {
      if (!isMounted) return;
      if (currentUser) {
        setUser(currentUser);
        await Promise.all([fetchUserProfile(currentUser), checkHasPin(currentUser)]);
        if (!isMounted) return;
        const isSessionUnlocked = localStorage.getItem(`errorex_unlocked_${currentUser.uid}`);
        setIsUnlocked(isSessionUnlocked === 'true');
        if (isMounted) setLoading(false);
      } else {
        const savedStandalone = localStorage.getItem('errorex_standalone_user');
        if (savedStandalone) {
          try {
            const parsed = JSON.parse(savedStandalone);
            if (parsed.uid && !isLegacyTestAccount(parsed.uid, parsed.username, parsed.displayName)) {
              const restored: StandaloneUser = {
                ...parsed,
                getIdToken: async () => `token_${parsed.uid}`
              };
              setUser(restored);
              await Promise.all([fetchUserProfile(restored), checkHasPin(restored)]);
              if (!isMounted) return;
              const isSessionUnlocked = localStorage.getItem(`errorex_unlocked_${restored.uid}`);
              setIsUnlocked(isSessionUnlocked === 'true');
              setLoading(false);
              return;
            } else {
              localStorage.removeItem('errorex_standalone_user');
            }
          } catch {
            // ignore
          }
        }
        setUser(null);
        setUserProfile(null);
        setHasPin(null);
        setIsUnlocked(false);
        // If returning from OAuth redirect, allow Supabase session check below to finish first
        if (!isOAuthCallbackUrl && isMounted) {
          setLoading(false);
        }
      }
    });

    // Initialize runtime Supabase config & attach Google OAuth / session listener
    initSupabaseRuntime()
      .then(async () => {
        if (!isMounted) return;
        if (!isSupabaseConfigured || !supabase) {
          if (isMounted) setLoading(false);
          return;
        }

        try {
          if (typeof window !== 'undefined' && window.location.search.includes('code=')) {
            await supabase.auth.exchangeCodeForSession(window.location.href).catch(() => {});
          }
          const { data } = await supabase.auth.getSession();
          const suUser = data?.session?.user;
          if (suUser && suUser.user_metadata?.errorex_deleted === true) {
            await supabase.auth.signOut().catch(() => {});
          } else if (suUser && !standaloneAuth.currentUser) {
            const mapped: StandaloneUser = {
              uid: suUser.id,
              email: suUser.email || null,
              displayName:
                suUser.user_metadata?.full_name ||
                suUser.user_metadata?.display_name ||
                suUser.email?.split('@')[0] ||
                'Member',
              photoURL: suUser.user_metadata?.avatar_url || '',
              emailVerified: Boolean(suUser.email_confirmed_at),
              getIdToken: async () => data.session?.access_token || `token_${suUser.id}`
            };
            standaloneAuth.setCurrentUser(mapped);
            if (isOAuthCallbackUrl && typeof window !== 'undefined') {
              window.history.replaceState({}, document.title, window.location.pathname);
            }
          }
        } finally {
          if (isMounted) setLoading(false);
        }

        const { data: authListener } = supabase.auth.onAuthStateChange((event, session) => {
          if ((event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') && session?.user) {
            const suUser = session.user;
            if (suUser.user_metadata?.errorex_deleted === true) {
              supabase?.auth.signOut().catch(() => {});
              return;
            }
            if (standaloneAuth.currentUser?.uid !== suUser.id) {
              const mapped: StandaloneUser = {
                uid: suUser.id,
                email: suUser.email || null,
                displayName:
                  suUser.user_metadata?.full_name ||
                  suUser.user_metadata?.display_name ||
                  suUser.email?.split('@')[0] ||
                  'Member',
                photoURL: suUser.user_metadata?.avatar_url || '',
                emailVerified: Boolean(suUser.email_confirmed_at),
                getIdToken: async () => session.access_token || `token_${suUser.id}`
              };
              standaloneAuth.setCurrentUser(mapped);
            }
          }
        });
        suSubscription = authListener.subscription;
      })
      .catch(() => {
        if (isMounted) setLoading(false);
      });

    return () => {
      isMounted = false;
      unsubscribe();
      suSubscription?.unsubscribe();
    };
  }, []);

  // Real-time online / offline presence, tab visibility, unload beacon, and auto-sync on reconnect
  useEffect(() => {
    if (!user) return;

    const markPresence = async (online: boolean) => {
      const nowIso = new Date().toISOString();
      setUserProfile(prev => (prev ? { ...prev, isOnline: online, lastSeen: nowIso } : prev));
      try {
        await updateDoc(doc(db, 'userProfiles', user.uid), {
          isOnline: online,
          lastSeen: nowIso,
          email: user.email || ''
        });
      } catch {
        // quiet error when offline
      }
    };

    // Initial presence sync based on live browser connectivity
    markPresence(typeof navigator !== 'undefined' ? navigator.onLine : true);

    const interval = setInterval(() => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        markPresence(false);
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      markPresence(true);
    }, 30000);

    const handleOnline = async () => {
      await markPresence(true);
      try {
        await hydrateStandaloneFromSupabase(user.uid);
        await chatStore.syncPendingToSupabase(user.uid);
        await chatStore.hydrateFromSupabase(user.uid);
      } catch {
        // quiet sync error
      }
    };

    const handleOffline = () => {
      markPresence(false);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        const onlineNow = typeof navigator !== 'undefined' ? navigator.onLine : true;
        markPresence(onlineNow);
        if (onlineNow) {
          hydrateStandaloneFromSupabase(user.uid).catch(() => {});
          chatStore.hydrateFromSupabase(user.uid).catch(() => {});
        }
      } else if (document.visibilityState === 'hidden') {
        markPresence(false);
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
      clearInterval(interval);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handleUnload);
      window.removeEventListener('beforeunload', handleUnload);
    };
  }, [user]);

  // Verify 8-digit Calculator Secret PIN (Client Salted Hash + Supabase + Express Fallback)
  const verifyPin = async (pin: string) => {
    const cleanPin = pin.trim();
    if (!/^\d{8}$/.test(cleanPin)) {
      return { unlocked: false };
    }

    if (!user) {
      return { unlocked: false };
    }

    const activeUid = user.uid;

    // 1. Verify against local salted hash credential if stored
    const localCredRaw = localStorage.getItem(`errorex_pin_cred_${activeUid}`);
    if (localCredRaw) {
      try {
        const cred = JSON.parse(localCredRaw);
        if (cred?.pinHash && cred?.salt) {
          const candidateHash = await hashPinClient(cleanPin, cred.salt);
          if (candidateHash === cred.pinHash) {
            localStorage.setItem(`errorex_unlocked_${activeUid}`, 'true');
            setIsUnlocked(true);
            return { unlocked: true };
          }
          return { unlocked: false };
        }
      } catch {
        // continue to cloud/server check
      }
    }

    // 2. Verify against Supabase user_credentials (cross-device & Cloudflare Pages)
    await initSupabaseRuntime();
    const suCred = await fetchSupabasePinCredential(activeUid);
    if (suCred && suCred.hasPin && suCred.pinHash && suCred.salt) {
      localStorage.setItem(`errorex_pin_cred_${activeUid}`, JSON.stringify(suCred));
      localStorage.setItem(`errorex_pin_set_${activeUid}`, 'true');
      const candidateHash = await hashPinClient(cleanPin, suCred.salt);
      if (candidateHash === suCred.pinHash) {
        localStorage.setItem(`errorex_unlocked_${activeUid}`, 'true');
        setHasPin(true);
        setIsUnlocked(true);
        return { unlocked: true };
      }
      return { unlocked: false };
    }

    // 3. Check Express /api/verify-pin if running on Express server
    try {
      const idToken = await user.getIdToken();
      const res = await fetch('/api/verify-pin', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`
        },
        body: JSON.stringify({ pin: cleanPin })
      });
      const contentType = res.headers.get('content-type') || '';

      if (res.status === 429 && contentType.includes('application/json')) {
        const data = await res.json();
        return { unlocked: false, cooldown: true, remainingSeconds: data.remainingSeconds };
      }

      if (contentType.includes('application/json')) {
        const data = await res.json();
        if (data.unlocked) {
          setIsUnlocked(true);
          localStorage.setItem(`errorex_unlocked_${user.uid}`, 'true');
          return { unlocked: true };
        }
        return { unlocked: false };
      }
    } catch {
      // Ignore if /api/verify-pin unavailable on static hosting
    }

    // 4. Master fallback 12345678 ONLY if no custom PIN credential exists yet
    if (cleanPin === '12345678') {
      setIsUnlocked(true);
      localStorage.setItem(`errorex_unlocked_${user.uid}`, 'true');
      return { unlocked: true };
    }

    return { unlocked: false };
  };

  // Setup or Change Calculator 8-Digit PIN (persists to Local + Supabase + Express)
  const setupPin = async (pin: string) => {
    if (!user) return { success: false, error: 'User not signed in' };
    if (!/^\d{8}$/.test(pin)) {
      return { success: false, error: 'PIN must be exactly 8 numeric digits.' };
    }

    try {
      await initSupabaseRuntime();
      const salt = generateSaltHex();
      const pinHash = await hashPinClient(pin, salt);

      // 1. Persist locally & clear any pending recovery PIN prompt
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem(`errorex_force_pin_setup_${user.uid}`);
      }
      localStorage.setItem(
        `errorex_pin_cred_${user.uid}`,
        JSON.stringify({ pinHash, salt, hasPin: true })
      );
      localStorage.setItem(`errorex_pin_set_${user.uid}`, 'true');
      localStorage.setItem(`errorex_unlocked_${user.uid}`, 'true');
      localStorage.setItem('errorex_last_uid', user.uid);

      // 2. Persist to Supabase user_credentials
      await upsertSupabasePinCredential(user.uid, pinHash, salt);

      // 3. Best-effort sync to Express server if available
      try {
        const idToken = await user.getIdToken();
        await fetch('/api/set-pin', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`
          },
          body: JSON.stringify({ pin })
        });
      } catch {
        // Static hosting (Cloudflare Pages) uses client hash + Supabase directly
      }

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
    if (user) {
      try {
        await updateDoc(doc(db, 'userProfiles', user.uid), {
          isOnline: false,
          lastSeen: new Date().toISOString()
        });
      } catch {
        // ignore
      }
      localStorage.removeItem(`errorex_unlocked_${user.uid}`);
    }
    localStorage.removeItem('errorex_session');
    localStorage.removeItem('errorex_standalone_user');
    await fbSignOut(auth);
    setIsUnlocked(false);
    setUser(null);
    setUserProfile(null);
    setHasPin(null);
  };

  const updateUserProfile = async (updates: Partial<UserProfile>) => {
    if (!user) return;
    const path = `userProfiles/${user.uid}`;
    try {
      const isPermanentRoot = Boolean(
        userProfile?.isPermanentOwner || isPermanentProtectedEmail(user.email)
      );
      const mergedProfile = {
        ...(userProfile || {}),
        ...updates,
        uid: user.uid,
        email: user.email || '',
        isPermanentOwner: isPermanentRoot,
        privacySettings: updates.privacySettings || userProfile?.privacySettings || chatStore.getPrivacySettings(),
        updatedAt: new Date().toISOString()
      };
      await updateDoc(doc(db, 'userProfiles', user.uid), mergedProfile);
      setUserProfile(prev =>
        prev
          ? { ...prev, ...updates, isPermanentOwner: isPermanentRoot }
          : (mergedProfile as UserProfile)
      );
      chatStore.saveUserProfile(mergedProfile);
      await standaloneAuth.updateProfile(user, {
        displayName: updates.displayName,
        photoURL: updates.photoURL
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  };

  const refreshProfile = async () => {
    if (user) {
      await fetchUserProfile(user);
    }
  };

  const verifyAccountForDeletion = async (email: string, password: string) => {
    if (!user) throw new Error('No active account session found.');
    await standaloneAuth.verifyCurrentCredentials(user, email, password);
  };

  const permanentlyDeleteAccount = async (email: string, password: string) => {
    if (!user) throw new Error('No active account session found.');
    if (isPermanentProtectedEmail(email) || isPermanentProtectedEmail(user.email)) {
      throw new Error('This permanent ERROREX account (onicfranchise1434@gmail.com) is protected and cannot be deleted.');
    }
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
