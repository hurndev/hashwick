import React from 'react';
import { FileSearch, Loader2, Shield, Upload, Wallet } from 'lucide-react';
import type { ConnectedWalletState } from '../lib/walletConnector';
import { chainTicker, type HashwickChain } from '../lib/chainConfig';
import { formatRefundWindow } from '../lib/format';
import { CryptoProgressPanel } from './CryptoProgressPanel';

interface PublishSummaryProps {
  isEditing?: boolean;
  isFreeRelease?: boolean;
  nextRevision?: number;
  submissionFeeBch: number;
  effectiveRefundTimeoutBlocks: number;
  chain?: HashwickChain;
  connectedWallet: ConnectedWalletState | null;
  hasDevWallet: boolean;
  liveMode: boolean;
  onOpenWalletConnect?: () => void;
  onReviewTransaction?: () => void;
  walletConfirmationPending: boolean;
  publishError: string | null;
  working: boolean;
  workingLabel: string;
  encryptionProgress: { processedBytes: number; totalBytes: number } | null;
}

export const PublishSummary: React.FC<PublishSummaryProps> = ({
  isEditing = false,
  isFreeRelease = false,
  nextRevision,
  submissionFeeBch,
  effectiveRefundTimeoutBlocks,
  chain = 'bch',
  connectedWallet,
  hasDevWallet,
  liveMode,
  onOpenWalletConnect,
  onReviewTransaction,
  walletConfirmationPending,
  publishError,
  working,
  workingLabel,
  encryptionProgress,
}) => {
  const ticker = chainTicker(chain);
  const isKaspa = chain === 'kaspa';
  const canPublishWithoutWallet = isKaspa && (submissionFeeBch === 0 || isEditing);
  const needsWallet = liveMode && !connectedWallet && !hasDevWallet && !canPublishWithoutWallet;
  // The fee note (and its row) only make sense when a fee is actually charged; editing is free.
  const showsFeeInfo = isEditing || submissionFeeBch > 0;
  return (
  <div className="lg:col-span-5 lg:sticky lg:top-24">
    <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 space-y-5">
      <h2 className="text-sm font-semibold text-[var(--hw-ink)]">Summary</h2>

      <div className="space-y-3 text-sm">
        {isEditing && nextRevision != null && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-[var(--hw-ink-muted)]">Revision</span>
            <span className="font-mono-code font-semibold text-[var(--hw-ink)]">
              #{nextRevision}
            </span>
          </div>
        )}
        {showsFeeInfo && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-[var(--hw-ink-muted)]">Submission fee</span>
            <span className="font-mono-code font-semibold text-[var(--hw-ink)]">
              {isEditing ? 'Free (revision)' : `${submissionFeeBch} ${ticker}`}
            </span>
          </div>
        )}
        {!isFreeRelease && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-[var(--hw-ink-muted)]">Manual refund window</span>
            <span className="font-mono-code font-semibold text-[var(--hw-ink)]">
              {formatRefundWindow(effectiveRefundTimeoutBlocks, chain)}
            </span>
          </div>
        )}
        <div className="flex items-center justify-between gap-2">
          <span className="text-[var(--hw-ink-muted)]">Sales cut</span>
          <span className="font-mono-code font-semibold text-[var(--hw-verified)]">0% forever</span>
        </div>
      </div>

      {needsWallet && onOpenWalletConnect && (
        <button
          type="button"
          onClick={onOpenWalletConnect}
          className="w-full inline-flex items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-bold border border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)] hover:opacity-90 transition-opacity cursor-pointer"
        >
          <Wallet className="h-4 w-4" />
          Connect {ticker} wallet
        </button>
      )}

      {(isEditing || submissionFeeBch > 0) && (
        <p className="pt-3 border-t border-[var(--hw-border)] text-sm text-[var(--hw-ink-muted)] leading-relaxed flex items-start gap-2">
          <Shield className="h-4 w-4 shrink-0 mt-0.5 text-[var(--hw-verified)]" />
          <span>
            {isEditing
              ? `Revisions are free apart from the standard ${ticker} network fee. Your files stay unchanged.`
              : isKaspa
                ? 'Kaspa listings confirm in seconds. The one-time anti-spam fee is paid in the listing anchor.'
                : 'One-time anti-spam fee paid in the BCH anchor transaction.'}
          </span>
        </p>
      )}

      {walletConfirmationPending && connectedWallet && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-xl border border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] px-4 py-4 space-y-2"
        >
          <div className="flex items-center gap-2 font-bold text-[var(--hw-accent)]">
            <Wallet className="h-5 w-5 shrink-0" />
            Confirm in {connectedWallet.walletName}
          </div>
          <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
            Open {connectedWallet.walletName} to review and approve the listing payment. Your draft
            will stay here if you reject it or the payment fails.
          </p>
        </div>
      )}

      {publishError && (
        <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-4 py-3 text-sm text-[var(--hw-warning)]">
          <p>{publishError}</p>
        </div>
      )}

      {working && encryptionProgress && (
        <CryptoProgressPanel
          phase="encrypt"
          processedBytes={encryptionProgress.processedBytes}
          totalBytes={encryptionProgress.totalBytes}
          label="Encrypting your files"
        />
      )}

      <div className="space-y-2.5">
        {liveMode && connectedWallet && !isKaspa && onReviewTransaction && (
          <button
            type="button"
            disabled={working}
            onClick={onReviewTransaction}
            className="w-full inline-flex items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)] disabled:opacity-60 transition-colors cursor-pointer"
          >
            <FileSearch className="h-4 w-4" />
            Review transaction
          </button>
        )}

        <button
          type="submit"
          disabled={working}
          className="w-full inline-flex items-center justify-center gap-2 rounded-xl py-3 px-3 text-sm font-bold text-center leading-snug break-words bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 transition-colors cursor-pointer"
        >
          {working ? <Loader2 className="h-4 w-4 animate-spin shrink-0" /> : <Upload className="h-4 w-4 shrink-0" />}
          <span className="min-w-0 break-words">
            {working
              ? workingLabel
              : isEditing
                ? connectedWallet || isKaspa
                  ? 'Save revision'
                  : 'Connect wallet to save'
                : liveMode
                  ? connectedWallet || hasDevWallet || canPublishWithoutWallet
                    ? 'Publish listing'
                    : 'Connect wallet to publish'
                  : 'Preview listing'}
          </span>
        </button>
      </div>
    </div>
  </div>
  );
};
