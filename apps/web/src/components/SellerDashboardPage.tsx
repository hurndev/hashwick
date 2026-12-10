import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Archive,
  CheckCircle2,
  Filter,
  Hourglass,
  Loader2,
  Pause,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Wallet,
  X,
  Zap,
} from 'lucide-react';
import type { BrowserBchNetwork } from '@hashwick/contracts/browser';
import { isValidHdXpub } from '@hashwick/contracts/browser';
import { chainTicker, type HashwickChain, type HashwickNetwork } from '../lib/chainConfig';
import {
  formatInactivityDuration,
  REFUND_TIMEOUT_OPTIONS,
} from '../lib/format';
import {
  fetchCreatorDomainVerificationLive,
  fetchCreatorProfileLive,
  fetchListingByIdLive,
  INDEXER_URL,
  publishCreatorProfileLive,
  toggleOutboundDaemonLive,
  type CreatorDomainVerification,
  type LivePurchaseRequest,
  type LiveWalletStatus,
  type RemoteSignedListingRow,
} from '../lib/liveApi';
import {
  applyRemoteCreatorProfileToVault,
  buildAndSignCreatorProfile,
  ensureSellerVault,
  exportSellerVaultJson,
  finalizeBrowserListingSubmission,
  hasSellerPayoutConfigured,
  importSellerVaultJson,
  isValidDomain,
  loadSellerVault,
  normalizeDomainInput,
  prepareListingRevisionFromBrowserVault,
  restoreSellerVaultFromPhrase,
  saveSellerVault,
  sellerPayoutDisplayValue,
  signNostrAttestationWithNip07,
  updateSellerVaultProfile,
  type BrowserSignedListing,
  type SellerVault,
} from '../lib/sellerVault';
import {
  useSellerAutoFulfilment,
  type SellerFulfilmentEntry,
} from '../lib/useSellerAutoFulfilment';
import {
  isNonCancelledRequest,
  isRequestAwaitingClaim,
  isRequestAwaitingOffer,
  isRequestAwaitingPayment,
} from '../lib/requestStatus';
import {
  aggregateSellerSales,
  findSellerSession,
  formatSatsAmount,
  resolveSaleAmount,
  useSellerFundingNotices,
  type SellerListingDescriptor,
} from '../lib/sellerSales';
import { useSellerPresence } from '../lib/useSellerPresence';
import { useSellerRandomSampleReveals } from '../lib/useSellerRandomSampleReveals';
import { bchWalletConnector, type ConnectedWalletState } from '../lib/walletConnector';
import { downloadJsonFile } from '../lib/download';
import { BackButton } from './BackButton';
import { CopyableHash } from './CopyableHash';
import { SellerOrderCard } from './SellerOrderCard';
import { SellerSalesSummary } from './SellerSalesSummary';
import { SellerVaultCard } from './SellerVaultCard';

interface SellerDashboardPageProps {
  walletStatus: LiveWalletStatus | null;
  connectedWallet?: ConnectedWalletState | null;
  chain?: HashwickChain;
  network?: HashwickNetwork;
  requests: LivePurchaseRequest[];
  listingRows: RemoteSignedListingRow[];
  /** True until the first successful storefront request-list fetch; sales KPIs show a placeholder. */
  salesLoading?: boolean;
  /** True while the app-level storefront refresh is in flight (drives the header spinner). */
  storefrontRefreshing?: boolean;
  onOpenListing: (listingId: string) => void;
  onEditListing: (listingId: string) => void;
  onOpenWalletConnect?: () => void;
  onOpenPublish: () => void;
  onRefresh: () => Promise<void>;
  onBack: () => void;
  /** True when navigated here from an external "Add listing" button without a seller identity. */
  initialPromptIdentity?: boolean;
  onConsumePromptIdentity?: () => void;
}

export const SellerDashboardPage: React.FC<SellerDashboardPageProps> = ({
  walletStatus,
  connectedWallet = null,
  chain = 'bch',
  network = 'chipnet',
  requests,
  listingRows,
  salesLoading = false,
  storefrontRefreshing = false,
  onOpenListing,
  onEditListing,
  onOpenWalletConnect,
  onOpenPublish,
  onRefresh,
  onBack,
  initialPromptIdentity = false,
  onConsumePromptIdentity,
}) => {
  const [browserVault, setBrowserVault] = useState<SellerVault | null>(() => loadSellerVault());
  const [identityPromptActive, setIdentityPromptActive] = useState(
    () => initialPromptIdentity && !loadSellerVault() && !walletStatus,
  );
  const [identityPromptNonce, setIdentityPromptNonce] = useState(0);
  const [vaultSettingsOpen, setVaultSettingsOpen] = useState(false);
  const [vaultInitBusy, setVaultInitBusy] = useState(false);
  const [payoutDraft, setPayoutDraft] = useState(() => {
    const stored = sellerPayoutDisplayValue(loadSellerVault());
    if (stored) return stored;
    if (!connectedWallet) return '';
    const xpub = bchWalletConnector.getReceiveXpub();
    return xpub && isValidHdXpub(xpub) ? xpub : connectedWallet.address || '';
  });
  const [creatorNameDraft, setCreatorNameDraft] = useState(
    () => loadSellerVault()?.creatorName || '',
  );
  const [tipAddressDraft, setTipAddressDraft] = useState(
    () => loadSellerVault()?.tipAddress || '',
  );
  const [domainDraft, setDomainDraft] = useState(() => loadSellerVault()?.verifiedDomain || '');
  const [nostrNpubDraft, setNostrNpubDraft] = useState(() => loadSellerVault()?.nostrNpub || '');
  const [creatorLinkUrlDraft, setCreatorLinkUrlDraft] = useState(
    () => loadSellerVault()?.creatorLinks?.[0]?.url || '',
  );
  const [expectedReplyHoursDraft, setExpectedReplyHoursDraft] = useState<number | null>(
    () => loadSellerVault()?.expectedReplyHours ?? null,
  );
  const [manualRefundHoursDraft, setManualRefundHoursDraft] = useState<number | null>(
    () => loadSellerVault()?.manualRefundHours ?? null,
  );
  const [domainVerification, setDomainVerification] =
    useState<CreatorDomainVerification | null>(null);
  const [domainBusy, setDomainBusy] = useState(false);  const [nostrBusy, setNostrBusy] = useState(false);
  const [profileSaving, setProfileSaving] = useState(false);
  const [busyDaemonToggle, setBusyDaemonToggle] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [revisionBusyId, setRevisionBusyId] = useState<string | null>(null);
  const [salesFilter, setSalesFilter] = useState<string | null>(null);

  const refreshBrowserVault = useCallback(() => {
    setBrowserVault(loadSellerVault(chain, network));
  }, [chain, network]);

  useEffect(() => {
    setBrowserVault(loadSellerVault(chain, network));
  }, [chain, network]);

  // Hydrate hours-based profile timeouts from the published Creator Profile when this browser's
  // vault does not have them cached yet (fresh restore/device). A non-fatal failure leaves drafts
  // empty so first-time sellers keep the inline publish flow.
  useEffect(() => {
    const vault = loadSellerVault();
    if (!vault || !vault.identity?.creator_id) return;
    if (vault.expectedReplyHours != null && vault.manualRefundHours != null) return;
    let active = true;
    void fetchCreatorProfileLive(vault.identity.creator_id).then((remoteProfile) => {
      if (!active || !remoteProfile) return;
      const synced = applyRemoteCreatorProfileToVault(vault, remoteProfile);
      setBrowserVault(synced);
      setExpectedReplyHoursDraft(synced.expectedReplyHours ?? null);
      setManualRefundHoursDraft(synced.manualRefundHours ?? null);
    });
    return () => {
      active = false;
    };
  }, []);

  const handleExpectedReplyHoursChange = (hours: number | null) => {
    setExpectedReplyHoursDraft(hours);
    // Keep refund timeout at least as long as expected reply time, snapped to a preset (>= 24h).
    if (hours != null && (manualRefundHoursDraft == null || manualRefundHoursDraft < hours)) {
      const snapped =
        REFUND_TIMEOUT_OPTIONS.map((opt) => Number(opt.hours)).find((h) => h >= hours) ?? hours;
      setManualRefundHoursDraft(snapped);
    }
  };

  const handleManualRefundHoursChange = (hours: number | null) => {
    setManualRefundHoursDraft(hours);
  };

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
    () => relevantRequests.filter(isNonCancelledRequest),
    [relevantRequests],
  );

  // Human listing descriptors come from the seller's live rows first, then the private catalog,
  // then any other visible row, so order rows never fall back to a raw listing id when a title exists.
  const sellerListingDescriptors = useMemo<SellerListingDescriptor[]>(() => {
    const byId = new Map<string, SellerListingDescriptor>();
    for (const row of myListingRows) {
      byId.set(row.listingId, {
        listingId: row.listingId,
        title: row.signedListing.body.title,
        priceSats: row.signedListing.body.priceSats,
      });
    }
    for (const row of listingRows) {
      if (!byId.has(row.listingId)) {
        byId.set(row.listingId, {
          listingId: row.listingId,
          title: row.signedListing.body.title,
          priceSats: row.signedListing.body.priceSats,
        });
      }
    }
    for (const entry of Object.values(browserVault?.catalog ?? {})) {
      if (!byId.has(entry.listingId)) {
        byId.set(entry.listingId, {
          listingId: entry.listingId,
          title: entry.title,
          priceSats: entry.priceSats,
        });
      }
    }
    return [...byId.values()];
  }, [browserVault?.catalog, listingRows, myListingRows]);

  const listingInfoById = useMemo(() => {
    const map = new Map<string, SellerListingDescriptor>();
    for (const listing of sellerListingDescriptors) map.set(listing.listingId, listing);
    return map;
  }, [sellerListingDescriptors]);

  const fundingNoticeState = useSellerFundingNotices(relevantRequests, browserVault);

  const salesAggregate = useMemo(
    () =>
      aggregateSellerSales({
        requests: relevantRequests,
        listings: sellerListingDescriptors,
        vault: browserVault,
        fundingNotices: fundingNoticeState.notices,
      }),
    [browserVault, fundingNoticeState.notices, relevantRequests, sellerListingDescriptors],
  );

  const listingTitleFor = (listingId: string): string | null =>
    listingInfoById.get(listingId)?.title ?? null;

  const saleAmountFor = (request: LivePurchaseRequest) => {
    const listing = listingInfoById.get(request.listingId);
    return resolveSaleAmount({
      request,
      notice: fundingNoticeState.notices[request.requestId] ?? null,
      session: findSellerSession(browserVault, request),
      unitPriceSats: listing?.priceSats ?? null,
    });
  };

  const bchNetwork: BrowserBchNetwork = network === 'mainnet' ? 'mainnet' : 'chipnet';
  const ticker = chainTicker(chain);
  const autoFulfilment = useSellerAutoFulfilment({
    enabled: Boolean(browserVault || walletStatus) && !walletStatus?.outboundDaemonRunning,
    requests: relevantRequests,
    walletStatus,
    network: bchNetwork,
    chain,
    onRefresh,
    onVaultChanged: refreshBrowserVault,
  });
  const advertisedListingIds = useMemo(() => {
    if (!browserVault) return [];
    const ids = new Set(Object.keys(browserVault.catalog));
    // A 24-word recovery phrase deterministically derives K_master for every listing this creator
    // published, so restored browser vaults can advertise Instant presence for all active listings.
    if (browserVault.recoveryPhrase) {
      for (const row of myListingRows) {
        if (row.status === 'active' && row.creatorId === browserVault.identity.creator_id) {
          ids.add(row.listingId);
        }
      }
    }
    return [...ids].sort();
  }, [browserVault, myListingRows]);

  const sellerPresence = useSellerPresence(
    browserVault,
    Boolean(browserVault) && !walletStatus?.outboundDaemonRunning,
    advertisedListingIds,
    () => void onRefresh(),
  );
  const randomSampleStates = useSellerRandomSampleReveals(browserVault, myListingRows, onRefresh);

  // Hide stale automation errors once their request is funded, cancelled, or expired.
  const actionableRequestIds = new Set(actionableRequests.map((request) => request.requestId));
  const fulfilmentIssues = [...autoFulfilment.errors, ...autoFulfilment.blocked].filter((entry) =>
    actionableRequestIds.has(entry.requestId),
  );
  // Collapse identical failures into one row so repeated races never read as separate chores.
  const fulfilmentIssueGroups = (() => {
    const groups = new Map<string, {
      key: string;
      action: SellerFulfilmentEntry['action'];
      listingId: string;
      title?: string;
      message: string;
      entries: SellerFulfilmentEntry[];
    }>();
    for (const entry of fulfilmentIssues) {
      const groupKey = `${entry.action}|${entry.listingId}|${entry.message}`;
      const group = groups.get(groupKey);
      if (group) {
        group.entries.push(entry);
      } else {
        groups.set(groupKey, {
          key: groupKey,
          action: entry.action,
          listingId: entry.listingId,
          title: entry.title,
          message: entry.message,
          entries: [entry],
        });
      }
    }
    return [...groups.values()];
  })();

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
      stream.addEventListener('request_updated', refresh);
      stream.addEventListener('request_funded', refresh);
      stream.addEventListener('request_cancelled', refresh);
      stream.addEventListener('request_claimed', refresh);
      stream.addEventListener('request_refunded', refresh);
      stream.addEventListener('listing_updated', refresh);
      return stream;
    });
    return () => {
      window.clearTimeout(refreshTimer);
      streams.forEach((stream) => stream.close());
    };
  }, [creatorKey, onRefresh, walletCreatorId]);

  useEffect(() => {
    if (browserVault || walletStatus) {
      setIdentityPromptActive(false);
    }
  }, [browserVault, walletStatus]);

  useEffect(() => {
    if (!initialPromptIdentity) return;
    if (!browserVault && !walletStatus) {
      setIdentityPromptActive(true);
      setIdentityPromptNonce((n) => n + 1);
    }
    onConsumePromptIdentity?.();
  }, [browserVault, initialPromptIdentity, onConsumePromptIdentity, walletStatus]);

  const handleAddListingClick = () => {
    if (!browserVault && !walletStatus) {
      setIdentityPromptActive(true);
      setIdentityPromptNonce((n) => n + 1);
      return;
    }
    onOpenPublish();
  };

  useEffect(() => {
    if (!creatorKey) return;
    void onRefresh();
    // Sync newer Creator Profile revisions made from another device without clobbering open edits.
    let active = true;
    const localVault = loadSellerVault();
    if (!localVault || localVault.identity.creator_id !== creatorKey) return;
    void fetchCreatorProfileLive(creatorKey).then((remoteProfile) => {
      if (!active || !remoteProfile) return;
      if (remoteProfile.body.revision <= (localVault.profileRevision ?? 0)) return;
      const synced = applyRemoteCreatorProfileToVault(localVault, remoteProfile);
      setBrowserVault(synced);
      setCreatorNameDraft(synced.creatorName);
      setTipAddressDraft(synced.tipAddress || '');
      setDomainDraft(synced.verifiedDomain || '');
      setNostrNpubDraft(synced.nostrNpub || '');
      setCreatorLinkUrlDraft(synced.creatorLinks?.[0]?.url || '');
      setExpectedReplyHoursDraft(synced.expectedReplyHours ?? null);
      setManualRefundHoursDraft(synced.manualRefundHours ?? null);
    });
    return () => {
      active = false;
    };
  }, [creatorKey, onRefresh]);

  const pendingOfferRequests = actionableRequests.filter(isRequestAwaitingOffer);
  const waitingBuyerPayRequests = actionableRequests.filter(isRequestAwaitingPayment);
  const pendingFundedRequests = actionableRequests.filter(isRequestAwaitingClaim);

  const fulfilledSales = salesAggregate.fulfilled;
  const filteredFulfilledSales = salesFilter
    ? fulfilledSales.filter((sale) => sale.listingId === salesFilter)
    : fulfilledSales;
  const filteredListingTitle = salesFilter ? listingTitleFor(salesFilter) : null;
  const listingsWithSales = Object.values(salesAggregate.perListing).filter(
    (stats) => stats.copies > 0,
  );

  const fulfilmentEntryFor = (
    requestId: string,
    action: 'seal-offer' | 'claim-escrow',
  ): SellerFulfilmentEntry | undefined =>
    autoFulfilment.entries.find(
      (entry) => entry.requestId === requestId && entry.action === action,
    );

  const walletPayoutXpub = (() => {
    if (!connectedWallet) return null;
    const xpub = bchWalletConnector.getReceiveXpub();
    return xpub && isValidHdXpub(xpub) ? xpub : null;
  })();

  useEffect(() => {
    if (!connectedWallet) return;
    const preferred = walletPayoutXpub ?? connectedWallet.address;
    if (!preferred) return;
    setPayoutDraft((current) => {
      const trimmed = current.trim();
      return !trimmed || trimmed === connectedWallet.address ? preferred : current;
    });
  }, [connectedWallet, walletPayoutXpub]);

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
        payoutAddress: payoutDraft || walletPayoutXpub || connectedWallet?.address || '',
      });
      setBrowserVault(created);
      setPayoutDraft(sellerPayoutDisplayValue(created));
      setCreatorNameDraft(created.creatorName);
      setVaultSettingsOpen(true);
      setStatusMessage(
        'Seller identity created. Open View Recovery Phrase in Settings & Backup to save your 24 words.',
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setVaultInitBusy(false);
    }
  };

  const handleResetWithNewPhrase = async () => {
    setVaultInitBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const created = await ensureSellerVault({
        creatorName: creatorNameDraft.trim() || browserVault?.creatorName || 'Independent Creator',
        payoutAddress: payoutDraft || walletPayoutXpub || connectedWallet?.address || '',
        forceNew: true,
      });
      setBrowserVault(created);
      setPayoutDraft(sellerPayoutDisplayValue(created));
      setCreatorNameDraft(created.creatorName);
      setDomainDraft('');
      setTipAddressDraft('');
      setNostrNpubDraft('');
      setCreatorLinkUrlDraft('');
      setDomainVerification(null);
      setStatusMessage('Created a new seller identity with a 24-word recovery phrase.');
      await onRefresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setVaultInitBusy(false);
    }
  };

  const handleImportLegacyJson = async (file: File | null) => {
    if (!file) return;
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      let imported = importSellerVaultJson(await file.text());
      const remoteProfile = await fetchCreatorProfileLive(imported.identity.creator_id);
      if (
        remoteProfile &&
        remoteProfile.body.revision > (imported.profileRevision ?? 0)
      ) {
        imported = applyRemoteCreatorProfileToVault(imported, remoteProfile);
      }
      setBrowserVault(imported);
      setPayoutDraft(sellerPayoutDisplayValue(imported));
      setTipAddressDraft(imported.tipAddress || '');
      setDomainDraft(imported.verifiedDomain || '');
      setNostrNpubDraft(imported.nostrNpub || '');
      setCreatorLinkUrlDraft(imported.creatorLinks?.[0]?.url || '');
      setExpectedReplyHoursDraft(imported.expectedReplyHours ?? null);
      setManualRefundHoursDraft(imported.manualRefundHours ?? null);
      setDomainVerification(null);
      setCreatorNameDraft(imported.creatorName);
      setStatusMessage(`Imported seller backup (${imported.identity.creator_id}).`);
      await onRefresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRestoreFromPhrase = async (phrase: string): Promise<boolean> => {
    setVaultInitBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const preferredPayout =
        walletPayoutXpub ||
        connectedWallet?.address ||
        payoutDraft.trim() ||
        '';
      let restored = await restoreSellerVaultFromPhrase(phrase, {
        creatorName: creatorNameDraft.trim() || undefined,
        payoutAddress: preferredPayout || undefined,
      });

      // Hydrate any published storefront profile so a fresh browser immediately shows
      // the creator's current name, domain, links, Nostr, tip address, and reply/refund times.
      const remoteProfile = await fetchCreatorProfileLive(restored.identity.creator_id);
      if (remoteProfile) {
        restored = applyRemoteCreatorProfileToVault(restored, remoteProfile);
      }

      setBrowserVault(restored);
      setCreatorNameDraft(restored.creatorName);
      setPayoutDraft(
        hasSellerPayoutConfigured(restored)
          ? sellerPayoutDisplayValue(restored)
          : preferredPayout,
      );
      setTipAddressDraft(restored.tipAddress || '');
      setDomainDraft(restored.verifiedDomain || '');
      setNostrNpubDraft(restored.nostrNpub || '');
      setCreatorLinkUrlDraft(restored.creatorLinks?.[0]?.url || '');
      setExpectedReplyHoursDraft(restored.expectedReplyHours ?? null);
      setManualRefundHoursDraft(restored.manualRefundHours ?? null);
      setDomainVerification(null);
      setVaultSettingsOpen(true);
      setStatusMessage('Seller identity restored from recovery phrase.');
      await onRefresh();
      return true;
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setVaultInitBusy(false);
    }
  };

  const handleSaveVaultProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!browserVault || profileSaving) return;
    const normalizedDomain = normalizeDomainInput(domainDraft);
    if (normalizedDomain && !isValidDomain(normalizedDomain)) {
      setErrorMessage('Enter a valid domain such as example.com (no path or port).');
      return;
    }
    if (
      expectedReplyHoursDraft != null &&
      manualRefundHoursDraft != null &&
      manualRefundHoursDraft < expectedReplyHoursDraft
    ) {
      setErrorMessage('Refund timeout must be at least your expected reply time.');
      return;
    }
    const trimmedUrl = creatorLinkUrlDraft.trim();
    const creatorLinks = trimmedUrl
      ? [
          {
            label: (() => {
              try {
                return new URL(trimmedUrl).hostname.replace(/^www\./, '');
              } catch {
                return 'Website';
              }
            })(),
            url: trimmedUrl,
          },
        ]
      : [];

    setProfileSaving(true);
    setErrorMessage(null);
    setStatusMessage(null);

    let updated: SellerVault;
    try {
      updated = updateSellerVaultProfile({
        creatorName: creatorNameDraft,
        payoutAddress: payoutDraft,
        tipAddress: tipAddressDraft,
        verifiedDomain: normalizedDomain,
        nostrNpub: nostrNpubDraft.trim(),
        creatorLinks,
        expectedReplyHours: expectedReplyHoursDraft,
        manualRefundHours: manualRefundHoursDraft,
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setProfileSaving(false);
      return;
    }
    setBrowserVault(updated);
    setDomainDraft(normalizedDomain);

    try {
      // Revision is monotonic across devices: never overwrite a newer remote profile.
      const remote = await fetchCreatorProfileLive(updated.identity.creator_id);
      const nextRevision =
        Math.max(updated.profileRevision ?? 0, remote?.body.revision ?? 0) + 1;
      const signed = await buildAndSignCreatorProfile(updated, nextRevision);
      const published = await publishCreatorProfileLive(signed);
      const withRevision = saveSellerVault({
        ...updated,
        profileRevision: published.body.revision,
      });
      setBrowserVault(withRevision);
      setVaultSettingsOpen(false);
      setStatusMessage('Profile updated across all your listings.');
      await onRefresh();
    } catch (err) {
      // Local edits are already saved; surface the live-publish failure without losing them.
      setBrowserVault(loadSellerVault());
      setErrorMessage(
        `Profile saved on this device, but publishing it live failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      setProfileSaving(false);
    }
  };

  const handleSignNostrNip07 = async () => {
    if (!browserVault) return;
    setNostrBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const result = await signNostrAttestationWithNip07(browserVault);
      setBrowserVault(result.vault);
      setNostrNpubDraft(result.npub);
      setStatusMessage(
        `Signed mutual Nostr attestation for ${result.npub}. Click Save Changes to update all your listings.`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setNostrBusy(false);
    }
  };

  const handleDomainChange = (value: string) => {
    setDomainDraft(value);
    setDomainVerification(null);
  };

  const handleCheckDomain = async () => {
    if (!browserVault) return;
    const domain = normalizeDomainInput(domainDraft);
    if (!isValidDomain(domain)) {
      setErrorMessage('Enter a valid domain such as example.com (no path or port).');
      return;
    }
    setDomainBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const result = await fetchCreatorDomainVerificationLive(
        browserVault.identity.creator_id,
        domain,
        { refresh: true },
      );
      setDomainVerification(result);
      if (!result) {
        setErrorMessage('Could not reach the storefront to check the DNS record.');
      } else if (result.status === 'verified') {
        setStatusMessage(
          `Domain ${domain} verified via DNS TXT. Click Save Changes to update all your listings.`,
        );
      } else {
        setStatusMessage(result.message);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setDomainBusy(false);
    }
  };

  const handleArchiveListing = async (row: RemoteSignedListingRow) => {
    const vault = loadSellerVault();
    if (!vault) {
      setErrorMessage(
        'Restore your recovery phrase or create a seller identity to sign listing revisions.',
      );
      return;
    }
    if (!connectedWallet) {
      onOpenWalletConnect?.();
      setErrorMessage(`Connect a ${ticker} wallet to sign and broadcast the archive anchor.`);
      return;
    }
    setRevisionBusyId(row.listingId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      // Revision signing derives the next body from the full signed listing;
      // a catalog summary row must be replaced by the full row first.
      let currentSignedListing = row.signedListing;
      if (row.summaryOnly) {
        const full = await fetchListingByIdLive(row.listingId);
        if (!full) {
          throw new Error('Could not load the full listing to archive it. Try refreshing.');
        }
        currentSignedListing = full.signedListing;
      }
      const prepared = await prepareListingRevisionFromBrowserVault({
        vault,
        current: currentSignedListing as unknown as BrowserSignedListing,
        status: 'delisted',
      });
      setStatusMessage(
        `Confirm archive revision ${prepared.signedListing.body.revision} in ${connectedWallet.walletName}…`,
      );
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
      setStatusMessage(
        `Listing ${row.listingId} archived (revision ${prepared.signedListing.body.revision}).`,
      );
      await onRefresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setRevisionBusyId(null);
    }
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
          <BackButton onClick={onBack} />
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
            <RefreshCw
              className={`h-4 w-4 ${refreshing || storefrontRefreshing ? 'animate-spin' : ''}`}
            />
          </button>
          <button
            onClick={handleAddListingClick}
            className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] transition-colors cursor-pointer"
          >
            <Plus className="h-4 w-4" />
            Add listing
          </button>
        </div>
      </div>

      {sellerPresence.restoredFromInactivity && (
        <div className="rounded-2xl border border-[var(--hw-warning)]/35 bg-[var(--hw-warning-soft)] px-4 py-3 flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 text-sm text-[var(--hw-warning)]">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            <span className="leading-relaxed">
              {sellerPresence.restoredFromInactivity.count === 1
                ? `Your listing was hidden because you didn't open this page for ${formatInactivityDuration(
                    sellerPresence.restoredFromInactivity.thresholdHours,
                  )}. It's back online now.`
                : `${sellerPresence.restoredFromInactivity.count} listings were hidden because you didn't open this page for ${formatInactivityDuration(
                    sellerPresence.restoredFromInactivity.thresholdHours,
                  )}. They're back online now.`}
            </span>
          </div>
          <button
            type="button"
            onClick={sellerPresence.dismissRestoredNotice}
            className="shrink-0 text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] cursor-pointer"
            aria-label="Dismiss"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {(browserVault || walletStatus) && (
        <SellerSalesSummary aggregate={salesAggregate} ticker={ticker} loading={salesLoading} />
      )}

      <div id="seller-vault-card" className="scroll-mt-24">
      <SellerVaultCard
        browserVault={browserVault}
        highlightIdentitySetup={identityPromptActive}
        highlightNonce={identityPromptNonce}
        listingCount={
          browserVault
            ? Math.max(
                listingRows.filter((row) => row.creatorId === browserVault.identity.creator_id)
                  .length,
                Object.keys(browserVault.catalog).length,
              )
            : 0
        }
        vaultSettingsOpen={vaultSettingsOpen}
        vaultInitBusy={vaultInitBusy}
        creatorNameDraft={creatorNameDraft}
        payoutDraft={payoutDraft}
        tipAddressDraft={tipAddressDraft}
        domainDraft={domainDraft}
        nostrNpubDraft={nostrNpubDraft}
        expectedReplyHoursDraft={expectedReplyHoursDraft}
        manualRefundHoursDraft={manualRefundHoursDraft}
        nostrBusy={nostrBusy}
        profileSaving={profileSaving}
        creatorLinkUrlDraft={creatorLinkUrlDraft}
        domainBusy={domainBusy}
        domainVerification={domainVerification}
        connectedWallet={connectedWallet}
        chain={chain}
        network={network}
        walletPayoutXpub={walletPayoutXpub}
        onOpenWalletConnect={onOpenWalletConnect}
        onToggleSettings={() => setVaultSettingsOpen((open) => !open)}
        onCreateVault={() => void handleCreateBrowserVault()}
        onCreatorNameChange={setCreatorNameDraft}
        onPayoutChange={setPayoutDraft}
        onTipAddressChange={setTipAddressDraft}
        onDomainChange={handleDomainChange}
        onNostrNpubChange={setNostrNpubDraft}
        onExpectedReplyHoursChange={handleExpectedReplyHoursChange}
        onManualRefundHoursChange={handleManualRefundHoursChange}
        onSignNostrNip07={() => void handleSignNostrNip07()}
        onCreatorLinkUrlChange={setCreatorLinkUrlDraft}
        onSaveProfile={handleSaveVaultProfile}
        onCheckDomain={() => void handleCheckDomain()}
        onRestoreFromPhrase={handleRestoreFromPhrase}
        onResetWithNewPhrase={() => void handleResetWithNewPhrase()}
        onExportLegacyJson={() => {
          if (!browserVault) return;
          downloadJsonFile(
            `hashwick-seller-backup-${browserVault.identity.creator_id.slice(0, 10)}.json`,
            exportSellerVaultJson(browserVault),
          );
        }}
        onImportLegacyJson={(file) => void handleImportLegacyJson(file)}
      />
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
            {(fulfilmentIssueGroups.length > 0 ||
              autoFulfilment.done.length > 0 ||
              walletStatus?.outboundDaemonRunning) && (
              <span
                className={`text-sm ${
                  fulfilmentIssueGroups.length > 0
                    ? 'font-semibold text-[var(--hw-warning)]'
                    : 'text-[var(--hw-ink-faint)]'
                }`}
              >
                {fulfilmentIssueGroups.length > 0
                  ? `${fulfilmentIssueGroups.length} need attention`
                  : autoFulfilment.done.length > 0
                    ? `${autoFulfilment.done.length} completed`
                    : 'Handled by your seller server'}
              </span>
            )}
          </div>
          <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
            {walletStatus?.outboundDaemonRunning ? (
              <>
                Your seller server is online, so your listings have{' '}
                <strong className="text-[var(--hw-ink)]">Instant delivery</strong>.
              </>
            ) : (
              <>
                While this tab is open, your listings will have{' '}
                <strong className="text-[var(--hw-ink)]">Instant delivery</strong>.
              </>
            )}
          </p>

          {browserVault &&
            !walletStatus?.outboundDaemonRunning &&
            !hasSellerPayoutConfigured(browserVault) &&
            !payoutDraft.trim() && (
              <div className="rounded-xl border border-[var(--hw-warning)]/30 bg-[var(--hw-warning-soft)] px-3.5 py-3 flex items-start gap-2.5">
                <AlertTriangle className="h-4 w-4 text-[var(--hw-warning)] shrink-0 mt-0.5" />
                <div className="min-w-0 space-y-1">
                  <div className="text-sm font-bold text-[var(--hw-warning)]">
                    Missing payout address
                  </div>
                  <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                    Add a {ticker} payout xpub or address in Settings &amp; Backup so funded
                    escrows can be claimed automatically. Restoring your identity in a new
                    browser does not carry payout settings over — enter it once here and it
                    stays on this device.
                  </p>
                  <button
                    type="button"
                    onClick={() =>
                      document
                        .getElementById('seller-vault-card')
                        ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                    }
                    className="inline-flex items-center rounded-lg px-2.5 py-1.5 text-sm font-semibold bg-[var(--hw-warning)] text-white hover:opacity-90 cursor-pointer"
                  >
                    Add payout address
                  </button>
                </div>
              </div>
            )}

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

          {fulfilmentIssueGroups.length > 0 && (
            <div className="space-y-2.5 pt-2 border-t border-[var(--hw-border)]">
              {fulfilmentIssueGroups.map((group) => (
                <div
                  key={group.key}
                  className="flex flex-col sm:flex-row sm:items-start justify-between gap-2"
                >
                  <div className="flex items-start gap-2 min-w-0">
                    <AlertTriangle className="h-3.5 w-3.5 text-[var(--hw-warning)] shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-sm font-semibold text-[var(--hw-warning)]">
                        {group.title ??
                          (group.action === 'seal-offer' ? 'Offer not sealed' : 'Escrow not claimed')}{' '}
                        · <span className="font-mono-code">{group.listingId}</span>
                        {group.entries.length > 1 && (
                          <span className="ml-2 rounded-full bg-[var(--hw-warning-soft)] px-2 py-0.5 font-mono-code text-sm">
                            ×{group.entries.length}
                          </span>
                        )}
                      </div>
                      <div className="text-sm text-[var(--hw-ink-muted)] break-words">
                        {group.message}
                      </div>
                    </div>
                  </div>
                  {group.entries.some((entry) => entry.phase === 'error') && (
                    <button
                      type="button"
                      onClick={() => group.entries.forEach((entry) => autoFulfilment.retry(entry))}
                      className="inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)] shrink-0 cursor-pointer self-start"
                    >
                      <RotateCcw className="h-3 w-3" />
                      Retry
                    </button>
                  )}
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
          </div>

          {myListingRows.length === 0 ? (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-5 py-4 text-sm text-[var(--hw-ink-muted)]">
              No active listings yet. Add one to start selling.
            </div>
          ) : (
            <div className="space-y-3">
              {myListingRows.map((row) => {
                const b = row.signedListing.body;
                const busy = revisionBusyId === row.listingId;
                const isPendingApproval = row.approvalStatus === 'pending';
                const randomSampleState = randomSampleStates[row.listingId];
                const stats = salesAggregate.perListing[row.listingId];
                const hasSales = Boolean(stats && stats.copies > 0);
                const listingSummary = (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`truncate text-sm font-bold text-[var(--hw-ink)] ${
                          isPendingApproval ? '' : 'hover:text-[var(--hw-accent)]'
                        }`}
                      >
                        {b.title}
                      </span>
                      {isPendingApproval && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-[var(--hw-warning)]/35 bg-[var(--hw-warning-soft)] px-2 py-0.5 text-xs font-semibold text-[var(--hw-warning)] shrink-0">
                          <Hourglass className="h-3 w-3" />
                          Pending approval
                        </span>
                      )}
                      {row.autoHidden && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-[var(--hw-ink-faint)]/40 bg-[var(--hw-surface-subtle)] px-2 py-0.5 text-xs font-semibold text-[var(--hw-ink-muted)] shrink-0">
                          <Pause className="h-3 w-3" />
                          Paused (inactive)
                        </span>
                      )}
                    </div>
                    <div className="truncate text-sm text-[var(--hw-ink-muted)]">
                      rev {row.revision} ·{' '}
                      {(b.priceSats / 1e8).toFixed(8).replace(/0+$/, '').replace(/\.$/, '')} {ticker}
                      {' · '}
                      {chain === 'kaspa'
                        ? '~10s finality'
                        : b.fulfillment.mode === 'next-block'
                          ? '1-conf'
                          : '0-conf'}
                    </div>
                    {isPendingApproval && (
                      <div className="text-sm text-[var(--hw-ink-faint)]">
                        Hidden from the marketplace catalog until storefront review approves it.
                      </div>
                    )}
                    {b.randomSampling && (
                      <div
                        className={`inline-flex items-center gap-1.5 text-sm font-medium ${
                          row.randomSamplingStatus === 'ready' || randomSampleState?.phase === 'ready'
                            ? 'text-[var(--hw-verified)]'
                            : randomSampleState?.phase === 'error'
                              ? 'text-[var(--hw-warning)]'
                              : 'text-[var(--hw-ink-muted)]'
                        }`}
                      >
                        {row.randomSamplingStatus === 'ready' || randomSampleState?.phase === 'ready' ? (
                          <>
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                            {row.randomSampleRevealedCount ?? b.randomSampling.sampleCount} random samples live
                          </>
                        ) : randomSampleState?.phase === 'working' ? (
                          <>
                            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--hw-verified)]" />
                            Waiting to publish random samples…
                          </>
                        ) : randomSampleState?.phase === 'error' ? (
                          <>
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                            {randomSampleState.message}
                          </>
                        ) : (
                          <>
                            <Hourglass className="h-3.5 w-3.5 shrink-0 text-[var(--hw-accent)]" />
                            Random samples pending next block
                          </>
                        )}
                      </div>
                    )}
                  </>
                );
                return (
                  <div
                    key={row.listingId}
                    className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 sm:p-5"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      {isPendingApproval ? (
                        <div className="min-w-0 text-left space-y-1">{listingSummary}</div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => onOpenListing(row.listingId)}
                          className="min-w-0 text-left space-y-1 cursor-pointer"
                        >
                          {listingSummary}
                        </button>
                      )}
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => onEditListing(row.listingId)}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-accent)] cursor-pointer"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleArchiveListing(row)}
                          disabled={busy || !connectedWallet}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-warning)] disabled:opacity-50 cursor-pointer"
                        >
                          <Archive className="h-3.5 w-3.5" />
                          {busy ? 'Archiving…' : 'Archive'}
                        </button>
                      </div>
                    </div>
                    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
                      <span className={hasSales ? 'font-semibold text-[var(--hw-verified)]' : 'text-[var(--hw-ink-faint)]'}>
                        {hasSales && stats
                          ? `${stats.copies} ${
                              stats.copies === 1 ? 'copy' : 'copies'
                            } · ${formatSatsAmount(stats.earnedSats, ticker)}`
                          : salesLoading
                            ? 'Checking sales…'
                            : 'No sales yet'}
                      </span>
                      {stats && stats.pending > 0 && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-[var(--hw-warning-soft)] px-2.5 py-0.5 font-mono-code text-xs font-semibold text-[var(--hw-warning)]">
                          <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" />
                          {stats.pending} pending
                        </span>
                      )}
                      {hasSales && (
                        <button
                          type="button"
                          onClick={() => setSalesFilter(row.listingId)}
                          aria-pressed={salesFilter === row.listingId}
                          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-semibold transition-colors cursor-pointer ${
                            salesFilter === row.listingId
                              ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                              : 'border-[var(--hw-border-strong)] text-[var(--hw-ink-muted)] hover:border-[var(--hw-accent)] hover:text-[var(--hw-ink)]'
                          }`}
                        >
                          <Filter className="h-3 w-3" />
                          View orders
                        </button>
                      )}
                    </div>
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
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
                  Incoming requests ({pendingOfferRequests.length})
                </h2>
              </div>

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
                      <SellerOrderCard
                        key={req.requestId}
                        request={req}
                        variant="incoming"
                        ticker={ticker}
                        listingTitle={listingTitleFor(req.listingId)}
                        unitPriceSats={listingInfoById.get(req.listingId)?.priceSats ?? null}
                        amount={saleAmountFor(req)}
                        occurredAt={req.createdAt}
                        onOpenListing={() => onOpenListing(req.listingId)}
                        statusBadge={
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="rounded-full bg-[var(--hw-surface-subtle)] px-2.5 py-0.5 text-xs font-semibold text-[var(--hw-ink-muted)]">
                              {req.purchaseMode === 'instant'
                                ? 'Instant · 2-block refund'
                                : 'Manual'}
                            </span>
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono-code text-xs font-semibold shrink-0 ${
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
                        }
                        trailing={
                          entry?.phase === 'working'
                            ? 'No action needed'
                            : 'Fulfils in the background'
                        }
                      />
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
                    ` ${waitingBuyerPayRequests.length} offer${
                      waitingBuyerPayRequests.length === 1 ? '' : 's'
                    } awaiting payment.`}
                </div>
              ) : (
                <div className="space-y-3">
                  {pendingFundedRequests.map((req) => {
                    const entry = fulfilmentEntryFor(req.requestId, 'claim-escrow');
                    const needsAttention =
                      entry?.phase === 'error' || entry?.phase === 'blocked';
                    const notice = fundingNoticeState.notices[req.requestId];
                    return (
                      <SellerOrderCard
                        key={req.requestId}
                        request={req}
                        variant="funded"
                        ticker={ticker}
                        listingTitle={listingTitleFor(req.listingId)}
                        unitPriceSats={listingInfoById.get(req.listingId)?.priceSats ?? null}
                        amount={saleAmountFor(req)}
                        escrowTxId={notice?.escrowTxId ?? req.escrowTxId}
                        occurredAt={req.updatedAt}
                        onOpenListing={() => onOpenListing(req.listingId)}
                        statusBadge={
                          <span
                            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono-code text-xs font-semibold shrink-0 ${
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
                        }
                        trailing={
                          fundingNoticeState.loading[req.requestId]
                            ? 'Decrypting private funding notice…'
                            : entry?.phase === 'working'
                              ? 'Signing & broadcasting'
                              : 'Fulfils in the background'
                        }
                      />
                    );
                  })}
                </div>
              )}
            </section>

            {/* Step 3: Fulfilled Orders */}
            {fulfilledSales.length > 0 && (
              <section className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
                    Fulfilled Orders ({filteredFulfilledSales.length}
                    {salesFilter ? ` of ${fulfilledSales.length}` : ''})
                  </h2>
                  {salesFilter && (
                    <button
                      type="button"
                      onClick={() => setSalesFilter(null)}
                      className="inline-flex items-center gap-1.5 rounded-full border border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] px-2.5 py-1 text-xs font-semibold text-[var(--hw-accent)] hover:bg-[var(--hw-surface-subtle)] cursor-pointer"
                    >
                      <X className="h-3 w-3" />
                      {filteredListingTitle ?? salesFilter}
                    </button>
                  )}
                </div>

                {listingsWithSales.length > 1 && (
                  <div
                    className="flex flex-wrap items-center gap-1.5"
                    role="group"
                    aria-label="Filter fulfilled orders by listing"
                  >
                    <button
                      type="button"
                      onClick={() => setSalesFilter(null)}
                      aria-pressed={!salesFilter}
                      className={`rounded-full border px-2.5 py-1 text-xs font-semibold transition-colors cursor-pointer ${
                        !salesFilter
                          ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                          : 'border-[var(--hw-border-strong)] text-[var(--hw-ink-muted)] hover:border-[var(--hw-accent)] hover:text-[var(--hw-ink)]'
                      }`}
                    >
                      All listings
                    </button>
                    {listingsWithSales.map((stats) => (
                      <button
                        key={stats.listingId}
                        type="button"
                        onClick={() => setSalesFilter(stats.listingId)}
                        aria-pressed={salesFilter === stats.listingId}
                        className={`max-w-[14rem] truncate rounded-full border px-2.5 py-1 text-xs font-semibold transition-colors cursor-pointer ${
                          salesFilter === stats.listingId
                            ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                            : 'border-[var(--hw-border-strong)] text-[var(--hw-ink-muted)] hover:border-[var(--hw-accent)] hover:text-[var(--hw-ink)]'
                        }`}
                        title={stats.title ?? stats.listingId}
                      >
                        {stats.title ?? stats.listingId}
                      </button>
                    ))}
                  </div>
                )}

                {filteredFulfilledSales.length === 0 ? (
                  <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-5 py-4 text-sm text-[var(--hw-ink-muted)]">
                    No fulfilled orders for this listing yet.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {filteredFulfilledSales.map((sale) => (
                      <SellerOrderCard
                        key={sale.request.requestId}
                        request={sale.request}
                        variant="fulfilled"
                        ticker={ticker}
                        listingTitle={sale.listingTitle}
                        unitPriceSats={sale.unitPriceSats}
                        amount={{
                          amountSats: sale.amountSats,
                          source: sale.amountSource,
                          verified: sale.amountVerified,
                        }}
                        escrowTxId={sale.escrowTxId}
                        claimTxId={sale.claimTxId}
                        occurredAt={sale.occurredAt}
                        onOpenListing={() => onOpenListing(sale.listingId)}
                      />
                    ))}
                  </div>
                )}
              </section>
            )}

          </div>
        )}

    </div>
  );
};
