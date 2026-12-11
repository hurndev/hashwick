import React, { useState } from 'react';
import {
  AlertTriangle,
  Bell,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  FileKey2,
  FileSearch,
  Flag,
  Hourglass,
  KeyRound,
  Loader2,
  RotateCcw,
  ShieldCheck,
  Wallet,
  X,
} from 'lucide-react';
import type { Listing, ListingArtifactItem } from '../data/catalog';
import {
  buildPaymentUri,
  chainUnit,
  type HashwickChain,
} from '../lib/chainConfig';
import { formatBlocksRemaining, formatFileSize } from '../lib/format';
import type { StoredBuyerSwap } from '../lib/buyerVault';
import {
  CHECKOUT_STEPS,
  isStepActive,
  isStepDone,
  type CheckoutStage,
} from '../lib/checkoutMachine';
import type {
  CheckoutPaymentPhase,
  InstantFailureReason,
  LiveSwapArtifacts,
  PurchaseMode,
} from '../lib/checkoutTypes';
import type { LiveEscrowStatus } from '../lib/liveApi';
import { notificationsEnabled, notificationsSupported } from '../lib/browserNotifications';
import type {
  ConnectedWalletState,
  WalletTransactionReview,
} from '../lib/walletConnector';
import { CopyableHash } from './CopyableHash';
import { CryptoProgressPanel } from './CryptoProgressPanel';
import { QrCodeSvg } from './QrCodeSvg';
import { TransactionBreakdown } from './TransactionBreakdown';

export interface ListingCheckoutPanelProps {
  listing: Listing;
  chain?: HashwickChain;
  stage: CheckoutStage;
  /** True when the listing is auto-hidden; disables starting a brand-new order. */
  paused?: boolean;
  liveMode: boolean;
  liveSwap: LiveSwapArtifacts | null;
  resumeSwap: StoredBuyerSwap | null;
  purchaseMode: PurchaseMode;
  refundTimeoutBlocks: number;
  refundAfterLabel: string;
  manualRefundLabel: string;
  escrowAddressDisplay: string;
  expectedAmountBch: number;
  expectedAmountSats: number;
  payNowBch: number;
  underpaidUtxos: Array<{ txid: string; vout: number; satoshis: number }>;
  canTopUpEscrow: boolean;
  instantFailureCopy: { title: string; body: string };
  instantFailureReason: InstantFailureReason;
  wasmError: string | null;
  negotiationStatus: string;
  payingBusy: boolean;
  paymentPhase: CheckoutPaymentPhase;
  pendingBroadcast: { signedTransaction: string; txid: string } | null;
  transactionReview: WalletTransactionReview | null;
  reviewBusy: boolean;
  waitingConfirmReason: string | null;
  escrowStatus: LiveEscrowStatus | null;
  claimRecoveryError?: string | null;
  claimRecoveryBusy?: boolean;
  refundBusy: boolean;
  refundAddressInput: string;
  decryptProgress: { processedBytes: number; totalBytes: number } | null;
  downloadingArtifactId?: string | null;
  downloadedArtifactIds?: Record<string, boolean>;
  showReportForm: boolean;
  reportReason: 'corrupted' | 'misrepresented' | 'empty' | 'other';
  reportDetails: string;
  shareKeyWithModerator?: boolean;
  reportBusy: boolean;
  notifyPermission: NotificationPermission;
  mockPreimage: string;
  checkoutIsFunded: boolean;
  connectedWallet: ConnectedWalletState | null;
  hasDevWallet: boolean;
  onOpenSellerDash?: () => void;
  onOpenWalletConnect?: () => void;
  onClose: () => void;
  onDownloadRecoveryReceipt: () => void;
  onReviewTransaction: () => void;
  onFundWithConnectedWallet: () => void;
  onFundOnChainOrSimulate: () => void;
  onRetryWalletBroadcast: () => void;
  onClaimRefund: () => void;
  onRetryClaimRecovery?: () => void;
  onDownloadDecrypted: () => void;
  onDownloadArtifact?: (artifact: ListingArtifactItem) => void;
  onDownloadContainer?: () => void;
  onSubmitDefectReport: (event: React.FormEvent) => void;
  onToggleBuyerNotifications: () => void;
  onStartCheckout: (mode?: PurchaseMode) => void;
  onSimulateUnlocked: () => void;
  onSimulateRefunded: () => void;
  onCloseTransactionReview: () => void;
  onRefundAddressChange: (value: string) => void;
  onShowReportFormChange: (open: boolean) => void;
  onReportReasonChange: (
    reason: 'corrupted' | 'misrepresented' | 'empty' | 'other',
  ) => void;
  onReportDetailsChange: (details: string) => void;
  onShareKeyWithModeratorChange?: (share: boolean) => void;
}

const CopyableBchAmount: React.FC<{
  amountBch: number;
  ticker?: string;
  emphasis?: 'normal' | 'warning';
}> = ({ amountBch, ticker = chainUnit(), emphasis = 'normal' }) => {
  const [copied, setCopied] = useState(false);
  const amountText = String(amountBch);
  const handleCopy = () => {
    void navigator.clipboard?.writeText(amountText);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };
  return (
    <button
      type="button"
      onClick={handleCopy}
      title={`Click to copy ${amountText}`}
      className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono-code font-bold border transition-colors cursor-pointer align-baseline ${
        copied
          ? 'border-[var(--hw-verified)]/50 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
          : emphasis === 'warning'
            ? 'border-[var(--hw-warning)]/40 bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-warning)]'
            : 'border-[var(--hw-border-strong)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)]'
      }`}
    >
      <span>{amountText} {ticker}</span>
      {copied ? (
        <Check className="h-3 w-3 shrink-0" />
      ) : (
        <Copy className="h-3 w-3 shrink-0 opacity-70" />
      )}
    </button>
  );
};

export const ListingCheckoutPanel: React.FC<ListingCheckoutPanelProps> = (props) => {
  const {
    listing,
    chain = 'bch',
    stage,
    paused = false,
    liveMode,
    liveSwap,
    resumeSwap,
    purchaseMode,
    refundTimeoutBlocks,
    refundAfterLabel,
    manualRefundLabel,
    escrowAddressDisplay,
    expectedAmountBch,
    expectedAmountSats,
    payNowBch,
    underpaidUtxos,
    canTopUpEscrow,
    instantFailureCopy,
    instantFailureReason,
    wasmError,
    negotiationStatus,
    payingBusy,
    paymentPhase,
    pendingBroadcast,
    transactionReview,
    reviewBusy,
    waitingConfirmReason,
    escrowStatus,
    claimRecoveryError = null,
    claimRecoveryBusy = false,
    refundBusy,
    refundAddressInput,
    decryptProgress,
    downloadingArtifactId = null,
    downloadedArtifactIds = {},
    showReportForm,
    reportReason,
    reportDetails,
    shareKeyWithModerator = false,
    reportBusy,
    notifyPermission,
    mockPreimage,
    checkoutIsFunded,
    connectedWallet,
    hasDevWallet,
    onOpenSellerDash,
    onOpenWalletConnect,
    onClose,
    onDownloadRecoveryReceipt,
    onReviewTransaction,
    onFundWithConnectedWallet,
    onFundOnChainOrSimulate,
    onRetryWalletBroadcast,
    onClaimRefund,
    onRetryClaimRecovery,
    onDownloadDecrypted,
    onDownloadArtifact,
    onDownloadContainer,
    onSubmitDefectReport,
    onToggleBuyerNotifications,
    onStartCheckout,
    onSimulateUnlocked,
    onSimulateRefunded,
    onCloseTransactionReview,
    onRefundAddressChange,
    onShowReportFormChange,
    onReportReasonChange,
    onReportDetailsChange,
    onShareKeyWithModeratorChange,
  } = props;
  const unit = chainUnit(chain);
  const isKaspa = chain === 'kaspa';
  // A known seller claim (mempool or confirmed) always wins over the refund path.
  const claimDetected = Boolean(
    escrowStatus?.claimPending || escrowStatus?.claimTxId || liveSwap?.claimTxId,
  );
  const claimBusyLabel = 'Seller claimed — recovering your decryption key…';

  if (stage === 'browse') return null;

  return (
              <div className="rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-5 sm:p-6 space-y-5 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
                    <ShieldCheck className="h-4 w-4 text-[var(--hw-accent)] shrink-0" />
                    <span>
                      {liveMode || liveSwap?.isOnChainChipnet || resumeSwap
                        ? 'Checkout'
                        : 'Checkout (Preview)'}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    {liveSwap?.isOnChainChipnet && liveSwap.buyerPrivkeyHex && (
                      <button
                        onClick={onDownloadRecoveryReceipt}
                        className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
                        title="Download a JSON backup of your browser refund key so you can still claim a refund or decrypt your file if you clear browser data"
                      >
                        <FileKey2 className="h-3.5 w-3.5 text-[var(--hw-accent)]" />
                        Backup Key
                      </button>
                    )}
                    <button
                      onClick={onClose}
                      className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-sm font-medium border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
                      title={
                        checkoutIsFunded
                          ? 'Close checkout; your escrow remains available in Purchases'
                          : 'Cancel checkout'
                      }
                    >
                      <X className="h-3.5 w-3.5" />
                      {checkoutIsFunded ? 'Close' : 'Cancel'}
                    </button>
                  </div>
                </div>

                {paused && (
                  <div
                    role="alert"
                    className="rounded-xl border border-[var(--hw-warning)]/35 bg-[var(--hw-warning-soft)] px-4 py-2.5 text-sm text-[var(--hw-warning)] leading-relaxed"
                  >
                    Listing paused: the seller hasn't been online recently. New orders are disabled
                    until they return.
                  </div>
                )}

                {/* Step progress bar */}
                <div className="grid grid-cols-3 gap-2 text-sm font-mono-code">
                  {CHECKOUT_STEPS.map((step, idx) => {
                    const isDone = isStepDone(idx, stage);
                    const isRefund = idx === 2 && stage === 'refunded';
                    const isActive = isStepActive(idx, stage);
                    return (
                      <div
                        key={step.id}
                        className={`rounded-xl px-2 py-2 border text-center leading-tight ${
                          isRefund
                            ? 'border-[var(--hw-warning)]/50 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]'
                            : isDone
                              ? 'border-[var(--hw-verified)]/40 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                              : isActive
                                ? 'border-[var(--hw-accent)]/50 bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                                : 'border-[var(--hw-border)] bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-faint)]'
                        }`}
                      >
                        {isDone ? '✓ ' : ''}
                        {step.id === 'unlock' && stage === 'refunded' ? '3. Refunded' : step.label}
                      </div>
                    );
                  })}
                </div>

                {stage === 'negotiating' && (
                  <div className="py-3 text-sm text-[var(--hw-ink-muted)] space-y-2.5">
                    {wasmError ? (
                      <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 p-4 text-sm text-[var(--hw-warning)] space-y-2.5">
                        <div className="font-semibold">Checkout negotiation failed:</div>
                        <div>{wasmError}</div>
                        <button
                          onClick={onClose}
                          className="rounded-lg px-3.5 py-1.5 bg-[var(--hw-surface)] border border-[var(--hw-border)] text-[var(--hw-ink)] font-semibold cursor-pointer"
                        >
                          Try Again
                        </button>
                      </div>
                    ) : (
                      <div className="space-y-2" role="status" aria-live="polite">
                        <p className="flex items-center gap-2 font-medium text-[var(--hw-ink)]">
                          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--hw-accent)]" />
                          {negotiationStatus}
                        </p>
                        <p className="pl-6 text-sm text-[var(--hw-ink-muted)]">
                          No {unit} has been sent. You can cancel anytime.
                        </p>
                      </div>
                    )}
                  </div>
                )}

                {stage === 'offer-expired' && (
                  <div className="space-y-3.5 py-2">
                    <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-warning)]">
                      <Clock className="h-4 w-4 shrink-0" />
                      {instantFailureCopy.title}
                    </div>
                    <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                      {instantFailureCopy.body}
                    </p>
                    {wasmError && instantFailureReason !== 'offline' && (
                      <div className="rounded-xl border border-[var(--hw-warning)]/30 bg-[var(--hw-warning-soft)] px-3.5 py-2.5 text-sm text-[var(--hw-warning)]">
                        {wasmError}
                      </div>
                    )}
                    <div className="flex flex-wrap gap-2.5">
                      <button
                        type="button"
                        onClick={() => onStartCheckout('manual')}
                        disabled={paused}
                        className="inline-flex items-center gap-2 rounded-xl bg-[var(--hw-accent)] px-4 py-2.5 text-sm font-bold text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                      >
                        <Hourglass className="h-4 w-4" />
                        Buy with Manual delivery
                      </button>
                    </div>
                  </div>
                )}

                {stage === 'requested' && (
                  <div className="py-2 space-y-3.5">
                    <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-warning)]">
                      <Hourglass className="h-4 w-4 shrink-0" />
                      Waiting for seller to approve &amp; seal offer
                    </div>
                    <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                      <strong className="text-[var(--hw-ink)]">No {unit} is locked yet.</strong> Once the
                      seller approves (usually{' '}
                      <strong className="text-[var(--hw-ink)]">
                        {listing.fulfillment.typicalWait}
                      </strong>
                      ),
                      your payment QR will appear here and in{' '}
                      <strong className="text-[var(--hw-ink)]">Purchases</strong>.
                    </p>
                    {wasmError && (
                      <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-3.5 py-2.5 text-sm text-[var(--hw-warning)]">
                        {wasmError}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-3 pt-0.5">
                      <div className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 text-[var(--hw-warning)]">
                        <span className="h-2 w-2 rounded-full bg-[var(--hw-warning)] animate-pulse shrink-0" />
                        Listening for sealed offer…
                      </div>
                      {notificationsSupported() && (
                        <button
                          type="button"
                          onClick={() => void onToggleBuyerNotifications()}
                          disabled={notifyPermission === 'denied' && notificationsEnabled()}
                          className={`inline-flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-sm font-semibold border transition-colors cursor-pointer disabled:opacity-60 ${
                            notificationsEnabled()
                              ? 'border-[var(--hw-verified)]/40 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                              : 'border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink-muted)] hover:border-[var(--hw-accent)]'
                          }`}
                          title="Notify this device when the seller seals your offer"
                        >
                          <Bell className="h-4 w-4" />
                          {notificationsEnabled() ? 'Alerts on' : 'Notify me'}
                        </button>
                      )}
                      {hasDevWallet && (
                        <button
                          onClick={() => onOpenSellerDash?.()}
                          className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 cursor-pointer"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          Approve in Seller Dashboard
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {stage === 'funding' && (() => {
                  const receivedSats = underpaidUtxos.reduce((sum, u) => sum + u.satoshis, 0);
                  const receivedBch = Number((receivedSats / 1e8).toFixed(8));
                  const remainingSats = Math.max(0, expectedAmountSats - receivedSats);
                  const remainingBch = Number((remainingSats / 1e8).toFixed(8));
                  return (
                  <div className="space-y-4 pt-1">
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-6 items-center">
                    <div className="sm:col-span-4 flex justify-center">
                      <QrCodeSvg
                        value={
                          liveSwap?.isOnChainChipnet
                            ? buildPaymentUri(escrowAddressDisplay, payNowBch)
                            : escrowAddressDisplay
                        }
                        size={172}
                      />
                    </div>
                    <div className="sm:col-span-8 space-y-3.5">
                      <div className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--hw-verified)]">
                        <CheckCircle2 className="h-4 w-4 shrink-0" />
                        <span>
                          {liveSwap ? `Proof verified (${liveSwap.verifyMs} ms)` : 'Proof verified'}
                        </span>
                      </div>
                      {wasmError && (
                        <div className="rounded-lg bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-3 py-2 text-sm text-[var(--hw-warning)]">
                          {wasmError}
                        </div>
                      )}
                      {underpaidUtxos.length > 0 ? (
                        <div className="rounded-xl border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)] p-3.5 space-y-2.5 text-sm">
                          <div className="flex items-start gap-2 font-semibold text-[var(--hw-warning)]">
                            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                            <span>
                              Received {receivedBch} {unit} of {expectedAmountBch} {unit}
                            </span>
                          </div>
                          {canTopUpEscrow ? (
                            <p className="text-[var(--hw-ink-muted)] leading-relaxed">
                              Send the remaining{' '}
                              <CopyableBchAmount amountBch={remainingBch} ticker={unit} emphasis="warning" />{' '}
                              to this same escrow address to complete your purchase right away (any
                              surplus is automatically refunded on-chain). Or wait for the timeout
                              below to reclaim your {receivedBch} {unit}.
                            </p>
                          ) : (
                            <p className="text-[var(--hw-ink-muted)] leading-relaxed">
                              Maximum partial payments (4) reached for this escrow. Your{' '}
                              <strong className="text-[var(--hw-ink)]">{receivedBch} {unit}</strong> is
                              safe—wait for the timeout below to reclaim it, then start a new
                              purchase.
                            </p>
                          )}
                          {escrowStatus && (
                            <div className="flex flex-wrap items-center justify-between gap-2 font-mono-code text-xs text-[var(--hw-ink-muted)]">
                              <span>
                                Confirmations: {escrowStatus.confirmations} / {refundTimeoutBlocks}{' '}
                                {isKaspa ? 'DAA' : 'blocks'}
                              </span>
                              <span
                                className={
                                  escrowStatus.canRefund
                                    ? 'text-[var(--hw-warning)] font-semibold'
                                    : 'text-[var(--hw-ink-faint)]'
                                }
                              >
                                {escrowStatus.canRefund
                                  ? 'Refund window elapsed — ready to reclaim'
                                  : `${formatBlocksRemaining(escrowStatus.blocksRemaining, chain)} until refund`}
                              </span>
                            </div>
                          )}
                          <div className="space-y-2 pt-0.5">
                            {claimDetected ? (
                              <div className="rounded-lg bg-[var(--hw-verified-soft)] border border-[var(--hw-verified)]/30 px-3 py-2 text-sm text-[var(--hw-verified)] space-y-2">
                                <div className="flex items-center gap-2 font-semibold">
                                  <KeyRound className="h-4 w-4 shrink-0" />
                                  {claimBusyLabel}
                                </div>
                                {claimRecoveryError ? (
                                  <>
                                    <p className="text-[var(--hw-warning)]">{claimRecoveryError}</p>
                                    {onRetryClaimRecovery && (
                                      <button
                                        type="button"
                                        onClick={onRetryClaimRecovery}
                                        disabled={claimRecoveryBusy}
                                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] px-3 py-1.5 text-xs font-semibold text-[var(--hw-ink)] disabled:opacity-50 cursor-pointer"
                                      >
                                        {claimRecoveryBusy ? (
                                          <Loader2 className="h-3 w-3 animate-spin" />
                                        ) : (
                                          <KeyRound className="h-3 w-3" />
                                        )}
                                        Retry key recovery
                                      </button>
                                    )}
                                  </>
                                ) : (
                                  <p className="text-[var(--hw-ink-muted)]">
                                    Refunds are disabled. Your file unlocks automatically.
                                  </p>
                                )}
                              </div>
                            ) : (
                              <>
                                <input
                                  type="text"
                                  value={refundAddressInput}
                                  onChange={(e) => onRefundAddressChange(e.target.value)}
                                  placeholder={
                                    isKaspa
                                      ? 'Refund address (kaspatest:q... or kaspa:q...)'
                                      : 'Refund address (bchtest:q... or bitcoincash:q...)'
                                  }
                                  className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3 py-2 font-mono-code text-xs text-[var(--hw-ink)]"
                                />
                                <button
                                  type="button"
                                  onClick={() => void onClaimRefund()}
                                  disabled={refundBusy || (escrowStatus ? !escrowStatus.canRefund : false)}
                                  className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-bold border border-[var(--hw-warning)]/40 bg-[var(--hw-bg)] text-[var(--hw-warning)] hover:border-[var(--hw-warning)] disabled:opacity-50 cursor-pointer"
                                >
                                  <RotateCcw className="h-3.5 w-3.5" />
                                  {refundBusy
                                    ? 'Signing & Refunding…'
                                    : escrowStatus?.canRefund
                                      ? `Reclaim ${receivedBch} ${unit}`
                                      : `Reclaim after ${formatBlocksRemaining(escrowStatus?.blocksRemaining ?? refundTimeoutBlocks, chain)}`}
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      ) : (
                        <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                          Send <CopyableBchAmount amountBch={expectedAmountBch} ticker={unit} /> to this escrow
                          address. If unclaimed, you can refund after{' '}
                          <strong className="text-[var(--hw-ink)]">{refundAfterLabel}</strong>.
                        </p>
                      )}
                      <CopyableHash
                        variant="box"
                        value={escrowAddressDisplay}
                        defaultExpanded
                        expandable={false}
                        valueClassName="text-[var(--hw-ink)]"
                      />
                      {!connectedWallet && unit === 'tBCH' && onOpenWalletConnect && (
                        <p className="text-sm text-[var(--hw-ink-muted)]">
                          No {unit}?{' '}
                          <button
                            type="button"
                            onClick={onOpenWalletConnect}
                            className="font-semibold text-[var(--hw-accent)] hover:underline cursor-pointer"
                          >
                            Connect a chipnet wallet to get some free
                          </button>
                        </p>
                      )}
                      <div className="flex flex-wrap items-center gap-3 pt-0.5">
                        {liveSwap?.isOnChainChipnet ? (
                          <>
                            <div className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold bg-[var(--hw-verified-soft)] border border-[var(--hw-verified)]/30 text-[var(--hw-verified)]">
                              <span className="h-2 w-2 rounded-full bg-[var(--hw-verified)] animate-pulse shrink-0" />
                              Waiting for your payment…
                            </div>
                            {connectedWallet && (
                              <>
                                {!isKaspa && (
                                  <button
                                    type="button"
                                    onClick={() => void onReviewTransaction()}
                                    disabled={payingBusy || reviewBusy}
                                    className="inline-flex items-center gap-2 rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] px-4 py-2.5 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-accent)] disabled:opacity-60 transition-colors cursor-pointer"
                                  >
                                    {reviewBusy ? (
                                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                    ) : (
                                      <FileSearch className="h-3.5 w-3.5" />
                                    )}
                                    {reviewBusy
                                      ? 'Building review…'
                                      : transactionReview
                                        ? 'Hide review'
                                        : 'Review transaction'}
                                  </button>
                                )}
                              <button
                                onClick={() => void onFundWithConnectedWallet()}
                                disabled={payingBusy || reviewBusy}
                                className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 transition-colors cursor-pointer"
                              >
                                <Wallet className="h-3.5 w-3.5" />
                                {payingBusy && paymentPhase !== 'idle'
                                  ? paymentPhase === 'submitting'
                                    ? 'Submitting payment…'
                                    : `Confirm in ${connectedWallet.walletName}…`
                                  : canTopUpEscrow
                                    ? `Send remaining (${payNowBch} ${unit}) with ${connectedWallet.walletName}`
                                    : `Pay with ${connectedWallet.walletName}`}
                              </button>
                              {pendingBroadcast && (
                                <button
                                  type="button"
                                  onClick={() => void onRetryWalletBroadcast()}
                                  disabled={payingBusy}
                                  className="inline-flex items-center gap-2 rounded-xl border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)] px-4 py-2.5 text-sm font-bold text-[var(--hw-warning)] hover:opacity-90 disabled:opacity-60 transition-colors cursor-pointer"
                                >
                                  {payingBusy ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  ) : (
                                    <RotateCcw className="h-3.5 w-3.5" />
                                  )}
                                  Retry signed payment broadcast
                                </button>
                              )}
                              </>
                            )}
                            {hasDevWallet && (
                              <button
                                onClick={() => void onFundOnChainOrSimulate()}
                                disabled={payingBusy}
                                className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-surface-subtle)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)] disabled:opacity-60 transition-colors cursor-pointer"
                              >
                                {payingBusy
                                  ? 'Sending from Dev Wallet…'
                                  : canTopUpEscrow
                                    ? `Send remaining (${payNowBch} ${unit})`
                                    : `Pay from Dev Wallet (${payNowBch} ${unit})`}
                              </button>
                            )}
                          </>
                        ) : (
                          <button
                            onClick={() => void onFundOnChainOrSimulate()}
                            disabled={payingBusy}
                            className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 transition-colors cursor-pointer"
                          >
                            Simulate {unit} Payment
                          </button>
                        )}
                      </div>
                      {payingBusy && paymentPhase !== 'idle' && connectedWallet && (
                        <div
                          className="flex items-start gap-2 text-sm text-[var(--hw-ink-muted)]"
                          role="status"
                          aria-live="polite"
                        >
                          <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-[var(--hw-accent)]" />
                          <span>
                            {paymentPhase === 'submitting'
                              ? `Payment signed. Submitting it to the ${unit} network and waiting for it to appear…`
                              : `Confirm the payment in ${connectedWallet.walletName}.`}
                          </span>
                        </div>
                      )}
                    </div>
                    </div>
                    {transactionReview && (
                      <TransactionBreakdown
                        review={transactionReview}
                        onClose={() => onCloseTransactionReview()}
                        onConfirm={
                          connectedWallet
                            ? () => void onFundWithConnectedWallet()
                            : undefined
                        }
                        confirmLabel={
                          connectedWallet
                            ? payingBusy
                              ? paymentPhase === 'submitting'
                                ? 'Submitting payment…'
                                : `Confirm in ${connectedWallet.walletName}…`
                              : canTopUpEscrow
                                ? `Send remaining (${payNowBch} ${unit}) in ${connectedWallet.walletName}`
                                : `Pay with ${connectedWallet.walletName}`
                            : undefined
                        }
                        confirmBusy={payingBusy}
                      />
                    )}
                  </div>
                  );
                })()}

                {stage === 'waiting_confirm' && (
                  <div className="py-2 space-y-3.5">
                    <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-accent)]">
                      <Clock className="h-4 w-4 shrink-0" />
                      Waiting for 1 confirmation
                    </div>
                    <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                      {waitingConfirmReason ??
                        (isKaspa
                          ? 'Payment received. Your file will unlock automatically after confirmation (~10s). Track it anytime in Purchases.'
                          : 'Payment received. Your file will unlock automatically after the next block (~10 min). Track it anytime in Purchases.')}
                    </p>
                    {liveSwap?.fundTxId && (
                      <div className="rounded-xl bg-[var(--hw-bg)] border border-[var(--hw-border)] px-3.5 py-2.5 space-y-2">
                        <CopyableHash
                          label="Funding tx:"
                          value={liveSwap.fundTxId}
                          valueClassName="text-[var(--hw-ink)]"
                        />
                        <div className="flex items-center justify-between gap-2 font-mono-code text-sm">
                          <span className="text-[var(--hw-ink-faint)]">Confirmations</span>
                          <span className="text-[var(--hw-verified)]">
                            {escrowStatus?.confirmations ?? 0} / 1
                          </span>
                        </div>
                      </div>
                    )}
                    <div className="inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold bg-[var(--hw-accent-soft)] border border-[var(--hw-accent)]/30 text-[var(--hw-accent)]">
                      <span className="h-2 w-2 rounded-full bg-[var(--hw-accent)] animate-pulse shrink-0" />
                      Watching for 1 confirmation…
                    </div>
                  </div>
                )}

                {stage === 'settling' && (
                  <div className="py-2 space-y-3.5">
                    <p className="flex items-center gap-2 text-sm font-medium text-[var(--hw-ink)]">
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--hw-verified)]" />
                      {purchaseMode === 'instant'
                        ? 'Payment received. Waiting for seller...'
                        : purchaseMode === 'next-block'
                          ? 'Payment received — waiting for 1 block confirmation…'
                          : 'Payment received — waiting for the seller to claim…'}
                    </p>
                    <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                      Your file unlocks as soon as the seller claims the escrow. If they do not claim,
                      you can reclaim the full amount unilaterally after{' '}
                      <strong className="text-[var(--hw-ink)]">{refundAfterLabel}</strong> from the
                      funding confirmation. Saved in{' '}
                      <strong className="text-[var(--hw-ink)]">Purchases</strong>.
                    </p>

                    {liveSwap?.isOnChainChipnet && escrowStatus && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 font-mono-code text-sm text-[var(--hw-ink-muted)]">
                        <span>
                          Refund timer: {escrowStatus.confirmations} / {refundTimeoutBlocks} blocks
                        </span>
                        <span
                          className={
                            escrowStatus.canRefund
                              ? 'text-[var(--hw-verified)] font-semibold'
                              : 'text-[var(--hw-ink-faint)]'
                          }
                        >
                          {escrowStatus.canRefund
                            ? 'Refund window elapsed'
                            : `${escrowStatus.blocksRemaining} block${
                                escrowStatus.blocksRemaining === 1 ? '' : 's'
                              } left`}
                        </span>
                      </div>
                    )}

                    {claimDetected && (
                      <div className="rounded-xl border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)] px-3.5 py-2.5 text-sm text-[var(--hw-verified)] space-y-2">
                        <div className="flex items-center gap-2 font-semibold">
                          {claimRecoveryBusy ? (
                            <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                          ) : (
                            <KeyRound className="h-4 w-4 shrink-0" />
                          )}
                          {claimBusyLabel}
                        </div>
                        <p className="text-[var(--hw-ink-muted)]">
                          The refund race is closed. Your decryption key is recovered from the
                          seller's claim and unlocks the file automatically.
                        </p>
                        {claimRecoveryError && (
                          <div className="space-y-2">
                            <p className="text-[var(--hw-warning)]">{claimRecoveryError}</p>
                            {onRetryClaimRecovery && (
                              <button
                                type="button"
                                onClick={onRetryClaimRecovery}
                                disabled={claimRecoveryBusy}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] px-3 py-1.5 text-xs font-semibold text-[var(--hw-ink)] disabled:opacity-50 cursor-pointer"
                              >
                                <KeyRound className="h-3 w-3" />
                                Retry key recovery
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {wasmError && (
                      <div className="rounded-xl border border-[var(--hw-warning)]/30 bg-[var(--hw-warning-soft)] px-3.5 py-2.5 text-sm text-[var(--hw-warning)]">
                        {wasmError}
                      </div>
                    )}

                    <div className="flex flex-wrap gap-2.5 pt-1">
                      {liveSwap?.isOnChainChipnet ? (
                        <>
                          {hasDevWallet && (
                            <button
                              onClick={() => onOpenSellerDash?.()}
                              className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 cursor-pointer"
                            >
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              Claim in Seller Dashboard
                            </button>
                          )}
                          <button
                            onClick={() => void onClaimRefund()}
                            disabled={
                              claimDetected ||
                              refundBusy ||
                              (escrowStatus ? !escrowStatus.canRefund : false)
                            }
                            className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-surface-subtle)] text-[var(--hw-ink)] hover:border-[var(--hw-warning)] disabled:opacity-50 cursor-pointer"
                          >
                            <RotateCcw className="h-3.5 w-3.5 text-[var(--hw-warning)]" />
                            {claimDetected
                              ? 'Refund disabled — seller claimed'
                              : refundBusy
                                ? 'Signing & Refunding…'
                                : escrowStatus?.canRefund
                                  ? 'Claim Refund'
                                  : `Refund (${escrowStatus?.blocksRemaining ?? refundTimeoutBlocks} blocks)`}
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            onClick={onSimulateUnlocked}
                            className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 cursor-pointer"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Simulate Seller Filling Order
                          </button>
                          <button
                            onClick={onSimulateRefunded}
                            className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-surface-subtle)] text-[var(--hw-ink)] hover:border-[var(--hw-warning)] cursor-pointer"
                          >
                            <RotateCcw className="h-3.5 w-3.5 text-[var(--hw-warning)]" />
                            Simulate {refundAfterLabel} Timeout Refund
                          </button>
                        </>
                      )}
                    </div>

                    {liveSwap?.isOnChainChipnet && escrowStatus?.canRefund && !claimDetected && (
                      <div className="pt-1">
                        <label className="mb-1 block text-sm text-[var(--hw-ink-muted)]">
                          Refund destination address (optional — defaults to local wallet)
                        </label>
                        <input
                          type="text"
                          value={refundAddressInput}
                          onChange={(e) => onRefundAddressChange(e.target.value)}
                          placeholder={
                            isKaspa
                              ? 'kaspatest:q... or kaspa:q...'
                              : 'bchtest:q... or bitcoincash:q...'
                          }
                          className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2 font-mono-code text-sm text-[var(--hw-ink)]"
                        />
                      </div>
                    )}

                    {liveSwap?.fundTxId && (
                      <CopyableHash label="Funding tx:" value={liveSwap.fundTxId} />
                    )}
                  </div>
                )}

                {stage === 'refunded' && (
                  <div className="space-y-3 pt-1">
                    <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-warning)]">
                      <RotateCcw className="h-4 w-4 shrink-0" />
                      Escrow refunded — 100% of your {unit} returned unilaterally
                    </div>
                    <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                      Because {listing.creatorName} did not claim the escrow before the{' '}
                      <code className="font-mono-code">
                        {refundTimeoutBlocks}-block
                      </code>{' '}
                      timelock elapsed, your client broadcast the unilateral BIP68 CSV refund
                      transaction returning{' '}
                      <strong className="text-[var(--hw-ink)]">{expectedAmountBch} {unit}</strong>.
                    </p>
                    {liveSwap?.refundTxId && (
                      <CopyableHash
                        variant="box"
                        label="Refund tx:"
                        value={liveSwap.refundTxId}
                        valueClassName="text-[var(--hw-warning)]"
                      />
                    )}
                    {purchaseMode === 'instant' && (
                      <>
                        <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                          Instant delivery failed at settlement. Manual delivery waits for any seller
                          client to respond, with a refund after {manualRefundLabel} if they don't
                          claim.
                        </p>
                        <div className="flex flex-wrap gap-2.5">
                          <button
                            type="button"
                            onClick={() => onStartCheckout('manual')}
                            disabled={paused}
                            className="inline-flex items-center gap-2 rounded-xl bg-[var(--hw-accent)] px-4 py-2.5 text-sm font-bold text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                          >
                            <Hourglass className="h-4 w-4" />
                            Buy with Manual delivery
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )}

                {stage === 'unlocked' && (
                  <div className="space-y-4 pt-1">
                    <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-verified)]">
                      <KeyRound className="h-4 w-4 shrink-0" />
                      {decryptProgress
                        ? 'Order fulfilled — decrypting & verifying file locally…'
                        : listing.artifacts && listing.artifacts.length > 0 && liveSwap?.kMasterHex
                          ? 'Order fulfilled — master key verified; select files to decrypt and download'
                          : liveSwap?.decryptedBytes
                            ? 'Order fulfilled — archive decrypted & verified locally'
                            : 'Order fulfilled — preparing your local decryption…'}
                    </div>
                    <div className="rounded-xl bg-[var(--hw-bg)] border border-[var(--hw-border)] p-3.5 space-y-2">
                      {liveSwap?.claimTxId && (
                        <CopyableHash
                          label="Claim tx:"
                          value={liveSwap.claimTxId}
                          valueClassName="text-[var(--hw-verified)]"
                        />
                      )}
                      <CopyableHash
                        label="Preimage t:"
                        value={mockPreimage}
                        valueClassName="text-[var(--hw-ink)]"
                      />
                      <div className="font-mono-code text-sm text-[var(--hw-ink-muted)]">
                        <span className="text-[var(--hw-ink-faint)]">K_master: </span>
                        Verified against h_master ✓
                      </div>
                    </div>
                    {wasmError && (
                      <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-3.5 py-2.5 text-sm text-[var(--hw-warning)]">
                        {wasmError}
                      </div>
                    )}
                    {decryptProgress && (
                      <CryptoProgressPanel
                        phase="decrypt"
                        processedBytes={decryptProgress.processedBytes}
                        totalBytes={decryptProgress.totalBytes}
                        label="Verifying and decrypting"
                      />
                    )}
                    {listing.randomSampling?.containerShellArtifactId && onDownloadContainer ? (
                      <div className="space-y-3">
                        <button
                          type="button"
                          disabled={Boolean(downloadingArtifactId) || !liveSwap?.kMasterHex}
                          onClick={onDownloadContainer}
                          className="inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] disabled:opacity-60 cursor-pointer"
                        >
                          {downloadingArtifactId === 'container' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                          {downloadingArtifactId === 'container'
                            ? 'Decrypting & rebuilding…'
                            : `Download ${listing.randomSampling.originalFilename}`}
                        </button>
                        <p className="text-sm text-[var(--hw-ink-muted)]">
                          Decrypts every committed slice, verifies each SHA-256 hash, and rebuilds {listing.randomSampling.containerFormat === 'bundle' ? 'your files' : `the original ${listing.randomSampling.containerFormat.toUpperCase()}`} locally.
                        </p>
                        <button
                          onClick={() => onShowReportFormChange(!showReportForm)}
                          className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2.5 text-sm font-medium text-[var(--hw-ink-muted)] border border-[var(--hw-border)] hover:text-[var(--hw-ink)] bg-[var(--hw-surface-subtle)] cursor-pointer"
                        >
                          <Flag className="h-3.5 w-3.5" />
                          Report defect
                        </button>
                      </div>
                    ) : listing.artifacts && listing.artifacts.length > 0 && onDownloadArtifact ? (
                      <div className="space-y-2.5">
                        <div className="divide-y divide-[var(--hw-border)] rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] overflow-hidden">
                          {listing.artifacts.map((artifact) => {
                            const isBusy = downloadingArtifactId === artifact.id;
                            const isDone = Boolean(downloadedArtifactIds[artifact.id]);
                            return (
                              <div
                                key={artifact.id}
                                className="px-4 py-3 flex flex-wrap items-center justify-between gap-3"
                              >
                                <div className="min-w-0 space-y-0.5">
                                  <div className="flex items-center gap-2">
                                    <span className="text-sm font-semibold text-[var(--hw-ink)]">
                                      {artifact.label}
                                    </span>
                                    {isDone && (
                                      <span className="inline-flex items-center gap-1 text-sm font-medium text-[var(--hw-verified)]">
                                        <CheckCircle2 className="h-3.5 w-3.5" />
                                        SHA-256 verified
                                      </span>
                                    )}
                                  </div>
                                  <div className="font-mono-code text-sm text-[var(--hw-ink-faint)] truncate">
                                    {artifact.filename} · {formatFileSize(artifact.plaintextSizeBytes)}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  disabled={Boolean(downloadingArtifactId) || !liveSwap?.kMasterHex}
                                  onClick={() => onDownloadArtifact(artifact)}
                                  className="inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 disabled:opacity-60 transition-opacity cursor-pointer shrink-0"
                                >
                                  {isBusy ? (
                                    <Loader2 className="h-4 w-4 animate-spin" />
                                  ) : (
                                    <Download className="h-4 w-4" />
                                  )}
                                  {isBusy ? 'Decrypting…' : isDone ? 'Download again' : 'Download'}
                                </button>
                              </div>
                            );
                          })}
                        </div>
                        <div className="flex flex-wrap items-center gap-2.5">
                          <button
                            onClick={() => onShowReportFormChange(!showReportForm)}
                            className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2.5 text-sm font-medium text-[var(--hw-ink-muted)] border border-[var(--hw-border)] hover:text-[var(--hw-ink)] bg-[var(--hw-surface-subtle)] cursor-pointer"
                          >
                            <Flag className="h-3.5 w-3.5" />
                            Report defect
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2.5">
                        <button
                          onClick={onDownloadDecrypted}
                          disabled={Boolean(decryptProgress) && !liveSwap?.decryptedBytes}
                          className="inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 disabled:opacity-60 transition-opacity cursor-pointer"
                        >
                          <Download className="h-4 w-4" />
                          Download Decrypted File ({listing.fileSize})
                        </button>
                        <button
                          onClick={() => onShowReportFormChange(!showReportForm)}
                          className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2.5 text-sm font-medium text-[var(--hw-ink-muted)] border border-[var(--hw-border)] hover:text-[var(--hw-ink)] bg-[var(--hw-surface-subtle)] cursor-pointer"
                        >
                          <Flag className="h-3.5 w-3.5" />
                          Report defect
                        </button>
                      </div>
                    )}

                    {showReportForm && (
                      <form
                        onSubmit={(e) => void onSubmitDefectReport(e)}
                        className="rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] p-4 space-y-3"
                      >
                        <div className="text-sm font-semibold text-[var(--hw-ink)]">
                          Submit defect report
                        </div>
                        <div className="space-y-3">
                          <div>
                            <label className="block text-sm text-[var(--hw-ink-muted)] mb-1">
                              Defect type
                            </label>
                            <select
                              value={reportReason}
                              onChange={(e) =>
                                onReportReasonChange(
                                  e.target.value as 'corrupted' | 'misrepresented' | 'empty' | 'other',
                                )
                              }
                              className="w-full rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3 py-2 text-sm text-[var(--hw-ink)]"
                            >
                              <option value="corrupted">Corrupted / unreadable file</option>
                              <option value="misrepresented">Misrepresented contents</option>
                              <option value="empty">Empty / junk payload</option>
                              <option value="other">Other issue</option>
                            </select>
                          </div>
                          <div>
                            <label className="block text-sm text-[var(--hw-ink-muted)] mb-1">
                              Details for storefront moderators
                            </label>
                            <input
                              type="text"
                              value={reportDetails}
                              onChange={(e) => onReportDetailsChange(e.target.value)}
                              placeholder="Describe what was wrong with the decrypted archive…"
                              className="w-full rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3 py-2 text-sm text-[var(--hw-ink)]"
                            />
                          </div>
                          {onShareKeyWithModeratorChange && (
                            <label className="flex items-start gap-2 text-sm text-[var(--hw-ink-muted)] cursor-pointer">
                              <input
                                type="checkbox"
                                checked={shareKeyWithModerator}
                                onChange={(e) => onShareKeyWithModeratorChange(e.target.checked)}
                                className="mt-1 rounded border-[var(--hw-border-strong)] accent-[var(--hw-accent)]"
                              />
                              <span>
                                Optionally attach <code className="font-mono-code">K_master</code>{' '}
                                encrypted to the storefront moderator&apos;s ML-KEM key for private
                                scam/malware inspection (never exposed publicly).
                              </span>
                            </label>
                          )}
                        </div>
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => onShowReportFormChange(false)}
                            className="rounded-lg px-3 py-1.5 text-sm text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            disabled={reportBusy}
                            className="inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-sm font-bold bg-[var(--hw-warning)] text-[#09090d] hover:opacity-90 disabled:opacity-60 cursor-pointer"
                          >
                            <Flag className="h-3.5 w-3.5" />
                            {reportBusy ? 'Signing & Submitting…' : 'Sign & Submit Report'}
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                )}
              </div>
  );
};
