import React, { useState } from 'react';
import {
  CheckCircle2,
  Hourglass,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Wallet,
  X,
} from 'lucide-react';
import {
  fulfillManualOrderLive,
  type LiveManualOrder,
  type LiveWalletStatus,
} from '../lib/liveApi';

interface SellerDashboardModalProps {
  walletStatus: LiveWalletStatus | null;
  orders: LiveManualOrder[];
  onRefresh: () => Promise<void>;
  onClose: () => void;
}

export const SellerDashboardModal: React.FC<SellerDashboardModalProps> = ({
  walletStatus,
  orders,
  onRefresh,
  onClose,
}) => {
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const pendingOrders = orders.filter((o) => o.status === 'funded');
  const claimedOrders = orders.filter((o) => o.status === 'claimed');

  const handleFulfill = async (orderId: string) => {
    setBusyOrderId(orderId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await fulfillManualOrderLive(orderId);
      setStatusMessage(`Claimed on BCH Chipnet! txid: ${res.claimTxId}`);
      await onRefresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyOrderId(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-[2px] p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl max-h-[88vh] overflow-y-auto rounded-2xl bg-[var(--hw-surface)] border border-[var(--hw-border)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-6 py-4 border-b border-[var(--hw-border)]">
          <div>
            <h2 className="text-base font-bold text-[var(--hw-ink)]">Seller Dashboard</h2>
            <p className="text-xs text-[var(--hw-ink-muted)]">
              Claim pending manual Chipnet escrows &amp; monitor cold payout earnings
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => void onRefresh()}
              className="rounded-lg p-1.5 text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] cursor-pointer"
              title="Refresh live Chipnet state"
            >
              <RefreshCw className="h-4 w-4" />
            </button>
            <button
              onClick={onClose}
              className="rounded-lg p-1.5 text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] cursor-pointer"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="p-6 space-y-6">
          {!walletStatus ? (
            <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface-subtle)] p-5 space-y-2 text-xs text-[var(--hw-ink-muted)]">
              <div className="font-semibold text-[var(--hw-ink)]">
                Live Chipnet backend is not running
              </div>
              <p>
                Start the local BCH Chipnet stack in another terminal to publish real anchored
                listings and claim real Chipnet escrows:
              </p>
              <pre className="rounded-lg bg-[var(--hw-bg)] border border-[var(--hw-border)] p-3 font-mono-code text-[11px] text-[var(--hw-ink)]">
                npm run dev:chipnet
              </pre>
            </div>
          ) : (
            <>
              {/* Live Wallet & Cold Storage Summary */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 space-y-1.5">
                  <div className="flex items-center gap-1.5 text-[11px] font-mono-code text-[var(--hw-ink-faint)] uppercase">
                    <Wallet className="h-3.5 w-3.5 text-[var(--hw-accent)]" />
                    Local Chipnet Wallet (Block {walletStatus.blockHeight})
                  </div>
                  <div className="font-mono-code text-lg font-bold text-[var(--hw-ink)]">
                    {(walletStatus.balanceSats / 1e8).toFixed(6)} tBCH
                  </div>
                  <div className="font-mono-code text-[10px] text-[var(--hw-ink-muted)] truncate">
                    {walletStatus.funderAddress}
                  </div>
                </div>

                <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 space-y-1.5">
                  <div className="flex items-center gap-1.5 text-[11px] font-mono-code text-[var(--hw-ink-faint)] uppercase">
                    <ShieldCheck className="h-3.5 w-3.5 text-[var(--hw-verified)]" />
                    Seller Cold Payout Earnings
                  </div>
                  <div className="font-mono-code text-lg font-bold text-[var(--hw-verified)]">
                    {(walletStatus.coldBalanceSats / 1e8).toFixed(6)} tBCH
                  </div>
                  <div className="font-mono-code text-[10px] text-[var(--hw-ink-muted)] truncate">
                    {walletStatus.sellerColdAddress}
                  </div>
                </div>
              </div>

              <div className="rounded-lg bg-[var(--hw-surface-subtle)] border border-[var(--hw-border)] px-3.5 py-2 font-mono-code text-[11px] text-[var(--hw-ink-muted)] truncate">
                <span className="text-[var(--hw-ink-faint)]">ML-DSA-65 Creator ID: </span>
                <span className="text-[var(--hw-ink)]">{walletStatus.creatorId}</span>
              </div>

              {statusMessage && (
                <div className="rounded-lg bg-[var(--hw-verified-soft)] border border-[var(--hw-verified)]/30 px-4 py-2.5 text-xs font-mono-code text-[var(--hw-verified)] break-all">
                  ✓ {statusMessage}
                </div>
              )}
              {errorMessage && (
                <div className="rounded-lg bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-4 py-2.5 text-xs text-[var(--hw-warning)]">
                  {errorMessage}
                </div>
              )}

              {/* Pending Manual Orders */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                    Pending Manual Orders ({pendingOrders.length})
                  </h3>
                  <span className="text-[11px] text-[var(--hw-ink-faint)]">
                    Claiming releases preimage t on-chain
                  </span>
                </div>

                {pendingOrders.length === 0 ? (
                  <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-5 text-center text-xs text-[var(--hw-ink-muted)]">
                    No pending manual escrows right now. Buy a manual listing (like{' '}
                    <strong className="text-[var(--hw-ink)]">
                      Field Notes on Sovereign Protocols
                    </strong>
                    ) to see it appear here.
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {pendingOrders.map((order) => (
                      <div
                        key={order.orderId}
                        className="rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <div className="space-y-1 min-w-0">
                          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--hw-ink)]">
                            <Hourglass className="h-3.5 w-3.5 text-[var(--hw-warning)] shrink-0" />
                            <span>{order.listingId}</span>
                            <span className="rounded-full px-2 py-0.5 font-mono-code text-[11px] font-bold bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]">
                              {(order.amountSats / 1e8).toFixed(6)} tBCH
                            </span>
                          </div>
                          <div className="font-mono-code text-[10px] text-[var(--hw-ink-faint)] truncate">
                            Escrow tx: {order.escrowTxId}
                          </div>
                        </div>

                        <button
                          onClick={() => void handleFulfill(order.orderId)}
                          disabled={busyOrderId === order.orderId}
                          className="inline-flex items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 disabled:opacity-60 shrink-0 cursor-pointer"
                        >
                          <KeyRound className="h-3.5 w-3.5" />
                          {busyOrderId === order.orderId
                            ? 'Broadcasting claim()…'
                            : 'Claim BCH & Release Key'}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Recently Claimed Orders */}
              {claimedOrders.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                    Fulfilled Manual Orders ({claimedOrders.length})
                  </h3>
                  <div className="space-y-1.5">
                    {claimedOrders.map((order) => (
                      <div
                        key={order.orderId}
                        className="rounded-lg border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 font-medium text-[var(--hw-ink)]">
                            <CheckCircle2 className="h-3.5 w-3.5 text-[var(--hw-verified)] shrink-0" />
                            <span>{order.listingId}</span>
                          </div>
                          <div className="font-mono-code text-[10px] text-[var(--hw-ink-faint)] truncate">
                            Claim tx: {order.claimTxId}
                          </div>
                        </div>
                        <span className="font-mono-code text-xs text-[var(--hw-verified)] shrink-0">
                          +{(order.amountSats / 1e8).toFixed(6)} tBCH
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
