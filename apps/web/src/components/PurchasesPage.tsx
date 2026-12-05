import React, { useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  FileKey2,
  Hourglass,
  KeyRound,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Upload,
  Wallet,
} from 'lucide-react';
import {
  exportRecoveryReceiptJson,
  importRecoveryReceiptJson,
  loadBuyerVault,
  removeBuyerSwap,
  setDefaultRefundAddress,
  upsertBuyerSwap,
  type BuyerVault,
  type StoredBuyerSwap,
} from '../lib/buyerVault';
import {
  claimRefundLive,
  fetchEscrowStatusLive,
  type LiveEscrowStatus,
} from '../lib/liveApi';

interface PurchasesPageProps {
  hasDevWallet: boolean;
  onResumeSwap: (swap: StoredBuyerSwap) => void;
  onVaultChange: () => void;
  onRefreshLive: () => Promise<void>;
  onBack: () => void;
}

export const PurchasesPage: React.FC<PurchasesPageProps> = ({
  hasDevWallet,
  onResumeSwap,
  onVaultChange,
  onRefreshLive,
  onBack,
}) => {
  const [vault, setVault] = useState<BuyerVault>(() => loadBuyerVault());
  const [refundAddrDraft, setRefundAddrDraft] = useState(() => loadBuyerVault().defaultRefundAddress);
  const [savedAddrFlash, setSavedAddrFlash] = useState(false);
  const [statusMap, setStatusMap] = useState<Record<string, LiveEscrowStatus>>({});
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [refundBusyId, setRefundBusyId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reloadVault = () => {
    const v = loadBuyerVault();
    setVault(v);
    onVaultChange();
  };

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
      const res = await claimRefundLive({
        buyerPrivateKeyHex: swap.buyerPrivKeyHex,
        sellerPubkeyHex: swap.sellerPubKeyHex,
        hashLockHex: swap.hashLockHex,
        refundTimeoutBlocks: swap.refundTimeoutBlocks,
        refundAddress: vault.defaultRefundAddress || undefined,
        fundTxId: swap.fundTxId,
        orderId: swap.orderId,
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

  const handleExport = (swap: StoredBuyerSwap) => {
    const json = exportRecoveryReceiptJson(swap);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `hashwick-recovery-${swap.listingId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportFile = async (file: File | null) => {
    if (!file) return;
    setError(null);
    setNotice(null);
    try {
      const text = await file.text();
      const imported = importRecoveryReceiptJson(text);
      reloadVault();
      setNotice(`Imported recovery receipt for "${imported.listingTitle}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = (id: string) => {
    removeBuyerSwap(id);
    reloadVault();
  };

  const copyAddr = (id: string, value: string) => {
    navigator.clipboard?.writeText(value).catch(() => {});
    setCopiedId(id);
    window.setTimeout(() => setCopiedId(null), 1500);
  };

  const unlockedCount = vault.swaps.filter((s) => s.status === 'unlocked').length;
  const activeEscrowCount = vault.swaps.filter(
    (s) => s.status === 'waiting_confirm' || s.status === 'settling',
  ).length;

  const statusBadge = (status: StoredBuyerSwap['status']) => {
    switch (status) {
      case 'unlocked':
        return (
          <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-mono-code font-semibold bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]">
            <KeyRound className="h-3 w-3" />
            Unlocked
          </span>
        );
      case 'waiting_confirm':
        return (
          <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-mono-code font-semibold bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]">
            <Clock className="h-3 w-3" />
            Waiting 1-Conf
          </span>
        );
      case 'settling':
        return (
          <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-mono-code font-semibold bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]">
            <Hourglass className="h-3 w-3" />
            In Escrow
          </span>
        );
      case 'refunded':
        return (
          <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-mono-code font-semibold bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)]">
            <RotateCcw className="h-3 w-3" />
            Refunded
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-mono-code font-semibold bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)]">
            Awaiting Payment
          </span>
        );
    }
  };

  return (
    <div className="space-y-8">
      {/* Page Top Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 pb-6 border-b border-[var(--hw-border)]">
        <div className="space-y-2">
          <button
            onClick={onBack}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] transition-colors cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to Marketplace
          </button>
          <h1 className="font-wordmark text-2xl sm:text-3xl font-bold tracking-[-0.025em] text-[var(--hw-ink)]">
            My Purchases &amp; Buyer Vault
          </h1>
          <p className="text-sm text-[var(--hw-ink-muted)]">
            Self-custodial browser refund keys, active BCH escrows, and decrypted file downloads.
          </p>
        </div>

        <label
          className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
          title="Import a previously saved Hashwick JSON recovery receipt"
        >
          <Upload className="h-3.5 w-3.5 text-[var(--hw-accent)]" />
          Import Recovery Receipt (.json)
          <input
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              void handleImportFile(e.target.files?.[0] ?? null);
              e.target.value = '';
            }}
          />
        </label>
      </div>

      {notice && (
        <div className="rounded-xl bg-[var(--hw-verified-soft)] border border-[var(--hw-verified)]/30 px-4 py-3 text-xs font-mono-code text-[var(--hw-verified)] break-all">
          ✓ {notice}
        </div>
      )}
      {error && (
        <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-4 py-3 text-xs text-[var(--hw-warning)]">
          {error}
        </div>
      )}

      {/* Spacious 2-Column Page Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        {/* Left Sidebar: Browser Vault Settings & Summary */}
        <div className="lg:col-span-4 space-y-5 lg:sticky lg:top-24">
          <div className="grid grid-cols-2 gap-3">
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-4">
              <div className="text-[11px] font-mono-code uppercase text-[var(--hw-ink-faint)]">
                Unlocked
              </div>
              <div className="mt-1 font-mono-code text-2xl font-bold text-[var(--hw-verified)]">
                {unlockedCount}
              </div>
            </div>
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-4">
              <div className="text-[11px] font-mono-code uppercase text-[var(--hw-ink-faint)]">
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
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
                <ShieldCheck className="h-4 w-4 text-[var(--hw-verified)]" />
                Browser Self-Custody Vault
              </div>
              <p className="font-mono-code text-[11px] text-[var(--hw-ink-faint)]">
                Seed ID: {vault.seedHex.slice(0, 14)}…
              </p>
            </div>

            <p className="text-xs leading-relaxed text-[var(--hw-ink-muted)]">
              Every checkout derives a fresh secp256k1 ephemeral refund key right inside your
              browser. Set your own BCH address below for unilateral timeout refunds.
            </p>

            <div className="space-y-2">
              <label className="block text-xs font-medium text-[var(--hw-ink-muted)]">
                Default Refund BCH Address
              </label>
              <div className="relative">
                <Wallet className="h-3.5 w-3.5 text-[var(--hw-ink-faint)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={refundAddrDraft}
                  onChange={(e) => setRefundAddrDraft(e.target.value)}
                  placeholder="bchtest:q... or bitcoincash:q..."
                  className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] pl-9 pr-3 py-2.5 font-mono-code text-xs text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-accent)]"
                />
              </div>
              <button
                type="submit"
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] transition-colors cursor-pointer"
              >
                {savedAddrFlash ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Saved to Browser Vault
                  </>
                ) : (
                  'Save Default Refund Address'
                )}
              </button>
            </div>
          </form>
        </div>

        {/* Main Column: Saved Swaps */}
        <div className="lg:col-span-8 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
              Saved Swaps ({vault.swaps.length})
            </h2>
            <span className="text-xs text-[var(--hw-ink-faint)]">
              Export JSON receipts for long-term cold backup
            </span>
          </div>

          {vault.swaps.length === 0 ? (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-12 text-center space-y-3">
              <p className="text-base font-semibold text-[var(--hw-ink)]">No purchases yet</p>
              <p className="text-xs sm:text-sm text-[var(--hw-ink-muted)] max-w-md mx-auto">
                Whenever you start a live BCH escrow checkout, your ephemeral refund key and
                recovery state are automatically saved here so you can resume or claim refunds
                anytime.
              </p>
              <button
                onClick={onBack}
                className="mt-2 inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] cursor-pointer"
              >
                Browse Marketplace
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              {vault.swaps.map((swap) => {
                const st = statusMap[swap.id];
                const isRefundCandidate =
                  (swap.status === 'settling' || swap.status === 'waiting_confirm') &&
                  Boolean(swap.fundTxId);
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
                          {statusBadge(swap.status)}
                        </div>
                        <div className="text-xs text-[var(--hw-ink-muted)]">
                          {swap.creatorName} ·{' '}
                          <span className="font-mono-code font-semibold text-[var(--hw-ink)]">
                            {swap.priceBch} BCH
                          </span>{' '}
                          · {swap.fileSize} · {new Date(swap.updatedAt).toLocaleString()}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          onClick={() => onResumeSwap(swap)}
                          className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] cursor-pointer"
                        >
                          {swap.status === 'unlocked' ? 'Open Download' : 'Open Swap'}
                          <ArrowUpRight className="h-3.5 w-3.5" />
                        </button>
                        <button
                          onClick={() => handleExport(swap)}
                          className="rounded-xl p-2 border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer"
                          title="Export Recovery Receipt (.json)"
                        >
                          <FileKey2 className="h-4 w-4" />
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

                    <div className="flex items-center gap-2 rounded-xl bg-[var(--hw-bg)] border border-[var(--hw-border)] px-3.5 py-2 font-mono-code text-xs text-[var(--hw-ink-muted)]">
                      <span className="text-[var(--hw-ink-faint)] shrink-0">Escrow:</span>
                      <span className="truncate flex-1 text-[var(--hw-ink)]">
                        {swap.escrowAddress}
                      </span>
                      <button
                        onClick={() => copyAddr(swap.id, swap.escrowAddress)}
                        className="cursor-pointer shrink-0 hover:text-[var(--hw-ink)]"
                        title="Copy escrow address"
                      >
                        {copiedId === swap.id ? (
                          <Check className="h-3.5 w-3.5 text-[var(--hw-verified)]" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>

                    {st && (
                      <div className="flex flex-wrap items-center justify-between gap-2 font-mono-code text-xs text-[var(--hw-ink-muted)] px-1">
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
                              ? 'CSV timeout elapsed — refund ready'
                              : `${st.blocksRemaining} blocks until refund`}
                        </span>
                      </div>
                    )}

                    {isRefundCandidate && (
                      <div className="flex flex-wrap items-center gap-2.5 pt-1">
                        <button
                          onClick={() => void handleCheckStatus(swap)}
                          disabled={checkingId === swap.id}
                          className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-medium border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer"
                        >
                          {checkingId === swap.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <RefreshCw className="h-3.5 w-3.5" />
                          )}
                          Check On-Chain Status
                        </button>
                        {hasDevWallet && (
                          <button
                            onClick={() => void handleClaimRefund(swap)}
                            disabled={refundBusyId === swap.id || (st ? !st.canRefund : false)}
                            className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            {refundBusyId === swap.id
                              ? 'Broadcasting Refund…'
                              : 'Claim Unilateral Refund'}
                          </button>
                        )}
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
