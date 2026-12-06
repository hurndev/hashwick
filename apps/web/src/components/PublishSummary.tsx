import React from 'react';
import { Loader2, Shield, Upload, Wallet } from 'lucide-react';
import type { ConnectedWalletState } from '../lib/walletConnector';
import { formatRefundWindow } from '../lib/format';
import { CryptoProgressPanel } from './CryptoProgressPanel';

interface PublishSummaryProps {
  isEditing?: boolean;
  nextRevision?: number;
  submissionFeeBch: number;
  effectiveRefundTimeoutBlocks: number;
  connectedWallet: ConnectedWalletState | null;
  hasDevWallet: boolean;
  liveMode: boolean;
  onOpenWalletConnect?: () => void;
  walletConfirmationPending: boolean;
  publishError: string | null;
  working: boolean;
  workingLabel: string;
  encryptionProgress: { processedBytes: number; totalBytes: number } | null;
}

export const PublishSummary: React.FC<PublishSummaryProps> = ({
  isEditing = false,
  nextRevision,
  submissionFeeBch,
  effectiveRefundTimeoutBlocks,
  connectedWallet,
  hasDevWallet,
  liveMode,
  onOpenWalletConnect,
  walletConfirmationPending,
  publishError,
  working,
  workingLabel,
  encryptionProgress,
}) => (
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
        <div className="flex items-center justify-between gap-2">
          <span className="text-[var(--hw-ink-muted)]">Submission fee</span>
          <span className="font-mono-code font-semibold text-[var(--hw-ink)]">
            {isEditing ? 'Free (revision)' : `${submissionFeeBch} BCH`}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[var(--hw-ink-muted)]">Manual refund</span>
          <span className="font-mono-code font-semibold text-[var(--hw-ink)]">
            {formatRefundWindow(effectiveRefundTimeoutBlocks)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[var(--hw-ink-muted)]">Sales cut</span>
          <span className="font-mono-code font-semibold text-[var(--hw-verified)]">0% forever</span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[var(--hw-ink-muted)]">Anchor signer</span>
          <span className="font-mono-code text-sm font-semibold text-[var(--hw-ink)]">
            {connectedWallet
              ? connectedWallet.walletName
              : hasDevWallet
                ? 'Local Chipnet Dev Wallet'
                : 'Wallet not connected'}
          </span>
        </div>
      </div>

      {liveMode && !connectedWallet && !hasDevWallet && onOpenWalletConnect && (
        <button
          type="button"
          onClick={onOpenWalletConnect}
          className="w-full inline-flex items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-bold border border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)] hover:opacity-90 transition-opacity cursor-pointer"
        >
          <Wallet className="h-4 w-4" />
          Connect BCH Wallet to Anchor
        </button>
      )}

      <p className="pt-3 border-t border-[var(--hw-border)] text-sm text-[var(--hw-ink-muted)] leading-relaxed flex items-start gap-2">
        <Shield className="h-4 w-4 shrink-0 mt-0.5 text-[var(--hw-verified)]" />
        <span>
          {isEditing
            ? 'Listing revisions are free—only the standard Bitcoin Cash mining fee applies. Your encrypted file stays unchanged.'
            : 'One-time anti-spam fee paid in the BCH anchor transaction. Your encryption key stays strictly inside your Browser Seller Vault.'}
        </span>
      </p>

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
        <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-4 py-3 text-sm text-[var(--hw-warning)] space-y-1.5">
          <p>{publishError}</p>
          <p>Your listing details and selected files are still here.</p>
        </div>
      )}

      {working && encryptionProgress && (
        <CryptoProgressPanel
          phase="encrypt"
          processedBytes={encryptionProgress.processedBytes}
          totalBytes={encryptionProgress.totalBytes}
          label="Encrypting your file chunk-by-chunk"
        />
      )}

      <button
        type="submit"
        disabled={working}
        className="w-full inline-flex items-center justify-center gap-2 rounded-xl py-3 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 transition-colors cursor-pointer"
      >
        {working ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
        {working
          ? workingLabel
          : isEditing
            ? connectedWallet
              ? 'Sign & Anchor Revision'
              : 'Connect Wallet to Save Revision'
            : liveMode
              ? connectedWallet
                ? 'Encrypt & Anchor via Wallet'
                : hasDevWallet
                  ? 'Encrypt & Add Listing'
                  : 'Connect Wallet & Add Listing'
              : 'Encrypt & Preview'}
      </button>
    </div>
  </div>
);
