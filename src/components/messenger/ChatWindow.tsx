import React, { useState, useEffect, useRef } from 'react';
import { ChatMessage, Conversation, FriendRequest, Friendship, PrivacySettings, ThemeName, ColorMode, UserProfile } from '../../types';
import { chatStore } from '../../lib/chatStore';
import { db, collection, onSnapshot, getCollectionData } from '../../lib/standaloneApi';
import { sendFriendRequestOnce, acceptFriendRequestComplete } from '../../lib/socialActions';
import { isUserCurrentlyOnline, formatLastSeenStatus } from '../../lib/userPresence';
import { uploadMediaFile, uploadDataUrlAsMedia } from '../../lib/apiClient';
import {
  canViewProfilePhoto,
  canViewBio,
  canViewLastSeen,
  canExchangeReadReceipts,
  resolveTargetPrivacy,
  isPermanentOwnerAccount
} from '../../lib/privacyUtils';
import { useTheme, THEMES } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { EmojiKeyboard, LIVE_STICKERS } from '../common/EmojiKeyboard';
import { ReactionEmojiPicker } from '../common/ReactionEmojiPicker';
import { OwnerBadge } from '../common/OwnerBadge';
import { parseStickerToken, StickerIllustration, toStickerToken } from '../common/CustomStickers';
import { parseCustomStickerMessage, encodeCustomStickerMessage } from '../../lib/customStickerStore';
import { CreatedStickerView } from '../common/CreatedStickerView';
import { StickerSaveModal, ChatStickerTapTarget } from '../common/StickerSaveModal';
import { StickerCreatorModal, StickerCreatorDraft } from '../common/StickerCreatorModal';
import { AvatarPreviewModal, AvatarPreviewTarget } from '../common/AvatarPreviewModal';
import { AvatarCropModal } from '../common/AvatarCropModal';
import {
  WALLPAPER_PRESETS,
  ChatWallpaperConfig,
  getChatWallpaper,
  setChatWallpaper,
  setGlobalChatWallpaper,
  clearChatWallpaper,
  clearGlobalChatWallpaper,
  compressWallpaperImage,
  isImageWallpaper
} from '../../lib/chatWallpaper';
import {
  Send,
  Smile,
  Paperclip,
  Mic,
  CornerUpLeft,
  Trash2,
  Edit2,
  CheckCheck,
  X,
  Play,
  Pause,
  Image as ImageIcon,
  Lock,
  Globe,
  ArrowLeft,
  ShieldCheck,
  Volume2,
  Info,
  User,
  Settings,
  Palette,
  Eye,
  Sun,
  Moon,
  Laptop,
  Camera,
  Check,
  Bell,
  BellOff,
  Sparkles,
  MessageSquare,
  AlertTriangle,
  UserPlus,
  Clock,
  Crop,
  MoreVertical,
  Ban,
  Upload,
  RotateCcw,
  Plus,
  CheckSquare,
  LogOut,
  Search
} from 'lucide-react';

const HERALDIC_AVATARS = [
  'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150&auto=format&fit=crop&q=80',
  'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=150&auto=format&fit=crop&q=80',
  'https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=150&auto=format&fit=crop&q=80',
  'https://images.unsplash.com/photo-1494790108377-be9c29b29330?w=150&auto=format&fit=crop&q=80'
];

const WHATSAPP_STATUS_PRESETS = [
  'Available',
  'Busy',
  'At work',
  'In a meeting',
  'Sovereign Protocol Active',
  'Encrypted comms only',
  'Can’t talk, ERROREX only',
  'Vault Secured'
];

interface ChatWindowProps {
  conversation: Conversation;
  currentUserId: string;
  currentUserName: string;
  onCloseMobileChat?: () => void;
  alwaysShowBackButton?: boolean;
}

// WhatsApp-style Voice Note Player component (supports regular & strict 1x One-Time voice notes)
const VoiceNoteBubble: React.FC<{
  mediaUrl?: string;
  duration?: number;
  isOwn: boolean;
  isOneTime?: boolean;
  isConsumed?: boolean;
  wasStartedPreviously?: boolean;
  recipientListened?: boolean;
  onStartOnce?: () => void;
  onConsumeOnce?: () => void;
}> = ({
  mediaUrl,
  duration = 7,
  isOwn,
  isOneTime = false,
  isConsumed = false,
  wasStartedPreviously = false,
  recipientListened = false,
  onStartOnce,
  onConsumeOnce
}) => {
  const [isPlaying, setIsPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [localConsumed, setLocalConsumed] = useState(() => Boolean(isOneTime && !isOwn && wasStartedPreviously));
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const animIntervalRef = useRef<any>(null);
  const startedPlaybackRef = useRef(false);
  const consumedDoneRef = useRef(Boolean(isOneTime && !isOwn && (isConsumed || wasStartedPreviously)));
  const onStartOnceRef = useRef(onStartOnce);
  onStartOnceRef.current = onStartOnce;
  const onConsumeOnceRef = useRef(onConsumeOnce);
  onConsumeOnceRef.current = onConsumeOnce;

  const isLocked = isOneTime && !isOwn && (isConsumed || localConsumed);

  const finalizeOnceConsumption = () => {
    if (!isOneTime || isOwn || consumedDoneRef.current) return;
    consumedDoneRef.current = true;
    setLocalConsumed(true);
    setIsPlaying(false);
    setProgress(0);
    if (audioRef.current) {
      try {
        audioRef.current.pause();
        audioRef.current.src = '';
      } catch {
        // quiet
      }
      audioRef.current = null;
    }
    onConsumeOnceRef.current?.();
  };

  // If this 1x message was started in a prior session/mount before finishing, immediately seal it permanently
  useEffect(() => {
    if (isOneTime && !isOwn && wasStartedPreviously && !isConsumed) {
      onConsumeOnceRef.current?.();
    }
  }, [isOneTime, isOwn, wasStartedPreviously, isConsumed]);

  useEffect(() => {
    const handleUnload = () => {
      if (isOneTime && !isOwn && startedPlaybackRef.current && !consumedDoneRef.current) {
        consumedDoneRef.current = true;
        onConsumeOnceRef.current?.();
      }
    };
    window.addEventListener('beforeunload', handleUnload);
    return () => {
      window.removeEventListener('beforeunload', handleUnload);
      if (animIntervalRef.current) clearInterval(animIntervalRef.current);
      if (audioRef.current) {
        try {
          audioRef.current.pause();
          audioRef.current.src = '';
        } catch {
          // quiet
        }
      }
      if (isOneTime && !isOwn && startedPlaybackRef.current && !consumedDoneRef.current) {
        consumedDoneRef.current = true;
        onConsumeOnceRef.current?.();
      }
    };
  }, [isOneTime, isOwn]);

  const togglePlay = () => {
    if (isLocked || (isOneTime && !isOwn && consumedDoneRef.current)) return;

    if (mediaUrl) {
      if (!audioRef.current) {
        audioRef.current = new Audio(mediaUrl);
        audioRef.current.onended = () => {
          setIsPlaying(false);
          setProgress(0);
          finalizeOnceConsumption();
        };
        audioRef.current.ontimeupdate = () => {
          if (audioRef.current && audioRef.current.duration) {
            setProgress((audioRef.current.currentTime / audioRef.current.duration) * 100);
          }
        };
      }

      if (isPlaying) {
        // For 1x voice messages, pausing/stopping locks it after listening starts so it can never be reopened
        if (isOneTime && !isOwn) {
          finalizeOnceConsumption();
          return;
        }
        audioRef.current.pause();
        setIsPlaying(false);
      } else {
        if (isOneTime && !isOwn) {
          if (startedPlaybackRef.current) {
            finalizeOnceConsumption();
            return;
          }
          startedPlaybackRef.current = true;
          onStartOnceRef.current?.();
        } else {
          startedPlaybackRef.current = true;
        }
        audioRef.current.play().then(() => setIsPlaying(true)).catch(e => {
          console.warn('Audio play error, using simulated playback:', e);
          simulatePlayback();
        });
      }
    } else {
      simulatePlayback();
    }
  };

  const simulatePlayback = () => {
    if (isLocked) return;
    if (isPlaying) {
      if (isOneTime && !isOwn) {
        if (animIntervalRef.current) clearInterval(animIntervalRef.current);
        finalizeOnceConsumption();
        return;
      }
      setIsPlaying(false);
      if (animIntervalRef.current) clearInterval(animIntervalRef.current);
    } else {
      if (isOneTime && !isOwn) {
        startedPlaybackRef.current = true;
        onStartOnceRef.current?.();
      } else {
        startedPlaybackRef.current = true;
      }
      setIsPlaying(true);
      const totalSteps = Math.max(20, (duration || 5) * 10);
      let step = 0;
      animIntervalRef.current = setInterval(() => {
        step++;
        setProgress((step / totalSteps) * 100);
        if (step >= totalSteps) {
          clearInterval(animIntervalRef.current);
          setIsPlaying(false);
          setProgress(0);
          finalizeOnceConsumption();
        }
      }, 100);
    }
  };

  if (isLocked) {
    return (
      <div className="flex items-center gap-2 p-2 px-2.5 rounded-xl bg-black/20 border border-white/10 min-w-[165px] sm:min-w-[210px] opacity-80 select-none">
        <div className="w-7 h-7 sm:w-8 sm:h-8 rounded-full bg-neutral-700/70 text-neutral-300 flex items-center justify-center shrink-0 text-[11px] font-bold border border-white/15">
          1x
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-[11px] font-semibold text-neutral-300 truncate">Voice Played</p>
          <p className="text-[9.5px] font-mono text-neutral-400 truncate">One-time audio expired</p>
        </div>
        <Lock className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2 sm:gap-2.5 p-1.5 sm:p-2 px-2 sm:px-2.5 rounded-2xl bg-black/25 border border-white/10 min-w-[168px] sm:min-w-[225px]">
      <button
        type="button"
        onClick={togglePlay}
        className={`relative w-8 h-8 sm:w-9 sm:h-9 rounded-full flex items-center justify-center shrink-0 hover:scale-105 active:scale-95 transition-all shadow-md cursor-pointer ${
          isOneTime
            ? 'bg-amber-400 text-black ring-2 ring-amber-300/60'
            : 'bg-[var(--accent-primary)] text-black'
        }`}
        title={isPlaying ? (isOneTime && !isOwn ? 'Stop & expire 1x voice' : 'Pause voice memo') : (isOneTime ? 'Listen once (1x)' : 'Play voice memo')}
      >
        {isPlaying ? (
          <Pause className="w-3.5 h-3.5 sm:w-4 sm:h-4 fill-current" />
        ) : (
          <Play className="w-3.5 h-3.5 sm:w-4 sm:h-4 ml-0.5 fill-current" />
        )}
        {isOneTime && (
          <span className="absolute -top-1 -right-1 px-1 min-w-[15px] h-[15px] rounded-full bg-black text-amber-300 border border-amber-400 text-[8.5px] font-mono font-extrabold flex items-center justify-center leading-none">
            1
          </span>
        )}
      </button>

      <div className="flex-1 flex flex-col gap-0.5 sm:gap-1 min-w-0">
        {/* Animated Waveform Visualizer */}
        <div className="flex items-center gap-0.5 h-5 sm:h-6">
          {[40, 70, 30, 90, 60, 100, 45, 80, 55, 95, 35, 85, 65, 45, 75, 90, 50, 70].map((h, i) => {
            const barProgress = (i / 18) * 100;
            const isFilled = progress >= barProgress;
            return (
              <span
                key={i}
                style={{ height: `${h}%` }}
                className={`w-0.5 sm:w-1 rounded-full transition-all duration-150 ${
                  isFilled
                    ? 'bg-[var(--accent-primary)]'
                    : isOwn
                    ? 'bg-amber-400/40'
                    : 'bg-neutral-500/50'
                } ${isPlaying && isFilled ? 'opacity-100 scale-y-110' : 'opacity-75'}`}
              />
            );
          })}
        </div>

        <div className="flex items-center justify-between gap-1.5 text-[9.5px] sm:text-[10px] font-mono text-neutral-400">
          <span className="flex items-center gap-1 truncate">
            <Volume2 className="w-2.5 h-2.5 sm:w-3 sm:h-3 text-[var(--accent-primary)] shrink-0" />
            <span className="truncate">
              {isOneTime
                ? isOwn
                  ? recipientListened
                    ? '1x Played'
                    : '1x Voice'
                  : isPlaying
                  ? 'Listening 1x...'
                  : '1x Listen Once'
                : 'Voice Memo'}
            </span>
          </span>
          <span className="shrink-0">0:{duration < 10 ? `0${duration}` : duration}</span>
        </div>
      </div>
    </div>
  );
};

export const ChatWindow: React.FC<ChatWindowProps> = ({
  conversation,
  currentUserId,
  currentUserName,
  onCloseMobileChat,
  alwaysShowBackButton = false
}) => {
  const [messages, setMessages] = useState<ChatMessage[]>(() =>
    chatStore.getMessages(conversation.id)
  );
  const [inputText, setInputText] = useState('');
  const [replyingTo, setReplyingTo] = useState<ChatMessage | null>(null);
  const [editingMessage, setEditingMessage] = useState<ChatMessage | null>(null);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [isContactInfoOpen, setIsContactInfoOpen] = useState(false);
  const [isChatSettingsOpen, setIsChatSettingsOpen] = useState(false);
  const [chatSettingsTab, setChatSettingsTab] = useState<'profile' | 'privacy' | 'theme' | 'chat'>('profile');

  // Theme & Auth integration
  const { theme, setTheme, mode, setMode } = useTheme();
  const { userProfile, updateUserProfile } = useAuth();

  // Profile fields inside in-chat settings
  const storedProfile = chatStore.getUserProfile();
  const [myDisplayName, setMyDisplayName] = useState(userProfile?.displayName || storedProfile.displayName || currentUserName || 'User');
  const [myUsername, setMyUsername] = useState(userProfile?.username || storedProfile.username || 'user');
  const [myBio, setMyBio] = useState(userProfile?.bio || storedProfile.bio || 'Sovereign Account • Encrypted Vault Active');
  const [myPhotoURL, setMyPhotoURL] = useState(userProfile?.photoURL || storedProfile.photoURL || '');
  const [cropSourceUrl, setCropSourceUrl] = useState<string | null>(null);
  const [profileSavedNotice, setProfileSavedNotice] = useState(false);
  const dpUploadRef = useRef<HTMLInputElement>(null);

  // Delete message modal state (Delete for everyone vs Delete for me + Multi-Select Delete)
  const [messageToDelete, setMessageToDelete] = useState<ChatMessage | null>(null);
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [selectedMessageIds, setSelectedMessageIds] = useState<string[]>([]);
  const [isBulkDeleteModalOpen, setIsBulkDeleteModalOpen] = useState(false);
  const [reactionPickerMessageId, setReactionPickerMessageId] = useState<string | null>(null);
  const [dpPreviewTarget, setDpPreviewTarget] = useState<AvatarPreviewTarget | null>(null);
  const [stickerTapTarget, setStickerTapTarget] = useState<ChatStickerTapTarget | null>(null);
  const [remixStickerDraft, setRemixStickerDraft] = useState<StickerCreatorDraft | null>(null);

  // WhatsApp Privacy settings inside in-chat settings
  const [privacy, setPrivacy] = useState<PrivacySettings>(() => chatStore.getPrivacySettings());
  const [privacySavedNotice, setPrivacySavedNotice] = useState(false);

  // Chat-specific options & in-chat 3-dot menu + Wallpaper modal state
  const [isChatMenuOpen, setIsChatMenuOpen] = useState(false);
  const [isWallpaperModalOpen, setIsWallpaperModalOpen] = useState(false);
  const [isClearChatModalOpen, setIsClearChatModalOpen] = useState(false);
  const [clearChatConfirm, setClearChatConfirm] = useState(false);
  const [wallpaperConfig, setWallpaperConfig] = useState<ChatWallpaperConfig | null>(() =>
    getChatWallpaper(conversation.id)
  );
  const [wallpaperDraft, setWallpaperDraft] = useState<ChatWallpaperConfig>(() =>
    getChatWallpaper(conversation.id) || {
      url: WALLPAPER_PRESETS[0].value,
      dimOpacity: WALLPAPER_PRESETS[0].dimOpacity
    }
  );
  const [wallpaperError, setWallpaperError] = useState<string | null>(null);
  const [isProcessingWallpaper, setIsProcessingWallpaper] = useState(false);
  const [wallpaperCropSrc, setWallpaperCropSrc] = useState<string | null>(null);
  const chatMenuRef = useRef<HTMLDivElement>(null);
  const wallpaperFileRef = useRef<HTMLInputElement>(null);

  // In-chat Group Info & Editor state
  const [isGroupEditing, setIsGroupEditing] = useState(false);
  const [groupEditName, setGroupEditName] = useState('');
  const [groupEditDesc, setGroupEditDesc] = useState('');
  const [groupEditPhoto, setGroupEditPhoto] = useState('');
  const [groupEditVisibility, setGroupEditVisibility] = useState<'public' | 'private'>('private');
  const [groupEditMemberIds, setGroupEditMemberIds] = useState<string[]>([]);
  const [groupFriendSearch, setGroupFriendSearch] = useState('');
  const [groupDeleteConfirm, setGroupDeleteConfirm] = useState(false);
  const [groupCropSrc, setGroupCropSrc] = useState<string | null>(null);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const [hasMoreOlderMessages, setHasMoreOlderMessages] = useState(true);
  const groupPhotoInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const saved = getChatWallpaper(conversation.id);
    setWallpaperConfig(saved);
    setWallpaperDraft(
      saved || {
        url: WALLPAPER_PRESETS[0].value,
        dimOpacity: WALLPAPER_PRESETS[0].dimOpacity
      }
    );
    setIsChatMenuOpen(false);
    setIsSelectionMode(false);
    setSelectedMessageIds([]);
    setIsBulkDeleteModalOpen(false);
    setIsGroupEditing(false);
    setGroupDeleteConfirm(false);
    setHasMoreOlderMessages(true);
    setLoadingOlderMessages(false);
  }, [conversation.id]);

  useEffect(() => {
    if (!isChatMenuOpen) return;
    const handleOutside = (e: PointerEvent) => {
      if (chatMenuRef.current && !chatMenuRef.current.contains(e.target as Node)) {
        setIsChatMenuOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsChatMenuOpen(false);
    };
    document.addEventListener('pointerdown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('pointerdown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [isChatMenuOpen]);

  const handleOpenWallpaperModal = () => {
    const current = getChatWallpaper(conversation.id);
    setWallpaperDraft(
      current || {
        url: WALLPAPER_PRESETS[0].value,
        dimOpacity: WALLPAPER_PRESETS[0].dimOpacity
      }
    );
    setWallpaperError(null);
    setIsChatMenuOpen(false);
    setIsWallpaperModalOpen(true);
  };

  const handleWallpaperFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setWallpaperError(null);
    setIsProcessingWallpaper(true);
    try {
      const compressed = await compressWallpaperImage(file);
      setWallpaperCropSrc(compressed);
    } catch {
      setWallpaperError('Could not load that image. Please try another photo.');
    } finally {
      setIsProcessingWallpaper(false);
    }
  };

  const handleApplyWallpaper = (scope: 'chat' | 'all') => {
    try {
      setWallpaperError(null);
      if (scope === 'all') {
        setGlobalChatWallpaper(wallpaperDraft);
      } else {
        setChatWallpaper(conversation.id, wallpaperDraft);
      }
      setWallpaperConfig({ ...wallpaperDraft });
      setIsWallpaperModalOpen(false);
    } catch {
      setWallpaperError('Storage limit reached for large photos. Try a smaller photo or a preset wallpaper.');
    }
  };

  const handleResetWallpaper = () => {
    clearChatWallpaper(conversation.id);
    clearGlobalChatWallpaper();
    setWallpaperConfig(null);
    setWallpaperError(null);
    setIsWallpaperModalOpen(false);
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUsername = myUsername.trim().toLowerCase().replace(/[^a-z0-9_]/g, '') || 'user';
    chatStore.saveUserProfile({
      displayName: myDisplayName.trim(),
      username: cleanUsername,
      bio: myBio.trim(),
      photoURL: myPhotoURL
    });
    try {
      await updateUserProfile({
        displayName: myDisplayName.trim(),
        username: cleanUsername,
        bio: myBio.trim(),
        photoURL: myPhotoURL
      });
    } catch (err) {
      console.warn('Profile sync:', err);
    }
    setProfileSavedNotice(true);
    setTimeout(() => setProfileSavedNotice(false), 3000);
  };

  const handleDpUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onloadend = () => {
      setCropSourceUrl(reader.result as string);
    };
  };

  const updatePrivacyField = (key: keyof PrivacySettings, value: any) => {
    const updated = { ...privacy, [key]: value };
    setPrivacy(updated);
    chatStore.savePrivacySettings(updated);
    updateUserProfile({ privacySettings: updated }).catch(() => {});
    setPrivacySavedNotice(true);
    setTimeout(() => setPrivacySavedNotice(false), 2500);
  };

  const handleClearChatHistory = () => {
    chatStore.clearMessages(conversation.id);
    setMessages([]);
    setClearChatConfirm(false);
    setIsClearChatModalOpen(false);
  };

  // Voice recording state + auto-growing composer textarea ref
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [isOneTimeVoice, setIsOneTimeVoice] = useState(false);
  const isOneTimeVoiceRef = useRef(false);
  const recordingSecondsRef = useRef(0);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordingTimerRef = useRef<any>(null);

  const messageTextareaRef = useRef<HTMLTextAreaElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const el = messageTextareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 112)}px`;
  }, [inputText, isRecording]);

  const [directoryProfiles, setDirectoryProfiles] = useState<UserProfile[]>(() =>
    getCollectionData('userProfiles') as UserProfile[]
  );
  const [friendshipsList, setFriendshipsList] = useState<Friendship[]>(() =>
    getCollectionData<Friendship>('friendships')
  );
  const [friendRequestsList, setFriendRequestsList] = useState<FriendRequest[]>(() =>
    getCollectionData<FriendRequest>('friendRequests')
  );
  const [requestSending, setRequestSending] = useState(false);
  const [isBrowserOnline, setIsBrowserOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [, setPresenceTick] = useState(0);
  const [, setTypingTick] = useState(0);
  const typingLastSentRef = useRef<number>(0);
  const typingStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const unsubProfiles = onSnapshot(collection(db, 'userProfiles'), snap => {
      const list: UserProfile[] = [];
      snap.forEach((d: any) => list.push(d.data() as UserProfile));
      setDirectoryProfiles(list);
    });
    const unsubFriendships = onSnapshot(collection(db, 'friendships'), snap => {
      const list: Friendship[] = [];
      snap.forEach((d: any) => list.push({ id: d.id, ...(d.data() as Omit<Friendship, 'id'>) }));
      setFriendshipsList(list);
    });
    const unsubRequests = onSnapshot(collection(db, 'friendRequests'), snap => {
      const list: FriendRequest[] = [];
      snap.forEach((d: any) => list.push({ id: d.id, ...(d.data() as Omit<FriendRequest, 'id'>) }));
      setFriendRequestsList(list);
    });
    const unsubTyping = chatStore.subscribeTyping(() => setTypingTick(t => t + 1));
    const onOnline = () => setIsBrowserOnline(true);
    const onOffline = () => setIsBrowserOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    const tick = setInterval(() => setPresenceTick(t => t + 1), 20000);
    return () => {
      unsubProfiles();
      unsubFriendships();
      unsubRequests();
      unsubTyping();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      clearInterval(tick);
      if (typingStopTimerRef.current) {
        clearTimeout(typingStopTimerRef.current);
        typingStopTimerRef.current = null;
      }
      chatStore.emitTypingStatus(conversation.id, currentUserId, currentUserName || 'User', false);
    };
  }, [conversation.id, currentUserId, currentUserName]);

  const isSelfChat = chatStore.isSelfConversation(conversation, currentUserId);
  const isPersonalGroup = chatStore.isPersonalGroup(conversation, currentUserId);
  const isPublicGroup = Boolean(conversation.isGroup && conversation.groupVisibility === 'public');
  const isSoloGroup = Boolean(conversation.isGroup && conversation.participants.length <= 1);
  const isGroupAdmin = Boolean(
    conversation.isGroup &&
      (conversation.ownerId === currentUserId ||
        (Array.isArray(conversation.adminIds) && conversation.adminIds.includes(currentUserId)) ||
        isPersonalGroup)
  );
  const otherParticipantId = isSelfChat
    ? currentUserId
    : conversation.participants.find(p => p !== currentUserId) || conversation.participants[0] || '';

  const chatUsername = conversation.isGroup
    ? isSoloGroup
      ? 'Only You'
      : `${conversation.participants.length} members`
    : isSelfChat
    ? userProfile?.username || storedProfile.username || 'you'
    : conversation.participantDetails?.[otherParticipantId]?.username || 'contact';

  // Check saved contacts & live directory profiles
  const allContacts = chatStore.getContacts();
  const contactItem = isSelfChat
    ? undefined
    : allContacts.find(
        c =>
          (c.username && chatUsername && c.username.toLowerCase() === chatUsername.toLowerCase()) ||
          c.id === otherParticipantId
      );
  const liveProfile = isSelfChat
    ? userProfile || storedProfile
    : directoryProfiles.find(
        p => p.uid === otherParticipantId || (p.username && chatUsername && p.username.toLowerCase() === chatUsername.toLowerCase())
      );

  const otherDetail = otherParticipantId ? conversation.participantDetails?.[otherParticipantId] : undefined;
  const isTargetPermanentOwner =
    !conversation.isGroup &&
    isPermanentOwnerAccount({
      uid: otherParticipantId,
      email: (liveProfile as any)?.email,
      isPermanentOwner: liveProfile?.isPermanentOwner || otherDetail?.isPermanentOwner
    });

  const chatTitle = conversation.isGroup
    ? conversation.groupName || 'Group Conversation'
    : isSelfChat
    ? userProfile?.displayName || storedProfile.displayName || currentUserName || 'You'
    : contactItem?.name ||
      liveProfile?.displayName ||
      otherDetail?.displayName ||
      conversation.groupName ||
      'Private Contact';

  const friendships = friendshipsList;

  const resolvedOtherUid =
    !isSelfChat &&
    otherParticipantId &&
    otherParticipantId !== currentUserId &&
    !otherParticipantId.startsWith('contact_')
      ? otherParticipantId
      : !isSelfChat
      ? liveProfile?.uid || ''
      : '';

  const isVaultOrGroup =
    Boolean(conversation.isGroup) ||
    isSelfChat ||
    conversation.id === 'conv_vault' ||
    otherParticipantId === 'vault_secure';

  const isAcceptedFriend =
    isVaultOrGroup ||
    isSelfChat ||
    Boolean(
      resolvedOtherUid &&
        friendshipsList.some(
          f =>
            Array.isArray(f.users) &&
            f.users.includes(currentUserId) &&
            f.users.includes(resolvedOtherUid)
        )
    );

  const pendingIncomingReq =
    !isAcceptedFriend && resolvedOtherUid
      ? friendRequestsList.find(
          r =>
            r.senderId === resolvedOtherUid &&
            r.receiverId === currentUserId &&
            r.status === 'pending'
        )
      : undefined;

  const pendingOutgoingReq =
    !isAcceptedFriend && resolvedOtherUid
      ? friendRequestsList.find(
          r =>
            r.senderId === currentUserId &&
            r.receiverId === resolvedOtherUid &&
            r.status === 'pending'
        )
      : undefined;

  const allowPhoto =
    conversation.isGroup ||
    isSelfChat ||
    canViewProfilePhoto(currentUserId, otherParticipantId, chatUsername, liveProfile, otherDetail, allContacts, friendships);
  const allowBio =
    conversation.isGroup ||
    isSelfChat ||
    canViewBio(currentUserId, otherParticipantId, chatUsername, liveProfile, otherDetail, allContacts, friendships);
  const allowOnline =
    conversation.isGroup ||
    isSelfChat ||
    canViewLastSeen(currentUserId, otherParticipantId, chatUsername, liveProfile, otherDetail, allContacts, friendships);
  const targetPrivacy = resolveTargetPrivacy(liveProfile, otherDetail);
  const allowReadReceipts = conversation.isGroup || isSelfChat
    ? privacy.readReceipts !== false
    : canExchangeReadReceipts(privacy, targetPrivacy);

  const isContactOnlineRaw = !isBrowserOnline
    ? false
    : conversation.isGroup || isSelfChat
    ? true
    : otherParticipantId === 'vault_secure' || conversation.id === 'conv_vault'
    ? true
    : liveProfile
    ? isUserCurrentlyOnline(liveProfile)
    : contactItem
    ? contactItem.isOnline === true
    : false;

  const isContactOnline = allowOnline ? isContactOnlineRaw : false;
  const contactLastSeen =
    conversation.isGroup || isSelfChat || otherParticipantId === 'vault_secure' || conversation.id === 'conv_vault'
      ? null
      : liveProfile?.lastSeen || contactItem?.lastSeen || null;
  const offlineFullLabel = formatLastSeenStatus(contactLastSeen);
  const offlineCompactLabel = formatLastSeenStatus(contactLastSeen, true);

  const rawAvatar = conversation.isGroup
    ? conversation.groupPhoto
    : liveProfile?.photoURL || contactItem?.photoURL || otherDetail?.photoURL;
  const chatAvatar = allowPhoto ? rawAvatar : undefined;

  const rawBio = isSelfChat
    ? userProfile?.bio || storedProfile.bio || 'Personal Space · Message Yourself'
    : conversation.isGroup
    ? conversation.groupDescription ||
      (isPublicGroup
        ? 'Public Group · Open for anyone on ERROREX to join'
        : isPersonalGroup
        ? 'Private Personal Group · Save notes, media & invite friends anytime'
        : 'Private Group Circle · Only added members can participate')
    : liveProfile?.bio ||
      otherDetail?.bio ||
      contactItem?.bio ||
      'Encrypted contact • Active on ERROREX Sovereign Network';
  const visibleBio = allowBio ? rawBio : null;
  const chatBio = allowBio ? rawBio : 'Bio hidden by privacy settings';

  // Subscribe to real-time chat updates & mark conversation as seen/read when visible
  useEffect(() => {
    const syncAndMarkIfVisible = () => {
      setMessages(chatStore.getMessages(conversation.id));
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        chatStore.markAsRead(conversation.id, currentUserId);
      }
    };

    syncAndMarkIfVisible();
    const unsubscribe = chatStore.subscribe(syncAndMarkIfVisible);

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        chatStore.markAsRead(conversation.id, currentUserId);
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);

    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
    };
  }, [conversation.id, currentUserId]);

  // Scroll to bottom when messages update
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  const openGroupInfoModal = (startInEditMode = false) => {
    setGroupEditName(conversation.groupName || 'Group Conversation');
    setGroupEditDesc(conversation.groupDescription || '');
    setGroupEditPhoto(conversation.groupPhoto || '');
    setGroupEditVisibility(conversation.groupVisibility === 'public' ? 'public' : 'private');
    setGroupEditMemberIds(conversation.participants.filter(p => p !== currentUserId));
    setGroupFriendSearch('');
    setGroupDeleteConfirm(false);
    setIsGroupEditing(Boolean(startInEditMode && isGroupAdmin));
    setIsContactInfoOpen(true);
  };

  const handleGroupDpPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onloadend = () => {
      setGroupCropSrc(reader.result as string);
    };
  };

  const getAvailableGroupMembersPool = (): UserProfile[] => {
    const friendIdSet = new Set<string>();
    friendshipsList.forEach(f => {
      const users = Array.isArray(f.users) ? f.users : [f.user1Id, f.user2Id].filter(Boolean);
      if (users.includes(currentUserId)) {
        const other = users.find(u => u && u !== currentUserId);
        if (other) friendIdSet.add(other);
      }
    });

    const poolMap = new Map<string, UserProfile>();
    directoryProfiles.forEach(p => {
      if (!p.uid || p.uid === currentUserId) return;
      if (
        friendIdSet.has(p.uid) ||
        isPermanentOwnerAccount(p) ||
        conversation.participants.includes(p.uid)
      ) {
        poolMap.set(p.uid, p);
      }
    });

    conversation.participants.forEach(pid => {
      if (pid === currentUserId || poolMap.has(pid)) return;
      const d = conversation.participantDetails?.[pid];
      poolMap.set(pid, {
        uid: pid,
        displayName: d?.displayName || 'Member',
        username: d?.username || 'member',
        photoURL: d?.photoURL || '',
        bio: d?.bio || '',
        isOnline: false,
        lastSeen: '',
        createdAt: '',
        updatedAt: '',
        isPermanentOwner: d?.isPermanentOwner
      });
    });

    return Array.from(poolMap.values()).sort((a, b) => {
      const aOwner = isPermanentOwnerAccount(a);
      const bOwner = isPermanentOwnerAccount(b);
      if (aOwner && !bOwner) return -1;
      if (!aOwner && bOwner) return 1;
      return (a.displayName || '').localeCompare(b.displayName || '');
    });
  };

  const handleSaveGroupChanges = (e: React.FormEvent) => {
    e.preventDefault();
    if (!conversation.isGroup || !groupEditName.trim()) return;

    const nextParticipants = Array.from(new Set([currentUserId, ...groupEditMemberIds]));
    const nextDetails: Record<string, any> = {};
    const myProf = userProfile || storedProfile;
    const actorName = myProf?.displayName || currentUserName || 'Admin';

    nextDetails[currentUserId] = {
      ...(conversation.participantDetails?.[currentUserId] || {}),
      displayName: actorName,
      username: myProf?.username || 'admin',
      photoURL: myProf?.photoURL || '',
      isPermanentOwner: isPermanentOwnerAccount(myProf)
    };

    nextParticipants.forEach(pid => {
      if (pid === currentUserId) return;
      const fromDir = directoryProfiles.find(p => p.uid === pid);
      const prevDetail = conversation.participantDetails?.[pid];
      nextDetails[pid] = {
        ...(prevDetail || {}),
        displayName: fromDir?.displayName || prevDetail?.displayName || 'Member',
        username: fromDir?.username || prevDetail?.username || 'member',
        photoURL: fromDir?.photoURL || prevDetail?.photoURL || '',
        bio: fromDir?.bio || prevDetail?.bio || 'Available on ERROREX',
        isPermanentOwner: fromDir
          ? isPermanentOwnerAccount(fromDir)
          : prevDetail?.isPermanentOwner
      };
    });

    const trimmedName = groupEditName.trim();
    const prevVisibility = conversation.groupVisibility === 'public' ? 'public' : 'private';
    const visibilityChanged = groupEditVisibility !== prevVisibility;
    const nameChanged = trimmedName !== (conversation.groupName || '');
    const photoChanged = groupEditPhoto !== (conversation.groupPhoto || '');
    const membersChanged =
      nextParticipants.length !== conversation.participants.length ||
      nextParticipants.some(p => !conversation.participants.includes(p));

    const systemNote = visibilityChanged
      ? `${actorName} set group privacy to ${
          groupEditVisibility === 'public' ? 'Public (Anyone can join)' : 'Private (Added members only)'
        }`
      : nameChanged
      ? `${actorName} changed group name to "${trimmedName}"`
      : photoChanged
      ? `${actorName} updated the group DP`
      : membersChanged
      ? `${actorName} updated group members (${nextParticipants.length} total)`
      : undefined;

    chatStore.updateGroupConversation(conversation.id, {
      groupName: trimmedName,
      groupDescription: groupEditDesc.trim(),
      groupPhoto: groupEditPhoto,
      groupVisibility: groupEditVisibility,
      isPersonalGroup: groupEditVisibility === 'private' && nextParticipants.length <= 1,
      participants: nextParticipants,
      participantDetails: nextDetails,
      systemNote,
      actorName
    });

    setIsGroupEditing(false);
  };

  const handleConfirmDeleteOrLeaveGroup = () => {
    if (!conversation.isGroup) return;
    if (isGroupAdmin) {
      chatStore.deleteConversation(conversation.id);
    } else {
      const myProf = userProfile || storedProfile;
      chatStore.leaveGroupConversation(
        conversation.id,
        currentUserId,
        myProf?.displayName || currentUserName
      );
    }
    setGroupDeleteConfirm(false);
    setIsContactInfoOpen(false);
    onCloseMobileChat?.();
  };

  const stopLocalTypingSignal = () => {
    if (typingStopTimerRef.current) {
      clearTimeout(typingStopTimerRef.current);
      typingStopTimerRef.current = null;
    }
    typingLastSentRef.current = 0;
    chatStore.emitTypingStatus(conversation.id, currentUserId, currentUserName || 'User', false);
  };

  const handleComposerTextChange = (nextVal: string) => {
    setInputText(nextVal);
    if (isSelfChat || isSoloGroup || conversation.isBlocked || !isAcceptedFriend) return;
    if (!nextVal.trim()) {
      stopLocalTypingSignal();
      return;
    }
    const now = Date.now();
    if (now - typingLastSentRef.current > 1500) {
      typingLastSentRef.current = now;
      chatStore.emitTypingStatus(conversation.id, currentUserId, currentUserName || 'User', true);
    }
    if (typingStopTimerRef.current) clearTimeout(typingStopTimerRef.current);
    typingStopTimerRef.current = setTimeout(() => {
      typingStopTimerRef.current = null;
      typingLastSentRef.current = 0;
      chatStore.emitTypingStatus(conversation.id, currentUserId, currentUserName || 'User', false);
    }, 2800);
  };

  // Send Text Message
  const handleSendMessage = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (conversation.isBlocked || !isAcceptedFriend) return;
    if (!inputText.trim()) return;

    stopLocalTypingSignal();

    if (editingMessage) {
      chatStore.editMessage(conversation.id, editingMessage.id, inputText.trim());
      setEditingMessage(null);
      setInputText('');
      return;
    }

    const reply = replyingTo
      ? { id: replyingTo.id, text: replyingTo.text.slice(0, 80) }
      : undefined;

    chatStore.sendMessage(
      conversation.id,
      currentUserId,
      currentUserName || 'User',
      inputText.trim(),
      undefined,
      'none',
      reply
    );

    setInputText('');
    setReplyingTo(null);
  };

  // Start Voice Recording
  const startRecording = async () => {
    if (conversation.isBlocked || !isAcceptedFriend) return;
    recordingSecondsRef.current = 0;
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('getUserMedia not supported');
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mediaRecorder = new MediaRecorder(stream);
      mediaRecorderRef.current = mediaRecorder;
      audioChunksRef.current = [];

      mediaRecorder.ondataavailable = event => {
        if (event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      mediaRecorder.onstop = async () => {
        const audioBlob = new Blob(audioChunksRef.current, { type: 'audio/webm' });
        const finalDur = Math.max(1, recordingSecondsRef.current);
        const sendAsOnce = isOneTimeVoiceRef.current;
        const voiceLabel = `${sendAsOnce ? '[ONCE_VOICE] ' : ''}🎤 Voice Memo (0:${finalDur < 10 ? `0${finalDur}` : finalDur})`;
        stream.getTracks().forEach(t => t.stop());

        try {
          const voiceFile = new File([audioBlob], `voice_${Date.now()}.webm`, {
            type: audioBlob.type || 'audio/webm'
          });
          const uploaded = await uploadMediaFile(voiceFile, 'chat', conversation.id);
          chatStore.sendMessage(
            conversation.id,
            currentUserId,
            currentUserName || 'User',
            voiceLabel,
            uploaded.url,
            'audio',
            undefined,
            finalDur
          );
        } catch (uploadErr) {
          console.error('Voice upload failed:', uploadErr);
        } finally {
          setIsOneTimeVoice(false);
          isOneTimeVoiceRef.current = false;
        }
      };

      mediaRecorder.start();
      setIsRecording(true);
      setRecordingSeconds(0);
      recordingTimerRef.current = setInterval(() => {
        recordingSecondsRef.current += 1;
        setRecordingSeconds(recordingSecondsRef.current);
      }, 1000);
    } catch (err) {
      console.warn('Microphone recording notice (simulating voice note):', err);
      setIsRecording(true);
      setRecordingSeconds(0);
      recordingTimerRef.current = setInterval(() => {
        recordingSecondsRef.current += 1;
        setRecordingSeconds(recordingSecondsRef.current);
      }, 1000);
    }
  };

  // Stop Recording & Send Voice Memo
  const stopRecording = () => {
    if (conversation.isBlocked || !isAcceptedFriend) {
      cancelRecording();
      return;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    } else {
      const finalSec = Math.max(1, recordingSecondsRef.current || recordingSeconds || 5);
      const sendAsOnce = isOneTimeVoiceRef.current;
      chatStore.sendMessage(
        conversation.id,
        currentUserId,
        currentUserName || 'User',
        `${sendAsOnce ? '[ONCE_VOICE] ' : ''}🎤 Voice Memo (0:${finalSec < 10 ? `0${finalSec}` : finalSec})`,
        undefined,
        'audio',
        undefined,
        finalSec
      );
      setIsOneTimeVoice(false);
      isOneTimeVoiceRef.current = false;
    }
    setIsRecording(false);
    setRecordingSeconds(0);
    recordingSecondsRef.current = 0;
    if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);
  };

  // Cancel Voice Recording
  const cancelRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.onstop = null;
      mediaRecorderRef.current.stop();
    }
    setIsRecording(false);
    setRecordingSeconds(0);
    recordingSecondsRef.current = 0;
    setIsOneTimeVoice(false);
    isOneTimeVoiceRef.current = false;
    if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);
  };

  // File Upload (Image / Video / Attachment)
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (conversation.isBlocked || !isAcceptedFriend) return;
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const isImage = file.type.startsWith('image/');
    const isVideo = file.type.startsWith('video/');

    try {
      const uploaded = await uploadMediaFile(file, 'chat', conversation.id);
      chatStore.sendMessage(
        conversation.id,
        currentUserId,
        currentUserName || 'User',
        file.name,
        uploaded.url,
        isImage ? 'image' : isVideo ? 'video' : 'file'
      );
    } catch (uploadErr) {
      console.error('Media upload failed:', uploadErr);
    }
  };

  // Reactions
  const handleReaction = (messageId: string, emoji: string) => {
    chatStore.reactToMessage(conversation.id, messageId, emoji, currentUserId);
  };

  // Delete message
  const handleDeleteMessage = (messageId: string) => {
    chatStore.deleteMessage(conversation.id, messageId);
  };

  const handleSendInChatFriendRequest = async () => {
    if (!resolvedOtherUid || requestSending) return;
    setRequestSending(true);
    try {
      await sendFriendRequestOnce({
        senderId: currentUserId,
        senderName: userProfile?.displayName || currentUserName || 'User',
        senderUsername: userProfile?.username || storedProfile.username || 'member',
        senderPhoto: userProfile?.photoURL || storedProfile.photoURL || '',
        receiverUser: {
          uid: resolvedOtherUid,
          displayName: liveProfile?.displayName || otherDetail?.displayName || chatTitle || 'User',
          username: liveProfile?.username || otherDetail?.username || chatUsername || 'member',
          photoURL: liveProfile?.photoURL || otherDetail?.photoURL || '',
          bio: liveProfile?.bio || '',
          createdAt: liveProfile?.createdAt || new Date().toISOString(),
          isPermanentOwner: liveProfile?.isPermanentOwner || otherDetail?.isPermanentOwner
        }
      });
    } catch (err) {
      console.warn('Friend request send notice:', err);
    } finally {
      setRequestSending(false);
    }
  };

  const handleAcceptInChatFriendRequest = async () => {
    if (!pendingIncomingReq || !resolvedOtherUid || requestSending) return;
    setRequestSending(true);
    try {
      await acceptFriendRequestComplete(
        pendingIncomingReq,
        currentUserId,
        liveProfile ||
          (otherDetail
            ? {
                uid: resolvedOtherUid,
                displayName: otherDetail.displayName,
                username: otherDetail.username,
                photoURL: otherDetail.photoURL,
                isPermanentOwner: otherDetail.isPermanentOwner
              }
            : null)
      );
    } catch (err) {
      console.warn('Friend request accept notice:', err);
    } finally {
      setRequestSending(false);
    }
  };

  return (
    <div className="flex-1 min-w-0 h-full flex flex-col bg-[var(--bg-window)] text-[var(--text-main)] relative select-none transition-colors">
      {/* Top Header: Contact Details, Live Net Status, and Encrypted Badge */}
      <div className="py-2 px-2 sm:px-4 bg-[var(--bg-sidebar)] border-b border-[var(--accent-border)] flex items-center justify-between gap-1.5 sm:gap-2 relative z-30 shrink-0 shadow-sm">
        <div
          onClick={() => openGroupInfoModal(false)}
          className="flex items-center gap-1.5 sm:gap-3 cursor-pointer group flex-1 min-w-0"
          title={conversation.isGroup ? 'Click to view or edit Group Info' : 'Click to view Contact Profile & Info'}
        >
          {onCloseMobileChat && (
            <button
              type="button"
              onClick={e => {
                e.stopPropagation();
                onCloseMobileChat();
              }}
              aria-label={alwaysShowBackButton ? 'Back to Groups' : 'Back to conversations'}
              className={`${alwaysShowBackButton ? 'flex' : 'md:hidden flex'} w-8 h-8 items-center justify-center rounded-xl bg-[var(--bg-card)] border border-[var(--accent-border)] text-[var(--accent-primary)] hover:border-[var(--accent-primary)] shadow-sm shrink-0 cursor-pointer`}
              title={alwaysShowBackButton ? 'Back to Groups' : 'Back to conversations'}
            >
              <ArrowLeft className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            type="button"
            onClick={e => {
              e.stopPropagation();
              setDpPreviewTarget({
                displayName: chatTitle,
                username: chatUsername,
                photoURL: chatAvatar || null,
                bio: visibleBio,
                isOnline: isContactOnline,
                lastSeen: contactLastSeen,
                showOnlineStatus: allowOnline,
                photoHiddenByPrivacy: !allowPhoto,
                bioHiddenByPrivacy: !allowBio,
                isPermanentOwner: isTargetPermanentOwner
              });
            }}
            className="w-8 h-8 sm:w-10 sm:h-10 rounded-full bg-neutral-200 dark:bg-neutral-900 border border-[var(--accent-border)] flex items-center justify-center text-[var(--accent-primary)] font-bold text-xs sm:text-sm shrink-0 overflow-hidden shadow-sm hover:scale-105 hover:border-[var(--accent-primary)] transition-all cursor-pointer"
            title="View Profile Photo & Bio"
          >
            {chatAvatar ? (
              <img src={chatAvatar} alt={chatTitle} className="w-full h-full object-cover" />
            ) : (
              chatTitle.slice(0, 1).toUpperCase()
            )}
          </button>

          <div className="flex flex-col text-left min-w-0 flex-1">
            <div className="flex items-center gap-1 sm:gap-1.5 min-w-0">
              <h2 className="text-[13px] sm:text-sm font-bold text-[var(--text-main)] tracking-wide truncate group-hover:text-[var(--accent-primary)] transition-colors">
                {chatTitle}
              </h2>
              {isSelfChat && (
                <span className="text-[9px] font-bold text-[var(--accent-primary)] uppercase tracking-wider shrink-0">
                  · You
                </span>
              )}
              {conversation.isGroup && (
                <span
                  className={`flex items-center gap-0.5 text-[9.5px] font-semibold shrink-0 ${
                    isPublicGroup ? 'text-emerald-400' : 'text-[var(--accent-primary)]'
                  }`}
                >
                  {isPublicGroup ? <Globe className="w-2.5 h-2.5" /> : <Lock className="w-2.5 h-2.5" />}
                  <span>{isPublicGroup ? 'Public' : isPersonalGroup ? 'Personal' : 'Private'}</span>
                </span>
              )}
              {isTargetPermanentOwner && <OwnerBadge compact />}
              <span className="text-[9.5px] sm:text-[10px] font-mono text-[var(--accent-primary)] truncate shrink-0 max-w-[85px] sm:max-w-[130px]">
                {conversation.isGroup ? chatUsername : `@${chatUsername}`}
              </span>
              {conversation.isBlocked && (
                <span className="px-1.5 py-0.5 rounded-full text-[8.5px] sm:text-[9px] font-bold bg-rose-500/20 text-rose-400 border border-rose-500/40 uppercase tracking-wider shrink-0">
                  Blocked
                </span>
              )}
            </div>
            {/* Live Typing Indicator OR Online / Offline status & Bio snippet */}
            <div className="flex items-center gap-1 sm:gap-1.5 text-[9.5px] sm:text-[10px] min-w-0">
              {(() => {
                const liveTypers =
                  isSelfChat || isSoloGroup || conversation.isBlocked
                    ? []
                    : chatStore.getTypingUsers(conversation.id, currentUserId);
                if (liveTypers.length > 0) {
                  return (
                    <span className="flex items-center gap-1.5 text-emerald-500 dark:text-emerald-400 font-semibold truncate">
                      <span className="inline-flex items-center gap-0.5 shrink-0">
                        <span className="w-1 h-1 rounded-full bg-current animate-bounce" style={{ animationDelay: '0ms' }} />
                        <span className="w-1 h-1 rounded-full bg-current animate-bounce" style={{ animationDelay: '150ms' }} />
                        <span className="w-1 h-1 rounded-full bg-current animate-bounce" style={{ animationDelay: '300ms' }} />
                      </span>
                      <span className="truncate">
                        {conversation.isGroup ? `${liveTypers[0].name} is typing...` : 'typing...'}
                      </span>
                    </span>
                  );
                }
                return (
                  <>
                    {isSelfChat ? (
                      <span className="text-[var(--accent-primary)] font-medium truncate">
                        Message yourself · Personal Cloud
                      </span>
                    ) : conversation.isGroup ? (
                      <span className="text-[var(--text-muted)] truncate">
                        {isSoloGroup
                          ? conversation.groupDescription || 'Private Personal Group · Only You'
                          : conversation.groupDescription || `${conversation.participants.length} members · Encrypted Group`}
                      </span>
                    ) : allowOnline ? (
                      <span
                        className="flex items-center gap-1 font-mono shrink-0"
                        title={isContactOnline ? 'Online' : offlineFullLabel}
                      >
                        <span className={`w-1.5 h-1.5 sm:w-2 sm:h-2 rounded-full shrink-0 ${isContactOnline ? 'bg-emerald-500' : 'bg-neutral-500'}`} />
                        {isContactOnline ? (
                          <span className="text-emerald-500 dark:text-emerald-400 font-semibold">Online</span>
                        ) : (
                          <span className="text-neutral-500 font-medium">
                            <span className="sm:hidden">{offlineCompactLabel}</span>
                            <span className="hidden sm:inline">{offlineFullLabel}</span>
                          </span>
                        )}
                      </span>
                    ) : null}
                    {!isSelfChat && !conversation.isGroup && allowOnline && visibleBio && <span className="text-neutral-500 shrink-0">·</span>}
                    {!isSelfChat && !conversation.isGroup && (visibleBio ? (
                      <span className="text-[var(--text-muted)] truncate">{visibleBio}</span>
                    ) : !allowOnline ? (
                      <span className="text-neutral-500 font-mono truncate">Privacy active</span>
                    ) : null)}
                  </>
                );
              })()}
            </div>
          </div>
        </div>

        {/* Header Right: Encrypted Badge + In-Chat 3-Dot Menu */}
        <div className="flex items-center gap-1 sm:gap-2 shrink-0">
          <button
            type="button"
            onClick={() => openGroupInfoModal(false)}
            aria-label={conversation.isGroup ? 'Group info & settings' : 'Contact info & encryption'}
            className="w-8 h-8 sm:w-auto sm:min-w-[40px] sm:min-h-[40px] flex items-center justify-center gap-1.5 sm:px-3 rounded-xl bg-[var(--bg-card)] border border-[var(--accent-border)] text-xs font-mono text-[var(--accent-primary)] hover:border-[var(--accent-primary)] hover:gold-glow-sm transition-all shadow-sm cursor-pointer"
            title={conversation.isGroup ? 'Group Info & Settings' : 'Encrypted Conversation'}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Encrypted</span>
          </button>

          <div className="relative" ref={chatMenuRef}>
            <button
              type="button"
              onClick={() => setIsChatMenuOpen(prev => !prev)}
              aria-label="Chat options menu"
              aria-expanded={isChatMenuOpen}
              className={`w-8 h-8 sm:min-w-[40px] sm:min-h-[40px] rounded-xl border flex items-center justify-center transition-all shadow-sm cursor-pointer ${
                isChatMenuOpen
                  ? 'bg-[var(--accent-surface)] border-[var(--accent-primary)] text-[var(--accent-primary)]'
                  : 'bg-[var(--bg-card)] border-[var(--accent-border)] text-[var(--text-main)] hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]'
              }`}
              title="Chat Options (Wallpaper, Select Messages, Clear Chat, Block)"
            >
              <MoreVertical className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
            </button>

            {isChatMenuOpen && (
              <div
                onClick={e => e.stopPropagation()}
                className="absolute right-0 top-12 w-52 max-w-[calc(100vw-2rem)] rounded-2xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] gold-glow shadow-2xl py-1.5 z-50 text-[var(--text-main)]"
              >
                <button
                  type="button"
                  onClick={handleOpenWallpaperModal}
                  className="w-full px-3.5 py-2.5 text-xs flex items-center gap-2.5 hover:bg-[var(--accent-surface)] hover:text-[var(--accent-primary)] text-left transition-colors cursor-pointer font-medium"
                >
                  <ImageIcon className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
                  <span>Chat Wallpaper</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setIsChatMenuOpen(false);
                    setIsSelectionMode(true);
                    setSelectedMessageIds([]);
                  }}
                  className="w-full px-3.5 py-2.5 text-xs flex items-center gap-2.5 hover:bg-[var(--accent-surface)] hover:text-[var(--accent-primary)] text-left transition-colors cursor-pointer font-medium"
                >
                  <CheckSquare className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
                  <span>Select Messages</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setIsChatMenuOpen(false);
                    setIsClearChatModalOpen(true);
                  }}
                  className="w-full px-3.5 py-2.5 text-xs flex items-center gap-2.5 hover:bg-[var(--accent-surface)] hover:text-[var(--accent-primary)] text-left transition-colors cursor-pointer font-medium"
                >
                  <Trash2 className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
                  <span>Clear Chat</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    chatStore.toggleMute(conversation.id);
                    setIsChatMenuOpen(false);
                  }}
                  className="w-full px-3.5 py-2.5 text-xs flex items-center gap-2.5 hover:bg-[var(--accent-surface)] hover:text-[var(--accent-primary)] text-left transition-colors cursor-pointer"
                >
                  {conversation.isMuted ? (
                    <>
                      <Bell className="w-4 h-4 text-emerald-400 shrink-0" />
                      <span>Unmute Notifications</span>
                    </>
                  ) : (
                    <>
                      <BellOff className="w-4 h-4 text-amber-400 shrink-0" />
                      <span>Mute Notifications</span>
                    </>
                  )}
                </button>

                {conversation.isGroup && isGroupAdmin && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsChatMenuOpen(false);
                      openGroupInfoModal(true);
                    }}
                    className="w-full px-3.5 py-2.5 text-xs flex items-center gap-2.5 hover:bg-[var(--accent-surface)] hover:text-[var(--accent-primary)] text-left transition-colors cursor-pointer font-semibold"
                  >
                    <Edit2 className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
                    <span>Group Settings &amp; Privacy</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setIsChatMenuOpen(false);
                    openGroupInfoModal(false);
                  }}
                  className="w-full px-3.5 py-2.5 text-xs flex items-center gap-2.5 hover:bg-[var(--accent-surface)] hover:text-[var(--accent-primary)] text-left transition-colors cursor-pointer"
                >
                  <Info className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
                  <span>{conversation.isGroup ? 'Group Info & Members' : 'Contact Info'}</span>
                </button>

                {!isVaultOrGroup && (
                  <>
                    <div className="h-px bg-neutral-200 dark:bg-white/10 my-1" />
                    <button
                      type="button"
                      onClick={() => {
                        chatStore.toggleBlock(conversation.id);
                        setIsChatMenuOpen(false);
                      }}
                      className="w-full px-3.5 py-2.5 text-xs flex items-center gap-2.5 hover:bg-rose-500/15 text-rose-500 dark:text-rose-400 text-left transition-colors cursor-pointer font-semibold"
                    >
                      <Ban className="w-4 h-4 shrink-0" />
                      <span>{conversation.isBlocked ? 'Unblock User' : 'Block User'}</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Offline Auto-Queue Notice */}
      {!isBrowserOnline && (
        <div className="px-4 py-1.5 bg-amber-500/10 border-b border-amber-500/20 text-center text-[11px] font-medium text-amber-600 dark:text-amber-300">
          You are offline — messages are saved locally and will sync automatically when online.
        </div>
      )}

      {/* Multi-Select Delete Sticky Bar */}
      {isSelectionMode && (
        <div className="px-2.5 sm:px-4 py-1.5 bg-[var(--accent-surface)] border-b border-[var(--accent-primary)]/40 flex items-center justify-between gap-2 shrink-0 z-20">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-bold text-[var(--accent-primary)] tabular-nums">
              {selectedMessageIds.length} selected
            </span>
            <button
              type="button"
              onClick={() => {
                const visibleIds = messages
                  .filter(m => !m.deletedFor?.includes(currentUserId))
                  .map(m => m.id);
                setSelectedMessageIds(
                  selectedMessageIds.length === visibleIds.length ? [] : visibleIds
                );
              }}
              className="text-[11px] font-semibold text-[var(--text-main)] hover:text-[var(--accent-primary)] underline cursor-pointer"
            >
              {selectedMessageIds.length ===
              messages.filter(m => !m.deletedFor?.includes(currentUserId)).length
                ? 'Clear All'
                : 'Select All'}
            </button>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={selectedMessageIds.length === 0}
              onClick={() => setIsBulkDeleteModalOpen(true)}
              className="py-1 px-2.5 rounded-lg bg-rose-600 hover:bg-rose-700 disabled:opacity-40 text-white text-[11px] font-bold flex items-center gap-1 cursor-pointer"
            >
              <Trash2 className="w-3 h-3" />
              <span>Delete ({selectedMessageIds.length})</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setIsSelectionMode(false);
                setSelectedMessageIds([]);
              }}
              className="w-7 h-7 rounded-lg border border-[var(--accent-border)] text-[var(--text-muted)] hover:text-[var(--text-main)] flex items-center justify-center cursor-pointer"
              title="Cancel selection"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Messages Wrapper with Optional Custom Photo / Gradient Wallpaper */}
      <div className="flex-1 min-h-0 relative flex flex-col overflow-hidden">
        {wallpaperConfig && (
          <>
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-0 bg-cover bg-center transition-all duration-300"
              style={
                isImageWallpaper(wallpaperConfig.url)
                  ? { backgroundImage: `url("${wallpaperConfig.url}")` }
                  : { background: wallpaperConfig.url }
              }
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-0 transition-opacity duration-200"
              style={{ backgroundColor: `rgba(0, 0, 0, ${wallpaperConfig.dimOpacity})` }}
            />
          </>
        )}

        {/* Messages Scroll Area */}
        <div className="relative z-10 flex-1 min-h-0 overflow-y-auto p-2.5 sm:p-4 space-y-1.5 sm:space-y-2.5 chat-scroll-area">
          {/* Encryption Safety Banner */}
          <div className="max-w-md mx-auto my-0.5 p-2 sm:p-2.5 rounded-xl bg-amber-500/15 backdrop-blur-sm border border-amber-500/25 text-center">
            <p className="text-[9.5px] sm:text-[10px] text-amber-500 dark:text-amber-400 flex items-center justify-center gap-1.5 font-mono">
              <Lock className="w-3 h-3 shrink-0" />
              <span>Messages and voice memos are end-to-end encrypted. No one outside of this chat can read or listen to them.</span>
            </p>
          </div>

          {hasMoreOlderMessages && messages.length >= 40 && (
            <div className="flex justify-center py-1">
              <button
                type="button"
                disabled={loadingOlderMessages}
                onClick={async () => {
                  setLoadingOlderMessages(true);
                  try {
                    const loadedCount = await chatStore.loadOlderMessages(conversation.id, currentUserId);
                    if (loadedCount === 0) setHasMoreOlderMessages(false);
                  } finally {
                    setLoadingOlderMessages(false);
                  }
                }}
                className="px-3 py-1 rounded-full bg-[var(--bg-card)]/90 border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-[10.5px] font-semibold text-[var(--accent-primary)] cursor-pointer disabled:opacity-50"
              >
                {loadingOlderMessages ? 'Loading history...' : 'Load earlier messages'}
              </button>
            </div>
          )}

        {messages
          .filter(msg => !msg.deletedFor?.includes(currentUserId))
          .map(msg => {
            if (msg.senderId === 'system') {
              return (
                <div key={msg.id} className="flex justify-center my-1.5">
                  <div className="max-w-[85%] px-3 py-1 rounded-full bg-black/35 backdrop-blur-sm border border-[var(--accent-border)]/70 text-[10.5px] text-[var(--text-muted)] text-center font-medium">
                    {msg.text}
                  </div>
                </div>
              );
            }
            const isOwn = msg.senderId === currentUserId;
            const isMsgDeleted = Boolean(msg.isDeleted || msg.deletedForEveryone);
            const trimmedText = (msg.text || '').trim();
            const parsedCustomSticker = !isMsgDeleted ? parseStickerToken(trimmedText) : null;
            const parsedCreatedSticker = !isMsgDeleted ? parseCustomStickerMessage(trimmedText) : null;
            const isFloatingSticker = Boolean(
              !isMsgDeleted &&
                (parsedCustomSticker || (parsedCreatedSticker && msg.mediaUrl))
            );
            const matchedLiveSticker =
              !isMsgDeleted && msg.mediaType !== 'audio'
                ? LIVE_STICKERS.find(s => s.emoji === trimmedText)
                : undefined;
            const isCompactPlainText = Boolean(
              !isMsgDeleted &&
                !isFloatingSticker &&
                !matchedLiveSticker &&
                msg.mediaType !== 'audio' &&
                msg.mediaType !== 'image' &&
                msg.mediaType !== 'video'
            );
            const isSelected = selectedMessageIds.includes(msg.id);
            const toggleSelectThis = () => {
              setSelectedMessageIds(prev =>
                prev.includes(msg.id) ? prev.filter(id => id !== msg.id) : [...prev, msg.id]
              );
            };
            const renderDeliveryTicks = () => {
              if (!isOwn) return null;
              const isSeen =
                allowReadReceipts &&
                (msg.deliveryStatus === 'read' ||
                  Boolean(msg.readBy && msg.readBy.some(id => id !== currentUserId)));
              const isDelivered =
                !isSeen &&
                (msg.deliveryStatus === 'delivered' ||
                  msg.deliveryStatus === 'read' ||
                  (!msg.deliveryStatus && isContactOnline));

              if (isSeen) {
                return (
                  <span title="Seen / Read (Double Blue Tick)" className="inline-flex items-center ml-0.5">
                    <CheckCheck className="w-3 h-3 sm:w-3.5 sm:h-3.5 text-sky-400 dark:text-sky-400 stroke-[2.5] drop-shadow-[0_0_3px_rgba(56,189,248,0.5)]" />
                  </span>
                );
              }
              if (isDelivered) {
                return (
                  <span title="Delivered, not seen yet (Double Grey Tick)" className="inline-flex items-center ml-0.5">
                    <CheckCheck className="w-3 h-3 sm:w-3.5 sm:h-3.5 text-neutral-800 dark:text-neutral-400 stroke-[2.2]" />
                  </span>
                );
              }
              return (
                <span title="Sent (Single Tick)" className="inline-flex items-center ml-0.5">
                  <Check className="w-3 h-3 sm:w-3.5 sm:h-3.5 text-neutral-800 dark:text-neutral-400 stroke-[2.2]" />
                </span>
              );
            };
            const hasUserHeart = msg.reactions?.[currentUserId] === '❤️';

            return (
              <div
                key={msg.id}
                onClick={() => {
                  if (isSelectionMode) toggleSelectThis();
                }}
                className={`flex flex-col group rounded-xl transition-colors ${
                  isOwn ? 'items-end' : 'items-start'
                } ${
                  isSelectionMode
                    ? `cursor-pointer px-1.5 py-0.5 ${
                        isSelected
                          ? 'bg-[var(--accent-surface)]/55 ring-1 ring-[var(--accent-primary)]/50'
                          : 'hover:bg-neutral-500/5'
                      }`
                    : ''
                }`}
              >
                <div className={`flex items-start gap-1.5 max-w-full ${isOwn ? 'justify-end' : 'justify-start'}`}>
                  {isSelectionMode && (
                    <button
                      type="button"
                      onClick={e => {
                        e.stopPropagation();
                        toggleSelectThis();
                      }}
                      aria-label={isSelected ? 'Deselect message' : 'Select message'}
                      className={`mt-1.5 w-4 h-4 rounded-md border flex items-center justify-center shrink-0 cursor-pointer ${
                        isSelected
                          ? 'bg-[var(--accent-primary)] border-[var(--accent-primary)] text-black'
                          : 'border-neutral-400/70 bg-black/20'
                      }`}
                    >
                      {isSelected && <Check className="w-3 h-3 stroke-[3]" />}
                    </button>
                  )}

                  <div className="flex flex-col min-w-0">
                    {/* Quote Reply preview if present */}
                    {msg.replyToText && !isMsgDeleted && (
                      <div
                        className={`text-[10.5px] sm:text-[11px] px-2.5 sm:px-3 py-1 rounded-t-xl max-w-[82%] sm:max-w-sm truncate italic border-x border-t ${
                          isOwn
                            ? 'bg-[var(--accent-surface)] text-[var(--accent-primary)] border-[var(--accent-border)]'
                            : 'bg-[var(--bg-card)] text-[var(--text-muted)] border-[var(--accent-border)]'
                        }`}
                      >
                        ↳ Replying to: {msg.replyToText}
                      </div>
                    )}

                    {/* Message Bubble (compact single-line height for short text, borderless for pure stickers) */}
                    <div
                      className={`relative max-w-[84vw] sm:max-w-md lg:max-w-lg xl:max-w-xl text-[13px] leading-[1.35] ${
                        isFloatingSticker
                          ? 'p-1 bg-transparent'
                          : `px-2.5 py-1.5 sm:px-3 sm:py-1.5 rounded-2xl shadow-md ${
                              isMsgDeleted
                                ? 'bg-[var(--bg-card)] border border-[var(--accent-border)] text-[var(--text-muted)] italic rounded-2xl'
                                : isOwn
                                ? 'bg-gradient-to-br from-[var(--accent-surface)] to-[var(--bg-card)] border border-[var(--accent-border)] text-[var(--text-main)] rounded-br-xs'
                                : 'bg-[var(--bg-bubble-in)] border border-[var(--border-bubble-in)] text-[var(--text-main)] rounded-bl-xs'
                            }`
                      }`}
                    >
                      {/* Incoming message: compact Sender header (Display Name + @username in groups) */}
                      {!isOwn && !isMsgDeleted && !isFloatingSticker && (() => {
                        const groupSenderProfile = conversation.isGroup
                          ? directoryProfiles.find(p => p.uid === msg.senderId)
                          : undefined;
                        const groupSenderDetail = conversation.isGroup
                          ? conversation.participantDetails?.[msg.senderId]
                          : undefined;
                        const senderDisplayName = conversation.isGroup
                          ? groupSenderProfile?.displayName ||
                            groupSenderDetail?.displayName ||
                            msg.senderName ||
                            'Member'
                          : '';
                        const senderTag = conversation.isGroup
                          ? groupSenderProfile?.username ||
                            groupSenderDetail?.username ||
                            msg.senderName ||
                            'member'
                          : chatUsername;
                        const isSenderPermanentOwner =
                          conversation.isGroup &&
                          isPermanentOwnerAccount({
                            uid: msg.senderId,
                            email: (groupSenderProfile as any)?.email,
                            isPermanentOwner:
                              groupSenderProfile?.isPermanentOwner || groupSenderDetail?.isPermanentOwner
                          });
                        return (
                          <div className="mb-0.5 flex items-center gap-1 text-[9.5px] leading-none font-mono text-[var(--accent-primary)] font-bold flex-wrap">
                            {conversation.isGroup ? (
                              <>
                                <span className="font-sans text-[10.5px] font-bold text-[var(--accent-primary)] truncate max-w-[140px]">
                                  {senderDisplayName}
                                </span>
                                <span className="opacity-75">@{senderTag}</span>
                                {isSenderPermanentOwner && <OwnerBadge compact />}
                              </>
                            ) : (
                              <span>@{senderTag}</span>
                            )}
                          </div>
                        );
                      })()}

                      {/* Deleted message indicator */}
                      {isMsgDeleted ? (
                        <div className="py-0.5 flex items-center gap-2 text-neutral-400 dark:text-neutral-500 italic select-none">
                          <span className="text-sm opacity-70">🚫</span>
                          <span className="text-xs">This message was deleted</span>
                        </div>
                      ) : parsedCreatedSticker && msg.mediaUrl ? (
                        <button
                          type="button"
                          onClick={e => {
                            if (isSelectionMode) return;
                            e.stopPropagation();
                            setStickerTapTarget({
                              type: 'media',
                              kind: parsedCreatedSticker.kind,
                              mediaUrl: msg.mediaUrl!,
                              meta: parsedCreatedSticker.meta,
                              senderLabel: isOwn ? 'You' : `@${chatUsername}`
                            });
                          }}
                          className="py-1 flex flex-col items-center cursor-pointer hover:scale-[1.03] active:scale-95 transition-transform focus:outline-none"
                          title="Tap to save sticker to keyboard"
                        >
                          <CreatedStickerView
                            kind={parsedCreatedSticker.kind}
                            mediaUrl={msg.mediaUrl}
                            meta={parsedCreatedSticker.meta}
                            size="md"
                          />
                        </button>
                      ) : parsedCustomSticker ? (
                        <button
                          type="button"
                          onClick={e => {
                            if (isSelectionMode) return;
                            e.stopPropagation();
                            setStickerTapTarget({
                              type: 'builtin',
                              sticker: parsedCustomSticker,
                              senderLabel: isOwn ? 'You' : `@${chatUsername}`
                            });
                          }}
                          className="py-1 flex flex-col items-center cursor-pointer hover:scale-[1.03] active:scale-95 transition-transform focus:outline-none"
                          title="Tap to save sticker to keyboard"
                        >
                          <StickerIllustration sticker={parsedCustomSticker} size="lg" />
                        </button>
                      ) : isCompactPlainText ? (
                        <div className="flex flex-wrap items-end gap-x-2 gap-y-0.5">
                          <p dir="auto" className="break-words select-text whitespace-pre-wrap leading-[1.35]">
                            {msg.text}
                          </p>
                          <span className="ml-auto inline-flex items-center gap-1 text-[9px] font-mono text-neutral-500 dark:text-neutral-400 leading-none pb-[1px] shrink-0">
                            {msg.isEdited && <span className="italic">edited</span>}
                            <span>
                              {new Date(msg.createdAt).toLocaleTimeString([], {
                                hour: '2-digit',
                                minute: '2-digit'
                              })}
                            </span>
                            {renderDeliveryTicks()}
                          </span>
                        </div>
                      ) : (
                        <>
                          {/* Media Attachment if present */}
                          {msg.mediaType === 'image' && msg.mediaUrl && (
                            <div className="mb-1.5 rounded-xl overflow-hidden max-h-64 border border-white/10 shadow-inner">
                              <img
                                src={msg.mediaUrl}
                                alt="Attachment"
                                className="w-full h-full object-cover"
                              />
                            </div>
                          )}

                          {msg.mediaType === 'video' && msg.mediaUrl && (
                            <div className="mb-1.5 rounded-xl overflow-hidden max-h-64 border border-white/10">
                              <video src={msg.mediaUrl} controls className="w-full h-full" />
                            </div>
                          )}

                          {/* Voice Memo Player */}
                          {msg.mediaType === 'audio' && (() => {
                            const isOnceVoiceMsg = trimmedText.startsWith('[ONCE_VOICE]');
                            const consumed = isOnceVoiceMsg
                              ? chatStore.isOneTimeVoiceConsumed(msg.id, currentUserId, msg.reactions)
                              : false;
                            const wasStartedPreviously = isOnceVoiceMsg && !isOwn
                              ? chatStore.wasOneTimeVoiceStarted(msg.id, currentUserId)
                              : false;
                            const listenedByPeer =
                              isOnceVoiceMsg &&
                              Boolean(
                                msg.reactions &&
                                  Object.keys(msg.reactions).some(
                                    k => k.startsWith('__once_') && k !== `__once_${msg.senderId}`
                                  )
                              );
                            return (
                              <div className="mb-1">
                                <VoiceNoteBubble
                                  mediaUrl={consumed || wasStartedPreviously ? undefined : msg.mediaUrl}
                                  duration={msg.audioDuration || 7}
                                  isOwn={isOwn}
                                  isOneTime={isOnceVoiceMsg}
                                  isConsumed={consumed}
                                  wasStartedPreviously={wasStartedPreviously}
                                  recipientListened={listenedByPeer}
                                  onStartOnce={() => {
                                    chatStore.markOneTimeVoiceStarted(msg.id, currentUserId);
                                  }}
                                  onConsumeOnce={() => {
                                    chatStore.consumeOneTimeVoice(conversation.id, msg.id, currentUserId);
                                  }}
                                />
                              </div>
                            );
                          })()}

                          {/* Live Sticker Content */}
                          {matchedLiveSticker && (
                            <div className="py-1 flex items-center gap-2">
                              <span className="text-4xl sm:text-5xl">
                                {matchedLiveSticker.emoji}
                              </span>
                            </div>
                          )}
                        </>
                      )}

                      {/* Standard Footer for media / voice / deleted / stickers */}
                      {!isCompactPlainText && (
                        <div className="mt-0.5 flex items-center justify-end gap-1 text-[9px] font-mono text-neutral-500 dark:text-neutral-400 leading-none">
                          {msg.isEdited && <span className="italic mr-1">edited</span>}
                          <span>
                            {new Date(msg.createdAt).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit'
                            })}
                          </span>
                          {renderDeliveryTicks()}
                        </div>
                      )}

                      {/* Reactions badge (ignores internal __once_ playback flags) */}
                      {msg.reactions && (() => {
                        const visibleReactions = Object.entries(msg.reactions).filter(
                          ([k]) => !k.startsWith('__once_')
                        );
                        if (visibleReactions.length === 0) return null;
                        return (
                          <div className="absolute -bottom-2.5 right-2 flex items-center gap-0.5 px-2 py-0.5 rounded-full bg-[var(--bg-card)] border border-[var(--accent-border)] text-[10px] shadow-sm">
                            {Array.from(new Set(visibleReactions.map(([, emoji]) => emoji))).map((emoji, idx) => (
                              <span key={idx}>{emoji}</span>
                            ))}
                            <span className="text-[9px] text-neutral-400 font-mono ml-0.5">
                              {visibleReactions.length}
                            </span>
                          </div>
                        );
                      })()}
                    </div>
                  </div>
                </div>

                {/* Message Actions: 1 Heart + Plus Emoji Picker + Reply + Edit + Delete (with Select inside Delete) */}
                {!isSelectionMode && (
                  <div className="opacity-90 md:opacity-0 md:group-hover:opacity-100 flex items-center gap-1 sm:gap-1.5 mt-0.5 sm:mt-1 transition-opacity">
                    {!isMsgDeleted && (
                      <>
                        <button
                          type="button"
                          onClick={() => handleReaction(msg.id, '❤️')}
                          className={`min-w-[26px] min-h-[26px] sm:min-w-[30px] sm:min-h-[30px] px-1.5 rounded-lg border hover:scale-110 transition-transform text-[11px] sm:text-xs shadow-sm flex items-center justify-center cursor-pointer ${
                            hasUserHeart
                              ? 'bg-[var(--accent-surface)] border-[var(--accent-primary)]'
                              : 'bg-[var(--bg-card)] border-[var(--accent-border)] hover:border-[var(--accent-primary)]'
                          }`}
                          title="Heart"
                        >
                          ❤️
                        </button>
                        <button
                          type="button"
                          onClick={() => setReactionPickerMessageId(msg.id)}
                          className="min-w-[26px] min-h-[26px] sm:min-w-[30px] sm:min-h-[30px] px-1.5 rounded-lg bg-[var(--bg-card)] border border-[var(--accent-border)] text-[var(--accent-primary)] hover:border-[var(--accent-primary)] hover:scale-110 transition-transform shadow-sm flex items-center justify-center cursor-pointer"
                          title="More Emoji Reactions"
                          aria-label="Choose any emoji reaction"
                        >
                          <Plus className="w-3.5 h-3.5 stroke-[2.5]" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setReplyingTo(msg)}
                          className="min-w-[26px] min-h-[26px] sm:min-w-[30px] sm:min-h-[30px] p-1 sm:p-1.5 rounded-lg bg-[var(--bg-card)] border border-[var(--accent-border)] text-[var(--text-muted)] hover:text-[var(--accent-primary)] hover:border-[var(--accent-primary)] shadow-sm transition-all flex items-center justify-center cursor-pointer"
                          title="Reply"
                        >
                          <CornerUpLeft className="w-3 h-3 sm:w-3.5 sm:h-3.5" />
                        </button>
                        {isOwn && msg.mediaType !== 'audio' && (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingMessage(msg);
                              setInputText(msg.text);
                              messageTextareaRef.current?.focus();
                            }}
                            className="min-w-[26px] min-h-[26px] sm:min-w-[30px] sm:min-h-[30px] p-1 sm:p-1.5 rounded-lg bg-[var(--bg-card)] border border-[var(--accent-border)] text-[var(--text-muted)] hover:text-[var(--text-main)] hover:border-[var(--accent-primary)] shadow-sm transition-all flex items-center justify-center cursor-pointer"
                            title="Edit"
                          >
                            <Edit2 className="w-3 h-3 sm:w-3.5 sm:h-3.5" />
                          </button>
                        )}
                      </>
                    )}
                    {/* Delete button: opens Delete for Everyone, Delete for Me, or Select Multiple */}
                    <button
                      type="button"
                      onClick={() => setMessageToDelete(msg)}
                      className="min-w-[26px] min-h-[26px] sm:min-w-[30px] sm:min-h-[30px] p-1 sm:p-1.5 rounded-lg bg-[var(--bg-card)] border border-[var(--accent-border)] text-[var(--text-muted)] hover:text-rose-400 hover:border-rose-400 shadow-sm transition-all cursor-pointer flex items-center justify-center"
                      title="Delete or Select Messages"
                    >
                      <Trash2 className="w-3 h-3 sm:w-3.5 sm:h-3.5" />
                    </button>
                  </div>
                )}
              </div>
            );
          })}

        {/* Live Typing Bubble inside Chat Stream */}
        {(() => {
          const streamTypers =
            isSelfChat || conversation.isBlocked
              ? []
              : chatStore.getTypingUsers(conversation.id, currentUserId);
          if (streamTypers.length === 0) return null;
          return (
            <div className="flex items-start pt-0.5">
              <div className="px-3 py-1.5 rounded-2xl rounded-bl-xs bg-[var(--bg-bubble-in)] border border-emerald-500/40 shadow-sm flex items-center gap-2 text-xs text-emerald-500 dark:text-emerald-400 font-medium">
                <span className="inline-flex items-center gap-1 shrink-0">
                  <span className="w-1.5 h-1.5 rounded-full bg-current animate-bounce" style={{ animationDelay: '0ms' }} />
                  <span className="w-1.5 h-1.5 rounded-full bg-current animate-bounce" style={{ animationDelay: '150ms' }} />
                  <span className="w-1.5 h-1.5 rounded-full bg-current animate-bounce" style={{ animationDelay: '300ms' }} />
                </span>
                <span>
                  {conversation.isGroup
                    ? `${streamTypers[0].name} is typing...`
                    : `${chatTitle} is typing...`}
                </span>
              </div>
            </div>
          );
        })()}

        <div ref={messagesEndRef} />
        </div>
      </div>

      {/* Quote reply banner */}
      {replyingTo && (
        <div className="px-4 py-2 bg-[var(--bg-sidebar)] border-t border-[var(--accent-border)] flex items-center justify-between text-xs text-[var(--text-main)]">
          <div className="truncate flex items-center gap-2">
            <CornerUpLeft className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <span className="truncate">Replying to: {replyingTo.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setReplyingTo(null)}
            className="w-7 h-7 flex items-center justify-center rounded-lg hover:text-[var(--text-main)] text-[var(--text-muted)]"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Editing message banner */}
      {editingMessage && (
        <div className="px-4 py-2 bg-[var(--bg-sidebar)] border-t border-[var(--accent-border)] flex items-center justify-between text-xs text-[var(--text-main)]">
          <div className="truncate flex items-center gap-2">
            <Edit2 className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <span className="truncate">Editing message: {editingMessage.text}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setEditingMessage(null);
              setInputText('');
            }}
            className="w-7 h-7 flex items-center justify-center rounded-lg hover:text-[var(--text-main)] text-[var(--text-muted)]"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Emojis & Stickers Keyboard */}
      {showEmojiPicker && (
        <EmojiKeyboard
          onSelectEmoji={emoji => setInputText(prev => prev + emoji)}
          onSelectSticker={stickerToken => {
            if (conversation.isBlocked || !isAcceptedFriend) return;
            const reply = replyingTo
              ? { id: replyingTo.id, text: replyingTo.text.slice(0, 80) }
              : undefined;
            chatStore.sendMessage(
              conversation.id,
              currentUserId,
              currentUserName || 'User',
              stickerToken,
              undefined,
              'none',
              reply
            );
            setReplyingTo(null);
            setShowEmojiPicker(false);
          }}
          onSendMediaSticker={({ text, mediaUrl, mediaType }) => {
            if (conversation.isBlocked || !isAcceptedFriend) return;
            const reply = replyingTo
              ? { id: replyingTo.id, text: replyingTo.text.slice(0, 80) }
              : undefined;
            chatStore.sendMessage(
              conversation.id,
              currentUserId,
              currentUserName || 'User',
              text,
              mediaUrl,
              mediaType,
              reply
            );
            setReplyingTo(null);
            setShowEmojiPicker(false);
          }}
          onClose={() => setShowEmojiPicker(false)}
        />
      )}

      {/* Input Bar: Text, Voice Note, Emojis, Attachments OR Blocked / Friend-Request Lock Notice */}
      {conversation.isBlocked ? (
        <div className="p-4 bg-rose-950/40 border-t border-rose-500/30 flex flex-col sm:flex-row items-center justify-between gap-3 shrink-0 shadow-lg">
          <div className="flex items-center gap-2.5 text-rose-300 text-xs font-semibold">
            <span className="text-base">🚫</span>
            <span>You have blocked this contact. Unblock to send and receive messages.</span>
          </div>
          <button
            type="button"
            onClick={() => {
              chatStore.toggleBlock(conversation.id);
            }}
            className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold text-xs uppercase tracking-wider transition-all shadow-md cursor-pointer shrink-0"
          >
            Unblock Contact
          </button>
        </div>
      ) : !isAcceptedFriend ? (
        <div className="px-3.5 sm:px-4 py-3.5 pb-[max(0.9rem,env(safe-area-inset-bottom))] bg-[var(--bg-card)] text-[var(--text-main)] border-t border-[var(--accent-border)] flex flex-col sm:flex-row items-center justify-between gap-3 shrink-0 shadow-lg">
          {pendingIncomingReq ? (
            <>
              <div className="flex items-center gap-2.5 text-xs font-medium text-[var(--text-main)]">
                <UserPlus className="w-4 h-4 text-emerald-500 shrink-0" />
                <span>
                  <strong className="font-bold">@{chatUsername}</strong> sent you a friend request. Accept to start messaging.
                </span>
              </div>
              <button
                type="button"
                disabled={requestSending}
                onClick={handleAcceptInChatFriendRequest}
                className="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs uppercase tracking-wider transition-all shadow-md cursor-pointer shrink-0 flex items-center gap-1.5 disabled:opacity-50"
              >
                <Check className="w-4 h-4" />
                <span>Accept Request</span>
              </button>
            </>
          ) : pendingOutgoingReq ? (
            <div className="w-full flex items-center justify-center sm:justify-start gap-2.5 text-xs font-medium text-amber-600 dark:text-amber-300">
              <Clock className="w-4 h-4 shrink-0" />
              <span>
                Friend request sent to <strong>@{chatUsername}</strong>. You can message once they accept your request.
              </span>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2.5 text-xs font-medium text-[var(--text-muted)]">
                <Lock className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
                <span>
                  You cannot message <strong className="text-[var(--text-main)]">@{chatUsername}</strong> yet. Send a friend request and wait for acceptance first.
                </span>
              </div>
              {resolvedOtherUid && (
                <button
                  type="button"
                  disabled={requestSending}
                  onClick={handleSendInChatFriendRequest}
                  className="min-h-[40px] px-4 py-2 rounded-xl gold-button-accent text-black font-bold text-xs uppercase tracking-wider transition-all shadow-md cursor-pointer shrink-0 flex items-center gap-1.5 disabled:opacity-50"
                >
                  <UserPlus className="w-4 h-4" />
                  <span>Send Friend Request</span>
                </button>
              )}
            </>
          )}
        </div>
      ) : (
        <form
          onSubmit={handleSendMessage}
          className="px-2 sm:px-3 pt-2 pb-[max(0.55rem,env(safe-area-inset-bottom))] bg-[var(--bg-sidebar)] border-t border-[var(--accent-border)] flex items-end gap-1.5 sm:gap-2 shrink-0 shadow-lg"
        >
          {/* Hidden File Input */}
          <input
            type="file"
            ref={fileInputRef}
            onChange={handleFileUpload}
            accept="image/*,video/*"
            className="hidden"
          />

          {!isRecording && (
            <>
              {/* Media Attachment Button */}
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-[var(--bg-card)] border border-[var(--accent-border)] text-[var(--accent-primary)] hover:border-[var(--accent-primary)] hover:gold-glow-sm shadow-sm transition-all flex items-center justify-center shrink-0 cursor-pointer"
                title="Send Photo / Video"
              >
                <Paperclip className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[2]" />
              </button>

              {/* Emoji & Stickers Keyboard Button */}
              <button
                type="button"
                onClick={() => setShowEmojiPicker(!showEmojiPicker)}
                className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-[var(--bg-card)] border border-[var(--accent-border)] text-[var(--accent-primary)] hover:border-[var(--accent-primary)] hover:gold-glow-sm shadow-sm transition-all flex items-center justify-center shrink-0 cursor-pointer"
                title="Emojis & Stickers"
              >
                <Smile className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[2]" />
              </button>
            </>
          )}

          {/* Voice Note Recording Bar (with 1x One-Time Toggle) OR Auto-Growing Multi-Line Message Textarea */}
          {isRecording ? (
            <div className="flex-1 min-w-0 flex items-center justify-between gap-1.5 sm:gap-2 px-2.5 sm:px-3 py-1.5 rounded-xl bg-amber-950/40 border border-amber-500/50 text-amber-300">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="w-2 h-2 rounded-full bg-rose-500 animate-ping shrink-0" />
                <span className="text-[11px] sm:text-xs font-mono font-semibold tabular-nums">
                  {Math.floor(recordingSeconds / 60)}:
                  {(recordingSeconds % 60).toString().padStart(2, '0')}
                </span>
              </div>

              <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
                {/* 1x One-Time Voice Toggle */}
                <button
                  type="button"
                  onClick={() => {
                    const next = !isOneTimeVoiceRef.current;
                    isOneTimeVoiceRef.current = next;
                    setIsOneTimeVoice(next);
                  }}
                  title="One-Time Voice Note (recipient can listen only once)"
                  className={`h-8 px-2 rounded-lg text-[10.5px] font-mono font-bold flex items-center gap-1 border transition-all cursor-pointer ${
                    isOneTimeVoice
                      ? 'bg-[var(--accent-primary)] text-black border-[var(--accent-primary)] shadow-sm'
                      : 'bg-black/40 text-amber-200 border-amber-500/40 hover:border-[var(--accent-primary)]'
                  }`}
                >
                  <span className="w-3.5 h-3.5 rounded-full border border-current flex items-center justify-center text-[8.5px] leading-none">
                    1
                  </span>
                  <span>{isOneTimeVoice ? 'Once ON' : '1x'}</span>
                </button>

                <button
                  type="button"
                  onClick={cancelRecording}
                  title="Cancel recording"
                  className="h-8 px-2 sm:px-2.5 text-[11px] font-semibold text-neutral-300 hover:text-white rounded-lg border border-neutral-700 bg-neutral-900/70 hover:border-neutral-500 transition-colors cursor-pointer"
                >
                  Cancel
                </button>

                <button
                  type="button"
                  onClick={stopRecording}
                  className="h-8 px-2.5 sm:px-3 text-[11px] font-bold text-black bg-[var(--accent-primary)] rounded-lg hover:gold-glow-sm transition-all shadow-md flex items-center gap-1 cursor-pointer"
                >
                  <Send className="w-3 h-3 stroke-[2.5]" />
                  <span>Send</span>
                </button>
              </div>
            </div>
          ) : (
            <textarea
              ref={messageTextareaRef}
              rows={1}
              value={inputText}
              onChange={e => handleComposerTextChange(e.target.value)}
              onBlur={() => stopLocalTypingSignal()}
              onKeyDown={e => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  typeof window !== 'undefined' &&
                  window.innerWidth >= 768
                ) {
                  e.preventDefault();
                  if (inputText.trim()) {
                    handleSendMessage(e as any);
                  }
                }
              }}
              placeholder="Type encrypted message..."
              className="flex-1 min-w-0 min-h-[36px] max-h-[112px] px-2.5 sm:px-3.5 py-2 text-[13px] sm:text-xs leading-[1.35] rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] placeholder-neutral-500 focus:outline-none transition-colors shadow-inner resize-none overflow-y-auto"
            />
          )}

          {/* Mic (Voice Note) or Send Button */}
          {!isRecording && (
            inputText.trim() ? (
              <button
                type="submit"
                className="h-8 sm:h-9 px-2.5 sm:px-3.5 rounded-xl gold-button-accent text-black font-bold hover:gold-glow-sm transition-all shadow-md flex items-center justify-center gap-1 text-[11px] sm:text-xs uppercase tracking-wider shrink-0 cursor-pointer"
                title="Send Message"
              >
                <Send className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[2.5]" />
                <span className="hidden sm:inline">Send</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={startRecording}
                className="h-8 sm:h-9 px-2.5 sm:px-3 rounded-xl transition-all shadow-md flex items-center justify-center gap-1 shrink-0 text-[11px] sm:text-xs font-semibold cursor-pointer gold-button border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-[var(--accent-primary)] hover:gold-glow-sm"
                title="Tap to Record Voice Note (supports 1x One-Time)"
              >
                <Mic className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                <span className="hidden sm:inline">Voice</span>
              </button>
            )
          )}
        </form>
      )}

      {/* Contact Info / Group Info & Editor Modal */}
      {isContactInfoOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/80 backdrop-blur-md overflow-y-auto"
          onClick={() => {
            setIsContactInfoOpen(false);
            setIsGroupEditing(false);
          }}
        >
          <div
            className="w-full sm:max-w-md p-5 sm:p-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] rounded-t-3xl sm:rounded-3xl bg-[var(--bg-sidebar)] border-t sm:border border-[var(--accent-border)] gold-glow shadow-2xl flex flex-col items-center text-center space-y-4 max-h-[92dvh] overflow-y-auto"
            onClick={e => e.stopPropagation()}
          >
            <div className="sm:hidden w-10 h-1 rounded-full bg-neutral-400/40 mx-auto -mt-1" />

            <div className="w-full flex items-center justify-between pb-2 border-b border-neutral-200 dark:border-white/5">
              <span className="text-xs font-semibold text-[var(--text-muted)]">
                {conversation.isGroup
                  ? isGroupEditing
                    ? 'Edit Group Name, DP & Members'
                    : 'Group Info & Members'
                  : 'Contact Info'}
              </span>
              <button
                type="button"
                onClick={() => {
                  setIsContactInfoOpen(false);
                  setIsGroupEditing(false);
                }}
                aria-label="Close info"
                className="w-9 h-9 rounded-full flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)] hover:bg-neutral-200/50 dark:hover:bg-white/5 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {conversation.isGroup && isGroupEditing && isGroupAdmin ? (
              <form onSubmit={handleSaveGroupChanges} className="w-full space-y-3.5 text-left">
                <input
                  type="file"
                  ref={groupPhotoInputRef}
                  onChange={handleGroupDpPick}
                  accept="image/*"
                  className="hidden"
                />

                {/* Editable Group DP */}
                <div className="flex items-center gap-3 p-2.5 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)]">
                  <button
                    type="button"
                    onClick={() => groupPhotoInputRef.current?.click()}
                    className="w-14 h-14 rounded-2xl bg-[var(--accent-surface)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] flex items-center justify-center text-[var(--accent-primary)] overflow-hidden shrink-0 cursor-pointer"
                    title="Set or crop Group DP"
                  >
                    {groupEditPhoto ? (
                      <img src={groupEditPhoto} alt="Group DP" className="w-full h-full object-cover" />
                    ) : (
                      <Camera className="w-5 h-5" />
                    )}
                  </button>
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-semibold text-[var(--text-main)]">Group DP / Photo</p>
                    <p className="text-[10px] text-[var(--text-muted)] truncate">
                      Upload &amp; crop any photo for this group
                    </p>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => groupPhotoInputRef.current?.click()}
                      className="px-2.5 py-1.5 rounded-lg bg-[var(--accent-surface)] border border-[var(--accent-primary)]/40 text-[10.5px] font-bold text-[var(--accent-primary)] cursor-pointer"
                    >
                      {groupEditPhoto ? 'Change DP' : 'Set DP'}
                    </button>
                    {groupEditPhoto && (
                      <button
                        type="button"
                        onClick={() => setGroupEditPhoto('')}
                        className="p-1.5 rounded-lg text-rose-400 hover:bg-rose-500/10 text-[10px] font-semibold cursor-pointer"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[var(--text-main)] mb-1">
                    Group Name
                  </label>
                  <input
                    type="text"
                    required
                    value={groupEditName}
                    onChange={e => setGroupEditName(e.target.value)}
                    placeholder="Enter group name..."
                    className="w-full px-3.5 py-2 text-sm sm:text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[var(--text-main)] mb-1">
                    Group Description / Bio
                  </label>
                  <input
                    type="text"
                    value={groupEditDesc}
                    onChange={e => setGroupEditDesc(e.target.value)}
                    placeholder="Group topic or description..."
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
                      {groupEditVisibility === 'public' ? 'Anyone can join' : 'Only added members'}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)]">
                    <button
                      type="button"
                      onClick={() => setGroupEditVisibility('private')}
                      className={`min-h-[36px] py-1.5 px-2 rounded-lg text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                        groupEditVisibility === 'private'
                          ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--accent-primary)]'
                          : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
                      }`}
                    >
                      <Lock className="w-3.5 h-3.5" />
                      <span>Private (Personal)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setGroupEditVisibility('public')}
                      className={`min-h-[36px] py-1.5 px-2 rounded-lg text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                        groupEditVisibility === 'public'
                          ? 'bg-emerald-500/15 border border-emerald-500 text-emerald-400'
                          : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
                      }`}
                    >
                      <Globe className="w-3.5 h-3.5" />
                      <span>Public</span>
                    </button>
                  </div>
                  <p className="text-[10.5px] text-[var(--text-muted)] leading-snug">
                    {groupEditVisibility === 'public'
                      ? 'Public: Visible in Public Groups — anyone on ERROREX can join.'
                      : 'Private: Invite only — only members added by admins can join.'}
                  </p>
                </div>

                {/* Add / Remove Members */}
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-xs font-semibold text-[var(--text-main)] flex items-center gap-1">
                      <UserPlus className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                      <span>
                        Members ({groupEditMemberIds.length === 0 ? 'Only You · Personal' : `${groupEditMemberIds.length + 1} total`})
                      </span>
                    </label>
                    {groupEditMemberIds.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setGroupEditMemberIds([])}
                        className="text-[10.5px] font-semibold text-[var(--accent-primary)] hover:underline cursor-pointer"
                      >
                        Make Solo (Only Me)
                      </button>
                    )}
                  </div>

                  {(() => {
                    const pool = getAvailableGroupMembersPool();
                    const q = groupFriendSearch.trim().toLowerCase();
                    const filteredPool = q
                      ? pool.filter(
                          f =>
                            (f.displayName || '').toLowerCase().includes(q) ||
                            (f.username || '').toLowerCase().includes(q)
                        )
                      : pool;

                    if (pool.length === 0) {
                      return (
                        <p className="text-[11px] text-[var(--text-muted)] italic p-2.5 bg-[var(--bg-card)] border border-[var(--accent-border)] rounded-xl">
                          No friends available to add yet. Add friends in Contacts to invite them.
                        </p>
                      );
                    }

                    return (
                      <div className="space-y-2">
                        <div className="relative">
                          <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
                          <input
                            type="text"
                            value={groupFriendSearch}
                            onChange={e => setGroupFriendSearch(e.target.value)}
                            placeholder="Search friends to add or remove..."
                            className="w-full pl-8 pr-3 py-1.5 text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
                          />
                        </div>
                        <div className="max-h-40 overflow-y-auto space-y-1.5 pr-0.5">
                          {filteredPool.map(f => {
                            const isPicked = groupEditMemberIds.includes(f.uid);
                            const isOwnerFriend = isPermanentOwnerAccount(f);
                            return (
                              <button
                                key={f.uid}
                                type="button"
                                onClick={() =>
                                  setGroupEditMemberIds(prev =>
                                    prev.includes(f.uid)
                                      ? prev.filter(id => id !== f.uid)
                                      : [...prev, f.uid]
                                  )
                                }
                                className={`w-full p-2 rounded-xl border flex items-center justify-between text-left cursor-pointer transition-colors ${
                                  isPicked
                                    ? 'bg-[var(--accent-surface)] border-[var(--accent-primary)]'
                                    : 'bg-[var(--bg-card)] border-[var(--accent-border)] hover:border-[var(--accent-primary)]'
                                }`}
                              >
                                <div className="flex items-center gap-2 min-w-0">
                                  <div className="w-7 h-7 rounded-full bg-[var(--accent-surface)] flex items-center justify-center text-[11px] text-[var(--accent-primary)] font-bold shrink-0 overflow-hidden">
                                    {f.photoURL ? (
                                      <img src={f.photoURL} alt={f.displayName} className="w-full h-full object-cover" />
                                    ) : (
                                      (f.displayName || 'M').slice(0, 1).toUpperCase()
                                    )}
                                  </div>
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-1 min-w-0">
                                      <p className="text-xs font-medium text-[var(--text-main)] truncate">
                                        {f.displayName}
                                      </p>
                                      {isOwnerFriend && <OwnerBadge compact />}
                                    </div>
                                    <p className="text-[10px] font-mono text-[var(--accent-primary)] truncate">
                                      @{f.username}
                                    </p>
                                  </div>
                                </div>
                                <div
                                  className={`w-5 h-5 rounded flex items-center justify-center shrink-0 ${
                                    isPicked ? 'bg-[var(--accent-primary)] text-black' : 'border border-[var(--accent-border)]'
                                  }`}
                                >
                                  {isPicked && <Check className="w-3.5 h-3.5 stroke-[3]" />}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })()}
                </div>

                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="submit"
                    disabled={!groupEditName.trim()}
                    className="flex-1 min-h-[42px] py-2 rounded-xl gold-button-accent text-xs font-bold text-black uppercase tracking-wider disabled:opacity-50 cursor-pointer"
                  >
                    Save Group Changes
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsGroupEditing(false)}
                    className="min-h-[42px] px-4 py-2 rounded-xl bg-[var(--bg-card)] border border-[var(--accent-border)] text-xs font-semibold text-[var(--text-main)] cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            ) : (
              <>
                <input
                  type="file"
                  ref={groupPhotoInputRef}
                  onChange={handleGroupDpPick}
                  accept="image/*"
                  className="hidden"
                />

                {/* Large Clickable DP with optional quick Edit badge for Group Admins */}
                <div className="relative">
                  <button
                    type="button"
                    onClick={() =>
                      setDpPreviewTarget({
                        displayName: chatTitle,
                        username: chatUsername,
                        photoURL: chatAvatar || null,
                        bio: visibleBio,
                        isOnline: isContactOnline,
                        lastSeen: contactLastSeen,
                        showOnlineStatus: allowOnline,
                        photoHiddenByPrivacy: !allowPhoto,
                        bioHiddenByPrivacy: !allowBio,
                        isPermanentOwner: isTargetPermanentOwner
                      })
                    }
                    className="w-24 h-24 rounded-full bg-neutral-200 dark:bg-neutral-900 border-2 border-[var(--accent-border)] hover:border-[var(--accent-primary)] gold-glow flex items-center justify-center text-[var(--accent-primary)] font-bold text-3xl overflow-hidden shadow-lg hover:scale-105 transition-transform cursor-pointer"
                    title="Tap to view full-size photo"
                  >
                    {chatAvatar ? (
                      <img src={chatAvatar} alt={chatTitle} className="w-full h-full object-cover" />
                    ) : (
                      chatTitle.slice(0, 1).toUpperCase()
                    )}
                  </button>

                  {conversation.isGroup && isGroupAdmin && (
                    <button
                      type="button"
                      onClick={() => openGroupInfoModal(true)}
                      aria-label="Edit group DP and info"
                      title="Change Group DP or Name"
                      className="absolute bottom-0 right-0 w-8 h-8 rounded-full gold-button-accent text-black border-2 border-[var(--bg-sidebar)] flex items-center justify-center shadow-md cursor-pointer"
                    >
                      <Camera className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                {/* Display Name & Username & Presence */}
                <div className="space-y-1">
                  <div className="flex items-center justify-center gap-1.5 flex-wrap">
                    <h2 className="text-base font-bold text-[var(--text-main)]">{chatTitle}</h2>
                    {isSelfChat && (
                      <span className="text-[10px] font-bold text-[var(--accent-primary)] uppercase">
                        · You
                      </span>
                    )}
                    {isTargetPermanentOwner && <OwnerBadge showPermanent />}
                  </div>
                  <p className="text-xs font-mono text-[var(--accent-primary)] font-semibold flex items-center justify-center gap-1.5">
                    {conversation.isGroup && (
                      <span className={`inline-flex items-center gap-1 ${isPublicGroup ? 'text-emerald-400' : 'text-[var(--accent-primary)]'}`}>
                        {isPublicGroup ? <Globe className="w-3 h-3" /> : <Lock className="w-3 h-3" />}
                        <span>{isPublicGroup ? 'Public Group' : isPersonalGroup ? 'Personal Group' : 'Private Group'}</span>
                        <span aria-hidden="true">·</span>
                      </span>
                    )}
                    <span>{conversation.isGroup ? chatUsername : `@${chatUsername}`}</span>
                  </p>
                  {!conversation.isGroup && allowOnline && (
                    <p className="text-[11px] font-mono flex items-center justify-center gap-1.5 text-[var(--text-muted)]">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${isContactOnline ? 'bg-emerald-500' : 'bg-neutral-500'}`} />
                      <span className={isContactOnline ? 'text-emerald-500 dark:text-emerald-400 font-semibold' : ''}>
                        {isContactOnline ? 'Online' : offlineFullLabel}
                      </span>
                    </p>
                  )}
                </div>

                {/* Group Privacy Summary + Bio / About status */}
                {conversation.isGroup && (
                  <div className="w-full p-3 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] text-left flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <span className="text-[10px] uppercase font-bold text-[var(--text-muted)] tracking-wider block">
                        Group Privacy
                      </span>
                      <p className="text-xs font-semibold text-[var(--text-main)] flex items-center gap-1.5 mt-0.5">
                        {isPublicGroup ? (
                          <>
                            <Globe className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                            <span>Public — Anyone on ERROREX can join</span>
                          </>
                        ) : (
                          <>
                            <Lock className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                            <span>Private — Only added members</span>
                          </>
                        )}
                      </p>
                    </div>
                    {isGroupAdmin && (
                      <button
                        type="button"
                        onClick={() => openGroupInfoModal(true)}
                        className="text-[10.5px] font-bold text-[var(--accent-primary)] hover:underline shrink-0 cursor-pointer"
                      >
                        Change
                      </button>
                    )}
                  </div>
                )}

                <div className="w-full p-3 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] text-left space-y-1">
                  <span className="text-[10px] uppercase font-bold text-[var(--text-muted)] tracking-wider">
                    {conversation.isGroup ? 'Group Description' : 'About / Bio'}
                  </span>
                  <p className={`text-xs font-medium leading-relaxed whitespace-pre-wrap break-words ${allowBio ? 'text-[var(--text-main)]' : 'text-[var(--text-muted)] italic'}`}>
                    {chatBio}
                  </p>
                </div>

                {/* Group Members List */}
                {conversation.isGroup && (
                  <div className="w-full p-3 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] text-left space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] uppercase font-bold text-[var(--text-muted)] tracking-wider">
                        Members ({conversation.participants.length})
                      </span>
                      {isGroupAdmin && (
                        <button
                          type="button"
                          onClick={() => openGroupInfoModal(true)}
                          className="text-[10.5px] font-bold text-[var(--accent-primary)] hover:underline flex items-center gap-1 cursor-pointer"
                        >
                          <UserPlus className="w-3 h-3" />
                          <span>Manage</span>
                        </button>
                      )}
                    </div>
                    <div className="max-h-36 overflow-y-auto space-y-1.5">
                      {conversation.participants.map(pid => {
                        const prof = directoryProfiles.find(p => p.uid === pid);
                        const pDetail = conversation.participantDetails?.[pid];
                        const mName =
                          pid === currentUserId
                            ? userProfile?.displayName || storedProfile.displayName || currentUserName || 'You'
                            : prof?.displayName || pDetail?.displayName || 'Member';
                        const mUser = prof?.username || pDetail?.username || 'member';
                        const mPhoto = prof?.photoURL || pDetail?.photoURL;
                        const isMemberOwner = isPermanentOwnerAccount({
                          uid: pid,
                          email: (prof as any)?.email,
                          isPermanentOwner: prof?.isPermanentOwner || pDetail?.isPermanentOwner
                        });
                        const isGrpAdmin = conversation.ownerId === pid || conversation.adminIds?.includes(pid);
                        return (
                          <div key={pid} className="flex items-center justify-between gap-2 py-1">
                            <div className="flex items-center gap-2 min-w-0">
                              <div className="w-7 h-7 rounded-full bg-[var(--accent-surface)] flex items-center justify-center text-[11px] font-bold text-[var(--accent-primary)] overflow-hidden shrink-0">
                                {mPhoto ? (
                                  <img src={mPhoto} alt={mName} className="w-full h-full object-cover" />
                                ) : (
                                  mName.slice(0, 1).toUpperCase()
                                )}
                              </div>
                              <div className="min-w-0">
                                <div className="flex items-center gap-1 min-w-0">
                                  <span className="text-xs font-semibold text-[var(--text-main)] truncate">
                                    {mName}{pid === currentUserId ? ' (You)' : ''}
                                  </span>
                                  {isMemberOwner && <OwnerBadge compact />}
                                </div>
                                <p className="text-[10px] font-mono text-[var(--accent-primary)] truncate">@{mUser}</p>
                              </div>
                            </div>
                            {isGrpAdmin && (
                              <span className="px-1.5 py-0.5 rounded bg-[var(--accent-surface)] text-[9px] font-bold text-[var(--accent-primary)] shrink-0">
                                Admin
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Security Handshake Details */}
                <div className="w-full p-3 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-left flex items-start gap-2.5">
                  <ShieldCheck className="w-4 h-4 text-amber-500 dark:text-amber-400 shrink-0 mt-0.5" />
                  <div className="text-[11px] text-amber-700 dark:text-amber-300">
                    <p className="font-bold">End-to-End Encrypted</p>
                    <p className="text-[10px] text-amber-600 dark:text-amber-400/80 mt-0.5">
                      {conversation.isGroup
                        ? `Messages and voice memos are protected by Sovereign AES-256 keys. Only members of ${chatTitle} have access.`
                        : `Messages and voice memos are protected by Sovereign AES-256 keys. Only you and @${chatUsername} have access.`}
                    </p>
                  </div>
                </div>

                {/* Group Action Buttons (Edit Group / Leave / Delete) */}
                {conversation.isGroup && (
                  <div className="w-full flex items-center gap-2">
                    {isGroupAdmin && (
                      <button
                        type="button"
                        onClick={() => openGroupInfoModal(true)}
                        className="flex-1 min-h-[42px] py-2 px-3 rounded-xl gold-button-accent text-xs font-bold text-black flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        <Edit2 className="w-3.5 h-3.5" />
                        <span>Group Settings &amp; Privacy</span>
                      </button>
                    )}

                    {groupDeleteConfirm ? (
                      <button
                        type="button"
                        onClick={handleConfirmDeleteOrLeaveGroup}
                        className={`${isGroupAdmin ? 'px-3' : 'flex-1'} min-h-[42px] py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer shrink-0`}
                      >
                        {isGroupAdmin ? <Trash2 className="w-3.5 h-3.5" /> : <LogOut className="w-3.5 h-3.5" />}
                        <span>{isGroupAdmin ? 'Confirm Delete' : 'Confirm Leave'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setGroupDeleteConfirm(true)}
                        className={`${isGroupAdmin ? 'px-3' : 'flex-1'} min-h-[42px] py-2 rounded-xl bg-rose-950/30 border border-rose-500/40 text-rose-400 hover:bg-rose-950/50 text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer shrink-0`}
                      >
                        {isGroupAdmin ? (
                          <>
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Delete</span>
                          </>
                        ) : (
                          <>
                            <LogOut className="w-3.5 h-3.5" />
                            <span>Leave Group</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setIsContactInfoOpen(false)}
                  className="w-full min-h-[42px] py-2 rounded-xl gold-button text-xs font-bold text-[var(--text-main)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] shadow-sm transition-all cursor-pointer"
                >
                  {conversation.isGroup ? 'Close Group Info' : 'Close Profile'}
                </button>
              </>
            )}
          </div>
        </div>
      )}
      {/* In-Chat Settings Modal */}
      {isChatSettingsOpen && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/80 backdrop-blur-md">
          <div className="w-full sm:max-w-xl max-h-[92dvh] flex flex-col rounded-t-3xl sm:rounded-3xl bg-[var(--bg-sidebar)] border-t sm:border border-[var(--accent-border)] gold-glow shadow-2xl overflow-hidden">
            {/* Modal Header */}
            <div className="p-4 sm:p-5 border-b border-neutral-200 dark:border-white/5 flex items-center justify-between bg-[var(--bg-card)] shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-[var(--accent-surface)] border border-[var(--accent-primary)] flex items-center justify-center text-[var(--accent-primary)] shadow-sm">
                  <Settings className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-sm font-bold text-[var(--text-main)]">
                    Chat & App Settings
                  </h2>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    Profile, Privacy, Modes & Theme Colors
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setIsChatSettingsOpen(false)}
                aria-label="Close settings"
                className="w-9 h-9 rounded-full bg-neutral-200/50 dark:bg-neutral-800/50 hover:bg-neutral-300 dark:hover:bg-neutral-700 flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)] transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* In-Modal Navigation Tabs */}
            <div className="px-4 py-2 border-b border-neutral-200 dark:border-white/5 bg-[var(--bg-sidebar)] flex items-center gap-1.5 overflow-x-auto scrollbar-none shrink-0">
              <button
                type="button"
                onClick={() => setChatSettingsTab('profile')}
                className={`py-1.5 px-3 rounded-xl text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap transition-all ${
                  chatSettingsTab === 'profile'
                    ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--text-main)] shadow-sm'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
                }`}
              >
                <User className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                <span>Profile & DP</span>
              </button>

              <button
                type="button"
                onClick={() => setChatSettingsTab('privacy')}
                className={`py-1.5 px-3 rounded-xl text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap transition-all ${
                  chatSettingsTab === 'privacy'
                    ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--text-main)] shadow-sm'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
                }`}
              >
                <Eye className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                <span>Privacy</span>
              </button>

              <button
                type="button"
                onClick={() => setChatSettingsTab('theme')}
                className={`py-1.5 px-3 rounded-xl text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap transition-all ${
                  chatSettingsTab === 'theme'
                    ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--text-main)] shadow-sm'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
                }`}
              >
                <Palette className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                <span>Theme Colors</span>
              </button>

              <button
                type="button"
                onClick={() => setChatSettingsTab('chat')}
                className={`py-1.5 px-3 rounded-xl text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap transition-all ${
                  chatSettingsTab === 'chat'
                    ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--text-main)] shadow-sm'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
                }`}
              >
                <MessageSquare className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                <span>Chat Tools</span>
              </button>
            </div>

            {/* Modal Body / Tab Content */}
            <div className="p-4 sm:p-6 overflow-y-auto space-y-4 flex-1">
              {/* TAB 1: Profile & DP */}
              {chatSettingsTab === 'profile' && (
                <div className="space-y-4">
                  {profileSavedNotice && (
                    <div className="p-3 rounded-xl bg-emerald-950/40 border border-emerald-500/40 text-emerald-300 text-xs flex items-center gap-2">
                      <Check className="w-4 h-4 text-emerald-400" />
                      <span>Profile details updated successfully!</span>
                    </div>
                  )}

                  {/* DP Changer */}
                  <div className="p-4 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] flex flex-col sm:flex-row items-center gap-4 shadow-sm">
                    <div className="relative group shrink-0">
                      <div className="w-20 h-20 rounded-full bg-neutral-200 dark:bg-neutral-900 border-2 border-[var(--accent-border)] gold-glow flex items-center justify-center text-[var(--accent-primary)] font-bold text-2xl overflow-hidden shadow-md">
                        {myPhotoURL ? (
                          <img src={myPhotoURL} alt="Profile DP" className="w-full h-full object-cover" />
                        ) : (
                          myDisplayName.slice(0, 1).toUpperCase() || 'N'
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => dpUploadRef.current?.click()}
                        className="absolute inset-0 bg-black/60 rounded-full opacity-0 group-hover:opacity-100 flex flex-col items-center justify-center text-white text-[10px] transition-opacity cursor-pointer"
                        title="Upload Profile Picture"
                      >
                        <Camera className="w-5 h-5 mb-0.5 text-[var(--accent-primary)]" />
                        <span>Change</span>
                      </button>
                      <input
                        type="file"
                        ref={dpUploadRef}
                        onChange={handleDpUpload}
                        accept="image/*"
                        className="hidden"
                      />
                    </div>

                    <div className="flex-1 text-center sm:text-left space-y-1.5 min-w-0">
                      <div>
                        <h3 className="text-xs font-bold text-[var(--text-main)]">{myDisplayName}</h3>
                        <p className="text-[11px] font-mono text-[var(--accent-primary)]">@{myUsername}</p>
                        {myBio && (
                          <p className="text-[11px] text-[var(--text-muted)] mt-1 whitespace-pre-wrap break-words leading-relaxed">
                            {myBio}
                          </p>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2 pt-0.5">
                        <button
                          type="button"
                          onClick={() => dpUploadRef.current?.click()}
                          className="min-h-[38px] py-1.5 px-3 rounded-lg gold-button text-[11px] font-semibold text-[var(--accent-primary)] hover:gold-glow-sm cursor-pointer"
                        >
                          Upload DP
                        </button>
                        {myPhotoURL && (
                          <>
                            <button
                              type="button"
                              onClick={() => setCropSourceUrl(myPhotoURL)}
                              className="min-h-[38px] py-1.5 px-3 rounded-lg border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-[11px] font-semibold text-[var(--text-main)] flex items-center gap-1 cursor-pointer"
                            >
                              <Crop className="w-3 h-3 text-[var(--accent-primary)]" />
                              <span>Crop DP</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setMyPhotoURL('')}
                              className="min-h-[38px] py-1.5 px-2.5 rounded-lg border border-neutral-700 text-[11px] text-neutral-400 hover:text-rose-400 transition-colors cursor-pointer"
                            >
                              Remove
                            </button>
                          </>
                        )}
                      </div>

                      {/* Preset Avatars */}
                      <div className="pt-1">
                        <span className="text-[10px] text-[var(--text-muted)] block mb-1.5">Preset Avatars:</span>
                        <div className="flex items-center justify-center sm:justify-start gap-2.5">
                          {HERALDIC_AVATARS.map((url, idx) => (
                            <img
                              key={idx}
                              src={url}
                              alt="Preset"
                              onClick={() => setMyPhotoURL(url)}
                              className="w-9 h-9 rounded-full object-cover border border-neutral-400 dark:border-neutral-600 hover:border-[var(--accent-primary)] cursor-pointer hover:scale-110 transition-transform"
                            />
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Profile Edit Form */}
                  <form onSubmit={handleSaveProfile} className="space-y-3.5">
                    {/* Display Name */}
                    <div>
                      <label className="block text-xs font-semibold text-[var(--text-main)] mb-1">
                        Display Name (Changeable)
                      </label>
                      <input
                        type="text"
                        required
                        maxLength={25}
                        value={myDisplayName}
                        onChange={e => setMyDisplayName(e.target.value)}
                        placeholder="Enter your name"
                        className="w-full px-3.5 py-2.5 sm:py-2 text-base sm:text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
                      />
                    </div>

                    {/* PERMANENT IMMUTABLE USERNAME */}
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="block text-xs font-semibold text-[var(--text-main)] flex items-center gap-1.5">
                          <span>Username (@handle)</span>
                        </label>
                        <span className="text-[10px] font-mono text-[var(--accent-primary)] flex items-center gap-1">
                          <ShieldCheck className="w-3 h-3" />
                          <span>Customizable</span>
                        </span>
                      </div>
                      <div className="relative">
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm sm:text-xs font-mono text-[var(--accent-primary)] font-bold">@</span>
                        <input
                          type="text"
                          required
                          maxLength={20}
                          value={myUsername}
                          onChange={e => setMyUsername(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))}
                          placeholder="your_handle"
                          className="w-full pl-8 pr-3 py-2.5 sm:py-2 text-base sm:text-xs font-mono rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--accent-primary)] focus:outline-none transition-colors"
                        />
                      </div>
                      <p className="mt-1 text-[10px] text-[var(--text-muted)]">
                        Your custom ERROREX username <strong>(@{myUsername})</strong> for finding contacts and receiving messages.
                      </p>
                    </div>

                    {/* Bio / About */}
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="block text-xs font-semibold text-[var(--text-main)]">
                          About / Bio Status (Changeable)
                        </label>
                        <span className="text-[10px] text-neutral-500 font-mono tabular-nums">
                          {myBio.length}/100
                        </span>
                      </div>
                      <textarea
                        rows={2}
                        maxLength={100}
                        value={myBio}
                        onChange={e => setMyBio(e.target.value.slice(0, 100))}
                        placeholder="Tell contacts about yourself (max 100 chars)..."
                        className="w-full px-3.5 py-2.5 sm:py-2 text-base sm:text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
                      />

                      {/* Status presets */}
                      <div className="mt-1.5 space-y-1">
                        <span className="text-[10px] text-[var(--text-muted)] block">Status Presets:</span>
                        <div className="flex flex-wrap gap-1.5">
                          {WHATSAPP_STATUS_PRESETS.map((preset, idx) => (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => setMyBio(preset.slice(0, 100))}
                              className={`py-1 px-2.5 rounded-lg text-[11px] sm:text-[10px] border transition-colors ${
                                myBio === preset
                                  ? 'bg-[var(--accent-surface)] border-[var(--accent-primary)] text-[var(--accent-primary)] font-semibold'
                                  : 'border-neutral-300 dark:border-neutral-800 text-[var(--text-muted)] hover:text-[var(--text-main)]'
                              }`}
                            >
                              {preset}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>

                    <button
                      type="submit"
                      className="w-full min-h-[44px] py-2.5 rounded-xl gold-button-accent text-xs font-bold text-black uppercase tracking-wider hover:gold-glow-sm transition-all"
                    >
                      Save Profile Changes
                    </button>
                  </form>
                </div>
              )}

              {/* TAB 2: WhatsApp Privacy Rules */}
              {chatSettingsTab === 'privacy' && (
                <div className="space-y-3.5">
                  {privacySavedNotice && (
                    <div className="p-3 rounded-xl bg-emerald-950/40 border border-emerald-500/40 text-emerald-300 text-xs flex items-center gap-2">
                      <Check className="w-4 h-4 text-emerald-400" />
                      <span>Privacy settings saved successfully!</span>
                    </div>
                  )}

                  {/* 1. Profile Photo Privacy */}
                  <div className="p-3.5 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-2 shadow-sm">
                    <div>
                      <h3 className="text-xs font-bold text-[var(--text-main)]">Profile Photo (DP) Privacy</h3>
                      <p className="text-[10px] text-[var(--text-muted)]">Who can see your profile photo</p>
                    </div>
                    <div className="flex gap-1.5">
                      {(['everyone', 'contacts', 'nobody'] as const).map(option => (
                        <button
                          key={option}
                          type="button"
                          onClick={() => updatePrivacyField('profilePhoto', option)}
                          className={`flex-1 py-1.5 text-xs font-medium rounded-xl border capitalize transition-colors ${
                            privacy.profilePhoto === option
                              ? 'bg-[var(--accent-surface)] border-[var(--accent-primary)] text-[var(--accent-primary)] font-bold'
                              : 'border-neutral-300 dark:border-neutral-800 text-[var(--text-muted)] hover:text-[var(--text-main)]'
                          }`}
                        >
                          {option === 'contacts' ? 'My Contacts' : option}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 2. Bio / About Privacy */}
                  <div className="p-3.5 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-2 shadow-sm">
                    <div>
                      <h3 className="text-xs font-bold text-[var(--text-main)]">About / Bio Privacy</h3>
                      <p className="text-[10px] text-[var(--text-muted)]">Who can view your status and bio information</p>
                    </div>
                    <div className="flex gap-1.5">
                      {(['everyone', 'contacts', 'nobody'] as const).map(option => (
                        <button
                          key={option}
                          type="button"
                          onClick={() => updatePrivacyField('bio', option)}
                          className={`flex-1 py-1.5 text-xs font-medium rounded-xl border capitalize transition-colors ${
                            privacy.bio === option
                              ? 'bg-[var(--accent-surface)] border-[var(--accent-primary)] text-[var(--accent-primary)] font-bold'
                              : 'border-neutral-300 dark:border-neutral-800 text-[var(--text-muted)] hover:text-[var(--text-main)]'
                          }`}
                        >
                          {option === 'contacts' ? 'My Contacts' : option}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 3. Last Seen & Online Presence */}
                  <div className="p-3.5 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-2 shadow-sm">
                    <div>
                      <h3 className="text-xs font-bold text-[var(--text-main)]">Last Seen & Online Presence</h3>
                      <p className="text-[10px] text-[var(--text-muted)]">Control visibility of your active status</p>
                    </div>
                    <div className="flex gap-1.5">
                      {(['everyone', 'contacts', 'nobody'] as const).map(option => (
                        <button
                          key={option}
                          type="button"
                          onClick={() => updatePrivacyField('lastSeen', option)}
                          className={`flex-1 py-1.5 text-xs font-medium rounded-xl border capitalize transition-colors ${
                            privacy.lastSeen === option
                              ? 'bg-[var(--accent-surface)] border-[var(--accent-primary)] text-[var(--accent-primary)] font-bold'
                              : 'border-neutral-300 dark:border-neutral-800 text-[var(--text-muted)] hover:text-[var(--text-main)]'
                          }`}
                        >
                          {option === 'contacts' ? 'My Contacts' : option}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 4. Read Receipts */}
                  <div className="p-3.5 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] flex items-center justify-between shadow-sm">
                    <div>
                      <h3 className="text-xs font-bold text-[var(--text-main)]">Read Receipts (Blue Ticks)</h3>
                      <p className="text-[10px] text-[var(--text-muted)]">
                        Show double checkmarks when messages are read
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => updatePrivacyField('readReceipts', !privacy.readReceipts)}
                      className={`w-11 h-6 rounded-full transition-colors relative ${
                        privacy.readReceipts ? 'bg-[var(--accent-primary)]' : 'bg-neutral-300 dark:bg-neutral-800'
                      }`}
                    >
                      <div
                        className={`w-4 h-4 rounded-full bg-white absolute top-1 transition-transform ${
                          privacy.readReceipts ? 'right-1' : 'left-1'
                        }`}
                      />
                    </button>
                  </div>
                </div>
              )}

              {/* TAB 3: Themes & 8 Colors */}
              {chatSettingsTab === 'theme' && (
                <div className="space-y-4">
                  {/* Mode Selector: 3 Options (Dark, Light, System) */}
                  <div className="p-3.5 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-2 shadow-sm">
                    <div>
                      <h3 className="text-xs font-bold text-[var(--text-main)] flex items-center gap-1.5">
                        <Sun className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                        <span>Theme Mode (3 Options)</span>
                      </h3>
                    </div>

                    <div className="grid grid-cols-3 gap-2">
                      <button
                        type="button"
                        onClick={() => setMode('dark')}
                        className={`py-2 px-2.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 border transition-all ${
                          mode === 'dark'
                            ? 'bg-[var(--accent-surface)] border-[var(--accent-primary)] text-[var(--text-main)] shadow-sm'
                            : 'bg-neutral-100 dark:bg-neutral-900 border-neutral-300 dark:border-neutral-800 text-[var(--text-muted)] hover:text-[var(--text-main)]'
                        }`}
                      >
                        <Moon className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                        <span>Dark Mode</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => setMode('light')}
                        className={`py-2 px-2.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 border transition-all ${
                          mode === 'light'
                            ? 'bg-[var(--accent-surface)] border-[var(--accent-primary)] text-[var(--text-main)] shadow-sm'
                            : 'bg-neutral-100 dark:bg-neutral-900 border-neutral-300 dark:border-neutral-800 text-[var(--text-muted)] hover:text-[var(--text-main)]'
                        }`}
                      >
                        <Sun className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                        <span>Light Mode</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => setMode('system')}
                        className={`py-2 px-2.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 border transition-all ${
                          mode === 'system'
                            ? 'bg-[var(--accent-surface)] border-[var(--accent-primary)] text-[var(--text-main)] shadow-sm'
                            : 'bg-neutral-100 dark:bg-neutral-900 border-neutral-300 dark:border-neutral-800 text-[var(--text-muted)] hover:text-[var(--text-main)]'
                        }`}
                      >
                        <Laptop className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                        <span>System Auto</span>
                      </button>
                    </div>
                  </div>

                  {/* Theme Colors (Swatches only, no written color names) */}
                  <div>
                    <div className="flex items-center justify-between mb-2.5">
                      <h3 className="text-xs font-bold text-[var(--text-main)] flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                        <span>Theme Colors</span>
                      </h3>
                    </div>

                    <div className="grid grid-cols-4 sm:grid-cols-6 gap-2">
                      {THEMES.map(th => {
                        const isSelected = theme === th.id;
                        const swatchBg =
                          th.isRainbow || th.id === 'rainbow'
                            ? 'linear-gradient(135deg, #FF0055 0%, #FF7700 25%, #FFDD00 50%, #00CC66 75%, #0099FF 100%)'
                            : `linear-gradient(135deg, ${th.primaryHex} 0%, ${th.secondaryHex} 100%)`;

                        return (
                          <button
                            key={th.id}
                            type="button"
                            onClick={() => setTheme(th.id)}
                            aria-label={`Select color ${th.id}`}
                            aria-pressed={isSelected}
                            className={`aspect-square min-h-[44px] rounded-xl border cursor-pointer transition-all flex items-center justify-center shadow-sm ${
                              isSelected
                                ? 'bg-[var(--accent-surface)] border-2 border-[var(--accent-primary)] scale-105 shadow-md'
                                : 'bg-[var(--bg-card)] border-neutral-200 dark:border-neutral-800 hover:border-[var(--accent-border)] hover:scale-105'
                            }`}
                          >
                            <div
                              className="w-7 h-7 rounded-full border border-white/30 shadow-inner flex items-center justify-center"
                              style={{ background: swatchBg }}
                            >
                              {isSelected && (
                                <Check
                                  className={`w-3.5 h-3.5 stroke-[3] ${
                                    th.checkColor === 'light' ? 'text-white' : 'text-black'
                                  }`}
                                />
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}

              {/* TAB 4: Chat Tools */}
              {chatSettingsTab === 'chat' && (
                <div className="space-y-4">
                  {/* Mute Chat Toggle */}
                  <div className="p-4 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] flex items-center justify-between shadow-sm">
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-xl bg-neutral-200 dark:bg-neutral-900 border border-[var(--accent-border)] flex items-center justify-center text-[var(--accent-primary)]">
                        {conversation.isMuted ? <BellOff className="w-4 h-4 text-rose-400" /> : <Bell className="w-4 h-4" />}
                      </div>
                      <div>
                        <h4 className="text-xs font-bold text-[var(--text-main)]">Mute Notifications</h4>
                        <p className="text-[10px] text-[var(--text-muted)]">
                          {conversation.isMuted ? 'Muted for this private conversation' : 'Receive alerts for incoming messages'}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => chatStore.toggleMute(conversation.id)}
                      className={`w-11 h-6 rounded-full transition-colors relative ${
                        conversation.isMuted ? 'bg-rose-600' : 'bg-neutral-300 dark:bg-neutral-800'
                      }`}
                    >
                      <div
                        className={`w-4 h-4 rounded-full bg-white absolute top-1 transition-transform ${
                          conversation.isMuted ? 'right-1' : 'left-1'
                        }`}
                      />
                    </button>
                  </div>

                  {/* Clear Chat History */}
                  <div className="p-4 rounded-2xl bg-[var(--bg-card)] border border-rose-950/40 space-y-2.5 shadow-sm">
                    <div className="flex items-center gap-2 text-rose-500">
                      <Trash2 className="w-4 h-4" />
                      <h4 className="text-xs font-bold">Clear Chat History</h4>
                    </div>
                    <p className="text-[11px] text-[var(--text-muted)]">
                      Permanently wipe all messages and voice memos in this conversation with <strong>{chatTitle}</strong>.
                    </p>

                    {clearChatConfirm ? (
                      <div className="p-3 rounded-xl bg-rose-950/40 border border-rose-500/50 space-y-2">
                        <p className="text-xs text-rose-300 flex items-center gap-1.5 font-medium">
                          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                          <span>Are you sure? This cannot be undone.</span>
                        </p>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={handleClearChatHistory}
                            className="py-1.5 px-3 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold transition-colors"
                          >
                            Yes, Clear All Messages
                          </button>
                          <button
                            type="button"
                            onClick={() => setClearChatConfirm(false)}
                            className="py-1.5 px-3 rounded-lg border border-neutral-700 text-xs text-neutral-400 hover:text-white transition-colors"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setClearChatConfirm(true)}
                        className="py-2 px-3 rounded-xl border border-rose-800/60 hover:bg-rose-950/30 text-rose-400 text-xs font-semibold transition-colors"
                      >
                        Clear All Messages
                      </button>
                    )}
                  </div>

                  {/* Partner Information */}
                  <div className="p-4 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-2">
                    <span className="text-[10px] uppercase font-bold text-[var(--text-muted)] tracking-wider">
                      Chat Security Handshake
                    </span>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() =>
                          setDpPreviewTarget({
                            displayName: chatTitle,
                            username: chatUsername,
                            photoURL: chatAvatar || null,
                            bio: visibleBio,
                            isOnline: isContactOnline,
                            lastSeen: contactLastSeen,
                            showOnlineStatus: allowOnline,
                            photoHiddenByPrivacy: !allowPhoto,
                            bioHiddenByPrivacy: !allowBio
                          })
                        }
                        className="w-10 h-10 rounded-full bg-neutral-200 dark:bg-neutral-900 border border-[var(--accent-border)] hover:border-[var(--accent-primary)] flex items-center justify-center text-[var(--accent-primary)] font-bold text-sm shrink-0 overflow-hidden cursor-pointer"
                        title="View full-size DP"
                      >
                        {chatAvatar ? (
                          <img src={chatAvatar} alt={chatTitle} className="w-full h-full object-cover" />
                        ) : (
                          chatTitle.slice(0, 1).toUpperCase()
                        )}
                      </button>
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-[var(--text-main)] truncate">{chatTitle}</p>
                        <p className="text-[10px] font-mono text-[var(--accent-primary)]">@{chatUsername}</p>
                        {allowOnline && (
                          <p className="text-[10px] font-mono text-[var(--text-muted)]">
                            {isContactOnline ? 'Online' : offlineFullLabel}
                          </p>
                        )}
                        <p className="text-[10px] text-[var(--text-muted)] truncate">{chatBio}</p>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="p-3 px-5 border-t border-neutral-200 dark:border-white/5 bg-[var(--bg-card)] flex items-center justify-between shrink-0">
              <span className="text-[10px] font-mono text-[var(--text-muted)]">
                ERROREX Sovereign Messenger
              </span>
              <button
                type="button"
                onClick={() => setIsChatSettingsOpen(false)}
                className="py-1.5 px-4 rounded-xl gold-button text-xs font-semibold text-[var(--text-main)] hover:gold-glow-sm"
              >
                Close Settings
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Message Dialog: Delete for Everyone vs Delete for Me */}
      {messageToDelete && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full sm:max-w-sm rounded-t-3xl sm:rounded-3xl bg-[var(--bg-card)] border-t sm:border border-[var(--accent-border)] p-5 sm:p-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] gold-glow shadow-2xl space-y-4 text-[var(--text-main)]">
            <div className="sm:hidden w-10 h-1 rounded-full bg-neutral-400/40 mx-auto -mt-1" />

            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-2xl bg-rose-500/10 border border-rose-500/30 flex items-center justify-center text-rose-500 dark:text-rose-400 shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-[var(--text-main)]">Delete Message?</h3>
                <p className="text-[11px] text-[var(--text-muted)]">Choose how you wish to delete this message:</p>
              </div>
            </div>

            <div className="space-y-2.5 pt-1">
              {/* Option 1: Delete for Everyone (Available if own message) */}
              {messageToDelete.senderId === currentUserId && (
                <button
                  type="button"
                  onClick={() => {
                    chatStore.deleteMessageForEveryone(conversation.id, messageToDelete.id);
                    setMessageToDelete(null);
                  }}
                  className="w-full min-h-[48px] p-3 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs flex items-center justify-between transition-all shadow-md active:scale-98 cursor-pointer"
                >
                  <div className="flex items-center gap-2.5">
                    <Trash2 className="w-4 h-4 shrink-0" />
                    <div className="text-left">
                      <p className="leading-none">Delete for Everyone</p>
                      <p className="text-[10px] text-white/80 font-normal mt-1">Deletes for both sender and receiver</p>
                    </div>
                  </div>
                  <span className="text-xs font-mono">👥</span>
                </button>
              )}

              {/* Option 2: Delete for Me */}
              <button
                type="button"
                onClick={() => {
                  chatStore.deleteMessageForMe(conversation.id, messageToDelete.id, currentUserId);
                  setMessageToDelete(null);
                }}
                className="w-full min-h-[48px] p-3 rounded-xl bg-[var(--bg-sidebar)] hover:bg-[var(--accent-surface)] text-[var(--text-main)] border border-[var(--accent-border)] font-semibold text-xs flex items-center justify-between transition-all active:scale-98 cursor-pointer"
              >
                <div className="flex items-center gap-2.5">
                  <Trash2 className="w-4 h-4 shrink-0 text-[var(--text-muted)]" />
                  <div className="text-left">
                    <p className="leading-none">Delete for Me</p>
                    <p className="text-[10px] text-[var(--text-muted)] font-normal mt-1">Deletes only from your chat screen</p>
                  </div>
                </div>
                <span className="text-xs font-mono">👤</span>
              </button>

              {/* Option 3: Select Multiple Messages to Delete Together */}
              <button
                type="button"
                onClick={() => {
                  const initialId = messageToDelete.id;
                  setMessageToDelete(null);
                  setIsSelectionMode(true);
                  setSelectedMessageIds([initialId]);
                }}
                className="w-full min-h-[48px] p-3 rounded-xl bg-[var(--accent-surface)]/65 hover:bg-[var(--accent-surface)] text-[var(--text-main)] border border-[var(--accent-primary)]/50 font-semibold text-xs flex items-center justify-between transition-all active:scale-98 cursor-pointer"
              >
                <div className="flex items-center gap-2.5">
                  <CheckSquare className="w-4 h-4 shrink-0 text-[var(--accent-primary)]" />
                  <div className="text-left">
                    <p className="leading-none text-[var(--accent-primary)]">Select Multiple Messages</p>
                    <p className="text-[10px] text-[var(--text-muted)] font-normal mt-1">Select more messages and delete together</p>
                  </div>
                </div>
                <span className="text-xs font-mono text-[var(--accent-primary)]">☑️</span>
              </button>
            </div>

            <div className="pt-1">
              <button
                type="button"
                onClick={() => setMessageToDelete(null)}
                className="w-full min-h-[44px] py-2.5 rounded-xl border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-[var(--text-muted)] hover:text-[var(--text-main)] text-xs font-semibold transition-all cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Multi-Select Delete Modal */}
      {isBulkDeleteModalOpen && selectedMessageIds.length > 0 && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/80 backdrop-blur-sm"
          onClick={() => setIsBulkDeleteModalOpen(false)}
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
                <h3 className="text-sm font-bold text-[var(--text-main)]">
                  Delete {selectedMessageIds.length} Messages?
                </h3>
                <p className="text-[11px] text-[var(--text-muted)]">
                  Choose how to remove the selected messages:
                </p>
              </div>
            </div>

            <div className="space-y-2.5 pt-1">
              {selectedMessageIds.every(id => {
                const m = messages.find(x => x.id === id);
                return m && m.senderId === currentUserId;
              }) && (
                <button
                  type="button"
                  onClick={() => {
                    chatStore.deleteMessagesForEveryone(conversation.id, selectedMessageIds);
                    setIsBulkDeleteModalOpen(false);
                    setSelectedMessageIds([]);
                    setIsSelectionMode(false);
                  }}
                  className="w-full min-h-[48px] p-3 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs flex items-center justify-between transition-all shadow-md cursor-pointer"
                >
                  <div className="flex items-center gap-2.5">
                    <Trash2 className="w-4 h-4 shrink-0" />
                    <div className="text-left">
                      <p className="leading-none">Delete for Everyone ({selectedMessageIds.length})</p>
                      <p className="text-[10px] text-white/80 font-normal mt-1">Deletes for both sender and receiver</p>
                    </div>
                  </div>
                  <span className="text-xs font-mono">👥</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  chatStore.deleteMessagesForMe(conversation.id, selectedMessageIds, currentUserId);
                  setIsBulkDeleteModalOpen(false);
                  setSelectedMessageIds([]);
                  setIsSelectionMode(false);
                }}
                className="w-full min-h-[48px] p-3 rounded-xl bg-[var(--bg-sidebar)] hover:bg-[var(--accent-surface)] text-[var(--text-main)] border border-[var(--accent-border)] font-semibold text-xs flex items-center justify-between transition-all cursor-pointer"
              >
                <div className="flex items-center gap-2.5">
                  <Trash2 className="w-4 h-4 shrink-0 text-[var(--text-muted)]" />
                  <div className="text-left">
                    <p className="leading-none">Delete for Me ({selectedMessageIds.length})</p>
                    <p className="text-[10px] text-[var(--text-muted)] font-normal mt-1">Deletes only from your chat screen</p>
                  </div>
                </div>
                <span className="text-xs font-mono">👤</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => setIsBulkDeleteModalOpen(false)}
              className="w-full min-h-[44px] py-2.5 rounded-xl border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-[var(--text-muted)] hover:text-[var(--text-main)] text-xs font-semibold transition-all cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {/* Clear Chat Confirmation Modal (from in-chat 3-dot menu) */}
      {isClearChatModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/80 backdrop-blur-sm"
          onClick={() => setIsClearChatModalOpen(false)}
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
                <h3 className="text-sm font-bold text-[var(--text-main)]">Clear Chat History?</h3>
                <p className="text-xs text-[var(--text-muted)]">
                  Wipe all messages and voice memos in this chat with <strong>{chatTitle}</strong>?
                </p>
              </div>
            </div>
            <div className="flex gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setIsClearChatModalOpen(false)}
                className="flex-1 min-h-[44px] py-2.5 rounded-xl border border-[var(--accent-border)] text-xs font-semibold text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleClearChatHistory}
                className="flex-1 min-h-[44px] py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer"
              >
                Clear Chat
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Custom Photo & Preset Chat Wallpaper Modal */}
      {isWallpaperModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/80 backdrop-blur-md"
          onClick={() => setIsWallpaperModalOpen(false)}
        >
          <div
            onClick={e => e.stopPropagation()}
            className="w-full sm:max-w-md max-h-[92dvh] rounded-t-3xl sm:rounded-3xl bg-[var(--bg-sidebar)] border-t sm:border border-[var(--accent-border)] gold-glow shadow-2xl flex flex-col overflow-hidden text-[var(--text-main)]"
          >
            <div className="p-4 sm:p-5 border-b border-neutral-200 dark:border-white/5 flex items-center justify-between bg-[var(--bg-card)] shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-[var(--accent-surface)] border border-[var(--accent-primary)] flex items-center justify-center text-[var(--accent-primary)]">
                  <ImageIcon className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-sm font-bold text-[var(--text-main)]">Chat Wallpaper</h2>
                  <p className="text-[11px] text-[var(--text-muted)]">Upload your own photo or pick a style</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsWallpaperModalOpen(false)}
                aria-label="Close wallpaper picker"
                className="w-9 h-9 rounded-full bg-neutral-200/50 dark:bg-neutral-800/50 flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 sm:p-5 overflow-y-auto space-y-4 flex-1 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
              {wallpaperError && (
                <div className="p-3 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-400 text-xs">
                  {wallpaperError}
                </div>
              )}

              {/* Live Preview */}
              <div className="relative h-40 rounded-2xl overflow-hidden border border-[var(--accent-border)] shadow-inner flex flex-col justify-end p-3 gap-2">
                <div
                  className="absolute inset-0 bg-cover bg-center"
                  style={
                    isImageWallpaper(wallpaperDraft.url)
                      ? { backgroundImage: `url("${wallpaperDraft.url}")` }
                      : { background: wallpaperDraft.url }
                  }
                />
                <div
                  className="absolute inset-0"
                  style={{ backgroundColor: `rgba(0, 0, 0, ${wallpaperDraft.dimOpacity})` }}
                />
                <div className="relative z-10 self-start max-w-[75%] px-3 py-1.5 rounded-2xl rounded-bl-xs bg-[var(--bg-bubble-in)] border border-[var(--border-bubble-in)] text-[11px] text-[var(--text-main)] shadow">
                  Hey! How does this wallpaper look?
                </div>
                <div className="relative z-10 self-end max-w-[75%] px-3 py-1.5 rounded-2xl rounded-br-xs bg-gradient-to-br from-[var(--accent-surface)] to-[var(--bg-card)] border border-[var(--accent-border)] text-[11px] text-[var(--text-main)] shadow">
                  Looks crisp and easy to read ✨
                </div>
              </div>

              {/* Upload Custom Photo from Gallery + Re-Crop */}
              <div className="flex items-center gap-2">
                <input
                  type="file"
                  ref={wallpaperFileRef}
                  onChange={handleWallpaperFileChange}
                  accept="image/*"
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={isProcessingWallpaper}
                  onClick={() => wallpaperFileRef.current?.click()}
                  className="flex-1 min-h-[44px] py-2.5 px-4 rounded-xl gold-button border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-xs font-bold text-[var(--accent-primary)] flex items-center justify-center gap-2 transition-all cursor-pointer disabled:opacity-60"
                >
                  <Upload className="w-4 h-4" />
                  <span>{isProcessingWallpaper ? 'Preparing photo...' : 'Choose Custom Photo from Gallery'}</span>
                </button>
                {isImageWallpaper(wallpaperDraft.url) && (
                  <button
                    type="button"
                    onClick={() => setWallpaperCropSrc(wallpaperDraft.url)}
                    className="min-h-[44px] py-2.5 px-3.5 rounded-xl bg-[var(--bg-card)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-xs font-bold text-[var(--text-main)] flex items-center justify-center gap-1.5 transition-all cursor-pointer shrink-0"
                    title="Crop Wallpaper Photo"
                  >
                    <Crop className="w-4 h-4 text-[var(--accent-primary)]" />
                    <span>Crop</span>
                  </button>
                )}
              </div>

              {/* Dim Scrim Slider */}
              <div className="p-3.5 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-[var(--text-main)]">Backdrop Darkness</span>
                  <span className="font-mono text-[var(--accent-primary)] tabular-nums">
                    {Math.round(wallpaperDraft.dimOpacity * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={15}
                  max={85}
                  value={Math.round(wallpaperDraft.dimOpacity * 100)}
                  onChange={e =>
                    setWallpaperDraft(prev => ({
                      ...prev,
                      dimOpacity: Number(e.target.value) / 100
                    }))
                  }
                  className="w-full accent-[var(--accent-primary)] cursor-pointer"
                />
              </div>

              {/* Preset Wallpapers */}
              <div>
                <p className="text-xs font-semibold text-[var(--text-muted)] mb-2">Curated Styles</p>
                <div className="grid grid-cols-4 gap-2">
                  {WALLPAPER_PRESETS.map(preset => {
                    const isPicked = wallpaperDraft.url === preset.value;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() =>
                          setWallpaperDraft({
                            url: preset.value,
                            dimOpacity: preset.dimOpacity
                          })
                        }
                        title={preset.label}
                        className={`h-14 rounded-xl overflow-hidden border relative cursor-pointer transition-all ${
                          isPicked
                            ? 'border-2 border-[var(--accent-primary)] scale-105 shadow-md'
                            : 'border-[var(--accent-border)] hover:border-[var(--accent-primary)]'
                        }`}
                        style={{ background: preset.value }}
                      >
                        {isPicked && (
                          <span className="absolute inset-0 flex items-center justify-center bg-black/25">
                            <Check className="w-4 h-4 text-white stroke-[3]" />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Apply Actions */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => handleApplyWallpaper('chat')}
                  className="min-h-[44px] py-2.5 px-3 rounded-xl gold-button-accent text-xs font-bold uppercase tracking-wide cursor-pointer"
                >
                  Apply to This Chat
                </button>
                <button
                  type="button"
                  onClick={() => handleApplyWallpaper('all')}
                  className="min-h-[44px] py-2.5 px-3 rounded-xl bg-[var(--bg-card)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-xs font-bold text-[var(--text-main)] cursor-pointer"
                >
                  Apply to All Chats
                </button>
              </div>

              <button
                type="button"
                onClick={handleResetWallpaper}
                className="w-full min-h-[40px] py-2 rounded-xl border border-neutral-300 dark:border-white/10 text-xs font-semibold text-[var(--text-muted)] hover:text-rose-400 flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Reset Default Background</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <AvatarPreviewModal target={dpPreviewTarget} onClose={() => setDpPreviewTarget(null)} />
      <AvatarCropModal
        imageSrc={cropSourceUrl}
        onConfirm={async cropped => {
          setCropSourceUrl(null);
          try {
            const uploadedUrl = await uploadDataUrlAsMedia(cropped, 'avatar.jpg', 'avatar');
            setMyPhotoURL(uploadedUrl);
            chatStore.saveUserProfile({ photoURL: uploadedUrl });
            await updateUserProfile({ photoURL: uploadedUrl });
            setProfileSavedNotice(true);
            setTimeout(() => setProfileSavedNotice(false), 3000);
          } catch {
            // keep existing photo on upload error
          }
        }}
        onCancel={() => setCropSourceUrl(null)}
      />
      <AvatarCropModal
        imageSrc={wallpaperCropSrc}
        title="Crop Chat Wallpaper"
        subtitle="Drag, zoom or rotate to frame your chat background"
        confirmLabel="Use Wallpaper"
        shape="rect"
        aspectRatio={9 / 16}
        outputWidth={720}
        outputHeight={1280}
        onConfirm={cropped => {
          setWallpaperDraft(prev => ({
            url: cropped,
            dimOpacity: prev.dimOpacity < 0.35 ? 0.45 : prev.dimOpacity
          }));
          setWallpaperCropSrc(null);
        }}
        onCancel={() => setWallpaperCropSrc(null)}
      />
      <StickerSaveModal
        target={stickerTapTarget}
        onClose={() => setStickerTapTarget(null)}
        onEditMediaSticker={draft => setRemixStickerDraft(draft)}
        onSendSticker={target => {
          if (conversation.isBlocked || !isAcceptedFriend) return;
          if (target.type === 'builtin') {
            chatStore.sendMessage(
              conversation.id,
              currentUserId,
              currentUserName || 'User',
              toStickerToken(target.sticker.id),
              undefined,
              'none'
            );
          } else {
            chatStore.sendMessage(
              conversation.id,
              currentUserId,
              currentUserName || 'User',
              encodeCustomStickerMessage(target.kind, target.meta),
              target.mediaUrl,
              target.kind
            );
          }
        }}
      />
      <StickerCreatorModal
        isOpen={Boolean(remixStickerDraft)}
        initialDraft={remixStickerDraft}
        onClose={() => setRemixStickerDraft(null)}
        onCreated={(created, sendImmediately) => {
          setRemixStickerDraft(null);
          if (sendImmediately && !conversation.isBlocked && isAcceptedFriend && created.kind !== 'builtin') {
            chatStore.sendMessage(
              conversation.id,
              currentUserId,
              currentUserName || 'User',
              encodeCustomStickerMessage(created.kind === 'video' ? 'video' : 'image', {
                caption: created.caption,
                captionColor: created.captionColor,
                captionPos: created.captionPos,
                captionX: created.captionX,
                captionY: created.captionY,
                captionSize: created.captionSize,
                captionRotate: created.captionRotate,
                captionStyle: created.captionStyle,
                captionFont: created.captionFont,
                shape: created.shape,
                borderStyle: created.borderStyle
              }),
              created.mediaUrl,
              created.kind === 'video' ? 'video' : 'image'
            );
          }
        }}
      />
      <ReactionEmojiPicker
        isOpen={Boolean(reactionPickerMessageId)}
        onSelectEmoji={emoji => {
          if (reactionPickerMessageId) {
            handleReaction(reactionPickerMessageId, emoji);
          }
          setReactionPickerMessageId(null);
        }}
        onClose={() => setReactionPickerMessageId(null)}
      />
      <AvatarCropModal
        imageSrc={groupCropSrc}
        title="Crop Group DP"
        confirmLabel="Apply Group DP"
        outputWidth={360}
        outputHeight={360}
        onConfirm={async cropped => {
          setGroupCropSrc(null);
          try {
            const uploadedUrl = await uploadDataUrlAsMedia(cropped, 'group_dp.jpg', 'group', conversation.id);
            setGroupEditPhoto(uploadedUrl);
          } catch {
            // keep existing group DP on upload error
          }
        }}
        onCancel={() => setGroupCropSrc(null)}
      />
    </div>
  );
};
