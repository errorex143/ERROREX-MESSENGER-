import React, { useState, useEffect } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ThemeProvider } from './context/ThemeContext';
import { Calculator } from './components/calculator/Calculator';
import { PinSetupScreen } from './components/auth/PinSetupScreen';
import { AuthModal } from './components/auth/AuthModal';
import { MessengerDashboard } from './components/messenger/MessengerDashboard';
import { chatStore } from './lib/chatStore';
import { formatChatPreviewText } from './components/common/CustomStickers';
import {
  registerNotificationServiceWorker,
  subscribeBrowserToWebPush,
  syncServiceWorkerState,
  ensureAudioUnlocked,
  playMessageNotificationChime,
  triggerDeviceVibration,
  dispatchSystemNotification,
  getNotificationPrefs
} from './lib/notifications';
import { getSupabaseCredentials } from './lib/supabase';
import { getCollectionData } from './lib/standaloneApi';
import { UserProfile } from './types';

function MainApp() {
  const { user, hasPin, isUnlocked, loading } = useAuth();
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);

  useEffect(() => {
    registerNotificationServiceWorker();
    ensureAudioUnlocked();

    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const onSwMessage = (event: MessageEvent) => {
        if (event.data?.type === 'ERROREX_NOTIFICATION_CLICK' && event.data?.conversationId) {
          try {
            localStorage.setItem('errorex_pending_open_conv', String(event.data.conversationId));
          } catch {
            // quiet
          }
          window.dispatchEvent(
            new CustomEvent('errorex-open-conversation', {
              detail: {
                conversationId: event.data.conversationId,
                alertType: event.data.alertType || 'message'
              }
            })
          );
        }
      };
      navigator.serviceWorker.addEventListener('message', onSwMessage);
      return () => navigator.serviceWorker.removeEventListener('message', onSwMessage);
    }
  }, []);

  // Register Web Push & sync SW IndexedDB config whenever user session is active
  useEffect(() => {
    if (!user?.uid) return;
    const creds = getSupabaseCredentials();
    const prefs = getNotificationPrefs();
    syncServiceWorkerState({
      uid: user.uid,
      supabaseUrl: creds.url,
      supabaseAnonKey: creds.anonKey,
      vibrateEnabled: prefs.vibrateEnabled,
      stealthCalculatorMode: prefs.stealthCalculatorMode
    }).catch(() => {});
    subscribeBrowserToWebPush(user.uid).catch(() => {});
  }, [user?.uid]);

  // Background notification bridge while user is logged in but locked on Calculator / minimized
  useEffect(() => {
    if (!user?.uid || isUnlocked) return;

    const uid = user.uid;
    const syncTitle = () => {
      const prefs = getNotificationPrefs();
      const totalUnread = chatStore
        .getConversations(uid)
        .reduce((acc, c) => acc + (c.unreadCount || 0), 0);
      if (prefs.stealthCalculatorMode !== false) {
        document.title = totalUnread > 0 ? `(${totalUnread}) Calculator` : 'Calculator';
      } else {
        document.title = totalUnread > 0 ? `(${totalUnread}) ERROREX` : 'ERROREX';
      }
    };
    syncTitle();
    const unsubStore = chatStore.subscribe(syncTitle);

    const unsubIncoming = chatStore.subscribeIncomingMessages(({ message, conversation }) => {
      if (!conversation || conversation.isMuted || conversation.isBlocked) return;

      playMessageNotificationChime();
      triggerDeviceVibration();

      const prefs = getNotificationPrefs();
      const profiles = getCollectionData<UserProfile>('userProfiles');
      const senderProfile = profiles.find(p => p.uid === message.senderId);
      const senderName =
        senderProfile?.displayName ||
        conversation.participantDetails?.[message.senderId]?.displayName ||
        message.senderName ||
        'New Message';

      const rawPreview =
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

      // Show OS/status-bar notification (stealth Calculator logo by default, hides message text)
      dispatchSystemNotification({
        title: prefs.showMessagePreview ? `${senderName}` : 'ERROREX Alert',
        body: prefs.showMessagePreview ? rawPreview : 'You received a new encrypted message.',
        tag: `errorex-msg-${message.conversationId}`,
        conversationId: message.conversationId,
        type: 'message'
      });
    });

    return () => {
      unsubStore();
      unsubIncoming();
      document.title = 'ERROREX';
    };
  }, [user?.uid, isUnlocked]);

  if (loading) {
    return (
      <div className="min-h-screen w-full flex flex-col items-center justify-center bg-[#050507] text-white">
        <div className="w-12 h-12 rounded-full border-2 border-[var(--accent-primary)] border-t-transparent animate-spin mb-4" />
        <span className="font-display tracking-[0.25em] text-xs uppercase gold-gradient-text">
          Initializing ERROREX
        </span>
      </div>
    );
  }

  // If user is authenticated but hasn't set up their secret 8-digit PIN yet:
  if (user && hasPin === false) {
    return <PinSetupScreen />;
  }

  // If user is authenticated and has unlocked the secret PIN:
  if (user && isUnlocked) {
    return <MessengerDashboard />;
  }

  // Default Sovereign Facade: The Real Functional Luxury Calculator
  return (
    <>
      <Calculator onOpenAuth={() => setIsAuthModalOpen(true)} />
      <AuthModal
        isOpen={isAuthModalOpen}
        onClose={() => setIsAuthModalOpen(false)}
      />
    </>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <MainApp />
      </AuthProvider>
    </ThemeProvider>
  );
}
