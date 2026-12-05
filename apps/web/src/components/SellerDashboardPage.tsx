import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Archive,
  ArrowLeft,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Hourglass,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Settings,
  ShieldCheck,
  Upload,
  Wallet,
  Zap,
} from 'lucide-react';
import type { BrowserBchNetwork } from '@hashwick/contracts/browser';
import {
  INDEXER_URL,
  toggleOutboundDaemonLive,
  type LivePurchaseRequest,
  type LiveWalletStatus,
  type RemoteSignedListingRow,
} from '../lib/liveApi';
import {
  buildSignedDomainVerification,
  ensureSellerVault,
  exportSellerVaultJson,
  finalizeBrowserListingSubmission,
  importSellerVaultJson,
  loadSellerVault,
  prepareListingRevisionFromBrowserVault,
  updateSellerVaultProfile,
  type BrowserSignedListing,
  type SellerVault,
} from '../lib/sellerVault';
import {
  useSellerAutoFulfilment,
  type SellerFulfilmentEntry,
} from '../lib/useSellerAutoFulfilment';
import { useSellerPresence } from '../lib/useSellerPresence';
import { bchWalletConnector, type ConnectedWalletState } from '../lib/walletConnector';
import {
  notificationsEnabled,
  notificationsSupported,
  notifyOnce,
  requestNotificationPermission,
  setNotificationsEnabled,
} from '../lib/browserNotifications';
import { CopyableHash } from './CopyableHash';

interface SellerDashboardPageProps {
  walletStatus: LiveWalletStatus | null;
  connectedWallet?: ConnectedWalletState | null;
  network?: BrowserBchNetwork;
  requests: LivePurchaseRequest[];
  listingRows: RemoteSignedListingRow[];
  onOpenListing: (listingId: string) => void;
  onOpenWalletConnect?: () => void;
  onOpenPublish: () => void;
  onRefresh: () => Promise<void>;
  onBack: () => void;
}

export const SellerDashboardPage: React.FC<SellerDashboardPageProps> = ({
  walletStatus,
  connectedWallet = null,
  network = 'chipnet',
  requests,
  listingRows,
  onOpenListing,
  onOpenWalletConnect,
  onOpenPublish,
  onRefresh,
  onBack,
}) => {
  const [browserVault, setBrowserVault] = useState<SellerVault | null>(() => loadSellerVault());
  const [vaultSettingsOpen, setVaultSettingsOpen] = useState(false);
  const [vaultInitBusy, setVaultInitBusy] = useState(false);
  const [payoutDraft, setPayoutDraft] = useState(
    () => loadSellerVault()?.payoutAddress || connectedWallet?.address || '',
  );
  const [creatorNameDraft, setCreatorNameDraft] = useState(
    () => loadSellerVault()?.creatorName || '',
  );
  const [domainDraft, setDomainDraft] = useState(() => loadSellerVault()?.verifiedDomain || '');
  const [wellKnownJson, setWellKnownJson] = useState<string | null>(null);
  const [domainBusy, setDomainBusy] = useState(false);
  const [notifyPermission, setNotifyPermission] = useState<NotificationPermission>(() =>
    notificationsSupported() ? Notification.permission : 'denied',
  );
  const [busyDaemonToggle, setBusyDaemonToggle] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [editingListingId, setEditingListingId] = useState<string | null>(null);
  const [revisionDraft, setRevisionDraft] = useState<{
    title: string;
    subtitle: string;
    description: string;
    priceBch: string;
    autoSpeed: 'instant' | 'next-block';
    typicalWaitLabel: string;
  } | null>(null);
  const [revisionBusyId, setRevisionBusyId] = useState<string | null>(null);

  const refreshBrowserVault = useCallback(() => {
    setBrowserVault(loadSellerVault());
  }, []);

  // Filter requests belonging to either this Browser Seller Vault OR the local dev bridge
  const creatorKey = browserVault?.identity.creator_id ?? '';
  const walletCreatorId = walletStatus?.creatorId ?? '';
  const relevantRequests = useMemo(() => {
    const myCreatorIds = new Set<string>();
    if (creatorKey) myCreatorIds.add(creatorKey);
    if (walletCreatorId) myCreatorIds.add(walletCreatorId);
    return myCreatorIds.size > 0
      ? requests.filter((request) => myCreatorIds.has(request.creatorId))
      : requests;
  }, [creatorKey, requests, walletCreatorId]);

  const myListingRows = useMemo(
    () =>
      listingRows.filter(
        (row) => row.creatorId === creatorKey || row.creatorId === walletCreatorId,
      ),
    [creatorKey, listingRows, walletCreatorId],
  );

  // Cancelled requests are never pending work and must not trigger automation.
  const actionableRequests = useMemo(
    () => relevantRequests.filter((request) => request.status !== 'cancelled'),
    [relevantRequests],
  );

  const autoFulfilment = useSellerAutoFulfilment({
    enabled: Boolean(browserVault || walletStatus) && !walletStatus?.outboundDaemonRunning,
    requests: relevantRequests,
    walletStatus,
    network,
    onRefresh,
    onVaultChanged: refreshBrowserVault,
  });
  const sellerPresence = useSellerPresence(
    browserVault,
    Boolean(browserVault) && !walletStatus?.outboundDaemonRunning,
  );

  // New requests arrive immediately; the general app refresh remains a slower fallback.
  useEffect(() => {
    const creatorIds = [...new Set([creatorKey, walletCreatorId].filter(Boolean))];
    if (creatorIds.length === 0) return;
    let refreshTimer: number | undefined;
    const streams = creatorIds.map((id) => {
      const stream = new EventSource(
        `${INDEXER_URL}/api/seller/events?creatorId=${encodeURIComponent(id)}`,
      );
      const refresh = () => {
        window.clearTimeout(refreshTimer);
        refreshTimer = window.setTimeout(() => void onRefresh(), 200);
      };
      stream.addEventListener('request_created', refresh);
      stream.addEventListener('request_funded', refresh);
      return stream;
    });
    return () => {
      window.clearTimeout(refreshTimer);
      streams.forEach((stream) => stream.close());
    };
  }, [creatorKey, onRefresh, walletCreatorId]);

  const pendingOfferRequests = actionableRequests.filter((r) => r.status === 'requested');
  const waitingBuyerPayRequests = actionableRequests.filter((r) => r.status === 'offered');
  const pendingFundedRequests = actionableRequests.filter(
    (r) => r.status === 'funded' || r.status === 'waiting_confirm',
  );
  const claimedRequests = actionableRequests.filter((r) => r.status === 'claimed');

  // Manual-mode alert: one local browser notification per new request while the tab is hidden.
  useEffect(() => {
    for (const request of pendingOfferRequests) {
      notifyOnce({
        key: `seller-request:${request.requestId}`,
        title: 'New Hashwick order',
        body: `A buyer requested "${request.listingId}". Open the Seller Dashboard to fulfil it.`,
        tag: `hashwick-seller-${request.requestId}`,
      });
    }
  }, [pendingOfferRequests]);
  const fulfilmentEntryFor = (
    requestId: string,
    action: 'seal-offer' | 'claim-escrow',
  ): SellerFulfilmentEntry | undefined =>
    autoFulfilment.entries.find(
      (entry) => entry.requestId === requestId && entry.action === action,
    );

  useEffect(() => {
    if (connectedWallet?.address && !payoutDraft.trim()) {
      setPayoutDraft(connectedWallet.address);
    }
  }, [connectedWallet?.address, payoutDraft]);

  const handleCreateBrowserVault = async () => {
    if (!creatorNameDraft.trim()) {
      setErrorMessage('Choose a seller name first.');
      return;
    }
    setVaultInitBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const created = await ensureSellerVault({
        creatorName: creatorNameDraft,
        payoutAddress: payoutDraft || connectedWallet?.address || '',
      });
      setBrowserVault(created);
      setPayoutDraft(created.payoutAddress);
      setCreatorNameDraft(created.creatorName);
      setStatusMessage('Seller identity created. Export a backup from Settings & Backup.');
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
        `Imported Browser Seller Vault (${imported.identity.creator_id}) with ${Object.keys(imported.catalog).length} listing(s).`,
      );
      await onRefresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleNotifications = async () => {
    setErrorMessage(null);
    const nextEnabled = !notificationsEnabled();
    if (nextEnabled) {
      const permission = await requestNotificationPermission();
      setNotifyPermission(permission);
      if (permission !== 'granted') {
        setErrorMessage('Browser notifications were not enabled. Check site permissions.');
        return;
      }
    }
    setNotificationsEnabled(nextEnabled);
    setStatusMessage(
      nextEnabled
        ? 'Browser order notifications enabled for this device.'
        : 'Browser order notifications disabled.',
    );
  };

  const handleGenerateDomainFile = async () => {
    if (!browserVault) return;
    setDomainBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const result = await buildSignedDomainVerification(browserVault, domainDraft);
      setBrowserVault(result.vault);
      setDomainDraft(result.vault.verifiedDomain);
      setWellKnownJson(result.wellKnownJson);
      setStatusMessage(
        `Signed domain verification for ${result.vault.verifiedDomain}. Upload it to https://${result.vault.verifiedDomain}/.well-known/hashwick.json.`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setDomainBusy(false);
    }
  };

  const beginListingEdit = (row: RemoteSignedListingRow) => {
    setErrorMessage(null);
    setStatusMessage(null);
    setEditingListingId(row.listingId);
    setRevisionDraft({
      title: row.signedListing.body.title,
      subtitle: row.signedListing.body.subtitle,
      description: row.signedListing.body.description,
      priceBch: (row.signedListing.body.priceSats / 1e8).toFixed(8).replace(/0+$/, '').replace(/\.$/, ''),
      autoSpeed: row.signedListing.body.fulfillment.mode === 'next-block' ? 'next-block' : 'instant',
      typicalWaitLabel: row.signedListing.body.fulfillment.typicalWaitLabel,
    });
  };

  const submitListingRevision = async (
    row: RemoteSignedListingRow,
    status: 'active' | 'delisted',
    updates?: {
      title?: string;
      subtitle?: string;
      description?: string;
      priceSats?: number;
      autoSpeed?: 'instant' | 'next-block';
      typicalWaitLabel?: string;
    },
  ) => {
    const vault = loadSellerVault();
    if (!vault) {
      setErrorMessage('Import or create a Seller Vault to sign listing revisions.');
      return;
    }
    if (!connectedWallet) {
      onOpenWalletConnect?.();
      setErrorMessage('Connect a BCH wallet to sign and broadcast the revision anchor.');
      return;
    }
    setRevisionBusyId(row.listingId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const prepared = await prepareListingRevisionFromBrowserVault({
        vault,
        current: row.signedListing as unknown as BrowserSignedListing,
        status,
        updates,
      });
      setStatusMessage(`Confirm revision ${prepared.signedListing.body.revision} in ${connectedWallet.walletName}…`);
      const anchored = await bchWalletConnector.anchorListingWithConnectedWallet({
        creatorIdPrefixHex: prepared.creatorIdPrefixHex,
        listingSha256Hex: prepared.listingSha256,
        listingTitle: prepared.signedListing.body.title,
      });
      await finalizeBrowserListingSubmission({
        vault,
        prepared,
        anchorTxHex: anchored.signedTransaction,
        anchorTxId: anchored.txid,
      });
      setEditingListingId(null);
      setRevisionDraft(null);
      setStatusMessage(
        status === 'delisted'
          ? `Listing ${row.listingId} archived (revision ${prepared.signedListing.body.revision}).`
          : `Listing ${row.listingId} updated (revision ${prepared.signedListing.body.revision}).`,
      );
      await onRefresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setRevisionBusyId(null);
    }
  };

  const handleSaveListingRevision = async (row: RemoteSignedListingRow) => {
    if (!revisionDraft) return;
    const priceSats = Math.max(2000, Math.round(Number(revisionDraft.priceBch || '0') * 1e8));
    if (!Number.isFinite(priceSats) || priceSats < 2000) {
      setErrorMessage('Enter a price of at least 0.00002 BCH.');
      return;
    }
    await submitListingRevision(row, 'active', {
      title: revisionDraft.title,
      subtitle: revisionDraft.subtitle,
      description: revisionDraft.description,
      priceSats,
      autoSpeed: revisionDraft.autoSpeed,
      typicalWaitLabel: revisionDraft.typicalWaitLabel,
    });
  };

  const handleArchiveListing = async (row: RemoteSignedListingRow) => {
    await submitListingRevision(row, 'delisted');
  };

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
          : 'Lightweight seller server OFFLINE — this dashboard fulfils orders while it is open.',
      );
      await onRefresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyDaemonToggle(false);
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
              Manage orders, listings, and your seller profile.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => {
              setRefreshing(true);
              void onRefresh().finally(() => setRefreshing(false));
            }}
            className="inline-flex items-center gap-2 rounded-xl p-2.5 text-[var(--hw-ink-muted)] hover:bg-[var(--hw-surface-subtle)] hover:text-[var(--hw-ink)] transition-colors cursor-pointer"
            aria-label="Refresh seller dashboard"
            title="Refresh"
          >
            <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
          <button
            onClick={onOpenPublish}
            className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] transition-colors cursor-pointer"
          >
            <Plus className="h-4 w-4" />
            Add listing
          </button>
        </div>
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
                  <span className="rounded-full px-2.5 py-0.5 font-mono-code text-sm font-medium bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)]">
                    {Object.keys(browserVault.catalog).length} listing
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
                className={`inline-flex items-center justify-center gap-2 rounded-xl px-3.5 py-2 text-sm font-semibold border transition-colors shrink-0 cursor-pointer ${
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
            <form
              className="w-full flex flex-col lg:flex-row lg:items-end gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void handleCreateBrowserVault();
              }}
            >
              <div className="flex-1 space-y-3">
                <div>
                  <div className="text-sm font-bold text-[var(--hw-ink)]">
                    Create your seller identity
                  </div>
                  <p className="mt-0.5 text-sm text-[var(--hw-ink-muted)]">
                    Choose the public name buyers will see.
                  </p>
                </div>
                <div className="max-w-md space-y-1.5">
                  <label
                    htmlFor="seller-name"
                    className="block text-sm font-medium text-[var(--hw-ink-muted)]"
                  >
                    Seller name
                  </label>
                  <input
                    id="seller-name"
                    type="text"
                    value={creatorNameDraft}
                    onChange={(event) => setCreatorNameDraft(event.target.value)}
                    placeholder="Your name or studio"
                    required
                    maxLength={80}
                    autoComplete="nickname"
                    className="hw-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                  />
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="submit"
                  disabled={vaultInitBusy || !creatorNameDraft.trim()}
                  className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer"
                >
                  {vaultInitBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <KeyRound className="h-3.5 w-3.5" />
                  )}
                  Create identity
                </button>
                <label className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2.5 text-sm font-semibold border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer">
                  <Upload className="h-3.5 w-3.5" />
                  Import backup
                  <input
                    type="file"
                    accept="application/json,.json"
                    className="hidden"
                    onChange={(event) => {
                      void handleImportVault(event.target.files?.[0] ?? null);
                      event.target.value = '';
                    }}
                  />
                </label>
              </div>
            </form>
          )}
        </div>

        {browserVault && vaultSettingsOpen && (
          <div className="border-t border-[var(--hw-border)] bg-[var(--hw-bg)]/50 px-5 py-5 space-y-5">
            <form onSubmit={handleSaveVaultProfile} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                    Seller name
                  </label>
                  <input
                    type="text"
                    value={creatorNameDraft}
                    onChange={(e) => setCreatorNameDraft(e.target.value)}
                    required
                    maxLength={80}
                    className="hw-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                      BCH Payout Address
                    </label>
                    {connectedWallet && payoutDraft !== connectedWallet.address && (
                      <button
                        type="button"
                        onClick={() => setPayoutDraft(connectedWallet.address)}
                        className="text-sm text-[var(--hw-accent)] hover:underline cursor-pointer"
                      >
                        Use connected wallet
                      </button>
                    )}
                    {!connectedWallet && onOpenWalletConnect && (
                      <button
                        type="button"
                        onClick={onOpenWalletConnect}
                        className="text-sm text-[var(--hw-accent)] hover:underline cursor-pointer"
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
                    className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3.5 py-2.5 font-mono-code text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                  Verified domain (optional)
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={domainDraft}
                    onChange={(event) => setDomainDraft(event.target.value)}
                    placeholder="example.com"
                    className="hw-input flex-1 rounded-xl px-3.5 py-2.5 font-mono-code text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => void handleGenerateDomainFile()}
                    disabled={domainBusy || !domainDraft.trim()}
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--hw-accent)] px-4 py-2.5 text-sm font-bold text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer shrink-0"
                  >
                    {domainBusy ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <ShieldCheck className="h-4 w-4" />
                    )}
                    Sign .well-known file
                  </button>
                </div>
                <p className="text-sm text-[var(--hw-ink-faint)]">
                  Serve the signed JSON at{' '}
                  <code className="font-mono-code">/.well-known/hashwick.json</code>. New listings
                  will claim this domain and creator pages verify it live.
                </p>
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
                    className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-semibold border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer"
                    title="Download your seller keyfile for backup or running an Instant server"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Export Keyfile
                  </button>
                  <label className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-semibold border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer">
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
                  className="rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] cursor-pointer"
                >
                  Save Changes
                </button>
              </div>
            </form>

            {wellKnownJson && (
              <div className="space-y-2 border-t border-[var(--hw-border)] pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-[var(--hw-ink)]">
                    Upload this signed file
                  </span>
                  <button
                    type="button"
                    onClick={() => void navigator.clipboard.writeText(wellKnownJson)}
                    className="rounded-lg border border-[var(--hw-border)] bg-[var(--hw-bg)] px-2.5 py-1.5 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-accent)] cursor-pointer"
                  >
                    Copy JSON
                  </button>
                </div>
                <pre className="max-h-64 overflow-auto rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 font-mono-code text-sm leading-relaxed text-[var(--hw-ink)]">
                  <code>{wellKnownJson}</code>
                </pre>
              </div>
            )}
          </div>
        )}
      </div>

      {browserVault && !walletStatus?.outboundDaemonRunning && (
        <div className="rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <span
                className={`h-2.5 w-2.5 rounded-full shrink-0 ${
                  sellerPresence.online
                    ? 'bg-[var(--hw-verified)] animate-pulse'
                    : 'bg-[var(--hw-warning)]'
                }`}
              />
              <span className="text-base font-bold text-[var(--hw-ink)]">Instant availability</span>
              <span
                className={`rounded-full px-2.5 py-0.5 text-sm font-semibold ${
                  sellerPresence.online
                    ? 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                    : 'bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]'
                }`}
              >
                {sellerPresence.online
                  ? `Online · ${sellerPresence.listingsUpdated} listing${sellerPresence.listingsUpdated === 1 ? '' : 's'}`
                  : sellerPresence.error
                    ? 'Unavailable'
                    : sellerPresence.advertising
                      ? 'Connecting…'
                      : 'Not advertising'}
              </span>
            </div>
            <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
              {sellerPresence.online
                ? 'Buyers see Instant while this client is ready. Signed heartbeats expire after 45 seconds if the tab closes.'
                : Object.keys(browserVault.catalog).length === 0
                  ? 'Add a listing to offer automatic purchases from this dashboard.'
                  : !browserVault.payoutAddress.trim()
                    ? 'Set a payout address before advertising Instant fulfilment.'
                    : sellerPresence.error
                      ? `Presence error: ${sellerPresence.error}`
                      : 'Connecting this seller client to the storefront…'}
            </p>
          </div>
          <div className="shrink-0 text-sm text-[var(--hw-ink-muted)]">
            Instant refund term: <strong className="text-[var(--hw-ink)]">2 blocks</strong>
          </div>
        </div>
      )}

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
                className={`rounded-full px-2.5 py-0.5 font-mono-code text-sm font-semibold ${
                  walletStatus.outboundDaemonRunning
                    ? 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                    : 'bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]'
                }`}
              >
                {walletStatus.outboundDaemonRunning ? 'Online · Instant' : 'Offline · Dashboard'}
              </span>
            </div>
            <p className="text-sm text-[var(--hw-ink-muted)]">
              Automatically seals offers and claims escrows while online. Turn it off anytime and
              this dashboard fulfils orders while it stays open.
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
            {walletStatus.outboundDaemonRunning ? 'Go Offline (Dashboard)' : 'Start Instant Server'}
          </button>
        </div>
      )}

      {/* Wallet & Cold Storage Overview Cards (when connected) */}
      {walletStatus && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2.5">
            <div className="flex items-center gap-1.5 text-sm font-mono-code text-[var(--hw-ink-faint)] uppercase">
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
            <div className="flex items-center gap-1.5 text-sm font-mono-code text-[var(--hw-ink-faint)] uppercase">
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
            <div className="text-sm font-mono-code text-[var(--hw-ink-faint)] uppercase">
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

      {statusMessage && (
        <div className="rounded-xl bg-[var(--hw-verified-soft)] border border-[var(--hw-verified)]/30 px-4 py-3 text-sm font-mono-code text-[var(--hw-verified)] break-all">
          ✓ {statusMessage}
        </div>
      )}
      {errorMessage && (
        <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-4 py-3 text-sm text-[var(--hw-warning)]">
          {errorMessage}
        </div>
      )}

      {/* Automatic background fulfilment: browser vault (or offline manual bridge) */}
      {(browserVault || walletStatus) && (
        <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-4 py-3.5 sm:px-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2.5">
              <Activity className="h-4 w-4 text-[var(--hw-accent)] shrink-0" />
              <span className="text-sm font-bold text-[var(--hw-ink)]">Background fulfilment</span>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-mono-code text-sm font-semibold ${
                  walletStatus?.outboundDaemonRunning
                    ? 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                    : autoFulfilment.working.length > 0
                      ? 'bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                      : 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    walletStatus?.outboundDaemonRunning || autoFulfilment.working.length > 0
                      ? 'bg-current animate-pulse'
                      : 'bg-current'
                  }`}
                />
                {walletStatus?.outboundDaemonRunning
                  ? 'Seller server online'
                  : autoFulfilment.working.length > 0
                    ? 'Working'
                    : 'Active'}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {notificationsSupported() && (
                <button
                  type="button"
                  onClick={() => void handleToggleNotifications()}
                  disabled={notifyPermission === 'denied' && notificationsEnabled()}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-sm font-semibold border transition-colors cursor-pointer disabled:opacity-60 ${
                    notificationsEnabled()
                      ? 'border-[var(--hw-verified)]/40 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                      : 'border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink-muted)] hover:border-[var(--hw-accent)]'
                  }`}
                  title={
                    notifyPermission === 'denied'
                      ? 'Notifications are blocked in browser settings'
                      : 'Alert me when a buyer request arrives while this tab is hidden'
                  }
                >
                  <Bell className="h-3.5 w-3.5" />
                  {notificationsEnabled() ? 'Alerts on' : 'Enable alerts'}
                </button>
              )}
              <span
                className={`text-sm ${
                  autoFulfilment.errors.length + autoFulfilment.blocked.length > 0
                    ? 'font-semibold text-[var(--hw-warning)]'
                    : 'text-[var(--hw-ink-faint)]'
                }`}
              >
              {autoFulfilment.errors.length + autoFulfilment.blocked.length > 0
                ? `${autoFulfilment.errors.length + autoFulfilment.blocked.length} need attention`
                : autoFulfilment.done.length > 0
                  ? `${autoFulfilment.done.length} completed`
                  : walletStatus?.outboundDaemonRunning
                    ? 'Handled by your seller server'
                    : 'Keep this tab open'}
              </span>
            </div>
          </div>

          {autoFulfilment.working.map((entry) => (
            <div
              key={entry.key}
              className="flex items-start gap-2 text-sm text-[var(--hw-ink)]"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--hw-accent)] shrink-0 mt-0.5" />
              <span className="min-w-0 break-words">
                {entry.message}{' '}
                <span className="font-mono-code text-[var(--hw-ink-faint)]">
                  · {entry.listingId}
                </span>
              </span>
            </div>
          ))}

          {autoFulfilment.done.slice(0, 3).map((entry) => (
            <div
              key={entry.key}
              className="flex items-start gap-2 text-sm text-[var(--hw-verified)]"
            >
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span className="min-w-0 break-words">{entry.message}</span>
            </div>
          ))}

          {autoFulfilment.errors.length + autoFulfilment.blocked.length > 0 && (
            <div className="space-y-2.5 pt-2 border-t border-[var(--hw-border)]">
              {[...autoFulfilment.errors, ...autoFulfilment.blocked].map((entry) => (
                <div
                  key={entry.key}
                  className="flex flex-col sm:flex-row sm:items-start justify-between gap-2"
                >
                  <div className="flex items-start gap-2 min-w-0">
                    <AlertTriangle className="h-3.5 w-3.5 text-[var(--hw-warning)] shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-sm font-semibold text-[var(--hw-warning)]">
                        {entry.action === 'seal-offer' ? 'Offer not sealed' : 'Escrow not claimed'}{' '}
                        · <span className="font-mono-code">{entry.listingId}</span>
                      </div>
                      <div className="text-sm text-[var(--hw-ink-muted)] break-words">
                        {entry.message}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => autoFulfilment.retry(entry)}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)] shrink-0 cursor-pointer self-start"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Retry
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Browser-vault listing management: signed revisions & archive/delist */}
      {browserVault && (
        <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
              Your listings ({myListingRows.length})
            </h2>
            <span className="text-sm text-[var(--hw-ink-muted)]">
              Updates are signed and anchored as free revisions
            </span>
          </div>

          {myListingRows.length === 0 ? (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-5 py-4 text-sm text-[var(--hw-ink-muted)]">
              No active listings yet. Add one to start selling.
            </div>
          ) : (
            <div className="space-y-3">
              {myListingRows.map((row) => {
                const b = row.signedListing.body;
                const editing = editingListingId === row.listingId;
                const busy = revisionBusyId === row.listingId;
                return (
                  <div
                    key={row.listingId}
                    className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 sm:p-5 space-y-3"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <button
                        type="button"
                        onClick={() => onOpenListing(row.listingId)}
                        className="min-w-0 text-left space-y-1 cursor-pointer"
                      >
                        <div className="truncate text-sm font-bold text-[var(--hw-ink)] hover:text-[var(--hw-accent)]">
                          {b.title}
                        </div>
                        <div className="truncate text-sm text-[var(--hw-ink-muted)]">
                          rev {row.revision} · {(b.priceSats / 1e8).toFixed(8).replace(/0+$/, '').replace(/\.$/, '')} BCH ·{' '}
                          {b.fulfillment.mode}
                        </div>
                      </button>
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            if (editing) {
                              setEditingListingId(null);
                              setRevisionDraft(null);
                            } else {
                              beginListingEdit(row);
                            }
                          }}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-accent)] cursor-pointer"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          {editing ? 'Cancel edit' : 'Edit'}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleArchiveListing(row)}
                          disabled={busy || !connectedWallet}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-warning)] disabled:opacity-50 cursor-pointer"
                        >
                          <Archive className="h-3.5 w-3.5" />
                          Archive
                        </button>
                      </div>
                    </div>

                    {editing && revisionDraft && (
                      <form
                        onSubmit={(event) => {
                          event.preventDefault();
                          void handleSaveListingRevision(row);
                        }}
                        className="space-y-3 border-t border-[var(--hw-border)] pt-3"
                      >
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <input
                            type="text"
                            value={revisionDraft.title}
                            onChange={(event) =>
                              setRevisionDraft((draft) =>
                                draft ? { ...draft, title: event.target.value } : draft,
                              )
                            }
                            required
                            maxLength={120}
                            placeholder="Title"
                            className="hw-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                          />
                          <input
                            type="text"
                            value={revisionDraft.priceBch}
                            onChange={(event) =>
                              setRevisionDraft((draft) =>
                                draft ? { ...draft, priceBch: event.target.value } : draft,
                              )
                            }
                            required
                            placeholder="Price in BCH"
                            className="hw-input w-full rounded-xl px-3.5 py-2.5 font-mono-code text-sm"
                          />
                        </div>
                        <input
                          type="text"
                          value={revisionDraft.subtitle}
                          onChange={(event) =>
                            setRevisionDraft((draft) =>
                              draft ? { ...draft, subtitle: event.target.value } : draft,
                            )
                          }
                          maxLength={180}
                          placeholder="Subtitle"
                          className="hw-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                        />
                        <textarea
                          rows={3}
                          value={revisionDraft.description}
                          onChange={(event) =>
                            setRevisionDraft((draft) =>
                              draft ? { ...draft, description: event.target.value } : draft,
                            )
                          }
                          placeholder="Description"
                          className="hw-input w-full rounded-xl px-3.5 py-2.5 text-sm resize-y"
                        />
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <select
                            value={revisionDraft.autoSpeed}
                            onChange={(event) =>
                              setRevisionDraft((draft) =>
                                draft
                                  ? {
                                      ...draft,
                                      autoSpeed: event.target.value as 'instant' | 'next-block',
                                    }
                                  : draft,
                              )
                            }
                            className="hw-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                          >
                            <option value="instant">Instant (2-block refund)</option>
                            <option value="next-block">Next block</option>
                          </select>
                          <select
                            value={revisionDraft.typicalWaitLabel}
                            onChange={(event) =>
                              setRevisionDraft((draft) =>
                                draft
                                  ? { ...draft, typicalWaitLabel: event.target.value }
                                  : draft,
                              )
                            }
                            className="hw-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                          >
                            <option value="~2 hours">Manual usually ~2 hours</option>
                            <option value="~6 hours">Manual usually ~6 hours</option>
                            <option value="~12 hours">Manual usually ~12 hours</option>
                            <option value="~24 hours">Manual usually ~24 hours</option>
                          </select>
                        </div>
                        <div className="flex flex-wrap items-center gap-2.5">
                          <button
                            type="submit"
                            disabled={busy || !connectedWallet}
                            className="inline-flex items-center gap-2 rounded-xl bg-[var(--hw-accent)] px-4 py-2.5 text-sm font-bold text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer"
                          >
                            {busy ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : (
                              <CheckCircle2 className="h-4 w-4" />
                            )}
                            {busy ? 'Signing revision…' : 'Sign & anchor revision'}
                          </button>
                          {!connectedWallet && (
                            <span className="text-sm text-[var(--hw-warning)]">
                              Connect a BCH wallet to broadcast the revision anchor.
                            </span>
                          )}
                        </div>
                      </form>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 1: Blind PQ Mailbox Requests & Funded Escrows */}
      {(walletStatus || browserVault) && (
        <div className="space-y-8">
            {/* Step 1: Incoming Offer Requests */}
            <section className="space-y-3">
              <h2 className="text-sm font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
                Incoming requests ({pendingOfferRequests.length})
              </h2>

              {pendingOfferRequests.length === 0 ? (
                <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-5 py-4 text-sm text-[var(--hw-ink-muted)]">
                  No incoming requests.
                </div>
              ) : (
                <div className="space-y-3">
                  {pendingOfferRequests.map((req) => {
                    const entry = fulfilmentEntryFor(req.requestId, 'seal-offer');
                    const needsAttention =
                      entry?.phase === 'error' || entry?.phase === 'blocked';
                    return (
                      <div
                        key={req.requestId}
                        className="rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                      >
                        <div className="space-y-1.5 min-w-0">
                          <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
                            <Hourglass className="h-4 w-4 text-[var(--hw-warning)] shrink-0" />
                            <span className="truncate">{req.listingId}</span>
                            <span className="rounded-full bg-[var(--hw-surface-subtle)] px-2.5 py-0.5 text-sm font-semibold text-[var(--hw-ink-muted)]">
                              {req.purchaseMode === 'instant' ? 'Instant · 2-block refund' : 'Manual'}
                            </span>
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono-code text-sm font-semibold shrink-0 ${
                                needsAttention
                                  ? 'bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]'
                                  : 'bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                              }`}
                            >
                              {entry?.phase === 'working' ? (
                                <>
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                  Sealing offer…
                                </>
                              ) : needsAttention ? (
                                <>
                                  <AlertTriangle className="h-3 w-3" />
                                  Needs attention
                                </>
                              ) : (
                                <>
                                  <Zap className="h-3 w-3" />
                                  Auto-sealing
                                </>
                              )}
                            </span>
                          </div>
                          <CopyableHash
                            label="Buyer ML-KEM-768 key:"
                            value={req.buyerKemPubkeyHex}
                            head={14}
                            tail={8}
                          />
                        </div>

                        <span className="text-sm text-[var(--hw-ink-faint)] shrink-0">
                          {entry?.phase === 'working'
                            ? 'No action needed'
                            : 'Fulfils in the background'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Step 2: Funded Escrows */}
            <section className="space-y-3">
              <h2 className="text-sm font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
                Funded escrows ({pendingFundedRequests.length})
              </h2>

              {pendingFundedRequests.length === 0 ? (
                <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-5 py-4 text-sm text-[var(--hw-ink-muted)]">
                  No funded escrows.
                  {waitingBuyerPayRequests.length > 0 &&
                    ` ${waitingBuyerPayRequests.length} offer${waitingBuyerPayRequests.length === 1 ? '' : 's'} awaiting payment.`}
                </div>
              ) : (
                <div className="space-y-3">
                  {pendingFundedRequests.map((req) => {
                    const entry = fulfilmentEntryFor(req.requestId, 'claim-escrow');
                    const needsAttention =
                      entry?.phase === 'error' || entry?.phase === 'blocked';
                    return (
                      <div
                        key={req.requestId}
                        className="rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                      >
                        <div className="space-y-1.5 min-w-0">
                          <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
                            <KeyRound className="h-4 w-4 text-[var(--hw-verified)] shrink-0" />
                            <span className="truncate">{req.listingId}</span>
                            {req.amountSats != null && (
                              <span className="rounded-full px-2.5 py-0.5 font-mono-code text-sm font-bold bg-[var(--hw-lime)] text-[var(--hw-lime-fg)] shrink-0">
                                {(req.amountSats / 1e8).toFixed(6)} BCH
                              </span>
                            )}
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono-code text-sm font-semibold shrink-0 ${
                                needsAttention
                                  ? 'bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]'
                                  : 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                              }`}
                            >
                              {entry?.phase === 'working' ? (
                                <>
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                  Claiming…
                                </>
                              ) : needsAttention ? (
                                <>
                                  <AlertTriangle className="h-3 w-3" />
                                  Needs attention
                                </>
                              ) : (
                                <>
                                  <Zap className="h-3 w-3" />
                                  Auto-claiming
                                </>
                              )}
                            </span>
                          </div>
                          {req.escrowTxId && (
                            <CopyableHash label="Escrow tx:" value={req.escrowTxId} />
                          )}
                        </div>

                        <span className="text-sm text-[var(--hw-ink-faint)] shrink-0">
                          {entry?.phase === 'working'
                            ? 'Signing & broadcasting'
                            : 'Fulfils in the background'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Step 3: Fulfilled Orders */}
            {claimedRequests.length > 0 && (
              <section className="space-y-3">
                <h2 className="text-sm font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
                  Fulfilled Orders ({claimedRequests.length})
                </h2>
                <div className="space-y-2">
                  {claimedRequests.map((req) => (
                    <div
                      key={req.requestId}
                      className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-5 py-3.5 flex items-center justify-between gap-4 text-sm"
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
        )}

    </div>
  );
};
