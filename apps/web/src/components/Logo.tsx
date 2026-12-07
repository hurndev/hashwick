import React, { useId } from 'react';

interface HashwickMarkProps {
  className?: string;
  small?: boolean;
}

export const HashwickMark: React.FC<HashwickMarkProps> = ({
  className = 'h-7 w-7',
  small = false,
}) => {
  const uid = useId().replace(/:/g, '');
  const gradId = `hw-il-${uid}`;

  const pieceA = small
    ? '8,14 24,7.5 24,21.5 36,21.5 36,28.11 24,33.25 24,57 8,57'
    : '10,15 24,9 24,22 37,22 37,28.23 24,33.8 24,56 10,56';

  const pieceB = small
    ? '56,50 40,56.5 40,42.5 28,42.5 28,35.89 40,30.75 40,7 56,7'
    : '54,49 40,55 40,42 27,42 27,35.77 40,30.2 40,8 54,8';

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--hw-mark-a1)" />
          <stop offset="1" stopColor="var(--hw-mark-a2)" />
        </linearGradient>
      </defs>
      <polygon points={pieceA} fill={`url(#${gradId})`} />
      <polygon points={pieceB} fill="var(--hw-mark-b)" />
    </svg>
  );
};

export const HashwickLogo: React.FC<{ className?: string }> = ({ className = '' }) => (
  <span className={`inline-flex items-center gap-2.5 select-none ${className}`}>
    <HashwickMark className="block h-8 w-8 shrink-0" />
    <span className="font-wordmark font-bold leading-none tracking-[-0.04em] text-[1.26rem] text-[var(--hw-ink)] lowercase">
      hashwick
    </span>
  </span>
);
