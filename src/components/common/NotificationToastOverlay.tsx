import React, { useState } from 'react';
import { IncomingToastAlert } from '../../lib/notifications';
import { MessageSquare, UserPlus, X, ArrowRight } from 'lucide-react';

interface NotificationToastOverlayProps {
  alerts: IncomingToastAlert[];
  onOpenAlert: (alert: IncomingToastAlert) => void;
  onDismissAlert: (id: string) => void;
}

export const NotificationToastOverlay: React.FC<NotificationToastOverlayProps> = ({
  alerts,
  onOpenAlert,
  onDismissAlert
}) => {
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  if (alerts.length === 0) return null;

  return (
    <div
      className="fixed top-[max(0.5rem,env(safe-area-inset-top))] inset-x-2.5 sm:inset-x-auto sm:top-4 sm:right-4 sm:w-[385px] max-w-[calc(100vw-1.25rem)] z-[90] flex flex-col gap-2 pointer-events-none"
      role="region"
      aria-label="Incoming message notifications"
      aria-live="polite"
    >
      {alerts.map(alert => {
        const cleanUser = (alert.senderUsername || '').replace(/^@/, '');
        const initial = (alert.senderName || cleanUser || 'U').slice(0, 1).toUpperCase();
        const isHovered = hoveredId === alert.id;

        return (
          <div
            key={alert.id}
            onMouseEnter={() => setHoveredId(alert.id)}
            onMouseLeave={() => setHoveredId(null)}
            onClick={() => onOpenAlert(alert)}
            role="button"
            tabIndex={0}
            onKeyDown={e => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpenAlert(alert);
              }
            }}
            className={`pointer-events-auto w-full rounded-2xl bg-[var(--bg-sidebar)]/95 backdrop-blur-xl border-2 border-[var(--accent-primary)]/70 shadow-2xl gold-glow p-2.5 sm:p-3.5 text-left flex items-start gap-2.5 sm:gap-3 cursor-pointer transition-all duration-200 motion-reduce:transition-none ${
              isHovered ? 'scale-[1.01] border-[var(--accent-primary)]' : ''
            }`}
          >
            {/* Sender DP */}
            <div className="relative shrink-0 mt-0.5">
              <div className="w-9 h-9 sm:w-11 sm:h-11 rounded-full bg-neutral-200 dark:bg-neutral-900 border border-[var(--accent-border)] flex items-center justify-center text-[var(--accent-primary)] font-bold text-xs sm:text-sm overflow-hidden shadow-md">
                {alert.senderPhoto ? (
                  <img
                    src={alert.senderPhoto}
                    alt={alert.senderName}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  initial
                )}
              </div>
              <span className="absolute -bottom-0.5 -right-0.5 w-4 h-4 sm:w-5 sm:h-5 rounded-full bg-[var(--accent-primary)] text-black flex items-center justify-center shadow border border-[var(--bg-sidebar)]">
                {alert.type === 'friend_request' ? (
                  <UserPlus className="w-2.5 h-2.5 sm:w-3 sm:h-3 stroke-[2.5]" />
                ) : (
                  <MessageSquare className="w-2.5 h-2.5 sm:w-3 sm:h-3 stroke-[2.5]" />
                )}
              </span>
            </div>

            {/* Complete Message Details */}
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-xs sm:text-[13px] font-bold text-[var(--text-main)] truncate">
                    {alert.isGroup && alert.groupName ? alert.groupName : alert.senderName}
                  </span>
                </div>
                <span className="text-[9px] font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded-md bg-[var(--accent-surface)] text-[var(--accent-primary)] shrink-0">
                  {alert.type === 'friend_request' ? 'Request' : 'New Msg'}
                </span>
              </div>

              {alert.isGroup && (
                <p className="text-[10px] font-semibold text-[var(--accent-primary)] truncate mt-0.5">
                  {alert.senderName}
                </p>
              )}

              <p className="text-[11.5px] sm:text-xs text-[var(--text-main)]/90 mt-0.5 sm:mt-1 line-clamp-2 sm:line-clamp-3 break-words leading-snug">
                {alert.previewText}
              </p>

              <div className="mt-1 sm:mt-1.5 flex items-center justify-between gap-2">
                <span className="text-[9.5px] sm:text-[10px] text-[var(--text-muted)]">Just now · Tap to open</span>
                <span className="inline-flex items-center gap-1 text-[10.5px] sm:text-[11px] font-bold text-[var(--accent-primary)]">
                  <span>{alert.type === 'friend_request' ? 'Review' : 'Open Chat'}</span>
                  <ArrowRight className="w-3 h-3" />
                </span>
              </div>
            </div>

            {/* Dismiss Button */}
            <button
              type="button"
              onClick={e => {
                e.stopPropagation();
                onDismissAlert(alert.id);
              }}
              aria-label="Dismiss notification"
              className="min-w-[32px] min-h-[32px] sm:min-w-[36px] sm:min-h-[36px] -mr-1 -mt-1 rounded-xl flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)] hover:bg-neutral-500/15 transition-colors shrink-0 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        );
      })}
    </div>
  );
};
