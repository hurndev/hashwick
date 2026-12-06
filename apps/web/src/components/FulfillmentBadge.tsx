import React from 'react';
import { Clock, Hourglass, Zap } from 'lucide-react';
import type { FulfillmentInfo } from '../data/catalog';

interface FulfillmentBadgeProps {
  fulfillment: FulfillmentInfo;
  variant?: 'overlay' | 'pill';
  className?: string;
}

export const FulfillmentBadge: React.FC<FulfillmentBadgeProps> = ({
  fulfillment,
  variant = 'pill',
  className = '',
}) => {
  const icon =
    fulfillment.kind === 'instant' ? (
      <Zap className="h-3.5 w-3.5 shrink-0" />
    ) : fulfillment.kind === 'next-block' ? (
      <Clock className="h-3.5 w-3.5 shrink-0" />
    ) : (
      <Hourglass className="h-3.5 w-3.5 shrink-0" />
    );

  const toneClass =
    variant === 'overlay'
      ? fulfillment.kind === 'instant'
        ? 'bg-emerald-950/85 text-emerald-300'
        : fulfillment.kind === 'next-block'
          ? 'bg-violet-950/85 text-violet-300'
          : 'bg-amber-950/85 text-amber-300'
      : fulfillment.kind === 'instant'
        ? 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
        : fulfillment.kind === 'next-block'
          ? 'bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
          : 'bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]';

  const shapeClass =
    variant === 'overlay'
      ? 'rounded-lg px-2.5 py-1 backdrop-blur-md shadow-sm'
      : 'rounded-full px-3 py-1';

  return (
    <span
      className={`inline-flex items-center gap-1.5 font-mono-code text-sm font-semibold leading-none ${shapeClass} ${toneClass} ${className}`.trim()}
      title={fulfillment.explanation}
    >
      {icon}
      {fulfillment.badgeLabel}
    </span>
  );
};
