import React, { useEffect, useState } from 'react';
import {
  ArrowUpRight,
  CheckCircle2,
  Clock,
  CloudDownload,
  CloudUpload,
  FileKey2,
  Hourglass,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Upload,
  Wallet,
} from 'lucide-react';
import {
  exportHashwickReceiptAsync,
  generateBuyerRecoveryMnemonic,
  importHashwickReceiptAsync,
  loadBuyerVault,
  pullEncryptedBuyerLibrary,
  pushEncryptedBuyerLibrary,
  removeBuyerSwap,
  restoreBuyerVaultFromMnemonic,
  setDefaultRefundAddress,
  upsertBuyerSwap,
  type BuyerVault,
  type StoredBuyerSwap,
} from '../lib/buyerVault';
import {
  INDEXER_URL,
  cancelPurchaseRequestLive,
  claimRefundLive,
  fetchEscrowStatusLive,
  fetchPurchaseRequestLive,
  type LiveEscrowStatus,
  type LivePurchaseRequestStatus,
} from '../lib/liveApi';
import { isEscrowLockedSwap, isRequestOffered } from '../lib/requestStatus';
import { downloadJsonFile } from '../lib/download';
import { BackButton } from './BackButton';
import { CopyableHash } from './CopyableHash';

interface PurchasesPageProps {
  hasDevWallet: boolean;
  connectedWalletAddress?: string | null;
  onResumeSwap: (swap: StoredBuyerSwap) => void;
  onVaultChange: () => void;
  onRefreshLive: () => Promise<void>;
  onBack: () => void;
}

export const PurchasesPage: React.FC<PurchasesPageProps> = ({
  hasDevWallet: _hasDevWallet,
  connectedWalletAddress = null,
  onResumeSwap,
  onVaultChange,
  onRefreshLive,
  onBack,
}) => {
  const [vault, setVault] = useState<BuyerVault>(() => loadBuyerVault());
  const [refundAddrDraft, setRefundAddrDraft] = useState(
    () => loadBuyerVault().defaultRefundAddress || connectedWalletAddress || '',
  );
  const [savedAddrFlash, setSavedAddrFlash] = useState(false);
  const [statusMap, setStatusMap] = useState<Record<string, LiveEscrowStatus>>({});
  const [requestStatuses, setRequestStatuses] = useState<
    Record<string, LivePurchaseRequestStatus>
  >({});
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [refundBusyId, setRefundBusyId] = useState<string | null>(null);
  const [receiptPassphrase, setReceiptPassphrase] = useState('');
  const [showMnemonic, setShowMnemonic] = useState(false);
  const [restorePhraseDraft, setRestorePhraseDraft] = useState('');
  const [showRestore, setShowRestore] = useState(false);
  const [syncBusy, setSyncBusy] = useState<'push' | 'pull' | 'seed' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reloadVault = () => {
    const v = loadBuyerVault();
    setVault(v);
    onVaultChange();
  };

  // Sync unfunded requests with the indexer: surface offers that arrived, cancel expired
  // Instant attempts, and drop older duplicate attempts for the same listing.
  useEffect(() => {
    let cancelled = false;
    const current = loadBuyerVault();
    const pending = current.swaps.filter(
      (swap) => swap.status === 'requested' && swap.requestId,
    );
    if (pending.length === 0) return;

    // Keep only the newest unfunded attempt per listing; earlier ones are duplicate noise.
    const newestByListing = new Map<string, string>();
    [...pending]
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .forEach((swap) => {
        if (!newestByListing.has(swap.listingId)) newestByListing.set(swap.listingId, swap.id);
      });

    void (async () => {
      let vaultChanged = false;
      const statuses: Record<string, LivePurchaseRequestStatus> = {};
      for (const swap of pending) {
        const latest = await fetchPurchaseRequestLive(swap.requestId!);
        if (cancelled) return;
        if (latest) statuses[swap.id] = latest.status;

        if (newestByListing.get(swap.listingId) !== swap.id) {
          removeBuyerSwap(swap.id);
          vaultChanged = true;
          continue;
        }
        if (!latest) continue;
        if (latest.status === 'cancelled' || latest.status === 'refunded') {
          removeBuyerSwap(swap.id);
          vaultChanged = true;
          continue;
        }
        const instantExpired =
          latest.status === 'requested' &&
          latest.purchaseMode === 'instant' &&
          Boolean(latest.offerDeadlineAt) &&
          Date.now() >= Date.parse(latest.offerDeadlineAt!);
        if (instantExpired) {
          if (swap.cancelTokenHex) {
            await cancelPurchaseRequestLive(swap.requestId!, swap.cancelTokenHex).catch(
              () => undefined,
            );
          }
          removeBuyerSwap(swap.id);
          vaultChanged = true;
        }
      }
      if (cancelled) return;
      setRequestStatuses(statuses);
      if (vaultChanged) {
        setVault(loadBuyerVault());
        onVaultChange();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [onVaultChange]);

  const handleSaveRefundAddr = (e: React.FormEvent) => {
    e.preventDefault();
    const updated = setDefaultRefundAddress(refundAddrDraft);
    setVault(updated);
    setSavedAddrFlash(true);
    onVaultChange();
    window.setTimeout(() => setSavedAddrFlash(false), 1800);
  };

  const handleCheckStatus = async (swap: StoredBuyerSwap) => {
    setCheckingId(swap.id);
    setError(null);
    try {
      const st = await fetchEscrowStatusLive({
        escrowAddress: swap.escrowAddress,
        fundTxId: swap.fundTxId,
        refundTimeoutBlocks: swap.refundTimeoutBlocks,
      });
      if (st) {
        setStatusMap((prev) => ({ ...prev, [swap.id]: st }));
      } else {
        setError('Chain status endpoint unavailable right now.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingId(null);
    }
  };

  const handleClaimRefund = async (swap: StoredBuyerSwap) => {
    setRefundBusyId(swap.id);
    setError(null);
    setNotice(null);
    try {
      const effectiveRefundAddress =
        vault.defaultRefundAddress.trim() ||
        refundAddrDraft.trim() ||
        connectedWalletAddress?.trim() ||
        undefined;
      const res = await claimRefundLive({
        buyerPrivateKeyHex: swap.buyerPrivKeyHex,
        sellerPubkeyHex: swap.sellerPubKeyHex,
        hashLockHex: swap.hashLockHex,
        refundTimeoutBlocks: swap.refundTimeoutBlocks,
        refundAddress: effectiveRefundAddress,
        fundTxId: swap.fundTxId,
        requestId: swap.requestId ?? swap.orderId,
      });
      upsertBuyerSwap({
        ...swap,
        status: 'refunded',
        refundTxId: res.refundTxId,
        lastNote: `Refunded to ${res.refundAddress}`,
      });
      reloadVault();
      setNotice(`Unilateral refund broadcast! txid: ${res.refundTxId}`);
      void onRefreshLive();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefundBusyId(null);
    }
  };

  const handleExport = async (swap: StoredBuyerSwap) => {
    setError(null);
    try {
      const payload = await exportHashwickReceiptAsync(swap, receiptPassphrase || undefined);
      const ext = receiptPassphrase.trim() ? 'encrypted.hashwick-receipt' : 'hashwick-receipt';
      downloadJsonFile(`${swap.listingId}.${ext}`, payload);
      setNotice(
        receiptPassphrase.trim()
          ? `Exported passphrase-encrypted .hashwick-receipt for "${swap.listingTitle}".`
          : `Exported .hashwick-receipt for "${swap.listingTitle}".`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportFile = async (file: File | null) => {
    if (!file) return;
    setError(null);
    setNotice(null);
    try {
      const text = await file.text();
      const imported = await importHashwickReceiptAsync(text, receiptPassphrase || undefined);
      reloadVault();
      setNotice(`Imported receipt for "${imported.listingTitle}".`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'PASSPHRASE_REQUIRED') {
        setError('This receipt is password-protected. Open “Individual receipt files” below, enter its password, then import it again.');
      } else {
        setError(msg);
      }
    }
  };

  const handleGenerateMnemonic = async () => {
    setSyncBusy('seed');
    setError(null);
    setNotice(null);
    try {
      const next = await generateBuyerRecoveryMnemonic();
      setVault(next);
      setShowMnemonic(true);
      onVaultChange();
      setNotice('Recovery phrase created. Write down all 12 words and keep them private.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncBusy(null);
    }
  };

  const handleRestoreMnemonic = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!restorePhraseDraft.trim()) return;
    setSyncBusy('seed');
    setError(null);
    setNotice(null);
    try {
      const next = await restoreBuyerVaultFromMnemonic(restorePhraseDraft);
      setVault(next);
      setRestorePhraseDraft('');
      onVaultChange();
      setNotice('Recovery phrase restored. You can now restore your purchases from their encrypted backup.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncBusy(null);
    }
  };

  const handlePushEncryptedSync = async () => {
    setSyncBusy('push');
    setError(null);
    setNotice(null);
    try {
      const res = await pushEncryptedBuyerLibrary(INDEXER_URL);
      setNotice(
        `Backed up ${res.swapCount} purchase${res.swapCount === 1 ? '' : 's'}. The backup is encrypted and can only be opened with your 12-word phrase.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncBusy(null);
    }
  };

  const handlePullEncryptedSync = async () => {
    setSyncBusy('pull');
    setError(null);
    setNotice(null);
    try {
      const res = await pullEncryptedBuyerLibrary(INDEXER_URL);
      reloadVault();
      setNotice(
        `Restored ${res.importedCount} purchase${res.importedCount === 1 ? '' : 's'} from your encrypted backup.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncBusy(null);
    }
  };

  const handleDelete = (id: string) => {
    removeBuyerSwap(id);
    reloadVault();
  };

  const unlockedCount = vault.swaps.filter((s) => s.status === 'unlocked').length;
  const activeEscrowCount = vault.swaps.filter(isEscrowLockedSwap).length;

  const statusBadge = (
    status: StoredBuyerSwap['status'],
    liveStatus?: LivePurchaseRequestStatus,
  ) => {
    switch (status) {
      case 'requested':
        return isRequestOffered(liveStatus) ? (
          <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-sm font-mono-code font-semibold bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]">
            <CheckCircle2 className="h-3 w-3" />
            Offer ready
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-sm font-mono-code font-semibold bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]">
            <Hourglass className="h-3 w-3" />
            Awaiting Offer
          </span>
        );
      case 'unlocked':
        return (
          <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-sm font-mono-code font-semibold bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]">
            <KeyRound className="h-3 w-3" />
            Unlocked
          </span>
        );
      case 'waiting_confirm':
        return (
          <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-sm font-mono-code font-semibold bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]">
            <Clock className="h-3 w-3" />
            Waiting 1-Conf
          </span>
        );
      case 'settling':
        return (
          <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-sm font-mono-code font-semibold bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]">
            <Hourglass className="h-3 w-3" />
            In Escrow
          </span>
        );
      case 'refunded':
        return (
          <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-sm font-mono-code font-semibold bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)]">
            <RotateCcw className="h-3 w-3" />
            Refunded
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-sm font-mono-code font-semibold bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)]">
            Awaiting Payment
          </span>
        );
    }
  };

  return (
    <div className="space-y-8">
      {/* Page Top Header */}
      <div className="flex flex-wrap items-end justify-between gap-4 pb-6 border-b border-[var(--hw-border)]">
        <div className="space-y-3">
          <BackButton onClick={onBack} />
          <div>
            <h1 className="font-wordmark text-2xl sm:text-3xl font-bold tracking-[-0.025em] text-[var(--hw-ink)]">
              Purchases
            </h1>
            <p className="mt-1 text-sm sm:text-base text-[var(--hw-ink-muted)]">
              Your downloads, active escrows, and browser refund keys.
            </p>
          </div>
        </div>

        <label
          className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-medium border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
          title="Import a previously saved Hashwick JSON recovery receipt"
        >
          <Upload className="h-4 w-4 text-[var(--hw-accent)]" />
          Import receipt
          <input
            type="file"
            accept="application/json,.json,.hashwick-receipt"
            className="hidden"
            onChange={(e) => {
              void handleImportFile(e.target.files?.[0] ?? null);
              e.target.value = '';
            }}
          />
        </label>
      </div>

      {notice && (
        <div className="rounded-xl bg-[var(--hw-verified-soft)] border border-[var(--hw-verified)]/30 px-4 py-3 text-sm text-[var(--hw-verified)] break-words">
          ✓ {notice}
        </div>
      )}
      {error && (
        <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-4 py-3 text-sm text-[var(--hw-warning)]">
          {error}
        </div>
      )}

      {/* Spacious 2-Column Page Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        {/* Left Sidebar: Browser Vault Settings & Summary */}
        <div className="lg:col-span-4 space-y-5 lg:sticky lg:top-24">
          <div className="grid grid-cols-2 gap-3">
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-4">
              <div className="text-sm font-mono-code uppercase text-[var(--hw-ink-faint)]">
                Unlocked
              </div>
              <div className="mt-1 font-mono-code text-2xl font-bold text-[var(--hw-verified)]">
                {unlockedCount}
              </div>
            </div>
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-4">
              <div className="text-sm font-mono-code uppercase text-[var(--hw-ink-faint)]">
                In Escrow
              </div>
              <div className="mt-1 font-mono-code text-2xl font-bold text-[var(--hw-accent)]">
                {activeEscrowCount}
              </div>
            </div>
          </div>

          <form
            onSubmit={handleSaveRefundAddr}
            className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-4"
          >
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
                <ShieldCheck className="h-4 w-4 text-[var(--hw-verified)]" />
                Refund settings
              </div>
            </div>

            <div className="space-y-2.5">
              <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                Default Refund Address
              </label>
              <div className="relative">
                <Wallet className="h-4 w-4 text-[var(--hw-ink-faint)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={refundAddrDraft}
                  onChange={(e) => setRefundAddrDraft(e.target.value)}
                  placeholder="bchtest:q... or bitcoincash:q..."
                  className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] pl-9 pr-3 py-2.5 font-mono-code text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-accent)]"
                />
              </div>
              <button
                type="submit"
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] transition-colors cursor-pointer"
              >
                {savedAddrFlash ? (
                  <>
                    <CheckCircle2 className="h-4 w-4" />
                    Saved
                  </>
                ) : (
                  'Save Refund Address'
                )}
              </button>
            </div>
          </form>

          <section className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-4">
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 text-base font-semibold text-[var(--hw-ink)]">
                <Lock className="h-4 w-4 text-[var(--hw-accent)]" />
                Protect your purchases
              </div>
              <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                Purchases are saved in this browser. A recovery phrase lets you restore them if this device or browser data is lost.
              </p>
            </div>

            {!vault.mnemonic ? (
              <div className="rounded-xl border border-[var(--hw-accent)]/30 bg-[var(--hw-accent-soft)]/50 p-4 space-y-3">
                <p className="text-sm font-medium text-[var(--hw-ink)]">No recovery phrase yet</p>
                <button
                  type="button"
                  disabled={syncBusy !== null}
                  onClick={() => void handleGenerateMnemonic()}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--hw-accent)] px-4 py-2.5 text-sm font-bold text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-50 cursor-pointer"
                >
                  {syncBusy === 'seed' ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
                  Create recovery phrase
                </button>
              </div>
            ) : (
              <div className="rounded-xl border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)]/40 p-4 space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--hw-verified)]">
                    <CheckCircle2 className="h-4 w-4" />
                    Recovery phrase created
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowMnemonic((v) => !v)}
                    className="text-sm font-semibold text-[var(--hw-accent)] hover:underline cursor-pointer"
                  >
                    {showMnemonic ? 'Hide' : 'Show'}
                  </button>
                </div>
                <p className="text-sm text-[var(--hw-ink-muted)]">
                  Write down the 12 words in order. Anyone with them can access your purchase keys.
                </p>
                {showMnemonic && (
                  <div className="rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-3 font-mono-code text-sm leading-relaxed text-[var(--hw-ink)] select-all">
                    {vault.mnemonic}
                  </div>
                )}
              </div>
            )}

            <div className="space-y-2">
              <button
                type="button"
                disabled={syncBusy !== null || !vault.mnemonic}
                onClick={() => void handlePushEncryptedSync()}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--hw-ink)] px-4 py-2.5 text-sm font-bold text-[var(--hw-surface)] hover:opacity-90 disabled:opacity-50 cursor-pointer"
              >
                {syncBusy === 'push' ? <Loader2 className="h-4 w-4 animate-spin" /> : <CloudUpload className="h-4 w-4" />}
                Back up purchases
              </button>
              <p className="text-sm text-[var(--hw-ink-muted)]">
                Saves an encrypted copy online. The storefront cannot read your purchase history or keys. Back up again after each new purchase.
              </p>
            </div>

            <div className="border-t border-[var(--hw-border)] pt-3">
              <button
                type="button"
                onClick={() => setShowRestore((open) => !open)}
                className="w-full text-left text-sm font-semibold text-[var(--hw-ink)] cursor-pointer"
              >
                {showRestore ? 'Hide restore options' : 'Restore on this device'}
              </button>
              {showRestore && (
                <div className="space-y-3 pt-3">
                  <form onSubmit={(e) => void handleRestoreMnemonic(e)} className="space-y-2">
                    <label className="block text-sm font-medium text-[var(--hw-ink-muted)]" htmlFor="restore-recovery-phrase">
                      Your 12-word recovery phrase
                    </label>
                    <textarea
                      id="restore-recovery-phrase"
                      rows={2}
                      value={restorePhraseDraft}
                      onChange={(e) => setRestorePhraseDraft(e.target.value)}
                      placeholder="word1 word2 word3 …"
                      autoComplete="off"
                      className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2 text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-accent)] resize-none"
                    />
                    <button
                      type="submit"
                      disabled={syncBusy !== null || !restorePhraseDraft.trim()}
                      className="w-full rounded-xl border border-[var(--hw-border-strong)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-accent)] disabled:opacity-50 cursor-pointer"
                    >
                      Use this recovery phrase
                    </button>
                  </form>
                  <button
                    type="button"
                    disabled={syncBusy !== null || !vault.mnemonic}
                    onClick={() => void handlePullEncryptedSync()}
                    className="w-full inline-flex items-center justify-center gap-2 rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] px-4 py-2.5 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-verified)] disabled:opacity-50 cursor-pointer"
                  >
                    {syncBusy === 'pull' ? <Loader2 className="h-4 w-4 animate-spin" /> : <CloudDownload className="h-4 w-4 text-[var(--hw-verified)]" />}
                    Restore purchases
                  </button>
                </div>
              )}
            </div>

            <details className="border-t border-[var(--hw-border)] pt-3">
              <summary className="cursor-pointer text-sm font-semibold text-[var(--hw-ink)]">
                Individual receipt files
              </summary>
              <div className="space-y-2 pt-3">
                <p className="text-sm text-[var(--hw-ink-muted)]">
                  Save or import one purchase at a time using the receipt buttons. Add a password here for extra protection.
                </p>
                <label className="block text-sm font-medium text-[var(--hw-ink-muted)]" htmlFor="receipt-password">
                  Receipt password <span className="font-normal text-[var(--hw-ink-faint)]">(optional)</span>
                </label>
                <input
                  id="receipt-password"
                  type="password"
                  value={receiptPassphrase}
                  onChange={(e) => setReceiptPassphrase(e.target.value)}
                  placeholder="Leave blank for no password"
                  autoComplete="new-password"
                  className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2 text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-accent)]"
                />
              </div>
            </details>
          </section>
        </div>

        {/* Main Column: Saved Swaps */}
        <div className="lg:col-span-8 space-y-4">
          <h2 className="text-sm font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
            History ({vault.swaps.length})
          </h2>

          {vault.swaps.length === 0 ? (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-12 text-center space-y-3">
              <p className="text-base font-semibold text-[var(--hw-ink)]">No purchases yet</p>
              <p className="text-sm text-[var(--hw-ink-muted)] max-w-md mx-auto">
                Your recovery details are saved here automatically, so you can resume checkout or
                claim a refund.
              </p>
              <button
                onClick={onBack}
                className="mt-2 inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] cursor-pointer"
              >
                Browse Marketplace
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              {vault.swaps.map((swap) => {
                const st = statusMap[swap.id];
                const isRefundCandidate = isEscrowLockedSwap(swap) && Boolean(swap.fundTxId);
                return (
                  <div
                    key={swap.id}
                    className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-4 hover:border-[var(--hw-border-strong)] transition-colors"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-base font-bold text-[var(--hw-ink)] truncate">
                            {swap.listingTitle}
                          </h3>
                          {statusBadge(swap.status, requestStatuses[swap.id])}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-[var(--hw-ink-muted)]">
                          <span className="font-mono-code font-semibold text-[var(--hw-ink)]">
                            {swap.priceBch} BCH
                          </span>
                          <span>·</span>
                          <span>
                            {new Date(swap.createdAt).toLocaleString(undefined, {
                              dateStyle: 'medium',
                              timeStyle: 'short',
                            })}
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                        <button
                          onClick={() => onResumeSwap(swap)}
                          className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] cursor-pointer"
                        >
                          {swap.status === 'unlocked'
                            ? 'Open Download'
                            : isRequestOffered(requestStatuses[swap.id])
                              ? 'Review & Pay'
                              : 'Open Swap'}
                          <ArrowUpRight className="h-3.5 w-3.5" />
                        </button>
                        <button
                          onClick={() => void handleExport(swap)}
                          className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-semibold border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer"
                          title="Save a portable backup of this purchase"
                        >
                          <FileKey2 className="h-4 w-4" />
                          Save receipt
                        </button>
                        <button
                          onClick={() => handleDelete(swap.id)}
                          className="rounded-xl p-2 border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-warning)] cursor-pointer"
                          title="Remove from browser list (export recovery key first if funded!)"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </div>

                    {swap.escrowAddress ? (
                      <CopyableHash
                        variant="box"
                        label="Escrow:"
                        value={swap.escrowAddress}
                        valueClassName="text-[var(--hw-ink)]"
                      />
                    ) : (
                      <div className="rounded-xl bg-[var(--hw-bg)] border border-[var(--hw-border)] px-3.5 py-2.5 text-sm text-[var(--hw-ink-muted)]">
                        Zero BCH locked yet — open this swap once the seller seals your offer.
                      </div>
                    )}

                    {st && (
                      <div className="flex flex-wrap items-center justify-between gap-2 font-mono-code text-sm text-[var(--hw-ink-muted)] px-1">
                        <span>
                          Confirmations: {st.confirmations} / {swap.refundTimeoutBlocks} blocks
                        </span>
                        <span
                          className={
                            st.spent
                              ? 'text-[var(--hw-verified)] font-semibold'
                              : st.canRefund
                                ? 'text-[var(--hw-warning)] font-semibold'
                                : 'text-[var(--hw-ink-faint)]'
                          }
                        >
                          {st.spent
                            ? 'Escrow spent on-chain'
                            : st.canRefund
                              ? 'CSV timeout elapsed — network check on refund'
                              : `${st.blocksRemaining} blocks until refund`}
                        </span>
                      </div>
                    )}

                    {isRefundCandidate && (
                      <div className="flex flex-wrap items-center gap-2.5 pt-1">
                        <button
                          onClick={() => void handleCheckStatus(swap)}
                          disabled={checkingId === swap.id}
                          className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-medium border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer"
                        >
                          {checkingId === swap.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <RefreshCw className="h-3.5 w-3.5" />
                          )}
                          Check On-Chain Status
                        </button>
                        <button
                          onClick={() => void handleClaimRefund(swap)}
                          disabled={refundBusyId === swap.id || (st ? !st.canRefund : false)}
                          className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-semibold border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          {refundBusyId === swap.id
                            ? 'Signing & Broadcasting Refund…'
                            : 'Claim Unilateral Refund'}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
