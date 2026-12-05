import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Flag,
  Hourglass,
  KeyRound,
  Loader2,
  Power,
  RefreshCw,
  Send,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Upload,
  Wallet,
  Zap,
} from 'lucide-react';
import type { BrowserBchNetwork } from '@hashwick/contracts/browser';
import {
  approveManualRequestLive,
  claimManualRequestLive,
  fetchAdminListingsLive,
  fetchDefectReportsLive,
  moderateListingLive,
  toggleOutboundDaemonLive,
  type LiveDefectReport,
  type LivePurchaseRequest,
  type LiveWalletStatus,
  type RemoteSignedListingRow,
} from '../lib/liveApi';
import {
  approveRequestFromBrowserVault,
  claimRequestFromBrowserVault,
  ensureSellerVault,
  exportSellerVaultJson,
  importSellerVaultJson,
  loadSellerVault,
  updateSellerVaultProfile,
  type SellerVault,
} from '../lib/sellerVault';
import type { ConnectedWalletState } from '../lib/walletConnector';
import { CopyableHash } from './CopyableHash';

interface SellerDashboardPageProps {
  walletStatus: LiveWalletStatus | null;
  connectedWallet?: ConnectedWalletState | null;
  network?: BrowserBchNetwork;
  requests: LivePurchaseRequest[];
  onOpenWalletConnect?: () => void;
  onRefresh: () => Promise<void>;
  onBack: () => void;
}

type DashTab = 'orders' | 'moderation' | 'reports';

export const SellerDashboardPage: React.FC<SellerDashboardPageProps> = ({
  walletStatus,
  connectedWallet = null,
  network = 'chipnet',
  requests,
  onOpenWalletConnect,
  onRefresh,
  onBack,
}) => {
  const [activeTab, setActiveTab] = useState<DashTab>('orders');
  const [browserVault, setBrowserVault] = useState<SellerVault | null>(() => loadSellerVault());
  const [vaultSettingsOpen, setVaultSettingsOpen] = useState(false);
  const [vaultInitBusy, setVaultInitBusy] = useState(false);
  const [payoutDraft, setPayoutDraft] = useState(
    () => loadSellerVault()?.payoutAddress || connectedWallet?.address || '',
  );
  const [creatorNameDraft, setCreatorNameDraft] = useState(
    () => loadSellerVault()?.creatorName || 'Independent Creator',
  );
  const [busyRequestId, setBusyRequestId] = useState<string | null>(null);
  const [busyDaemonToggle, setBusyDaemonToggle] = useState(false);
  const [busyModId, setBusyModId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [adminToken, setAdminToken] = useState('');
  const [adminListings, setAdminListings] = useState<RemoteSignedListingRow[]>([]);
  const [reports, setReports] = useState<LiveDefectReport[]>([]);
  const [loadingMod, setLoadingMod] = useState(false);

  // Filter requests belonging to either this Browser Seller Vault OR the local dev bridge
  const myCreatorIds = new Set<string>();
  if (browserVault?.identity.creator_id) myCreatorIds.add(browserVault.identity.creator_id);
  if (walletStatus?.creatorId) myCreatorIds.add(walletStatus.creatorId);
  const relevantRequests =
    myCreatorIds.size > 0 ? requests.filter((r) => myCreatorIds.has(r.creatorId)) : requests;

  const pendingOfferRequests = relevantRequests.filter((r) => r.status === 'requested');
  const waitingBuyerPayRequests = relevantRequests.filter((r) => r.status === 'offered');
  const pendingFundedRequests = relevantRequests.filter(
    (r) => r.status === 'funded' || r.status === 'waiting_confirm',
  );
  const claimedRequests = relevantRequests.filter((r) => r.status === 'claimed');
  const actionRequiredCount = pendingOfferRequests.length + pendingFundedRequests.length;
  const pendingApprovalCount = adminListings.filter((l) => l.approvalStatus === 'pending').length;

  useEffect(() => {
    if (connectedWallet?.address && !payoutDraft.trim()) {
      setPayoutDraft(connectedWallet.address);
    }
  }, [connectedWallet?.address, payoutDraft]);

  const handleCreateBrowserVault = async () => {
    setVaultInitBusy(true);
    setErrorMessage(null);
    try {
      const created = await ensureSellerVault({
        creatorName: creatorNameDraft,
        payoutAddress: payoutDraft || connectedWallet?.address || '',
      });
      setBrowserVault(created);
      setPayoutDraft(created.payoutAddress);
      setCreatorNameDraft(created.creatorName);
      setStatusMessage(
        `Browser Seller Vault created (${created.identity.creator_id}). Back it up anytime!`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setVaultInitBusy(false);
    }
  };

  const handleSaveVaultProfile = (e: React.FormEvent) => {
    e.preventDefault();
    if (!browserVault) return;
    const updated = updateSellerVaultProfile({
      creatorName: creatorNameDraft,
      payoutAddress: payoutDraft,
    });
    setBrowserVault(updated);
    setVaultSettingsOpen(false);
    setStatusMessage('Seller profile & payout address saved.');
  };

  const downloadJsonFile = (filename: string, content: string) => {
    const blob = new Blob([content], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportVault = async (file: File | null) => {
    if (!file) return;
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const imported = importSellerVaultJson(await file.text());
      setBrowserVault(imported);
      setPayoutDraft(imported.payoutAddress);
      setCreatorNameDraft(imported.creatorName);
      setStatusMessage(
        `Imported Browser Seller Vault (${imported.identity.creator_id}) with ${Object.keys(imported.catalog).length} release(s).`,
      );
      await onRefresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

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

  const handleToggleOutboundDaemon = async () => {
    if (!walletStatus) return;
    setBusyDaemonToggle(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const nextEnabled = !walletStatus.outboundDaemonRunning;
      const res = await toggleOutboundDaemonLive(nextEnabled);
      setStatusMessage(
        res.outboundDaemonRunning
          ? 'Lightweight seller server ONLINE — listings switched to Instant.'
          : 'Lightweight seller server OFFLINE — listings reverted to Manual approval.',
      );
      await onRefresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyDaemonToggle(false);
    }
  };

  const handleApproveOffer = async (req: LivePurchaseRequest) => {
    setBusyRequestId(req.requestId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const currentVault = loadSellerVault();
      if (currentVault?.catalog[req.listingId]) {
        await approveRequestFromBrowserVault(currentVault, req);
        setBrowserVault(loadSellerVault());
        setStatusMessage(
          `Offer proved in WASM, sealed to buyer's ML-KEM-768 key, and posted from Browser Seller Vault (${req.requestId.slice(0, 8)}…).`,
        );
      } else if (walletStatus) {
        await approveManualRequestLive(req.requestId);
        setStatusMessage(
          `Offer sealed to buyer's ML-KEM-768 key and sent to mailbox (request ${req.requestId.slice(0, 8)}…).`,
        );
      } else {
        throw new Error(
          `Master key (K_master) for "${req.listingId}" is not in your Browser Seller Vault. Import the vault backup used to publish it.`,
        );
      }
      await onRefresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyRequestId(null);
    }
  };

  const handleClaimEscrow = async (req: LivePurchaseRequest) => {
    setBusyRequestId(req.requestId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const currentVault = loadSellerVault();
      const hasBrowserSession = Boolean(
        currentVault &&
          (currentVault.sessions[req.requestId] ||
            Object.values(currentVault.sessions).find(
              (s) =>
                s.offerId === req.offerId ||
                (req.hashLockHex && s.hashLockHex === req.hashLockHex),
            )),
      );
      if (currentVault && hasBrowserSession) {
        const res = await claimRequestFromBrowserVault(currentVault, req, network);
        setStatusMessage(
          `Signed & broadcast claim() from Browser Seller Vault! +${(res.payoutSats / 1e8).toFixed(6)} BCH · txid: ${res.claimTxId}`,
        );
      } else if (walletStatus) {
        const res = await claimManualRequestLive(req.requestId);
        setStatusMessage(`Claimed on BCH! txid: ${res.claimTxId}`);
      } else {
        throw new Error(
          `Preimage for request ${req.requestId.slice(0, 8)}… is not in your Browser Seller Vault.`,
        );
      }
      await onRefresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyRequestId(null);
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
        <div className="space-y-3">
          <button
            onClick={onBack}
            className="inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-medium border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
            Back
          </button>
          <div>
            <h1 className="font-wordmark text-2xl sm:text-3xl font-bold tracking-[-0.025em] text-[var(--hw-ink)]">
              Seller Dashboard
            </h1>
            <p className="mt-1 text-sm sm:text-base text-[var(--hw-ink-muted)]">
              Approve purchase requests, claim funded escrows, and manage your seller profile.
            </p>
          </div>
        </div>

        <button
          onClick={() => {
            void onRefresh();
            void loadOperatorData();
          }}
          className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-medium border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
        >
          <RefreshCw className={`h-4 w-4 ${loadingMod ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {/* Compact Seller Identity Strip + Collapsible Settings */}
      <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] overflow-hidden">
        <div className="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          {browserVault ? (
            <>
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2.5">
                  <ShieldCheck className="h-4 w-4 text-[var(--hw-verified)] shrink-0" />
                  <span className="text-base font-bold text-[var(--hw-ink)] truncate">
                    {browserVault.creatorName}
                  </span>
                  <span className="rounded-full px-2.5 py-0.5 font-mono-code text-xs font-medium bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)]">
                    {Object.keys(browserVault.catalog).length} release
                    {Object.keys(browserVault.catalog).length === 1 ? '' : 's'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <CopyableHash
                    label="ID:"
                    value={browserVault.identity.creator_id}
                    head={10}
                    tail={6}
                  />
                  {browserVault.payoutAddress && (
                    <CopyableHash
                      label="Payout:"
                      value={browserVault.payoutAddress}
                      head={14}
                      tail={6}
                    />
                  )}
                </div>
              </div>

              <button
                type="button"
                onClick={() => setVaultSettingsOpen((o) => !o)}
                className={`inline-flex items-center justify-center gap-2 rounded-xl px-3.5 py-2 text-xs font-semibold border transition-colors shrink-0 cursor-pointer ${
                  vaultSettingsOpen
                    ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                    : 'border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)]'
                }`}
              >
                <Settings className="h-3.5 w-3.5" />
                Settings &amp; Backup
                {vaultSettingsOpen ? (
                  <ChevronUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
              </button>
            </>
          ) : (
            <>
              <div className="space-y-0.5">
                <div className="text-sm font-bold text-[var(--hw-ink)]">
                  No seller identity in this browser yet
                </div>
                <p className="text-sm text-[var(--hw-ink-muted)]">
                  Create one to publish releases and approve orders, or import an existing keyfile.
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={() => void handleCreateBrowserVault()}
                  disabled={vaultInitBusy}
                  className="inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer"
                >
                  {vaultInitBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <KeyRound className="h-3.5 w-3.5" />
                  )}
                  Create Identity
                </button>
                <label className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer">
                  <Upload className="h-3.5 w-3.5" />
                  Import
                  <input
                    type="file"
                    accept="application/json,.json"
                    className="hidden"
                    onChange={(e) => {
                      void handleImportVault(e.target.files?.[0] ?? null);
                      e.target.value = '';
                    }}
                  />
                </label>
              </div>
            </>
          )}
        </div>

        {browserVault && vaultSettingsOpen && (
          <div className="border-t border-[var(--hw-border)] bg-[var(--hw-bg)]/50 px-5 py-5 space-y-5">
            <form onSubmit={handleSaveVaultProfile} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-[var(--hw-ink-muted)]">
                    Creator Name
                  </label>
                  <input
                    type="text"
                    value={creatorNameDraft}
                    onChange={(e) => setCreatorNameDraft(e.target.value)}
                    className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3.5 py-2.5 text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="block text-xs font-medium text-[var(--hw-ink-muted)]">
                      BCH Payout Address
                    </label>
                    {connectedWallet && payoutDraft !== connectedWallet.address && (
                      <button
                        type="button"
                        onClick={() => setPayoutDraft(connectedWallet.address)}
                        className="text-xs text-[var(--hw-accent)] hover:underline cursor-pointer"
                      >
                        Use connected wallet
                      </button>
                    )}
                    {!connectedWallet && onOpenWalletConnect && (
                      <button
                        type="button"
                        onClick={onOpenWalletConnect}
                        className="text-xs text-[var(--hw-accent)] hover:underline cursor-pointer"
                      >
                        Connect wallet
                      </button>
                    )}
                  </div>
                  <input
                    type="text"
                    value={payoutDraft}
                    onChange={(e) => setPayoutDraft(e.target.value)}
                    placeholder="bchtest:q... or bitcoincash:q..."
                    className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3.5 py-2.5 font-mono-code text-xs text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--hw-border)]">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      downloadJsonFile(
                        `hashwick-seller-keyfile-${browserVault.identity.creator_id.slice(0, 10)}.json`,
                        exportSellerVaultJson(browserVault),
                      )
                    }
                    className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer"
                    title="Download your seller keyfile for backup or running an Instant server"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Export Keyfile
                  </button>
                  <label className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer">
                    <Upload className="h-3.5 w-3.5" />
                    Import Keyfile
                    <input
                      type="file"
                      accept="application/json,.json"
                      className="hidden"
                      onChange={(e) => {
                        void handleImportVault(e.target.files?.[0] ?? null);
                        e.target.value = '';
                      }}
                    />
                  </label>
                </div>

                <button
                  type="submit"
                  className="rounded-xl px-4 py-2 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] cursor-pointer"
                >
                  Save Changes
                </button>
              </div>
            </form>
          </div>
        )}
      </div>

      {/* Outbound Lightweight Auto-Server Control Card */}
      {walletStatus && (
        <div className="rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <span
                className={`h-2.5 w-2.5 rounded-full shrink-0 ${
                  walletStatus.outboundDaemonRunning
                    ? 'bg-[var(--hw-verified)] animate-pulse'
                    : 'bg-[var(--hw-ink-faint)]'
                }`}
              />
              <span className="text-base font-bold text-[var(--hw-ink)]">
                Lightweight Seller Server
              </span>
              <span
                className={`rounded-full px-2.5 py-0.5 font-mono-code text-xs font-semibold ${
                  walletStatus.outboundDaemonRunning
                    ? 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                    : 'bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]'
                }`}
              >
                {walletStatus.outboundDaemonRunning ? 'Online · Instant' : 'Offline · Manual'}
              </span>
            </div>
            <p className="text-sm text-[var(--hw-ink-muted)]">
              Automatically seals offers and claims escrows while online. Turn it off anytime and
              your listings fall back to manual approval.
            </p>
          </div>

          <button
            onClick={() => void handleToggleOutboundDaemon()}
            disabled={busyDaemonToggle}
            className={`inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-bold shrink-0 transition-colors cursor-pointer disabled:opacity-60 ${
              walletStatus.outboundDaemonRunning
                ? 'border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-warning)]'
                : 'bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90'
            }`}
          >
            {busyDaemonToggle ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : walletStatus.outboundDaemonRunning ? (
              <Power className="h-4 w-4" />
            ) : (
              <Zap className="h-4 w-4" />
            )}
            {walletStatus.outboundDaemonRunning ? 'Go Offline (Manual)' : 'Start Instant Server'}
          </button>
        </div>
      )}

      {/* Wallet & Cold Storage Overview Cards (when connected) */}
      {walletStatus && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2.5">
            <div className="flex items-center gap-1.5 text-xs font-mono-code text-[var(--hw-ink-faint)] uppercase">
              <Wallet className="h-3.5 w-3.5 text-[var(--hw-accent)]" />
              Dev Wallet
            </div>
            <div className="font-mono-code text-2xl font-bold text-[var(--hw-ink)]">
              {(walletStatus.balanceSats / 1e8).toFixed(6)}{' '}
              {walletStatus.network === 'mainnet' ? 'BCH' : 'tBCH'}
            </div>
            <CopyableHash value={walletStatus.funderAddress} head={14} tail={6} />
          </div>

          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2.5">
            <div className="flex items-center gap-1.5 text-xs font-mono-code text-[var(--hw-ink-faint)] uppercase">
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--hw-verified)]" />
              Cold Payout Earnings
            </div>
            <div className="font-mono-code text-2xl font-bold text-[var(--hw-verified)]">
              {(walletStatus.coldBalanceSats / 1e8).toFixed(6)}{' '}
              {walletStatus.network === 'mainnet' ? 'BCH' : 'tBCH'}
            </div>
            <CopyableHash value={walletStatus.sellerColdAddress} head={14} tail={6} />
          </div>

          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2.5">
            <div className="text-xs font-mono-code text-[var(--hw-ink-faint)] uppercase">
              Creator ID
            </div>
            <div className="pt-1">
              <CopyableHash
                value={walletStatus.creatorId}
                head={12}
                tail={8}
                valueClassName="text-[var(--hw-ink)] font-semibold"
              />
            </div>
          </div>
        </div>
      )}

      {/* Segmented Tab Bar */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        {[
          {
            id: 'orders' as DashTab,
            label: 'Orders & Requests',
            count: actionRequiredCount,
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
              className={`whitespace-nowrap inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors cursor-pointer ${
                active
                  ? 'bg-[var(--hw-ink)] text-[var(--hw-surface)]'
                  : 'border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)]'
              }`}
            >
              {tab.label}
              {tab.count > 0 && (
                <span
                  className={`rounded-full px-1.5 py-0.5 text-xs font-bold leading-none ${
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

      {/* TAB 1: Blind PQ Mailbox Requests & Funded Escrows */}
      {activeTab === 'orders' &&
        (!walletStatus && !browserVault ? (
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-8 space-y-4 text-sm text-[var(--hw-ink-muted)]">
            <div className="font-semibold text-[var(--hw-ink)]">
              Create or import a Browser Seller Vault to manage orders
            </div>
            <p className="text-sm leading-relaxed">
              You don&apos;t need to run a server or CLI to sell on Hashwick. Initialize your
              Browser Seller Vault above to publish listings, approve manual offers, and claim BCH
              escrows directly to your wallet.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <button
                onClick={() => void handleCreateBrowserVault()}
                disabled={vaultInitBusy}
                className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] cursor-pointer"
              >
                <KeyRound className="h-4 w-4" />
                Create Browser Seller Vault
              </button>
              {onOpenWalletConnect && !connectedWallet && (
                <button
                  onClick={onOpenWalletConnect}
                  className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)] cursor-pointer"
                >
                  <Wallet className="h-4 w-4 text-[var(--hw-accent)]" />
                  Connect BCH Wallet
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-8">
            {/* Step 1: Pending Offer Requests */}
            <section className="space-y-3">
              <h2 className="text-xs font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
                1. Pending Offer Requests ({pendingOfferRequests.length})
              </h2>

              {pendingOfferRequests.length === 0 ? (
                <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 text-center text-sm text-[var(--hw-ink-muted)]">
                  No unsealed purchase requests right now. Request a manual listing (like{' '}
                  <strong className="text-[var(--hw-ink)]">
                    Field Notes on Sovereign Protocols
                  </strong>
                  ) or turn off the Instant server above to test manual approval.
                </div>
              ) : (
                <div className="space-y-3">
                  {pendingOfferRequests.map((req) => (
                    <div
                      key={req.requestId}
                      className="rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                    >
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
                          <Hourglass className="h-4 w-4 text-[var(--hw-warning)] shrink-0" />
                          <span className="truncate">{req.listingId}</span>
                          <span className="rounded-full px-2.5 py-0.5 font-mono-code text-xs font-semibold bg-[var(--hw-warning-soft)] text-[var(--hw-warning)] shrink-0">
                            Needs PQ Offer
                          </span>
                        </div>
                        <CopyableHash
                          label="Buyer ML-KEM-768 key:"
                          value={req.buyerKemPubkeyHex}
                          head={14}
                          tail={8}
                        />
                      </div>

                      <button
                        onClick={() => void handleApproveOffer(req)}
                        disabled={busyRequestId === req.requestId}
                        className="inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 shrink-0 cursor-pointer"
                      >
                        <Send className="h-4 w-4" />
                        {busyRequestId === req.requestId
                          ? 'Sealing ML-KEM-768…'
                          : 'Approve & Seal Offer'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Step 2: Funded Escrows Ready to Claim */}
            <section className="space-y-3">
              <h2 className="text-xs font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
                2. Funded Escrows Ready to Claim ({pendingFundedRequests.length})
              </h2>

              {pendingFundedRequests.length === 0 ? (
                <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 text-center text-sm text-[var(--hw-ink-muted)]">
                  No funded escrows waiting for manual claim.
                  {waitingBuyerPayRequests.length > 0 && (
                    <span>
                      {' '}
                      ({waitingBuyerPayRequests.length} sealed offer
                      {waitingBuyerPayRequests.length === 1 ? '' : 's'} waiting for buyer BCH
                      payment.)
                    </span>
                  )}
                </div>
              ) : (
                <div className="space-y-3">
                  {pendingFundedRequests.map((req) => (
                    <div
                      key={req.requestId}
                      className="rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                    >
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
                          <KeyRound className="h-4 w-4 text-[var(--hw-verified)] shrink-0" />
                          <span className="truncate">{req.listingId}</span>
                          {req.amountSats != null && (
                            <span className="rounded-full px-2.5 py-0.5 font-mono-code text-xs font-bold bg-[var(--hw-lime)] text-[var(--hw-lime-fg)] shrink-0">
                              {(req.amountSats / 1e8).toFixed(6)} BCH
                            </span>
                          )}
                        </div>
                        {req.escrowTxId && <CopyableHash label="Escrow tx:" value={req.escrowTxId} />}
                      </div>

                      <button
                        onClick={() => void handleClaimEscrow(req)}
                        disabled={busyRequestId === req.requestId}
                        className="inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-xs font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 disabled:opacity-60 shrink-0 cursor-pointer"
                      >
                        <KeyRound className="h-4 w-4" />
                        {busyRequestId === req.requestId
                          ? 'Signing & Broadcasting…'
                          : 'Claim BCH & Release Key'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Step 3: Fulfilled Orders */}
            {claimedRequests.length > 0 && (
              <section className="space-y-3">
                <h2 className="text-xs font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
                  Fulfilled Orders ({claimedRequests.length})
                </h2>
                <div className="space-y-2">
                  {claimedRequests.map((req) => (
                    <div
                      key={req.requestId}
                      className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-5 py-3.5 flex items-center justify-between gap-4 text-xs"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2 font-semibold text-sm text-[var(--hw-ink)]">
                          <CheckCircle2 className="h-4 w-4 text-[var(--hw-verified)] shrink-0" />
                          <span className="truncate">{req.listingId}</span>
                        </div>
                        {req.claimTxId && <CopyableHash label="Claim tx:" value={req.claimTxId} />}
                      </div>
                      {req.amountSats != null && (
                        <span className="font-mono-code text-sm font-semibold text-[var(--hw-verified)] shrink-0">
                          +{(req.amountSats / 1e8).toFixed(6)} BCH
                        </span>
                      )}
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
                        className={`rounded-full px-2.5 py-0.5 font-mono-code text-xs font-semibold ${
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
                        <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono-code text-xs bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]">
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
          <h2 className="text-xs font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
            Defect Reports ({reports.length})
          </h2>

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
                      <span className="rounded-full px-2.5 py-0.5 font-mono-code text-xs font-semibold bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]">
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
                  <div className="space-y-1 pt-1">
                    <CopyableHash label="Escrow tx:" value={rep.escrowTxId} />
                    <CopyableHash label="Buyer pubkey:" value={rep.buyerBchPubkeyHex} />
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
