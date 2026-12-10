import React, { useEffect, useState } from 'react';
import {
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Download,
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
  exportBuyerVaultBackupAsync,
  exportHashwickReceiptAsync,
  importBuyerVaultBackupAsync,
  importHashwickReceiptAsync,
  loadBuyerVault,
  removeBuyerSwap,
  setDefaultRefundAddress,
  upsertBuyerSwap,
  type BuyerVault,
  type StoredBuyerSwap,
} from '../lib/buyerVault';
import {
  cancelPurchaseRequestLive,
  claimRefundLive,
  extractPreimageLive,
  fetchEscrowStatusLive,
  fetchEscrowUtxosLive,
  fetchPurchaseRequestLive,
  type LiveEscrowStatus,
  type LivePurchaseRequestStatus,
} from '../lib/liveApi';
import { isEscrowLockedSwap, isRequestOffered } from '../lib/requestStatus';
import { chainTicker, type HashwickChain, type HashwickNetwork } from '../lib/chainConfig';
import { downloadJsonFile } from '../lib/download';
import { hexToBytes, wasmCrypto } from '../lib/wasmCrypto';
import { sha256HexBrowser } from '../lib/sellerVaultStorage';
import { BackButton } from './BackButton';
import { CopyableHash } from './CopyableHash';

interface PurchasesPageProps {
  chain?: HashwickChain;
  network?: HashwickNetwork;
  hasDevWallet: boolean;
  connectedWalletAddress?: string | null;
  onResumeSwap: (swap: StoredBuyerSwap) => void;
  onVaultChange: () => void;
  onRefreshLive: () => Promise<void>;
  onBack: () => void;
}

export const PurchasesPage: React.FC<PurchasesPageProps> = ({
  chain = 'bch',
  network = 'chipnet',
  hasDevWallet: _hasDevWallet,
  connectedWalletAddress = null,
  onResumeSwap,
  onVaultChange,
  onRefreshLive,
  onBack,
}) => {
  const ticker = chainTicker(chain);
  const refundAddressPlaceholder =
    chain === 'kaspa'
      ? network === 'mainnet'
        ? 'kaspa:q...'
        : 'kaspatest:q...'
      : 'bchtest:q... or bitcoincash:q...';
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
  const [recoveringId, setRecoveringId] = useState<string | null>(null);
  const [backupPassword, setBackupPassword] = useState('');
  const [backupBusy, setBackupBusy] = useState<'download' | 'restore' | null>(null);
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
        hashLockHex: swap.hashLockHex,
      });
      if (st) {
        setStatusMap((prev) => ({ ...prev, [swap.id]: st }));
        if (st.claimPending || st.claimTxId) {
          void recoverClaimKey(swap, st);
        }
      } else {
        setError('Chain status endpoint unavailable right now.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingId(null);
    }
  };

  /**
   * A seller claim (mempool or confirmed) is final for the buyer: stop refunds and unwrap the
   * decryption key from the revealed preimage. Reuses the same WASM unwrap path as checkout.
   */
  async function recoverClaimKey(swap: StoredBuyerSwap, status: LiveEscrowStatus) {
    if (swap.status === 'unlocked' || swap.kMasterHex) return;
    if (!(status.claimPending || status.claimTxId || swap.claimTxId)) return;
    setRecoveringId(swap.id);
    try {
      let preimageHex =
        status.preimageHex && /^[0-9a-f]{64}$/i.test(status.preimageHex)
          ? status.preimageHex.toLowerCase()
          : (swap.preimageTHex ?? null);
      if (
        preimageHex &&
        (await sha256HexBrowser(hexToBytes(preimageHex))) !== swap.hashLockHex.toLowerCase()
      ) {
        preimageHex = null;
      }
      const claimTxId = status.claimTxId ?? swap.claimTxId ?? null;
      if (!preimageHex) {
        if (!claimTxId) {
          throw new Error(
            'A seller claim was detected but the claim transaction is not available yet — retry in a moment.',
          );
        }
        preimageHex = await extractPreimageLive({
          claimTxId,
          hashLockHex: swap.hashLockHex,
        });
      }
      const kMasterHex = await wasmCrypto.unwrapKey(
        swap.wrappedKeyHex,
        preimageHex,
        swap.hMasterHex,
      );
      upsertBuyerSwap({
        ...swap,
        status: 'unlocked',
        claimTxId: claimTxId ?? undefined,
        preimageTHex: preimageHex,
        kMasterHex,
        lastNote: 'Seller claimed — decryption key recovered',
      });
      reloadVault();
      setError(null);
      setNotice(
        'Seller claimed — your decryption key was recovered. Open the purchase to download your file.',
      );
      void onRefreshLive();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRecoveringId(null);
    }
  }

  const handleClaimRefund = async (swap: StoredBuyerSwap) => {
    setRefundBusyId(swap.id);
    setError(null);
    setNotice(null);
    try {
      // Re-fetch immediately before building: never broadcast a refund into a known claim.
      const preflight = await fetchEscrowStatusLive({
        escrowAddress: swap.escrowAddress,
        fundTxId: swap.fundTxId,
        refundTimeoutBlocks: swap.refundTimeoutBlocks,
        hashLockHex: swap.hashLockHex,
      });
      if (preflight) {
        setStatusMap((prev) => ({ ...prev, [swap.id]: preflight }));
        if (preflight.claimPending || preflight.claimTxId) {
          setError(
            'The seller has already claimed this escrow — the refund was not broadcast. Recovering your decryption key instead.',
          );
          void recoverClaimKey(swap, preflight);
          return;
        }
      }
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
        priceSats: swap.priceSats,
        buyerChangePkhHex: swap.buyerChangePkhHex,
        refundAddress: effectiveRefundAddress,
        fundTxId: swap.fundTxId ?? statusMap[swap.id]?.utxos[0]?.txid,
        requestId: swap.requestId ?? swap.orderId,
        ...(swap.cancelTokenHex ? { cancelToken: swap.cancelTokenHex } : {}),
      });
      // Check if additional UTXOs remain at this escrow before marking fully refunded.
      const remaining = swap.escrowAddress
        ? (await fetchEscrowUtxosLive(swap.escrowAddress).catch(() => [])).filter(
            (u) => u.txid !== res.refundTxId,
          )
        : [];
      if (remaining.length > 0) {
        setNotice(
          `Refund broadcast (${res.refundTxId})! ${remaining.length} more unspent output${remaining.length === 1 ? '' : 's'} remain at this escrow — check status and claim again once eligible.`,
        );
        void handleCheckStatus(swap);
        void onRefreshLive();
        return;
      }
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
      const payload = await exportHashwickReceiptAsync(swap);
      downloadJsonFile(`${swap.listingId}.hashwick-receipt`, payload);
      setNotice(`Saved receipt for "${swap.listingTitle}".`);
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
      const imported = await importHashwickReceiptAsync(text);
      reloadVault();
      setNotice(`Imported receipt for "${imported.listingTitle}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDownloadBackup = async () => {
    setBackupBusy('download');
    setError(null);
    setNotice(null);
    try {
      const { payload, swapCount } = await exportBuyerVaultBackupAsync(backupPassword);
      downloadJsonFile(
        `hashwick-purchases-${new Date().toISOString().slice(0, 10)}.hashwick-backup`,
        payload,
      );
      setNotice(
        `Backup downloaded (${swapCount} purchase${swapCount === 1 ? '' : 's'}). Keep it somewhere safe.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBackupBusy(null);
    }
  };

  const handleRestoreBackup = async (file: File | null) => {
    if (!file) return;
    setBackupBusy('restore');
    setError(null);
    setNotice(null);
    try {
      const text = await file.text();
      const res = await importBuyerVaultBackupAsync(text, backupPassword);
      setVault(res.vault);
      onVaultChange();
      setNotice(
        `Restored ${res.importedCount} purchase${res.importedCount === 1 ? '' : 's'}. Your backup password stays on this device.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBackupBusy(null);
    }
  };

  const handleDelete = async (swap: StoredBuyerSwap) => {
    setError(null);
    if (swap.escrowAddress && swap.status !== 'refunded' && swap.status !== 'unlocked') {
      try {
        const liveUtxos = await fetchEscrowUtxosLive(swap.escrowAddress);
        if (liveUtxos.length > 0) {
          const totalBch = Number(
            (liveUtxos.reduce((sum, u) => sum + u.satoshis, 0) / 1e8).toFixed(8),
          );
          setError(
            `Cannot delete "${swap.listingTitle}": ${totalBch} ${ticker} is still unspent at ${swap.escrowAddress}. Claim your refund first so you don't lose the recovery key.`,
          );
          return;
        }
      } catch {
        setError(
          `Could not verify whether "${swap.listingTitle}" has unspent ${ticker} on-chain. Save a receipt or check status before deleting.`,
        );
        return;
      }
    }
    removeBuyerSwap(swap.id);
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
                  placeholder={refundAddressPlaceholder}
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
                Purchases are saved in this browser automatically. Download an encrypted backup file to keep them safe.
              </p>
            </div>

            <div className="space-y-2">
              <label className="block text-sm font-medium text-[var(--hw-ink-muted)]" htmlFor="backup-password">
                Backup password
              </label>
              <input
                id="backup-password"
                type="password"
                value={backupPassword}
                onChange={(e) => setBackupPassword(e.target.value)}
                placeholder="Choose a password"
                autoComplete="new-password"
                className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-accent)]"
              />
            </div>

            <button
              type="button"
              disabled={backupBusy !== null || !backupPassword.trim()}
              onClick={() => void handleDownloadBackup()}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--hw-accent)] px-4 py-2.5 text-sm font-bold text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-50 cursor-pointer"
            >
              {backupBusy === 'download' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
              Download backup
            </button>

            <label
              className={`w-full inline-flex items-center justify-center gap-2 rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] px-4 py-2.5 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-verified)] cursor-pointer ${backupBusy !== null || !backupPassword.trim() ? 'opacity-50 pointer-events-none' : ''}`}
            >
              {backupBusy === 'restore' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4 text-[var(--hw-verified)]" />}
              Restore backup
              <input
                type="file"
                accept=".hashwick-backup,.json,application/json"
                className="hidden"
                disabled={backupBusy !== null || !backupPassword.trim()}
                onChange={(e) => {
                  void handleRestoreBackup(e.target.files?.[0] ?? null);
                  e.target.value = '';
                }}
              />
            </label>
            <p className="text-sm text-[var(--hw-ink-muted)]">
              Use the same password to unlock a backup. Restoring adds purchases from the file to this browser.
            </p>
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
                const hasEscrowKeys = Boolean(
                  swap.escrowAddress &&
                    swap.buyerPrivKeyHex &&
                    swap.sellerPubKeyHex &&
                    swap.hashLockHex &&
                    swap.status !== 'refunded' &&
                    swap.status !== 'unlocked',
                );
                const isRefundCandidate =
                  hasEscrowKeys &&
                  (isEscrowLockedSwap(swap) ||
                    Boolean(swap.fundTxId) ||
                    Boolean(st && st.utxos.length > 0));
                const unspentSats = st?.utxos.reduce((sum, u) => sum + u.satoshis, 0) ?? 0;
                const claimKnown = Boolean(
                  st?.claimPending || st?.claimTxId || swap.claimTxId,
                );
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
                            {swap.priceBch} {ticker}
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
                          onClick={() => void handleDelete(swap)}
                          className="rounded-xl p-2 border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-warning)] cursor-pointer"
                          title={`Remove from browser list (checks on-chain for unspent ${ticker} first)`}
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
                        Zero {ticker} locked yet — open this swap once the seller seals your offer.
                      </div>
                    )}

                    {st && (
                      <div className="flex flex-wrap items-center justify-between gap-2 font-mono-code text-sm text-[var(--hw-ink-muted)] px-1">
                        <span>
                          {unspentSats > 0
                            ? `Unspent: ${Number((unspentSats / 1e8).toFixed(8))} ${ticker} · `
                            : ''}
                          Confirmations: {st.confirmations} / {swap.refundTimeoutBlocks} blocks
                        </span>
                        <span
                          className={
                            claimKnown
                              ? 'text-[var(--hw-verified)] font-semibold'
                              : st.spent
                                ? 'text-[var(--hw-verified)] font-semibold'
                                : st.canRefund
                                  ? 'text-[var(--hw-warning)] font-semibold'
                                  : 'text-[var(--hw-ink-faint)]'
                          }
                        >
                          {claimKnown
                            ? st?.claimPending
                              ? 'Seller claim detected (pending) — recovering key'
                              : 'Seller claimed — recovering key'
                            : st.spent
                              ? 'Escrow spent on-chain'
                              : unspentSats === 0
                                ? 'No funds locked at this escrow'
                                : st.canRefund
                                  ? 'CSV timeout elapsed — ready to refund'
                                  : `${st.blocksRemaining} blocks until refund`}
                        </span>
                      </div>
                    )}

                    {(hasEscrowKeys || isRefundCandidate) && (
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
                        {isRefundCandidate &&
                          (claimKnown ? (
                            <button
                              onClick={() => {
                                if (st) void recoverClaimKey(swap, st);
                                else void handleCheckStatus(swap);
                              }}
                              disabled={recoveringId === swap.id || swap.status === 'unlocked'}
                              className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-semibold border border-[var(--hw-verified)]/40 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                            >
                              {recoveringId === swap.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <KeyRound className="h-3.5 w-3.5" />
                              )}
                              {recoveringId === swap.id
                                ? 'Recovering Decryption Key…'
                                : 'Recover Decryption Key'}
                            </button>
                          ) : (
                            <button
                              onClick={() => void handleClaimRefund(swap)}
                              disabled={
                                refundBusyId === swap.id || (st ? !st.canRefund : false)
                              }
                              className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-semibold border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              {refundBusyId === swap.id
                                ? 'Signing & Broadcasting Refund…'
                                : 'Claim Unilateral Refund'}
                            </button>
                          ))}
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
