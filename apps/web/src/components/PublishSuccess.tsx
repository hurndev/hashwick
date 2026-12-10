import React, { useEffect, useState } from 'react';
import { CheckCircle2, Clock, Loader2 } from 'lucide-react';
import type { HashwickChain } from '../lib/chainConfig';
import { formatRefundWindow } from '../lib/format';
import { fetchLiveListings } from '../lib/liveApi';
import { revealRandomSamplesForListing } from '../lib/sellerRandomSamples';
import { loadSellerVault } from '../lib/sellerVaultStorage';
import { CopyableHash } from './CopyableHash';

interface PublishSuccessProps {
  chain?: HashwickChain;
  isEditing?: boolean;
  revision?: number;
  livePublish: {
    listingId?: string;
    creatorId: string;
    ciphertextSha256: string;
    anchorTxId?: string;
  } | null;
  randomSamplingEnabled?: boolean;
  onRandomSamplesPublished?: () => Promise<void> | void;
  /** Storefront moderation is enabled, so newly published/revisioned listings start pending. */
  approvalRequired?: boolean;
  autoSpeed: 'instant' | 'next-block';
  manualTypicalWait: string;
  maxRefundHours: string;
  onOpenListing?: (listingId: string) => void;
  onBack: () => void;
  onAddAnother?: () => void;
}

export const PublishSuccess: React.FC<PublishSuccessProps> = ({
  chain = 'bch',
  isEditing = false,
  revision,
  livePublish,
  randomSamplingEnabled = false,
  onRandomSamplesPublished,
  approvalRequired = false,
  autoSpeed,
  manualTypicalWait,
  maxRefundHours,
  onOpenListing,
  onBack,
  onAddAnother,
}) => {
  const isKaspa = chain === 'kaspa';
  const isLivePublished = Boolean(livePublish?.listingId || livePublish?.anchorTxId);
  const hasOnChainAnchorTx = Boolean(
    livePublish?.anchorTxId && /^[0-9a-f]{64}$/i.test(livePublish.anchorTxId),
  );
  const needsSampleReveal = Boolean(
    randomSamplingEnabled && !isEditing && livePublish?.listingId,
  );
  const [samplePhase, setSamplePhase] = useState<'awaiting_block' | 'publishing' | 'ready' | 'error'>(
    'awaiting_block',
  );
  const [sampleError, setSampleError] = useState<string | null>(null);

  useEffect(() => {
    if (!needsSampleReveal || !livePublish?.listingId) return;
    let active = true;
    let inFlight = false;
    const listingId = livePublish.listingId;

    const checkAndReveal = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      try {
        const vault = await loadSellerVault();
        if (!vault || !active) return;
        const listingsResult = await fetchLiveListings();
        const row = listingsResult.ok
          ? listingsResult.listings.find((item) => item.listingId === listingId)
          : undefined;
        if (!row || !active) return;
        if (row.randomSamplingStatus === 'ready') {
          setSamplePhase('ready');
          setSampleError(null);
          return;
        }
        setSamplePhase('publishing');
        const result = await revealRandomSamplesForListing(vault, row);
        if (!active) return;
        if (result === 'awaiting_block') {
          setSamplePhase('awaiting_block');
        } else {
          setSamplePhase('ready');
          setSampleError(null);
          if (result === 'published') {
            await onRandomSamplesPublished?.();
          }
        }
      } catch (err) {
        if (!active) return;
        setSamplePhase('error');
        setSampleError(err instanceof Error ? err.message : String(err));
      } finally {
        inFlight = false;
      }
    };

    void checkAndReveal();
    const timer = window.setInterval(() => void checkAndReveal(), 15_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [livePublish?.listingId, needsSampleReveal, onRandomSamplesPublished]);

  return (
    <div className="max-w-2xl rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 sm:p-8 space-y-5">
      <div className="flex items-center gap-2.5 text-[var(--hw-verified)] font-bold text-lg">
        <CheckCircle2 className="h-5 w-5 shrink-0" />
        {isEditing
          ? `Listing updated${revision ? ` (revision #${revision})` : ''}`
          : isLivePublished
            ? 'Listing added'
            : 'Preview Anchor Built'}
      </div>

      {isLivePublished && approvalRequired && (
        <div className="flex items-start gap-3 rounded-xl border border-[var(--hw-accent)]/30 bg-[var(--hw-accent-soft)] p-4 text-sm">
          <Clock className="h-5 w-5 shrink-0 text-[var(--hw-accent)] mt-0.5" />
          <p className="text-[var(--hw-ink-muted)]">
            This listing is pending storefront review and will appear in the catalog once approved.
            You can track or edit it in your Seller Dashboard.
          </p>
        </div>
      )}

      {needsSampleReveal && (
        samplePhase === 'ready' ? (
          <div className="flex items-start gap-3 rounded-xl border border-[var(--hw-verified)]/40 bg-[var(--hw-verified-soft)]/30 p-4 text-sm">
            <CheckCircle2 className="h-5 w-5 text-[var(--hw-verified)] shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <div className="font-semibold text-[var(--hw-ink)]">
                Random samples live
              </div>
              <p className="text-[var(--hw-ink-muted)]">
                Block confirmed and samples are published. You can close this tab.
              </p>
            </div>
          </div>
        ) : (
          <div className="flex items-start gap-3 rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] p-4 text-sm">
            <Loader2
              className={`h-5 w-5 animate-spin shrink-0 mt-0.5 ${
                samplePhase === 'error'
                  ? 'text-[var(--hw-warning)]'
                  : samplePhase === 'publishing'
                    ? 'text-[var(--hw-verified)]'
                    : 'text-[var(--hw-accent)]'
              }`}
            />
            <div className="space-y-1">
              <div className="font-semibold text-[var(--hw-ink)]">
                {samplePhase === 'publishing'
                  ? 'Publishing random samples…'
                  : 'Random samples pending next block'}
              </div>
              <p className="text-[var(--hw-ink-muted)]">
                Your listing is already live. Keep this tab open to publish samples once the block confirms—or close it and open the Seller Dashboard later.
              </p>
              {samplePhase === 'error' && sampleError && (
                <p className="text-xs text-[var(--hw-warning)]">{sampleError}</p>
              )}
            </div>
          </div>
        )
      )}

      {hasOnChainAnchorTx && livePublish?.anchorTxId && (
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
            {isKaspa
              ? 'Instant (~10s finality)'
              : autoSpeed === 'instant'
                ? 'Instant 0-conf'
                : 'Next block (1-conf)'}{' '}
            when online · Manual ({manualTypicalWait}) when offline · Refund{' '}
            {formatRefundWindow(Math.max(6, Math.round(Number(maxRefundHours || '48') * 6)))}
          </span>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 pt-1">
        {livePublish?.listingId && onOpenListing && !approvalRequired && (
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
};
