import React from 'react';
import { CheckCircle2 } from 'lucide-react';
import { formatRefundWindow } from '../lib/format';
import { CopyableHash } from './CopyableHash';

interface PublishSuccessProps {
  isEditing?: boolean;
  revision?: number;
  livePublish: {
    listingId?: string;
    creatorId: string;
    ciphertextSha256: string;
    anchorTxId?: string;
  } | null;
  autoSpeed: 'instant' | 'next-block';
  manualTypicalWait: string;
  maxRefundHours: string;
  onOpenListing?: (listingId: string) => void;
  onBack: () => void;
  onAddAnother?: () => void;
}

export const PublishSuccess: React.FC<PublishSuccessProps> = ({
  isEditing = false,
  revision,
  livePublish,
  autoSpeed,
  manualTypicalWait,
  maxRefundHours,
  onOpenListing,
  onBack,
  onAddAnother,
}) => (
  <div className="max-w-2xl rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 sm:p-8 space-y-5">
    <div className="flex items-center gap-2.5 text-[var(--hw-verified)] font-bold text-lg">
      <CheckCircle2 className="h-5 w-5 shrink-0" />
      {isEditing
        ? `Listing updated${revision ? ` (revision #${revision})` : ''}`
        : livePublish?.anchorTxId
          ? 'Listing added'
          : 'Preview Anchor Built'}
    </div>

    {livePublish?.anchorTxId && (
      <CopyableHash
        variant="box"
        label="Anchor tx"
        value={livePublish.anchorTxId}
        defaultExpanded
        expandable={false}
        valueClassName="text-[var(--hw-verified)]"
      />
    )}

    <div className="rounded-xl bg-[var(--hw-bg)] border border-[var(--hw-border)] p-4 space-y-3 text-sm text-[var(--hw-ink-muted)]">
      {livePublish && (
        <div className="space-y-1">
          <div className="text-[var(--hw-ink-faint)]">Archive SHA-256</div>
          <CopyableHash
            value={livePublish.ciphertextSha256}
            defaultExpanded
            expandable={false}
            valueClassName="text-[var(--hw-ink)]"
          />
        </div>
      )}
      {livePublish && (
        <div className="space-y-1">
          <div className="text-[var(--hw-ink-faint)]">Creator ID</div>
          <CopyableHash
            value={livePublish.creatorId}
            defaultExpanded
            expandable={false}
            valueClassName="text-[var(--hw-verified)]"
          />
        </div>
      )}
      <div className="font-mono-code">
        <span className="text-[var(--hw-ink-faint)]">Delivery: </span>
        <span className="text-[var(--hw-ink)]">
          {autoSpeed === 'instant' ? 'Instant 0-conf' : 'Next block (1-conf)'} when online · Manual (
          {manualTypicalWait}) when offline · Refund{' '}
          {formatRefundWindow(Math.max(6, Math.round(Number(maxRefundHours || '48') * 6)))}
        </span>
      </div>
    </div>

    <div className="flex flex-wrap items-center gap-3 pt-1">
      {livePublish?.listingId && onOpenListing && (
        <button
          onClick={() => onOpenListing(livePublish.listingId!)}
          className="inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 cursor-pointer"
        >
          View Listing
        </button>
      )}
      <button
        onClick={onBack}
        className="inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] cursor-pointer"
      >
        {isEditing ? 'Back to Seller Dashboard' : 'Back to Marketplace'}
      </button>
      {!isEditing && onAddAnother && (
        <button
          onClick={onAddAnother}
          className="rounded-xl px-4 py-2.5 text-sm font-medium border border-[var(--hw-border)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] cursor-pointer"
        >
          Add another listing
        </button>
      )}
    </div>
  </div>
);
