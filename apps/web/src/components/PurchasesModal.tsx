import React, { useEffect, useState } from 'react';
import {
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
  X,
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

interface PurchasesModalProps {
  hasDevWallet: boolean;
  onResumeSwap: (swap: StoredBuyerSwap) => void;
  onVaultChange: () => void;
  onRefreshLive: () => Promise<void>;
  onClose: () => void;
}

export const PurchasesModal: React.FC<PurchasesModalProps> = ({
  hasDevWallet,
  onResumeSwap,
  onVaultChange,
  onRefreshLive,
  onClose,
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

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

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

  const statusBadge = (status: StoredBuyerSwap['status']) => {
    switch (status) {
      case 'unlocked':
        return (
          <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-mono-code font-semibold bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]">
            <KeyRound className="h-3 w-3" />
            Unlocked
          </span>
        );
      case 'waiting_confirm':
        return (
          <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-mono-code font-semibold bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]">
            <Clock className="h-3 w-3" />
            Waiting 1-Conf
          </span>
        );
      case 'settling':
        return (
          <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-mono-code font-semibold bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]">
            <Hourglass className="h-3 w-3" />
            In Escrow
          </span>
        );
      case 'refunded':
        return (
          <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-mono-code font-semibold bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)]">
            <RotateCcw className="h-3 w-3" />
            Refunded
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-mono-code font-semibold bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)]">
            Awaiting Payment
          </span>
        );
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/65 backdrop-blur-[2px] p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl max-h-[92vh] sm:max-h-[88vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl bg-[var(--hw-surface)] border border-[var(--hw-border)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sticky top-0 z-10 flex items-center justify-between gap-2 px-5 sm:px-6 py-4 bg-[var(--hw-surface)]/95 backdrop-blur border-b border-[var(--hw-border)]">
          <div>
            <h2 className="text-base font-bold text-[var(--hw-ink)]">
              My Purchases &amp; Buyer Vault
            </h2>
            <p className="text-xs text-[var(--hw-ink-muted)]">
              Browser-held refund keys, active escrows, and decrypted downloads
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label
              className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer"
              title="Import a previously saved Hashwick JSON recovery receipt"
            >
              <Upload className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Import Receipt</span>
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
            <button
              onClick={onClose}
              className="rounded-lg p-1.5 text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] cursor-pointer"
              aria-label="Close purchases modal"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="p-5 sm:p-6 space-y-5">
          {/* Self-Custodial Browser Vault Settings */}
          <form
            onSubmit={handleSaveRefundAddr}
            className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-[var(--hw-ink)]">
                <ShieldCheck className="h-4 w-4 text-[var(--hw-verified)]" />
                Browser Self-Custody Vault
              </div>
              <span className="font-mono-code text-[10px] text-[var(--hw-ink-faint)]">
                Seed ID: {vault.seedHex.slice(0, 12)}… (stored only in this browser)
              </span>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <div className="relative flex-1">
                <Wallet className="h-3.5 w-3.5 text-[var(--hw-ink-faint)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={refundAddrDraft}
                  onChange={(e) => setRefundAddrDraft(e.target.value)}
                  placeholder="Default refund address (bchtest:q... or bitcoincash:q...)"
                  className="w-full rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] pl-8 pr-3 py-2 font-mono-code text-xs text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-accent)]"
                />
              </div>
              <button
                type="submit"
                className="inline-flex items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] cursor-pointer shrink-0"
              >
                {savedAddrFlash ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Saved
                  </>
                ) : (
                  'Save Refund Addr'
                )}
              </button>
            </div>
          </form>

          {notice && (
            <div className="rounded-lg bg-[var(--hw-verified-soft)] border border-[var(--hw-verified)]/30 px-3.5 py-2.5 text-xs font-mono-code text-[var(--hw-verified)] break-all">
              ✓ {notice}
            </div>
          )}
          {error && (
            <div className="rounded-lg bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-3.5 py-2.5 text-xs text-[var(--hw-warning)]">
              {error}
            </div>
          )}

          {/* Swaps List */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                Saved Swaps ({vault.swaps.length})
              </h3>
              <span className="text-[11px] text-[var(--hw-ink-faint)]">
                Export JSON receipts for long-term backup
              </span>
            </div>

            {vault.swaps.length === 0 ? (
              <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-8 text-center space-y-1.5">
                <p className="text-sm font-medium text-[var(--hw-ink)]">No purchases yet</p>
                <p className="text-xs text-[var(--hw-ink-muted)]">
                  Whenever you start a live BCH escrow checkout, your ephemeral refund key and
                  recovery state are automatically saved here.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {vault.swaps.map((swap) => {
                  const st = statusMap[swap.id];
                  const isRefundCandidate =
                    (swap.status === 'settling' || swap.status === 'waiting_confirm') &&
                    Boolean(swap.fundTxId);
                  return (
                    <div
                      key={swap.id}
                      className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 space-y-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold text-[var(--hw-ink)] truncate">
                              {swap.listingTitle}
                            </span>
                            {statusBadge(swap.status)}
                          </div>
                          <div className="text-xs text-[var(--hw-ink-muted)]">
                            {swap.creatorName} ·{' '}
                            <span className="font-mono-code font-semibold text-[var(--hw-ink)]">
                              {swap.priceBch} BCH
                            </span>{' '}
                            · {swap.fileSize}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            onClick={() => onResumeSwap(swap)}
                            className="inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] cursor-pointer"
                          >
                            {swap.status === 'unlocked' ? 'Open Download' : 'Resume'}
                            <ArrowUpRight className="h-3.5 w-3.5" />
                          </button>
                          <button
                            onClick={() => handleExport(swap)}
                            className="rounded-lg p-1.5 border border-[var(--hw-border)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer"
                            title="Export Recovery Receipt (.json)"
                          >
                            <FileKey2 className="h-3.5 w-3.5" />
                          </button>
                          <button
                            onClick={() => handleDelete(swap.id)}
                            className="rounded-lg p-1.5 border border-[var(--hw-border)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-warning)] cursor-pointer"
                            title="Remove from browser list (export recovery key first if funded!)"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 rounded-lg bg-[var(--hw-surface)] border border-[var(--hw-border)] px-2.5 py-1.5 font-mono-code text-[10px] text-[var(--hw-ink-muted)]">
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
                            <Check className="h-3 w-3 text-[var(--hw-verified)]" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                        </button>
                      </div>

                      {st && (
                        <div className="flex flex-wrap items-center justify-between gap-2 font-mono-code text-[10px] text-[var(--hw-ink-muted)]">
                          <span>
                            Confirmations: {st.confirmations} / {swap.refundTimeoutBlocks} blocks
                          </span>
                          <span
                            className={
                              st.spent
                                ? 'text-[var(--hw-verified)]'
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
                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          <button
                            onClick={() => void handleCheckStatus(swap)}
                            disabled={checkingId === swap.id}
                            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer"
                          >
                            {checkingId === swap.id ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <RefreshCw className="h-3 w-3" />
                            )}
                            Check On-Chain Status
                          </button>
                          {hasDevWallet && (
                            <button
                              onClick={() => void handleClaimRefund(swap)}
                              disabled={refundBusyId === swap.id || (st ? !st.canRefund : false)}
                              className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                            >
                              <RotateCcw className="h-3 w-3" />
                              {refundBusyId === swap.id
                                ? 'Refunding…'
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
    </div>
  );
};
