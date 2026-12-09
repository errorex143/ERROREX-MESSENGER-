import React, { useState, useRef, useEffect } from 'react';
import { CrownLogo } from '../common/CrownLogo';
import { EmojiKeyboard } from '../common/EmojiKeyboard';
import { MarkdownMessage } from '../common/MarkdownMessage';
import { generateErrorexAiFallback } from '../../lib/errorexAiEngine';
import {
  Send,
  Sparkles,
  Bot,
  User,
  Copy,
  Check,
  Trash2,
  Smile,
  RotateCcw,
  Wifi,
  WifiOff,
  Feather,
  Languages,
  Quote,
  Megaphone,
  Code2,
  BookOpen,
  Square,
  Heart,
  CheckSquare,
  X
} from 'lucide-react';

interface AiMessage {
  id: string;
  sender: 'user' | 'ai';
  text: string;
  createdAt: string;
}

const QUICK_PROMPTS = [
  'Mere business ya career ko grow karne ka smart 30-day action plan banao',
  'Yaar thora akela feel kar raha hoon — ek ache dost ki tarah baat karoge?',
  'Mujhe ek professional client proposal email likh kar do',
  'Urdu alphabet (اردو) me 4 line ki dil ko chhoo lene wali poetry likh kar do',
  'Translate "Believe in your journey" into Urdu, Arabic & Hindi',
  'Meri kisi mushkil problem ka smart step-by-step hal nikalo'
];

const SUGGESTED_QUICK_REPLIES = [
  {
    label: 'Smart Plan',
    prompt: 'Mere goal ya business ke liye ek smart 30-day action plan bana kar do',
    icon: Sparkles
  },
  {
    label: 'Client Email',
    prompt: 'Ek clean aur impressive professional client email draft likh kar do',
    icon: Megaphone
  },
  {
    label: 'Friendly Talk',
    prompt: 'Yaar thora akela feel kar raha hoon — ek sachay dost ki tarah baat karein?',
    icon: Heart
  },
  {
    label: '4-Line Urdu Poetry',
    prompt: 'Urdu alphabet me 4 line ki pyari poetry likh kar do',
    icon: Feather
  },
  {
    label: 'Translate',
    prompt: 'Translate "Believe in your journey" into Urdu, Roman Urdu, Arabic & Hindi',
    icon: Languages
  },
  {
    label: 'Study & Focus',
    prompt: 'Mujhe smart study aur time management ka daily blueprint do',
    icon: BookOpen
  },
  {
    label: 'Quote',
    prompt: 'Share a smart motivational quote',
    icon: Quote
  },
  {
    label: 'Write Code',
    prompt: 'Write a clean Python function example',
    icon: Code2
  }
];

export const ErrorexAiView: React.FC = () => {
  const cleanWelcomeText = `### Assalam-o-Alaikum & Welcome Dost! 👑

Main **ERROREX AI** hoon — aapka **smart, sharp professional advisor** aur **caring best friend**. Chahe business/study strategy banani ho, professional emails ya code likhna ho, ya bas ek sacche dost se dil ki baat karni ho — main har waqt hazir hoon.

- **Smart Problem Solver:** Business plans, polished writing, study/career advice & clean code
- **Warm Companion:** Dil ki baat, har zubaan aur script (**Roman Urdu, اردو, العربية, हिन्दी, English**) me bilkul natural jawab`;

  const [messages, setMessages] = useState<AiMessage[]>(() => {
    try {
      const saved = localStorage.getItem('errorex_ai_messages');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          return parsed
            .filter(
              (m: AiMessage) =>
                !(
                  m?.sender === 'ai' &&
                  typeof m?.text === 'string' &&
                  (m.text.includes('GEMINI_API_KEY') || m.text.includes('Specify your preferred format'))
                )
            )
            .map((m: AiMessage) =>
              m.id === 'msg_ai_welcome' ? { ...m, text: cleanWelcomeText } : m
            );
        }
      }
    } catch {
      // ignore read error
    }
    return [
      {
        id: 'msg_ai_welcome',
        sender: 'ai',
        text: cleanWelcomeText,
        createdAt: new Date().toISOString()
      }
    ];
  });

  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [streamingMsgId, setStreamingMsgId] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Track browser online / offline state cleanly
  useEffect(() => {
    const goOnline = () => setIsOnline(true);
    const goOffline = () => setIsOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  // Auto-resize input textarea smoothly
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
  }, [input]);

  // Save messages to localStorage with safe fallback only on browser storage overflow
  useEffect(() => {
    try {
      localStorage.setItem('errorex_ai_messages', JSON.stringify(messages));
    } catch {
      try {
        localStorage.setItem('errorex_ai_messages', JSON.stringify(messages.slice(-150)));
      } catch {
        // ignore storage quota
      }
    }
  }, [messages]);

  // Auto scroll smoothly while streaming or adding new messages
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: streamingMsgId ? 'auto' : 'smooth' });
  }, [messages, isLoading, streamingMsgId]);

  const smoothRevealText = async (
    targetId: string,
    fullText: string,
    signal: AbortSignal
  ) => {
    const words = fullText.split(/(\s+)/);
    const chunkSize = Math.max(3, Math.ceil(words.length / 26));
    let built = '';

    for (let i = 0; i < words.length; i += chunkSize) {
      if (signal.aborted) break;
      built += words.slice(i, i + chunkSize).join('');
      const snapshot = built;
      setMessages(prev => prev.map(m => (m.id === targetId ? { ...m, text: snapshot } : m)));
      await new Promise(resolve => setTimeout(resolve, 14));
    }
    if (!signal.aborted) {
      setMessages(prev => prev.map(m => (m.id === targetId ? { ...m, text: fullText } : m)));
    }
  };

  const streamAiReply = async (
    textToSend: string,
    historySlice: Array<{ id?: string; sender: string; text: string }>,
    targetMsgId: string
  ) => {
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const currentlyOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;

    if (!currentlyOnline) {
      const localReply = generateErrorexAiFallback(textToSend, historySlice);
      await smoothRevealText(targetMsgId, localReply, controller.signal);
      return;
    }

    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream'
        },
        body: JSON.stringify({
          message: textToSend,
          history: historySlice,
          stream: true
        }),
        signal: controller.signal
      });

      const contentType = res.headers.get('content-type') || '';

      if (res.ok && contentType.includes('text/event-stream') && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let accumulated = '';

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const events = buffer.split('\n\n');
          buffer = events.pop() || '';

          for (const evt of events) {
            const line = evt
              .split('\n')
              .find(l => l.startsWith('data:'));
            if (!line) continue;
            try {
              const payload = JSON.parse(line.slice(5).trim());
              if (typeof payload?.chunk === 'string' && payload.chunk.length > 0) {
                accumulated += payload.chunk;
                const snapshot = accumulated;
                setMessages(prev =>
                  prev.map(m => (m.id === targetMsgId ? { ...m, text: snapshot } : m))
                );
              }
            } catch {
              // ignore malformed partial SSE chunk
            }
          }
        }

        if (accumulated.trim()) {
          return;
        }
      } else if (res.ok && contentType.includes('application/json')) {
        const data = await res.json();
        if (typeof data?.reply === 'string' && data.reply.trim()) {
          await smoothRevealText(targetMsgId, data.reply.trim(), controller.signal);
          return;
        }
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        return;
      }
      // Fall through cleanly to instant local multilingual engine
    }

    if (!controller.signal.aborted) {
      const fallbackReply = generateErrorexAiFallback(textToSend, historySlice);
      await smoothRevealText(targetMsgId, fallbackReply, controller.signal);
    }
  };

  const handleStopGenerating = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setIsLoading(false);
    setStreamingMsgId(null);
  };

  const handleSendMessage = async (customPrompt?: string) => {
    const textToSend = (customPrompt ?? input).trim();
    if (!textToSend || isLoading) return;

    const now = Date.now();
    const userMsg: AiMessage = {
      id: `user_${now}`,
      sender: 'user',
      text: textToSend,
      createdAt: new Date(now).toISOString()
    };

    const aiMsgId = `ai_${now + 1}`;
    const placeholderAiMsg: AiMessage = {
      id: aiMsgId,
      sender: 'ai',
      text: '',
      createdAt: new Date(now + 1).toISOString()
    };

    const historySlice = messages
      .filter(m => m.id !== 'msg_ai_welcome')
      .slice(-40)
      .map(m => ({ id: m.id, sender: m.sender, text: m.text }));

    setMessages(prev => [...prev, userMsg, placeholderAiMsg]);
    if (!customPrompt) setInput('');
    setShowEmojiPicker(false);
    setIsLoading(true);
    setStreamingMsgId(aiMsgId);

    try {
      await streamAiReply(textToSend, historySlice, aiMsgId);
    } finally {
      abortControllerRef.current = null;
      setIsLoading(false);
      setStreamingMsgId(null);
      setTimeout(() => inputRef.current?.focus(), 60);
    }
  };

  const handleRegenerateLast = async () => {
    if (isLoading) return;
    const lastUserIdx = [...messages].reverse().findIndex(m => m.sender === 'user');
    if (lastUserIdx === -1) return;
    const actualIdx = messages.length - 1 - lastUserIdx;
    const lastUserMsg = messages[actualIdx];
    const historySlice = messages
      .slice(Math.max(0, actualIdx - 40), actualIdx)
      .filter(m => m.id !== 'msg_ai_welcome')
      .map(m => ({
        id: m.id,
        sender: m.sender,
        text: m.text
      }));

    const existingLast = messages[messages.length - 1];
    const targetId = existingLast?.sender === 'ai' ? existingLast.id : `ai_${Date.now()}`;

    setMessages(prev => {
      const updated = [...prev];
      if (updated[updated.length - 1]?.sender === 'ai') {
        updated[updated.length - 1] = {
          ...updated[updated.length - 1],
          text: '',
          createdAt: new Date().toISOString()
        };
      } else {
        updated.push({
          id: targetId,
          sender: 'ai',
          text: '',
          createdAt: new Date().toISOString()
        });
      }
      return updated;
    });

    setIsLoading(true);
    setStreamingMsgId(targetId);
    try {
      await streamAiReply(lastUserMsg.text, historySlice, targetId);
    } finally {
      abortControllerRef.current = null;
      setIsLoading(false);
      setStreamingMsgId(null);
    }
  };

  const handleCopy = (id: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1800);
  };

  const handleClearChat = () => {
    abortControllerRef.current?.abort();
    setIsLoading(false);
    setStreamingMsgId(null);
    setIsSelectionMode(false);
    setSelectedIds([]);
    const welcome: AiMessage = {
      id: `msg_ai_${Date.now()}`,
      sender: 'ai',
      text: `### Salam Mere Dost! Main ERROREX AI Hoon 👑

Chat fresh ho gayi hai. Ab aap **Urdu alphabet (اردو), Arabic (العربية), Hindi (हिन्दी), Roman Urdu, ya English** me koi bhi sawal, 2/4/6 line poetry, translation, ya friendly guftagu shuru kar sakti hain!`,
      createdAt: new Date().toISOString()
    };
    setMessages([welcome]);
  };

  const toggleSelectMessage = (id: string) => {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };

  const handleDeleteSelectedMessages = () => {
    if (selectedIds.length === 0) return;
    const idSet = new Set(selectedIds);
    setMessages(prev => prev.filter(m => !idSet.has(m.id)));
    setSelectedIds([]);
    setIsSelectionMode(false);
  };

  return (
    <div className="flex-1 min-w-0 h-full flex flex-col bg-[var(--bg-window)] text-[var(--text-main)] overflow-hidden transition-colors">
      {/* Clean Top Header */}
      <div className="py-2 sm:py-3 px-2.5 sm:px-5 bg-[var(--bg-sidebar)] border-b border-[var(--accent-border)] flex items-center justify-between gap-2 sm:gap-3 shrink-0">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          <div className="w-8 h-8 sm:w-10 sm:h-10 rounded-xl bg-[var(--accent-surface)] border border-[var(--accent-border)] flex items-center justify-center text-[var(--accent-primary)] shrink-0">
            <Sparkles className="w-4 h-4 sm:w-5 sm:h-5" />
          </div>
          <div className="min-w-0">
            <h1 className="text-[13px] sm:text-base font-bold gold-gradient-text truncate">ERROREX AI</h1>
            <div className="flex items-center gap-1.5 sm:gap-2 text-[9.5px] sm:text-[11px] text-[var(--text-muted)] whitespace-nowrap">
              <span className="truncate">Smart Advisor · Friendly Companion</span>
              <span aria-hidden="true">·</span>
              <span
                className={`inline-flex items-center gap-1 font-medium shrink-0 ${
                  isOnline ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'
                }`}
              >
                {isOnline ? <Wifi className="w-2.5 h-2.5 sm:w-3 sm:h-3" /> : <WifiOff className="w-2.5 h-2.5 sm:w-3 sm:h-3" />}
                <span>{isOnline ? 'Online' : 'Offline'}</span>
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {messages.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setIsSelectionMode(prev => {
                  const next = !prev;
                  if (!next) setSelectedIds([]);
                  return next;
                });
              }}
              className={`min-h-[32px] sm:min-h-[40px] py-1 sm:py-1.5 px-2.5 sm:px-3 rounded-xl border text-[11px] sm:text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                isSelectionMode
                  ? 'bg-[var(--accent-surface)] border-[var(--accent-primary)] text-[var(--accent-primary)]'
                  : 'border-neutral-300 dark:border-neutral-700 hover:border-[var(--accent-primary)] text-[var(--text-muted)] hover:text-[var(--text-main)]'
              }`}
              title="Select multiple messages to delete"
            >
              <CheckSquare className="w-3.5 h-3.5" />
              <span>{isSelectionMode ? 'Done' : 'Select'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleClearChat}
            className="min-h-[32px] sm:min-h-[40px] py-1 sm:py-1.5 px-2.5 sm:px-3.5 rounded-xl border border-neutral-300 dark:border-neutral-700 hover:border-rose-500 text-[11px] sm:text-xs font-medium text-[var(--text-muted)] hover:text-rose-500 flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            title="Clear Chat History"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">New Chat</span>
          </button>
        </div>
      </div>

      {/* Multi-Select Delete Bar */}
      {isSelectionMode && (
        <div className="px-2.5 sm:px-5 py-1.5 bg-[var(--accent-surface)] border-b border-[var(--accent-primary)]/40 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-bold text-[var(--accent-primary)] tabular-nums">
              {selectedIds.length} selected
            </span>
            <button
              type="button"
              onClick={() =>
                setSelectedIds(
                  selectedIds.length === messages.length ? [] : messages.map(m => m.id)
                )
              }
              className="text-[11px] font-semibold text-[var(--text-main)] hover:text-[var(--accent-primary)] underline cursor-pointer"
            >
              {selectedIds.length === messages.length ? 'Clear All' : 'Select All'}
            </button>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={selectedIds.length === 0}
              onClick={handleDeleteSelectedMessages}
              className="py-1 px-2.5 rounded-lg bg-rose-600 hover:bg-rose-700 disabled:opacity-40 text-white text-[11px] font-bold flex items-center gap-1 cursor-pointer"
            >
              <Trash2 className="w-3 h-3" />
              <span>Delete ({selectedIds.length})</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setIsSelectionMode(false);
                setSelectedIds([]);
              }}
              className="w-7 h-7 rounded-lg border border-[var(--accent-border)] text-[var(--text-muted)] hover:text-[var(--text-main)] flex items-center justify-center cursor-pointer"
              title="Cancel selection"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Messages Scroll Area */}
      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden p-2.5 sm:p-4 md:p-5 space-y-2 sm:space-y-3 chat-scroll-area">
        {/* Clean Starter Prompts Card: Compact horizontal swipe carousel on mobile, grid on tablet/desktop */}
        <div className="max-w-3xl xl:max-w-4xl mx-auto p-2.5 sm:p-4 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-2 sm:space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 sm:gap-2 text-[var(--accent-primary)] min-w-0">
              <CrownLogo size="sm" showWordmark={false} />
              <span className="text-[11px] sm:text-xs font-semibold tracking-wide truncate">Smart Assistant · Any Language</span>
            </div>
            <span className="hidden sm:inline text-[11px] text-[var(--text-muted)] shrink-0">
              Roman Urdu · اردو · العربية · हिन्दी · English
            </span>
          </div>

          <div className="flex sm:grid sm:grid-cols-2 lg:grid-cols-3 gap-1.5 sm:gap-2 overflow-x-auto sm:overflow-visible scrollbar-none pb-0.5 sm:pb-0">
            {QUICK_PROMPTS.map((prompt, idx) => (
              <button
                key={idx}
                type="button"
                dir="auto"
                onClick={() => handleSendMessage(prompt)}
                className="w-[184px] sm:w-auto shrink-0 py-1.5 px-2.5 sm:py-2.5 sm:px-3 rounded-xl text-[11px] sm:text-xs bg-[var(--bg-sidebar)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-[var(--text-main)] transition-colors text-left cursor-pointer leading-snug sm:leading-relaxed"
              >
                {prompt}
              </button>
            ))}
          </div>
        </div>

        {/* Conversation Thread */}
        <div className="max-w-3xl xl:max-w-4xl mx-auto space-y-2 sm:space-y-3">
          {messages.map((msg, idx) => {
            const isUser = msg.sender === 'user';
            const isLastAi = !isUser && idx === messages.length - 1;
            const isCurrentlyStreaming = streamingMsgId === msg.id;
            const isSelected = selectedIds.includes(msg.id);

            return (
              <div
                key={msg.id}
                onClick={() => {
                  if (isSelectionMode) toggleSelectMessage(msg.id);
                }}
                className={`flex flex-col rounded-xl transition-colors ${
                  isUser ? 'items-end' : 'items-start'
                } ${
                  isSelectionMode
                    ? `cursor-pointer px-1.5 py-1 ${isSelected ? 'bg-[var(--accent-surface)]/55 ring-1 ring-[var(--accent-primary)]/50' : 'hover:bg-neutral-500/5'}`
                    : ''
                }`}
              >
                <div className={`flex items-start gap-1.5 sm:gap-2.5 ${isUser ? 'max-w-[90%] sm:max-w-xl' : 'w-full min-w-0'}`}>
                  {isSelectionMode && (
                    <button
                      type="button"
                      onClick={e => {
                        e.stopPropagation();
                        toggleSelectMessage(msg.id);
                      }}
                      aria-label={isSelected ? 'Deselect message' : 'Select message'}
                      className={`mt-1.5 w-4 h-4 rounded-md border flex items-center justify-center shrink-0 cursor-pointer ${
                        isSelected
                          ? 'bg-[var(--accent-primary)] border-[var(--accent-primary)] text-black'
                          : 'border-neutral-500/60 bg-transparent'
                      }`}
                    >
                      {isSelected && <Check className="w-3 h-3 stroke-[3]" />}
                    </button>
                  )}

                  {!isUser && (
                    <div className="w-6 h-6 sm:w-7 sm:h-7 rounded-lg sm:rounded-xl bg-[var(--accent-surface)] border border-[var(--accent-border)] flex items-center justify-center text-[var(--accent-primary)] shrink-0 mt-0.5">
                      <Bot className="w-3.5 h-3.5" />
                    </div>
                  )}

                  <div
                    className={`rounded-2xl transition-colors min-w-0 overflow-hidden ${
                      isUser
                        ? 'px-2.5 sm:px-3 py-1.5 bg-[var(--accent-surface)] border border-[var(--accent-primary)]/40 text-[var(--text-main)]'
                        : 'flex-1 px-3 sm:px-3.5 py-2 sm:py-2.5 bg-[var(--bg-card)] border border-[var(--accent-border)] text-[var(--text-main)]'
                    }`}
                  >
                    {/* Header line only on AI responses (user bubbles stay 1 compact line like chat) */}
                    {!isUser && (
                      <div className="flex items-center justify-between gap-4 mb-1 pb-1 border-b border-neutral-200/60 dark:border-white/5">
                        <span className="text-[10.5px] font-semibold text-[var(--accent-primary)]">
                          ERROREX AI
                        </span>
                        <div className="flex items-center gap-2 text-[9.5px] font-mono tabular-nums text-[var(--text-muted)]">
                          <span>
                            {new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                          </span>
                          {msg.text && (
                            <button
                              type="button"
                              onClick={e => {
                                e.stopPropagation();
                                handleCopy(msg.id, msg.text);
                              }}
                              className="inline-flex items-center gap-1 text-[var(--text-muted)] hover:text-[var(--accent-primary)] transition-colors cursor-pointer"
                              title="Copy response"
                            >
                              {copiedId === msg.id ? (
                                <>
                                  <Check className="w-3 h-3 text-emerald-500" />
                                  <span className="text-emerald-500">Copied</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3 h-3" />
                                  <span className="hidden sm:inline">Copy</span>
                                </>
                              )}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation();
                              setIsSelectionMode(true);
                              setSelectedIds(prev => (prev.includes(msg.id) ? prev : [...prev, msg.id]));
                            }}
                            className="inline-flex items-center text-[var(--text-muted)] hover:text-rose-400 transition-colors cursor-pointer"
                            title="Select & Delete"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Message Body */}
                    {isUser ? (
                      <div className="flex flex-wrap items-end gap-x-2 gap-y-0.5">
                        <div dir="auto" className="text-[13px] leading-[1.35] whitespace-pre-wrap select-text">
                          {msg.text}
                        </div>
                        <span className="text-[9px] font-mono tabular-nums text-[var(--text-muted)] ml-auto leading-none pb-[1px]">
                          {new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        </span>
                      </div>
                    ) : msg.text ? (
                      <div>
                        <MarkdownMessage content={msg.text} />
                        {isCurrentlyStreaming && (
                          <span className="inline-block w-1.5 h-3.5 ml-1 align-middle bg-[var(--accent-primary)] animate-pulse rounded-xs" />
                        )}
                      </div>
                    ) : (
                      <div className="flex items-center gap-2 py-0.5 text-xs text-[var(--text-muted)]">
                        <span className="inline-block w-3.5 h-3.5 border-2 border-[var(--accent-primary)] border-t-transparent rounded-full animate-spin" />
                        <span>Thinking & writing smoothly...</span>
                      </div>
                    )}

                    {/* Quick Actions on latest AI response: Expand & Regenerate */}
                    {isLastAi && !isCurrentlyStreaming && messages.some(m => m.sender === 'user') && msg.text && (
                      <div className="mt-2 pt-1.5 border-t border-neutral-200/50 dark:border-white/5 flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            handleSendMessage('Is par aur zyada detail aur examples likhein');
                          }}
                          disabled={isLoading}
                          className="inline-flex items-center gap-1 py-0.5 px-2 rounded-lg text-[11px] text-[var(--text-muted)] hover:text-[var(--accent-primary)] hover:bg-[var(--accent-surface)] transition-colors cursor-pointer disabled:opacity-50"
                        >
                          <Sparkles className="w-3 h-3" />
                          <span>More Detail</span>
                        </button>
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            handleRegenerateLast();
                          }}
                          disabled={isLoading}
                          className="inline-flex items-center gap-1 py-0.5 px-2 rounded-lg text-[11px] text-[var(--text-muted)] hover:text-[var(--accent-primary)] hover:bg-[var(--accent-surface)] transition-colors cursor-pointer disabled:opacity-50"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>Regenerate</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {isUser && (
                    <div className="w-6 h-6 sm:w-7 sm:h-7 rounded-lg sm:rounded-xl bg-neutral-200 dark:bg-neutral-800 border border-[var(--accent-border)] flex items-center justify-center text-[var(--accent-primary)] shrink-0 mt-0.5">
                      <User className="w-3.5 h-3.5" />
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div ref={messagesEndRef} />
      </div>

      {/* Emoji Keyboard */}
      {showEmojiPicker && (
        <EmojiKeyboard
          onSelectEmoji={emoji => setInput(prev => prev + emoji)}
          onClose={() => setShowEmojiPicker(false)}
        />
      )}

      {/* Suggested Quick-Reply Chips above Chat Input */}
      <div
        aria-label="Suggested quick replies"
        className="px-2.5 sm:px-4 pt-1.5 pb-1.5 bg-[var(--bg-sidebar)] border-t border-[var(--accent-border)] flex items-center gap-1.5 sm:gap-2 overflow-x-auto scrollbar-none shrink-0"
      >
        {SUGGESTED_QUICK_REPLIES.map(item => {
          const Icon = item.icon;
          return (
            <button
              key={item.label}
              type="button"
              disabled={isLoading}
              onClick={() => handleSendMessage(item.prompt)}
              className="min-h-[32px] sm:min-h-[38px] inline-flex items-center gap-1 sm:gap-1.5 py-1 sm:py-1.5 px-2.5 sm:px-3 rounded-xl text-[11px] sm:text-xs font-medium bg-[var(--bg-card)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] hover:bg-[var(--accent-surface)] text-[var(--text-main)] hover:text-[var(--accent-primary)] whitespace-nowrap shrink-0 transition-colors cursor-pointer disabled:opacity-50"
            >
              <Icon className="w-3 h-3 sm:w-3.5 sm:h-3.5 text-[var(--accent-primary)] shrink-0" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* Input Bar (Multiline textarea: Enter sends, Shift+Enter newline) */}
      <form
        onSubmit={e => {
          e.preventDefault();
          handleSendMessage();
        }}
        className="px-2.5 sm:px-4 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:pb-4 pt-1.5 bg-[var(--bg-sidebar)] flex items-end gap-1.5 sm:gap-2 shrink-0"
      >
        <button
          type="button"
          onClick={() => setShowEmojiPicker(!showEmojiPicker)}
          className="min-w-[36px] min-h-[36px] sm:min-w-[40px] sm:min-h-[40px] p-1.5 sm:p-2.5 rounded-xl text-[var(--text-muted)] hover:text-[var(--accent-primary)] hover:bg-[var(--bg-card)] flex items-center justify-center transition-colors cursor-pointer shrink-0"
          title="Emojis"
        >
          <Smile className="w-4 h-4 sm:w-5 sm:h-5" />
        </button>

        <textarea
          ref={inputRef}
          rows={1}
          dir="auto"
          value={input}
          onChange={e => setInput(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              handleSendMessage();
            }
          }}
          placeholder="Message ERROREX AI..."
          className="flex-1 min-w-0 min-h-[36px] sm:min-h-[40px] px-3 sm:px-4 py-1.5 sm:py-2.5 text-[13px] sm:text-sm rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] placeholder-neutral-500 focus:outline-none transition-colors resize-none max-h-32 overflow-y-auto leading-relaxed"
          disabled={isLoading}
        />

        {isLoading ? (
          <button
            type="button"
            onClick={handleStopGenerating}
            className="min-w-[36px] min-h-[36px] sm:min-w-[40px] sm:min-h-[40px] py-2 px-3 sm:px-4 rounded-xl border border-rose-500/40 bg-rose-500/15 hover:bg-rose-500/25 text-rose-400 font-semibold flex items-center justify-center gap-1.5 transition-all whitespace-nowrap shrink-0 cursor-pointer"
            title="Stop generating"
          >
            <Square className="w-3.5 h-3.5 fill-current" />
            <span className="hidden sm:inline text-xs">Stop</span>
          </button>
        ) : (
          <button
            type="submit"
            disabled={!input.trim()}
            className="min-w-[36px] min-h-[36px] sm:min-w-[40px] sm:min-h-[40px] py-2 px-3 sm:px-4 rounded-xl gold-button-accent text-black font-bold flex items-center justify-center gap-1.5 transition-all disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            title="Send to ERROREX AI"
          >
            <Send className="w-4 h-4" />
            <span className="hidden sm:inline text-xs">Send</span>
          </button>
        )}
      </form>
    </div>
  );
};
