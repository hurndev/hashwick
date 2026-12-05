import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Flag,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import {
  fetchAdminListingsLive,
  fetchDefectReportsLive,
  moderateListingLive,
  type LiveDefectReport,
  type LiveWalletStatus,
  type RemoteSignedListingRow,
} from '../lib/liveApi';
import { CopyableHash } from './CopyableHash';

interface ModerationPageProps {
  walletStatus: LiveWalletStatus | null;
  onRefresh: () => Promise<void>;
  onBack: () => void;
}

type ModerationTab = 'listings' | 'reports';

export const ModerationPage: React.FC<ModerationPageProps> = ({
  walletStatus,
  onRefresh,
  onBack,
}) => {
  const [activeTab, setActiveTab] = useState<ModerationTab>('listings');
  const [adminToken, setAdminToken] = useState('');
  const [listings, setListings] = useState<RemoteSignedListingRow[]>([]);
  const [reports, setReports] = useState<LiveDefectReport[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyListingId, setBusyListingId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [nextReports, nextListings] = await Promise.all([
        fetchDefectReportsLive(),
        walletStatus || adminToken.trim()
          ? fetchAdminListingsLive(adminToken.trim() || undefined).catch(() => [])
          : Promise.resolve([]),
      ]);
      setReports(nextReports);
      setListings(nextListings);
    } finally {
      setLoading(false);
    }
  }, [adminToken, walletStatus]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleModerate = async (
    listingId: string,
    approvalStatus: 'pending' | 'approved' | 'rejected',
  ) => {
    setBusyListingId(listingId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await moderateListingLive(listingId, approvalStatus, adminToken.trim() || undefined);
      setStatusMessage(`Listing "${listingId}" marked as ${approvalStatus}.`);
      await Promise.all([onRefresh(), loadData()]);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyListingId(null);
    }
  };

  const pendingCount = listings.filter((listing) => listing.approvalStatus === 'pending').length;

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[var(--hw-border)] pb-6">
        <div className="space-y-3">
          <button
            onClick={onBack}
            className="inline-flex items-center gap-2 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3.5 py-2 text-sm font-medium text-[var(--hw-ink)] transition-colors hover:border-[var(--hw-border-strong)] cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
            Back
          </button>
          <div>
            <h1 className="font-wordmark text-2xl font-bold tracking-[-0.025em] text-[var(--hw-ink)] sm:text-3xl">
              Moderation
            </h1>
            <p className="mt-1 text-sm text-[var(--hw-ink-muted)] sm:text-base">
              Review listings and buyer defect reports.
            </p>
          </div>
        </div>
        <button
          onClick={() => void loadData()}
          className="rounded-xl p-2.5 text-[var(--hw-ink-muted)] transition-colors hover:bg-[var(--hw-surface-subtle)] hover:text-[var(--hw-ink)] cursor-pointer"
          aria-label="Refresh moderation data"
          title="Refresh"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        <button
          onClick={() => setActiveTab('listings')}
          className={`inline-flex items-center gap-2 whitespace-nowrap rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors cursor-pointer ${
            activeTab === 'listings'
              ? 'bg-[var(--hw-ink)] text-[var(--hw-surface)]'
              : 'border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)]'
          }`}
        >
          Listing queue
          {pendingCount > 0 && (
            <span className="rounded-full bg-[var(--hw-lime)] px-1.5 py-0.5 text-sm font-bold leading-none text-[var(--hw-lime-fg)]">
              {pendingCount}
            </span>
          )}
        </button>
        <button
          onClick={() => setActiveTab('reports')}
          className={`inline-flex items-center gap-2 whitespace-nowrap rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors cursor-pointer ${
            activeTab === 'reports'
              ? 'bg-[var(--hw-ink)] text-[var(--hw-surface)]'
              : 'border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)]'
          }`}
        >
          Defect reports
          {reports.length > 0 && (
            <span className="rounded-full bg-[var(--hw-surface-subtle)] px-1.5 py-0.5 text-sm font-bold leading-none text-[var(--hw-ink)]">
              {reports.length}
            </span>
          )}
        </button>
      </div>

      {statusMessage && (
        <div className="rounded-xl border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)] px-4 py-3 font-mono-code text-sm break-all text-[var(--hw-verified)]">
          {statusMessage}
        </div>
      )}
      {errorMessage && (
        <div className="rounded-xl border border-[var(--hw-warning)]/30 bg-[var(--hw-warning-soft)] px-4 py-3 text-sm text-[var(--hw-warning)]">
          {errorMessage}
        </div>
      )}

      {activeTab === 'listings' && (
        <div className="space-y-4">
          {!walletStatus && (
            <div className="max-w-xl space-y-2.5 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5">
              <label className="block text-sm font-semibold text-[var(--hw-ink)]">
                Storefront admin token
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  type="password"
                  value={adminToken}
                  onChange={(event) => setAdminToken(event.target.value)}
                  placeholder="Paste HASHWICK_ADMIN_TOKEN"
                  className="hw-input min-w-0 flex-1 rounded-xl px-3.5 py-2 font-mono-code text-sm"
                />
                <button
                  onClick={() => void loadData()}
                  className="rounded-xl bg-[var(--hw-accent)] px-4 py-2 text-sm font-bold text-[var(--hw-accent-fg)] cursor-pointer"
                >
                  Load listings
                </button>
              </div>
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-[var(--hw-ink-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading listings…
            </div>
          ) : listings.length === 0 ? (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 text-center text-sm text-[var(--hw-ink-muted)]">
              No listings found. Start the local stack or enter a storefront admin token.
            </div>
          ) : (
            <div className="space-y-3">
              {listings.map((row) => (
                <div
                  key={row.listingId}
                  className="flex flex-col justify-between gap-4 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:flex-row sm:items-center"
                >
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-base font-bold text-[var(--hw-ink)]">
                        {row.signedListing.body.title}
                      </span>
                      <span
                        className={`rounded-full px-2.5 py-0.5 font-mono-code text-sm font-semibold ${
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
                        <span className="inline-flex items-center gap-1 rounded-full bg-[var(--hw-warning-soft)] px-2.5 py-0.5 font-mono-code text-sm text-[var(--hw-warning)]">
                          <AlertTriangle className="h-3 w-3" />
                          {row.defectReportCount} report{row.defectReportCount === 1 ? '' : 's'}
                        </span>
                      )}
                    </div>
                    <div className="truncate font-mono-code text-sm text-[var(--hw-ink-faint)]">
                      {row.listingId} · rev {row.revision} · fee {row.feePaidSats} sats ·{' '}
                      {row.signedListing.body.fulfillment.mode}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {row.approvalStatus !== 'approved' && (
                      <button
                        onClick={() => void handleModerate(row.listingId, 'approved')}
                        disabled={busyListingId === row.listingId}
                        className="rounded-xl bg-[var(--hw-verified)] px-3.5 py-2 text-sm font-bold text-[#09090d] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                      >
                        Approve
                      </button>
                    )}
                    {row.approvalStatus !== 'pending' && (
                      <button
                        onClick={() => void handleModerate(row.listingId, 'pending')}
                        disabled={busyListingId === row.listingId}
                        className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] cursor-pointer"
                      >
                        Hold
                      </button>
                    )}
                    {row.approvalStatus !== 'rejected' && (
                      <button
                        onClick={() => void handleModerate(row.listingId, 'rejected')}
                        disabled={busyListingId === row.listingId}
                        className="rounded-xl border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-warning)] hover:opacity-90 cursor-pointer"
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

      {activeTab === 'reports' && (
        <div className="space-y-4">
          {reports.length === 0 ? (
            <div className="space-y-2 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 text-center">
              <ShieldCheck className="mx-auto h-6 w-6 text-[var(--hw-verified)]" />
              <p className="text-sm font-semibold text-[var(--hw-ink)]">No defect reports filed</p>
              <p className="mx-auto max-w-md text-sm text-[var(--hw-ink-muted)]">
                Only buyers with a funded escrow can submit signed reports.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {reports.map((report) => (
                <div
                  key={`${report.escrowTxId}:${report.escrowVout}`}
                  className="space-y-3 rounded-2xl border border-[var(--hw-warning)]/30 bg-[var(--hw-surface)] p-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Flag className="h-4 w-4 shrink-0 text-[var(--hw-warning)]" />
                      <span className="text-sm font-bold text-[var(--hw-ink)]">
                        {report.listingId}
                      </span>
                      <span className="rounded-full bg-[var(--hw-warning-soft)] px-2.5 py-0.5 font-mono-code text-sm font-semibold text-[var(--hw-warning)]">
                        {report.reason}
                      </span>
                    </div>
                    <button
                      onClick={() => void handleModerate(report.listingId, 'rejected')}
                      disabled={busyListingId === report.listingId}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-warning)] hover:opacity-90 cursor-pointer"
                    >
                      <ShieldAlert className="h-3.5 w-3.5" />
                      Reject listing
                    </button>
                  </div>
                  <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                    {report.details}
                  </p>
                  <div className="space-y-1 pt-1">
                    <CopyableHash label="Escrow tx:" value={report.escrowTxId} />
                    <CopyableHash label="Buyer pubkey:" value={report.buyerBchPubkeyHex} />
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
