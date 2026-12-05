import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Flag,
  Hourglass,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Wallet,
} from 'lucide-react';
import {
  fetchAdminListingsLive,
  fetchDefectReportsLive,
  fulfillManualOrderLive,
  moderateListingLive,
  type LiveDefectReport,
  type LiveManualOrder,
  type LiveWalletStatus,
  type RemoteSignedListingRow,
} from '../lib/liveApi';

interface SellerDashboardPageProps {
  walletStatus: LiveWalletStatus | null;
  orders: LiveManualOrder[];
  onRefresh: () => Promise<void>;
  onBack: () => void;
}

type DashTab = 'orders' | 'moderation' | 'reports';

export const SellerDashboardPage: React.FC<SellerDashboardPageProps> = ({
  walletStatus,
  orders,
  onRefresh,
  onBack,
}) => {
  const [activeTab, setActiveTab] = useState<DashTab>('orders');
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);
  const [busyModId, setBusyModId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [adminToken, setAdminToken] = useState('');
  const [adminListings, setAdminListings] = useState<RemoteSignedListingRow[]>([]);
  const [reports, setReports] = useState<LiveDefectReport[]>([]);
  const [loadingMod, setLoadingMod] = useState(false);

  const pendingOrders = orders.filter((o) => o.status === 'funded');
  const claimedOrders = orders.filter((o) => o.status === 'claimed');
  const pendingApprovalCount = adminListings.filter((l) => l.approvalStatus === 'pending').length;

  const loadOperatorData = useCallback(async () => {
    setLoadingMod(true);
    try {
      const [reps, rows] = await Promise.all([
        fetchDefectReportsLive(),
        walletStatus || adminToken.trim()
          ? fetchAdminListingsLive(adminToken.trim() || undefined).catch(() => [])
          : Promise.resolve([]),
      ]);
      setReports(reps);
      setAdminListings(rows);
    } finally {
      setLoadingMod(false);
    }
  }, [adminToken, walletStatus]);

  useEffect(() => {
    void loadOperatorData();
  }, [loadOperatorData]);

  const handleFulfill = async (orderId: string) => {
    setBusyOrderId(orderId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await fulfillManualOrderLive(orderId);
      setStatusMessage(`Claimed on BCH! txid: ${res.claimTxId}`);
      await onRefresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyOrderId(null);
    }
  };

  const handleModerate = async (
    listingId: string,
    approvalStatus: 'pending' | 'approved' | 'rejected',
  ) => {
    setBusyModId(listingId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await moderateListingLive(listingId, approvalStatus, adminToken.trim() || undefined);
      setStatusMessage(`Listing "${listingId}" marked as ${approvalStatus}.`);
      await Promise.all([onRefresh(), loadOperatorData()]);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyModId(null);
    }
  };

  return (
    <div className="space-y-8">
      {/* Page Top Header */}
      <div className="flex flex-wrap items-end justify-between gap-4 pb-6 border-b border-[var(--hw-border)]">
        <div className="space-y-2">
          <button
            onClick={onBack}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] transition-colors cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to Marketplace
          </button>
          <h1 className="font-wordmark text-2xl sm:text-3xl font-bold tracking-[-0.025em] text-[var(--hw-ink)]">
            Seller &amp; Storefront Operator
          </h1>
          <p className="text-sm text-[var(--hw-ink-muted)]">
            Claim pending manual escrows, monitor cold storage earnings, moderate submissions, and
            review Proof-of-Purchase defect reports.
          </p>
        </div>

        <button
          onClick={() => {
            void onRefresh();
            void loadOperatorData();
          }}
          className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loadingMod ? 'animate-spin' : ''}`} />
          Refresh State
        </button>
      </div>

      {/* Wallet & Cold Storage Overview Cards (when connected) */}
      {walletStatus && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2">
            <div className="flex items-center gap-1.5 text-[11px] font-mono-code text-[var(--hw-ink-faint)] uppercase">
              <Wallet className="h-3.5 w-3.5 text-[var(--hw-accent)]" />
              Local {walletStatus.network.toUpperCase()} Wallet · Block {walletStatus.blockHeight}
            </div>
            <div className="font-mono-code text-2xl font-bold text-[var(--hw-ink)]">
              {(walletStatus.balanceSats / 1e8).toFixed(6)}{' '}
              {walletStatus.network === 'mainnet' ? 'BCH' : 'tBCH'}
            </div>
            <div className="font-mono-code text-[11px] text-[var(--hw-ink-muted)] truncate">
              {walletStatus.funderAddress}
            </div>
          </div>

          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2">
            <div className="flex items-center gap-1.5 text-[11px] font-mono-code text-[var(--hw-ink-faint)] uppercase">
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--hw-verified)]" />
              Seller Cold Payout Earnings
            </div>
            <div className="font-mono-code text-2xl font-bold text-[var(--hw-verified)]">
              {(walletStatus.coldBalanceSats / 1e8).toFixed(6)}{' '}
              {walletStatus.network === 'mainnet' ? 'BCH' : 'tBCH'}
            </div>
            <div className="font-mono-code text-[11px] text-[var(--hw-ink-muted)] truncate">
              {walletStatus.sellerColdAddress}
            </div>
          </div>

          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2">
            <div className="text-[11px] font-mono-code text-[var(--hw-ink-faint)] uppercase">
              ML-DSA-65 Creator Identity
            </div>
            <div className="font-mono-code text-sm font-semibold text-[var(--hw-ink)] break-all leading-snug">
              {walletStatus.creatorId}
            </div>
            <div className="text-[11px] text-[var(--hw-ink-muted)]">
              0% platform sales cut · hot server never holds earned BCH
            </div>
          </div>
        </div>
      )}

      {/* Segmented Tab Bar */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        {[
          {
            id: 'orders' as DashTab,
            label: 'Manual Orders',
            count: pendingOrders.length,
          },
          {
            id: 'moderation' as DashTab,
            label: 'Moderation Queue',
            count: pendingApprovalCount,
          },
          {
            id: 'reports' as DashTab,
            label: 'PoP Defect Reports',
            count: reports.length,
          },
        ].map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`whitespace-nowrap inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold transition-colors cursor-pointer ${
                active
                  ? 'bg-[var(--hw-ink)] text-[var(--hw-surface)]'
                  : 'border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)]'
              }`}
            >
              {tab.label}
              {tab.count > 0 && (
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${
                    active
                      ? 'bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]'
                      : 'bg-[var(--hw-surface-subtle)] text-[var(--hw-ink)]'
                  }`}
                >
                  {tab.count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {statusMessage && (
        <div className="rounded-xl bg-[var(--hw-verified-soft)] border border-[var(--hw-verified)]/30 px-4 py-3 text-xs font-mono-code text-[var(--hw-verified)] break-all">
          ✓ {statusMessage}
        </div>
      )}
      {errorMessage && (
        <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-4 py-3 text-xs text-[var(--hw-warning)]">
          {errorMessage}
        </div>
      )}

      {/* TAB 1: Manual Orders */}
      {activeTab === 'orders' &&
        (!walletStatus ? (
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-8 space-y-3 text-sm text-[var(--hw-ink-muted)]">
            <div className="font-semibold text-[var(--hw-ink)]">
              Local seller wallet bridge is not running
            </div>
            <p className="text-xs sm:text-sm">
              Start the local BCH stack in another terminal to publish real anchored listings and
              claim manual escrows directly to cold storage:
            </p>
            <pre className="rounded-xl bg-[var(--hw-bg)] border border-[var(--hw-border)] p-4 font-mono-code text-xs text-[var(--hw-ink)]">
              npm run dev:chipnet
            </pre>
          </div>
        ) : (
          <div className="space-y-8">
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
                  Pending Manual Orders ({pendingOrders.length})
                </h2>
                <span className="text-xs text-[var(--hw-ink-faint)]">
                  Claiming reveals preimage t on-chain
                </span>
              </div>

              {pendingOrders.length === 0 ? (
                <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-8 text-center text-xs sm:text-sm text-[var(--hw-ink-muted)]">
                  No pending manual escrows right now. Buy a manual listing (like{' '}
                  <strong className="text-[var(--hw-ink)]">
                    Field Notes on Sovereign Protocols
                  </strong>
                  ) to see it appear here.
                </div>
              ) : (
                <div className="space-y-3">
                  {pendingOrders.map((order) => (
                    <div
                      key={order.orderId}
                      className="rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                    >
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
                          <Hourglass className="h-4 w-4 text-[var(--hw-warning)] shrink-0" />
                          <span className="truncate">{order.listingId}</span>
                          <span className="rounded-full px-2.5 py-0.5 font-mono-code text-xs font-bold bg-[var(--hw-lime)] text-[var(--hw-lime-fg)] shrink-0">
                            {(order.amountSats / 1e8).toFixed(6)} BCH
                          </span>
                        </div>
                        <div className="font-mono-code text-xs text-[var(--hw-ink-faint)] truncate">
                          Escrow tx: {order.escrowTxId}
                        </div>
                      </div>

                      <button
                        onClick={() => void handleFulfill(order.orderId)}
                        disabled={busyOrderId === order.orderId}
                        className="inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-xs font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 disabled:opacity-60 shrink-0 cursor-pointer"
                      >
                        <KeyRound className="h-4 w-4" />
                        {busyOrderId === order.orderId
                          ? 'Broadcasting claim()…'
                          : 'Claim BCH & Release Key'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {claimedOrders.length > 0 && (
              <section className="space-y-3">
                <h2 className="text-xs font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
                  Fulfilled Manual Orders ({claimedOrders.length})
                </h2>
                <div className="space-y-2">
                  {claimedOrders.map((order) => (
                    <div
                      key={order.orderId}
                      className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-5 py-3.5 flex items-center justify-between gap-4 text-xs"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2 font-semibold text-sm text-[var(--hw-ink)]">
                          <CheckCircle2 className="h-4 w-4 text-[var(--hw-verified)] shrink-0" />
                          <span className="truncate">{order.listingId}</span>
                        </div>
                        <div className="font-mono-code text-[11px] text-[var(--hw-ink-faint)] truncate">
                          Claim tx: {order.claimTxId}
                        </div>
                      </div>
                      <span className="font-mono-code text-sm font-semibold text-[var(--hw-verified)] shrink-0">
                        +{(order.amountSats / 1e8).toFixed(6)} BCH
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        ))}

      {/* TAB 2: Moderation Queue */}
      {activeTab === 'moderation' && (
        <div className="space-y-4">
          {!walletStatus && (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2.5 max-w-xl">
              <label className="block text-xs font-semibold text-[var(--hw-ink)]">
                Remote Storefront Admin Token
              </label>
              <div className="flex gap-2">
                <input
                  type="password"
                  value={adminToken}
                  onChange={(e) => setAdminToken(e.target.value)}
                  placeholder="Paste HASHWICK_ADMIN_TOKEN to moderate remote indexer"
                  className="flex-1 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2 font-mono-code text-xs text-[var(--hw-ink)]"
                />
                <button
                  onClick={() => void loadOperatorData()}
                  className="rounded-xl px-4 py-2 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] cursor-pointer"
                >
                  Load
                </button>
              </div>
            </div>
          )}

          {loadingMod ? (
            <div className="py-12 flex items-center justify-center gap-2 text-xs text-[var(--hw-ink-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading storefront listings…
            </div>
          ) : adminListings.length === 0 ? (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 text-center text-sm text-[var(--hw-ink-muted)]">
              No indexed listings found. Start the local stack or provide a storefront admin token.
            </div>
          ) : (
            <div className="space-y-3">
              {adminListings.map((row) => (
                <div
                  key={row.listingId}
                  className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                >
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-base font-bold text-[var(--hw-ink)] truncate">
                        {row.signedListing.body.title}
                      </span>
                      <span
                        className={`rounded-full px-2.5 py-0.5 font-mono-code text-[11px] font-semibold ${
                          row.approvalStatus === 'approved'
                            ? 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                            : row.approvalStatus === 'pending'
                              ? 'bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                              : 'bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]'
                        }`}
                      >
                        {row.approvalStatus}
                      </span>
                      {(row.defectReportCount ?? 0) > 0 && (
                        <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono-code text-[11px] bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]">
                          <AlertTriangle className="h-3 w-3" />
                          {row.defectReportCount} report{row.defectReportCount === 1 ? '' : 's'}
                        </span>
                      )}
                    </div>
                    <div className="font-mono-code text-xs text-[var(--hw-ink-faint)] truncate">
                      {row.listingId} · rev {row.revision} · fee {row.feePaidSats} sats ·{' '}
                      {row.signedListing.body.fulfillment.mode}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {row.approvalStatus !== 'approved' && (
                      <button
                        onClick={() => void handleModerate(row.listingId, 'approved')}
                        disabled={busyModId === row.listingId}
                        className="rounded-xl px-3.5 py-2 text-xs font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                      >
                        Approve
                      </button>
                    )}
                    {row.approvalStatus !== 'pending' && (
                      <button
                        onClick={() => void handleModerate(row.listingId, 'pending')}
                        disabled={busyModId === row.listingId}
                        className="rounded-xl px-3.5 py-2 text-xs font-semibold border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] cursor-pointer"
                      >
                        Hold
                      </button>
                    )}
                    {row.approvalStatus !== 'rejected' && (
                      <button
                        onClick={() => void handleModerate(row.listingId, 'rejected')}
                        disabled={busyModId === row.listingId}
                        className="rounded-xl px-3.5 py-2 text-xs font-semibold border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)] hover:opacity-90 cursor-pointer"
                      >
                        Reject
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: PoP Defect Reports */}
      {activeTab === 'reports' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
              Verified Proof-of-Purchase Defect Reports ({reports.length})
            </h2>
            <span className="text-xs text-[var(--hw-ink-faint)]">
              1 report max per funded escrow tx
            </span>
          </div>

          {reports.length === 0 ? (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 text-center space-y-2">
              <ShieldCheck className="h-6 w-6 text-[var(--hw-verified)] mx-auto" />
              <p className="text-sm font-semibold text-[var(--hw-ink)]">No defect reports filed</p>
              <p className="text-xs text-[var(--hw-ink-muted)] max-w-md mx-auto">
                Only buyers who actually funded an on-chain escrow can sign and submit a defect
                report, preventing review bombing.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {reports.map((rep) => (
                <div
                  key={`${rep.escrowTxId}:${rep.escrowVout}`}
                  className="rounded-2xl border border-[var(--hw-warning)]/30 bg-[var(--hw-surface)] p-5 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Flag className="h-4 w-4 text-[var(--hw-warning)] shrink-0" />
                      <span className="text-sm font-bold text-[var(--hw-ink)]">
                        {rep.listingId}
                      </span>
                      <span className="rounded-full px-2.5 py-0.5 font-mono-code text-[11px] font-semibold bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]">
                        {rep.reason}
                      </span>
                    </div>
                    <button
                      onClick={() => void handleModerate(rep.listingId, 'rejected')}
                      disabled={busyModId === rep.listingId}
                      className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold bg-[var(--hw-warning-soft)] text-[var(--hw-warning)] border border-[var(--hw-warning)]/40 hover:opacity-90 cursor-pointer"
                    >
                      <ShieldAlert className="h-3.5 w-3.5" />
                      Delist / Reject Listing
                    </button>
                  </div>
                  <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                    {rep.details}
                  </p>
                  <div className="font-mono-code text-[11px] text-[var(--hw-ink-faint)] space-y-0.5">
                    <div className="truncate">Escrow tx: {rep.escrowTxId}</div>
                    <div className="truncate">Buyer pubkey: {rep.buyerBchPubkeyHex}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
