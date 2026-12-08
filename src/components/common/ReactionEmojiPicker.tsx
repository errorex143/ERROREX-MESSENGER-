import React, { useState, useMemo, useEffect, useRef } from 'react';
import { X, Search } from 'lucide-react';
import {
  STANDARD_EMOJIS,
  EMOJI_CATEGORIES,
  StandardEmojiCategoryId
} from './liveStickersData';

interface ReactionEmojiPickerProps {
  isOpen: boolean;
  onSelectEmoji: (emoji: string) => void;
  onClose: () => void;
}

const QUICK_SEARCH_MAP: Array<{ keywords: string[]; emojis: string[] }> = [
  {
    keywords: ['love', 'heart', 'pyar', 'dil', 'ishq', 'kiss'],
    emojis: ['❤️', '🩷', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '❤️‍🔥', '💕', '💖', '💘', '🫶', '😍', '🥰', '😘', '🌹']
  },
  {
    keywords: ['funny', 'laugh', 'haha', 'lol', 'happy', 'smile'],
    emojis: ['😂', '🤣', '😀', '😄', '😁', '😊', '😇', '😜', '🤪', '🤩', '🥳', '🥹', '😎']
  },
  {
    keywords: ['sad', 'cry', 'broken', 'hurt', 'miss'],
    emojis: ['😢', '😭', '🥺', '😔', '😞', '💔', '🥀', '😿']
  },
  {
    keywords: ['fire', 'cool', 'ok', 'yes', 'good', 'clap', 'king'],
    emojis: ['🔥', '👍', '👎', '👏', '🙌', '🤝', '🙏', '👌', '✌️', '💯', '👑', '💎', '🏆', '✨', '🎉']
  }
];

export const ReactionEmojiPicker: React.FC<ReactionEmojiPickerProps> = ({
  isOpen,
  onSelectEmoji,
  onClose
}) => {
  const [category, setCategory] = useState<StandardEmojiCategoryId>('all');
  const [query, setQuery] = useState('');
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  const emojis = useMemo(() => {
    const q = query.trim().toLowerCase();
    const base =
      category === 'all'
        ? STANDARD_EMOJIS
        : EMOJI_CATEGORIES.find(c => c.id === category)?.emojis || STANDARD_EMOJIS;
    if (!q) return base;

    const matched = new Set<string>();
    QUICK_SEARCH_MAP.forEach(group => {
      if (group.keywords.some(k => k.includes(q) || q.includes(k))) {
        group.emojis.forEach(em => matched.add(em));
      }
    });
    base.forEach(em => {
      if (em.includes(q)) matched.add(em);
    });
    return matched.size > 0 ? Array.from(matched) : base;
  }, [category, query]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[65] flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/65 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        onClick={e => e.stopPropagation()}
        className="w-full sm:max-w-sm rounded-t-3xl sm:rounded-2xl bg-[var(--bg-sidebar)] border-t sm:border border-[var(--accent-border)] gold-glow shadow-2xl overflow-hidden flex flex-col max-h-[72dvh] sm:max-h-[420px] pb-[max(0.5rem,env(safe-area-inset-bottom))]"
      >
        <div className="sm:hidden pt-2 pb-0.5 flex justify-center">
          <div className="w-9 h-1 rounded-full bg-neutral-400/40" />
        </div>

        {/* Header + Search */}
        <div className="px-3 py-2 border-b border-neutral-200 dark:border-white/10 flex items-center gap-2 bg-[var(--bg-card)]">
          <div className="relative flex-1 min-w-0">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search reaction emoji (love, haha, fire...)"
              className="w-full h-8 pl-8 pr-2.5 text-[12px] rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
            />
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close emoji reactions"
            className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)] hover:bg-neutral-200/50 dark:hover:bg-white/10 shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Category Pills */}
        <div className="px-2.5 py-1.5 flex items-center gap-1 overflow-x-auto scrollbar-none border-b border-neutral-200/60 dark:border-white/5 bg-[var(--bg-sidebar)] shrink-0">
          <button
            type="button"
            onClick={() => setCategory('all')}
            className={`h-7 px-2 rounded-lg text-[10.5px] font-semibold flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
              category === 'all'
                ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--accent-primary)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-main)] border border-transparent'
            }`}
          >
            <span>✨</span>
            <span>All</span>
          </button>
          {EMOJI_CATEGORIES.map(cat => (
            <button
              key={cat.id}
              type="button"
              onClick={() => setCategory(cat.id)}
              className={`h-7 px-2 rounded-lg text-[10.5px] font-semibold flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                category === cat.id
                  ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--accent-primary)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-main)] border border-transparent'
              }`}
            >
              <span>{cat.emojis[0] || '😀'}</span>
              <span>{cat.label}</span>
            </button>
          ))}
        </div>

        {/* Full Emoji Grid */}
        <div className="flex-1 min-h-0 overflow-y-auto p-2.5 grid grid-cols-7 sm:grid-cols-8 gap-1">
          {emojis.map((emoji, idx) => (
            <button
              key={`${emoji}_${idx}`}
              type="button"
              onClick={() => {
                onSelectEmoji(emoji);
                onClose();
              }}
              className="h-9 rounded-xl hover:bg-[var(--accent-surface)] active:scale-90 transition-all text-xl flex items-center justify-center cursor-pointer"
              title={`React with ${emoji}`}
            >
              {emoji}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
