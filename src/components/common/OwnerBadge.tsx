import React from 'react';
import { ShieldCheck } from 'lucide-react';

interface OwnerBadgeProps {
  compact?: boolean;
  showPermanent?: boolean;
  className?: string;
}

export const OwnerBadge: React.FC<OwnerBadgeProps> = ({
  compact = false,
  showPermanent = false,
  className = ''
}) => {
  return (
    <span
      title="Official ERROREX Company Owner (Permanent Account)"
      className={`inline-flex items-center gap-1 rounded-md border border-amber-300/80 bg-gradient-to-r from-amber-400 via-yellow-300 to-amber-500 text-black font-extrabold uppercase tracking-wider shadow-sm shrink-0 select-none ${
        compact
          ? 'px-1.5 py-[1px] text-[8px] leading-tight'
          : 'px-2 py-0.5 text-[9px] leading-tight'
      } ${className}`}
    >
      <ShieldCheck className={compact ? 'w-2.5 h-2.5 stroke-[2.6]' : 'w-3 h-3 stroke-[2.6]'} />
      <span>{showPermanent ? 'OWNER · PERMANENT' : 'OWNER'}</span>
    </span>
  );
};
