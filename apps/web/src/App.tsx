import React, {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import {
  ArrowLeft,
  LayoutDashboard,
  Loader2,
  Menu,
  Moon,
  RefreshCw,
  Search,
  ShoppingBag,
  Sun,
  Wallet,
  X,
} from 'lucide-react';
import { LISTING_CATEGORIES, Listing, STOREFRONT_INFO } from './data/catalog';
import { computeLiveUsdEstimate, formatRefundWindow } from './lib/format';
import { isOpenBuyerSwap, isSellerPendingRequest } from './lib/requestStatus';
import { loadBuyerVault, type StoredBuyerSwap } from './lib/buyerVault';
import { loadSellerVault, type SellerVault } from './lib/sellerVaultStorage';
import {
  fetchChainStatus,
  fetchFiatRatesLive,
  fetchIndexerInfoLive,
  fetchListingByIdLive,
  fetchListingByIdLiveDetailed,
  fetchLiveListings,
  fetchLiveRequests,
  fetchLiveWalletStatus,
  getCachedUsdPerCoin,
  loadCatalogSnapshot,
  mapRemoteRowToListing,
  saveCatalogSnapshot,
  type LiveChainStatus,
  type LiveIndexerInfo,
  type LivePurchaseRequest,
  type LiveWalletStatus,
  type RemoteSignedListingRow,
} from './lib/liveApi';
import {
  bchWalletConnector,
  type ConnectedWalletState,
} from './lib/walletConnector';
import { kaspaWalletConnector } from './lib/kaspaWalletConnector';
import {
  getActiveChain,
  getActiveNetwork,
  setActiveChain,
  type HashwickChain,
  type HashwickNetwork,
} from './lib/chainConfig';
import { HashwickLogo, HashwickMark } from './components/Logo';
import { ChainSwitcher } from './components/ChainSwitcher';
import { CatalogPage } from './components/CatalogPage';
import { AboutPage } from './components/AboutPage';
import { CreatorPage } from './components/CreatorPage';
import { ListingPage } from './components/ListingPage';
import { PurchasesPage } from './components/PurchasesPage';
import { WalletConnectModal } from './components/WalletConnectModal';

/**
 * Heavy, infrequently-landing routes are code-split out of the initial bundle
 * (they carry pdf-lib, KaTeX, and the dashboard/editors). Catalog, listing,
 * purchases, and creator pages stay eager — those are the browsing paths.
 */
const CHUNK_RELOAD_KEY = 'hashwick.chunkReloadV1';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- lazy() constrains to ComponentType<any> internally
type AnyComponentType = ComponentType<any>;

function lazyRoute(
  factory: () => Promise<{ default: AnyComponentType }>,
): React.LazyExoticComponent<AnyComponentType> {
  return lazy(async () => {
    try {
      const mod = await factory();
      try {
        window.sessionStorage.removeItem(CHUNK_RELOAD_KEY);
      } catch {
        // ignore storage errors
      }
      return mod;
    } catch (err) {
      // A stale index.html can reference chunk hashes from a previous deploy.
      // Reload once to pick up the current shell instead of a blank page.
      let alreadyReloaded = false;
      try {
        alreadyReloaded = Boolean(window.sessionStorage.getItem(CHUNK_RELOAD_KEY));
        if (!alreadyReloaded) window.sessionStorage.setItem(CHUNK_RELOAD_KEY, '1');
      } catch {
        // ignore storage errors
      }
      if (!alreadyReloaded) {
        window.location.reload();
        return new Promise<{ default: AnyComponentType }>(() => {});
      }
      throw err;
    }
  });
}

const PublishPage = lazyRoute(() =>
  import('./components/PublishPage').then((m) => ({ default: m.PublishPage })),
) as unknown as React.LazyExoticComponent<typeof import('./components/PublishPage').PublishPage>;
const SellerDashboardPage = lazyRoute(() =>
  import('./components/SellerDashboardPage').then((m) => ({ default: m.SellerDashboardPage })),
) as unknown as React.LazyExoticComponent<
  typeof import('./components/SellerDashboardPage').SellerDashboardPage
>;
const ModerationPage = lazyRoute(() =>
  import('./components/ModerationPage').then((m) => ({ default: m.ModerationPage })),
) as unknown as React.LazyExoticComponent<
  typeof import('./components/ModerationPage').ModerationPage
>;
const HowItWorksPage = lazyRoute(() =>
  import('./components/HowItWorksPage').then((m) => ({ default: m.HowItWorksPage })),
) as unknown as React.LazyExoticComponent<
  typeof import('./components/HowItWorksPage').HowItWorksPage
>;

/** Warm the seller chunks on Sell hover/focus so navigation feels instant. */
/** The full seller module drags the publish/sampling graph; load it only when a vault exists. */
async function fetchBrowserSellerListingsLazy(vault: SellerVault) {
  const { fetchBrowserSellerListings } = await import('./lib/sellerVault');
  return fetchBrowserSellerListings(vault);
}

function prefetchSellerRoutes() {
  void import('./components/SellerDashboardPage');
  void import('./components/PublishPage');
}

class RouteErrorBoundary extends React.Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 text-center space-y-3">
        <p className="text-base font-semibold text-[var(--hw-ink)]">This page failed to load</p>
        <p className="text-sm text-[var(--hw-ink-muted)]">
          A newer app version may have been deployed. Reload to continue.
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] cursor-pointer"
        >
          Reload
        </button>
      </div>
    );
  }
}

function LazyRoute({ children }: { children: ReactNode }) {
  return (
    <RouteErrorBoundary>
      <Suspense
        fallback={
          <div className="py-20 flex flex-col items-center justify-center gap-3 text-sm text-[var(--hw-ink-muted)]">
            <Loader2 className="h-6 w-6 animate-spin text-[var(--hw-accent)]" />
            <span>Loading…</span>
          </div>
        }
      >
        {children}
      </Suspense>
    </RouteErrorBoundary>
  );
}

type AppRoute =
  | { page: 'catalog' }
  | { page: 'listing'; listingId: string; swapId?: string }
  | { page: 'creator'; creatorId: string }
  | { page: 'purchases' }
  | { page: 'seller' }
  | { page: 'edit-listing'; listingId: string }
  | { page: 'moderation' }
  | { page: 'publish' }
  | { page: 'about' }
  | { page: 'how-it-works' };

function parseHashRoute(): AppRoute {
  const raw = window.location.hash.replace(/^#/, '') || '/';
  const [pathPart, queryPart] = raw.split('?');
  const params = new URLSearchParams(queryPart ?? '');
  const clean = pathPart.replace(/\/+$/, '') || '/';

  if (clean === '/about') return { page: 'about' };
  if (clean === '/how-it-works') return { page: 'how-it-works' };
  if (clean === '/purchases') return { page: 'purchases' };
  if (clean === '/seller') return { page: 'seller' };
  if (clean.startsWith('/seller/edit/')) {
    const listingId = decodeURIComponent(clean.slice('/seller/edit/'.length));
    if (listingId) return { page: 'edit-listing', listingId };
  }
  if (clean === '/moderation') return { page: 'moderation' };
  if (clean === '/add-listing' || clean === '/publish') return { page: 'publish' };
  if (clean.startsWith('/listing/')) {
    const listingId = decodeURIComponent(clean.slice('/listing/'.length));
    if (listingId) {
      return { page: 'listing', listingId, swapId: params.get('swap') ?? undefined };
    }
  }
  if (clean.startsWith('/creator/')) {
    const creatorId = decodeURIComponent(clean.slice('/creator/'.length));
    if (creatorId) return { page: 'creator', creatorId };
  }
  return { page: 'catalog' };
}

function buildHashUrl(route: AppRoute): string {
  switch (route.page) {
    case 'catalog':
      return '#/';
    case 'about':
      return '#/about';
    case 'how-it-works':
      return '#/how-it-works';
    case 'purchases':
      return '#/purchases';
    case 'seller':
      return '#/seller';
    case 'edit-listing':
      return `#/seller/edit/${encodeURIComponent(route.listingId)}`;
    case 'moderation':
      return '#/moderation';
    case 'publish':
      return '#/add-listing';
    case 'listing': {
      const base = `#/listing/${encodeURIComponent(route.listingId)}`;
      return route.swapId ? `${base}?swap=${encodeURIComponent(route.swapId)}` : base;
    }
    case 'creator':
      return `#/creator/${encodeURIComponent(route.creatorId)}`;
  }
}

function buildFallbackListingFromSwap(swap: StoredBuyerSwap): Listing {
  const chain = getActiveChain();
  const refundLabel = formatRefundWindow(swap.refundTimeoutBlocks, chain);
  return {
    id: swap.listingId,
    title: swap.listingTitle,
    subtitle: 'Resumed from your browser recovery vault',
    category: (LISTING_CATEGORIES.includes(swap.category as Listing['category'])
      ? swap.category
      : 'Software') as Listing['category'],
    creatorName: swap.creatorName,
    creatorId: 'hwk1recovered',
    verifiedDomain: null,
    priceBch: swap.priceBch,
    priceUsd: computeLiveUsdEstimate(swap.priceBch, getCachedUsdPerCoin(chain)),
    fileSize: swap.fileSize,
    formatSummary: swap.formatSummary,
    fulfillment: {
      kind: swap.fulfillmentKind,
      badgeLabel: swap.fulfillmentKind === 'instant' ? 'Instant' : swap.fulfillmentKind,
      headline:
        swap.fulfillmentKind === 'manual'
          ? 'Manual delivery'
          : swap.fulfillmentKind === 'instant'
            ? chain === 'kaspa'
              ? 'Instant delivery (~10 seconds)'
              : 'Instant delivery (~5 seconds)'
            : chain === 'kaspa'
              ? 'Automated delivery (~10s)'
              : 'Automated delivery (~10 min)',
      explanation: `Recovered from browser buyer vault. Unilateral refund after ${refundLabel}.`,
      typicalWait:
        swap.fulfillmentKind === 'instant'
          ? chain === 'kaspa'
            ? '~10 seconds'
            : '~5 seconds'
          : chain === 'kaspa'
            ? '~10 seconds'
            : '~10 minutes',
      refundAfterLabel: refundLabel,
      refundTimeoutBlocks: swap.refundTimeoutBlocks,
      usesServer: swap.fulfillmentKind !== 'manual',
    },
    publishedAt: swap.createdAt.slice(0, 10),
    description: 'Recovered purchase from your browser self-custody vault.',
    contents: [swap.formatSummary],
    protocol: {
      ciphertextHash: swap.ciphertextSha256,
      masterKeyCommitment: swap.hMasterHex,
      ipfsCid: swap.ciphertextUrl,
      anchorTxId: swap.fundTxId ?? '',
      daemonEndpoint: swap.daemonEndpoint,
      pqSignatureAlg: 'ML-DSA-65',
      zkProofSystem: 'SHA256-STARK (FRI)',
      escrowScript: 'OP_SHA256 + CSV',
    },
  };
}

const THEME_STORAGE_KEY = 'hashwick.theme';

function loadInitialDarkMode(): boolean {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light') return false;
    if (saved === 'dark') return true;
  } catch {
    // ignore storage errors
  }
  return true;
}

export const App: React.FC = () => {
  const [darkMode, setDarkMode] = useState<boolean>(loadInitialDarkMode);
  const [route, setRoute] = useState<AppRoute>(() => parseHashRoute());
  const [searchQuery, setSearchQuery] = useState('');
  const [catalogViewKey, setCatalogViewKey] = useState(0);

  const [walletStatus, setWalletStatus] = useState<LiveWalletStatus | null>(null);
  const [chainStatus, setChainStatus] = useState<LiveChainStatus | null>(null);
  const [indexerInfo, setIndexerInfo] = useState<LiveIndexerInfo | null>(null);
  const [connectedWallet, setConnectedWallet] = useState<ConnectedWalletState | null>(() =>
    getActiveChain() === 'kaspa'
      ? kaspaWalletConnector.getState()
      : bchWalletConnector.getState(),
  );
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [promptSellerIdentity, setPromptSellerIdentity] = useState(false);
  const [liveListings, setLiveListings] = useState<Listing[] | null>(null);
  const [directListing, setDirectListing] = useState<Listing | null>(null);
  const [directListingLoading, setDirectListingLoading] = useState(false);
  const [fullEditRow, setFullEditRow] = useState<RemoteSignedListingRow | null>(null);
  const [liveListingRows, setLiveListingRows] = useState<RemoteSignedListingRow[]>([]);
  const [sellerListingRows, setSellerListingRows] = useState<RemoteSignedListingRow[]>([]);
  const [liveRequests, setLiveRequests] = useState<LivePurchaseRequest[]>([]);
  // True when the last listing-catalog fetch failed; liveListings then holds last known data.
  const [listingsStale, setListingsStale] = useState(false);
  // True until the first successful listing-catalog fetch — until then, "no listings" would be a lie.
  const [listingsLoaded, setListingsLoaded] = useState(false);
  const [listingsError, setListingsError] = useState<string | null>(null);
  // True when the last request-list fetch failed; liveRequests then holds last known data.
  const [requestsStale, setRequestsStale] = useState(false);
  // Stale-data banners get a grace period: a single failed poll (deploy
  // restart, network blip, snapshot seeding before first revalidation)
  // must not flash warnings that the next poll clears seconds later.
  const [showStaleBanners, setShowStaleBanners] = useState(false);
  useEffect(() => {
    if (!listingsStale && !requestsStale) {
      setShowStaleBanners(false);
      return;
    }
    const timer = window.setTimeout(() => setShowStaleBanners(true), 6_000);
    return () => window.clearTimeout(timer);
  }, [listingsStale, requestsStale]);
  // True until the first successful request-list fetch — until then, "0 sales" would be a lie.
  const [requestsLoaded, setRequestsLoaded] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [buyerVault, setBuyerVault] = useState(() => loadBuyerVault());
  const bumpVaultVersion = useCallback(() => {
    setBuyerVault(loadBuyerVault());
  }, []);

  const activeChain: HashwickChain =
    indexerInfo?.chain ?? chainStatus?.chain ?? getActiveChain();
  const activeNetwork: HashwickNetwork =
    chainStatus?.network ?? indexerInfo?.network ?? walletStatus?.network ?? getActiveNetwork();

  useEffect(() => {
    setActiveChain(activeChain, activeNetwork);
    setBuyerVault(loadBuyerVault(activeChain, activeNetwork));
    const networkName = activeChain === 'kaspa' ? 'Kaspa' : 'Bitcoin Cash';
    const ticker = activeChain === 'kaspa' ? 'KAS' : 'BCH';
    const title = `Hashwick - Direct Digital Goods on ${networkName}`;
    const description = `Sell and buy digital files for ${ticker} with no middleman. Random verified samples prove the file isn't junk, and an atomic swap guarantees you get the decryption key the moment the seller gets paid.`;
    document.title = title;
    const descMeta = document.querySelector('meta[name="description"]');
    if (descMeta) descMeta.setAttribute('content', description);
  }, [activeChain, activeNetwork]);

  useEffect(() => {
    if (activeChain === 'kaspa') {
      const unsub = kaspaWalletConnector.subscribe(setConnectedWallet);
      void kaspaWalletConnector.tryRestoreSession(
        activeNetwork === 'mainnet' ? 'mainnet' : 'testnet-10',
      );
      return unsub;
    }
    const unsub = bchWalletConnector.subscribe(setConnectedWallet);
    void bchWalletConnector.tryRestoreSession(
      activeNetwork === 'mainnet' ? 'mainnet' : 'chipnet',
    );
    return unsub;
  }, [activeChain, activeNetwork]);

  const navigate = useCallback((next: AppRoute) => {
    setMobileMenuOpen(false);
    const nextHash = buildHashUrl(next);
    if (window.location.hash !== nextHash) {
      window.location.hash = nextHash;
    } else {
      setRoute(next);
    }
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      setRoute(parseHashRoute());
      window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Single-flight: overlapping polls (slow network vs the 20s timer, or a
  // manual refresh during a scheduled one) must not race each other and let
  // an older response overwrite newer state.
  const refreshInFlightRef = useRef<Promise<void> | null>(null);
  // Row->Listing mapping memo: polled fetch wrappers return the previous
  // array by reference when wire text is unchanged, so the (comparatively
  // expensive) remap only reruns when rows or the USD rate actually change.
  const mappedListingsCacheRef = useRef<{
    rows: RemoteSignedListingRow[];
    mapped: Listing[];
    usdPerCoin: number | undefined;
  } | null>(null);
  const snapshotSeededRef = useRef(false);

  const refreshLiveState = useCallback(
    (showActivity = true): Promise<void> => {
      if (refreshInFlightRef.current) return refreshInFlightRef.current;
      const run = (async () => {
        if (showActivity) setRefreshing(true);
        try {
      // Instant first paint from the persisted catalog snapshot (public
      // summaries only), flagged stale until the network refresh below
      // confirms it — a failed refresh keeps showing last-known listings.
      if (!snapshotSeededRef.current) {
        snapshotSeededRef.current = true;
        const snapshotRows = loadCatalogSnapshot();
        if (snapshotRows) {
          const mapped = snapshotRows.map((row, index) => mapRemoteRowToListing(row, index));
          mappedListingsCacheRef.current = {
            rows: snapshotRows,
            mapped,
            usdPerCoin: getCachedUsdPerCoin(),
          };
          setLiveListingRows(snapshotRows);
          setLiveListings(mapped);
          setListingsLoaded(true);
          setListingsStale(true);
        }
      }
      const sellerVault = loadSellerVault();
      const [status, chain, info, listingsResult, requestsResult, , sellerRows] = await Promise.all([
        fetchLiveWalletStatus(),
        fetchChainStatus(),
        fetchIndexerInfoLive(),
        fetchLiveListings(),
        fetchLiveRequests(),
        fetchFiatRatesLive(),
        sellerVault ? fetchBrowserSellerListingsLazy(sellerVault).catch(() => null) : Promise.resolve(null),
      ]);
      // Fetch wrappers return previous references when wire text is unchanged,
      // so reference equality replaces the old JSON.stringify deep compares.
      setWalletStatus((current) => (current === status ? current : status));
      setChainStatus((current) => (current === chain ? current : chain));
      setIndexerInfo((current) => (current === info ? current : info));
      if (listingsResult.ok) {
        setListingsStale(false);
        setListingsLoaded(true);
        setListingsError(null);
        const usdPerCoin = getCachedUsdPerCoin(chain?.chain ?? getActiveChain());
        const mappedCache = mappedListingsCacheRef.current;
        const nextListings =
          mappedCache &&
          mappedCache.rows === listingsResult.listings &&
          mappedCache.usdPerCoin === usdPerCoin
            ? mappedCache.mapped
            : listingsResult.listings.map((row, index) => mapRemoteRowToListing(row, index));
        if (!mappedCache || mappedCache.rows !== listingsResult.listings || mappedCache.usdPerCoin !== usdPerCoin) {
          mappedListingsCacheRef.current = {
            rows: listingsResult.listings,
            mapped: nextListings,
            usdPerCoin,
          };
        }
        setLiveListingRows((current) =>
          current === listingsResult.listings ? current : listingsResult.listings,
        );
        setLiveListings((current) => (current === nextListings ? current : nextListings));
        saveCatalogSnapshot(listingsResult.listings);
      } else {
        // A failed listing fetch must never look like "no listings": keep the last known catalog
        // and flag it, so a transient outage cannot masquerade as an empty storefront.
        setListingsStale(true);
        setListingsError(listingsResult.error);
      }
      if (!sellerVault) {
        setSellerListingRows((current) => (current.length === 0 ? current : []));
      } else if (sellerRows) {
        setSellerListingRows((current) => (current === sellerRows ? current : sellerRows));
      }
      // A failed request-list fetch must never look like "no requests": keep the last known
      // data and flag it, so a transient outage cannot masquerade as zero sales.
      if (requestsResult.ok) {
        setRequestsStale(false);
        setRequestsLoaded(true);
        setLiveRequests((current) =>
          current === requestsResult.requests ? current : requestsResult.requests,
        );
      } else {
        setRequestsStale(true);
      }
      setLiveError(null);
    } catch (err) {
      // If a refresh blows up before the listing result is applied, never let the catalog look
      // freshly empty: flag it stale and surface why so the storefront shows its retry state.
      setListingsStale(true);
      setListingsError((current) =>
        current ?? (err instanceof Error ? err.message : String(err)),
      );
      setLiveError(err instanceof Error ? err.message : String(err));
        } finally {
          setInitialLoading(false);
          if (showActivity) setRefreshing(false);
        }
      })();
      refreshInFlightRef.current = run;
      void run.finally(() => {
        if (refreshInFlightRef.current === run) refreshInFlightRef.current = null;
      });
      return run;
    },
    [],
  );

  useEffect(() => {
    void refreshLiveState();
    const timer = window.setInterval(() => {
      void refreshLiveState(false);
    }, 20_000);
    // Return to a tab after a seller went offline and the badges should already be correct.
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void refreshLiveState(false);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [refreshLiveState]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, darkMode ? 'dark' : 'light');
    } catch {
      // ignore storage errors
    }
  }, [darkMode]);

  const catalog = useMemo(() => liveListings ?? [], [liveListings]);
  const mergedSellerListingRows = useMemo(() => {
    const byId = new Map<string, RemoteSignedListingRow>();
    for (const row of liveListingRows) byId.set(row.listingId, row);
    for (const row of sellerListingRows) byId.set(row.listingId, row);
    const ts = (row: RemoteSignedListingRow) =>
      new Date(row.updatedAt ?? row.signedListing.body.publishedAt).getTime() || 0;
    return [...byId.values()].sort((a, b) => ts(b) - ts(a));
  }, [liveListingRows, sellerListingRows]);
  const activeBlockHeight = chainStatus?.blockHeight ?? walletStatus?.blockHeight ?? null;
  const isLiveBackend = Boolean((chainStatus || indexerInfo || walletStatus) && liveListings !== null);
  const hasDevWallet = Boolean(walletStatus);
  const sellerCreatorIds = new Set<string>();
  const vaultCreatorId = loadSellerVault()?.identity.creator_id;
  if (vaultCreatorId) sellerCreatorIds.add(vaultCreatorId);
  if (walletStatus?.creatorId) sellerCreatorIds.add(walletStatus.creatorId);
  const pendingManualCount = liveRequests.filter(
    (r) => sellerCreatorIds.has(r.creatorId) && isSellerPendingRequest(r),
  ).length;
  const savedSwapsCount = buyerVault.swaps.length;
  const activeAttentionSwaps = buyerVault.swaps.filter(isOpenBuyerSwap).length;

  // Resolve current listing & optional resumed swap for #/listing/<id>
  const activeResumeSwap = useMemo(() => {
    if (route.page !== 'listing' || !route.swapId) return null;
    return buyerVault.swaps.find((s) => s.id === route.swapId) ?? null;
  }, [route, buyerVault.swaps]);

  // The catalog carries lean summaries only; the detail route needs the full
  // signed row (artifacts, sample proofs, previews), so fetch it by ID. This
  // also covers direct links to auto-hidden listings (which public
  // `/api/listings` filters out).
  const routeListingId = route.page === 'listing' ? route.listingId : null;
  const [directListingFailed, setDirectListingFailed] = useState(false);
  const [directRetryKey, setDirectRetryKey] = useState(0);
  useEffect(() => {
    if (!routeListingId) {
      setDirectListing(null);
      setDirectListingLoading(false);
      setDirectListingFailed(false);
      return;
    }
    const catalogEntry = liveListings?.find((item) => item.id === routeListingId);
    if (catalogEntry && !catalogEntry.summaryOnly) {
      setDirectListing(null);
      setDirectListingLoading(false);
      setDirectListingFailed(false);
      return;
    }
    if (directListing?.id === routeListingId) return; // full row already fetched
    let active = true;
    let retryTimer: number | undefined;
    // Drop a stale direct listing while the new ID loads.
    setDirectListing((previous) => (previous?.id === routeListingId ? previous : null));
    setDirectListingFailed(false);
    setDirectListingLoading(true);
    // Retry transient failures with backoff: reference-stable catalog state
    // (polled-fetch memoization) means this effect may not rerun on its own,
    // and a failed fetch must not strand the page on "not found".
    const attempt = (n: number) => {
      void fetchListingByIdLiveDetailed(routeListingId).then((result) => {
        if (!active) return;
        if (result.status === 'ok') {
          setDirectListing(mapRemoteRowToListing(result.row, 0));
          setDirectListingLoading(false);
          return;
        }
        if (result.status === 'not-found') {
          // Definitive 404: no retry — the not-found branch below is correct.
          setDirectListing(null);
          setDirectListingLoading(false);
          return;
        }
        if (n < 2) {
          retryTimer = window.setTimeout(() => attempt(n + 1), 1500);
        } else {
          setDirectListingFailed(true);
          setDirectListingLoading(false);
        }
      });
    };
    attempt(0);
    return () => {
      active = false;
      if (retryTimer) window.clearTimeout(retryTimer);
    };
  }, [routeListingId, liveListings, directListing, directRetryKey]);

  // Edit route needs the full signed row too (revision signing derives from it).
  const routeEditId = route.page === 'edit-listing' ? route.listingId : null;
  useEffect(() => {
    if (!routeEditId) {
      setFullEditRow(null);
      return;
    }
    const merged = mergedSellerListingRows.find((r) => r.listingId === routeEditId);
    if (merged && !merged.summaryOnly) return;
    if (fullEditRow?.listingId === routeEditId) return;
    let active = true;
    void fetchListingByIdLive(routeEditId).then((row) => {
      if (active) setFullEditRow(row);
    });
    return () => {
      active = false;
    };
  }, [routeEditId, mergedSellerListingRows, fullEditRow]);

  const activeListing = useMemo(() => {
    if (route.page !== 'listing') return null;
    if (directListing && directListing.id === route.listingId) return directListing;
    const found = catalog.find((item) => item.id === route.listingId);
    if (found && !found.summaryOnly) return found;
    if (activeResumeSwap) return buildFallbackListingFromSwap(activeResumeSwap);
    return null;
  }, [route, catalog, activeResumeSwap, directListing]);

  // Footer "Contact" link: open the About page scrolled down to the contact cards.
  // The scroll runs directly in the effect: consuming the flag inside a timed
  // callback would re-render, change this effect's deps, and run its cleanup,
  // cancelling the timer before it ever fires.
  const [pendingContactScroll, setPendingContactScroll] = useState(false);
  useEffect(() => {
    if (route.page !== 'about' || !pendingContactScroll) return;
    setPendingContactScroll(false);
    document
      .getElementById('contact')
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [route.page, pendingContactScroll]);

  const openAboutContact = () => {
    setPendingContactScroll(true);
    navigate({ page: 'about' });
  };

  const handleSearchChange = (value: string) => {
    setSearchQuery(value);
    if (route.page !== 'catalog' && value.trim()) {
      navigate({ page: 'catalog' });
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[var(--hw-bg)] text-[var(--hw-ink)] transition-colors duration-200">
      {/* Persistent Top Navigation */}
      <header className="sticky top-0 z-30 border-b border-[var(--hw-border)]/80 bg-[var(--hw-bg)]/90 backdrop-blur-xl">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 h-16 flex items-center justify-between gap-2.5 sm:gap-5">
          <div className="flex items-center gap-2.5 sm:gap-3.5 shrink-0">
            <button
              onClick={() => {
                setSearchQuery('');
                setCatalogViewKey((key) => key + 1);
                navigate({ page: 'catalog' });
              }}
              className="inline-flex items-center rounded-lg cursor-pointer"
              aria-label="Hashwick home"
            >
              <HashwickLogo />
            </button>

            <ChainSwitcher
              activeChain={activeChain}
              activeNetwork={activeNetwork}
              isLiveBackend={isLiveBackend}
              initialLoading={initialLoading}
              refreshing={refreshing}
              activeBlockHeight={activeBlockHeight}
              onRefresh={() => void refreshLiveState()}
            />
          </div>

          <div className="hidden md:flex items-center flex-1 max-w-sm relative">
            <Search className="h-4 w-4 text-[var(--hw-ink-faint)] absolute left-3.5 pointer-events-none" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => handleSearchChange(e.target.value)}
              placeholder="Search listings and creators…"
              aria-label="Search listings and creators"
              className="hw-input w-full rounded-xl py-2 pl-10 pr-4 text-sm"
            />
          </div>

          <nav className="hidden sm:flex items-center gap-1.5" aria-label="Main navigation">
            <button
              onClick={() => navigate({ page: 'purchases' })}
              className={`relative inline-flex items-center gap-1.5 rounded-xl px-2.5 sm:px-3 py-2 text-sm font-medium transition-colors cursor-pointer ${
                route.page === 'purchases'
                  ? 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                  : 'text-[var(--hw-ink-muted)] hover:bg-[var(--hw-surface-subtle)] hover:text-[var(--hw-ink)]'
              }`}
              title="Purchases & browser refund vault"
              aria-label="Purchases"
            >
              <ShoppingBag className="h-4 w-4" />
              <span className="hidden xl:inline">Purchases</span>
              {savedSwapsCount > 0 && (
                <span
                  className={`inline-flex min-w-5 h-5 items-center justify-center rounded-full px-1 text-sm font-bold leading-none ${
                    activeAttentionSwaps > 0
                      ? 'bg-[var(--hw-accent)] text-[var(--hw-accent-fg)]'
                      : 'bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)]'
                  }`}
                >
                  {savedSwapsCount}
                </span>
              )}
            </button>

            <button
              onMouseEnter={prefetchSellerRoutes}
              onFocus={prefetchSellerRoutes}
              onClick={() => {
                void refreshLiveState(false);
                navigate({ page: 'seller' });
              }}
              className={`relative inline-flex items-center gap-1.5 rounded-xl px-2.5 sm:px-3 py-2 text-sm font-semibold transition-colors cursor-pointer ${
                route.page === 'seller' || route.page === 'publish'
                  ? 'bg-[var(--hw-accent)] text-[var(--hw-accent-fg)]'
                  : 'bg-[var(--hw-accent-soft)] text-[var(--hw-accent)] hover:bg-[var(--hw-accent)] hover:text-[var(--hw-accent-fg)]'
              }`}
              title="Seller Dashboard"
              aria-label="Seller Dashboard"
            >
              <LayoutDashboard className="h-4 w-4" />
              <span className="hidden sm:inline">Sell</span>
              {pendingManualCount > 0 && (
                <span className="inline-flex min-w-5 h-5 items-center justify-center rounded-full px-1 text-sm font-bold bg-[var(--hw-lime)] text-[var(--hw-lime-fg)] leading-none">
                  {pendingManualCount}
                </span>
              )}
            </button>

            <button
              onClick={() => setWalletModalOpen(true)}
              className={`inline-flex items-center gap-1.5 rounded-xl px-2.5 sm:px-3 py-2 text-sm font-medium transition-colors cursor-pointer ${
                connectedWallet
                  ? 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                  : 'text-[var(--hw-ink-muted)] hover:bg-[var(--hw-surface-subtle)] hover:text-[var(--hw-ink)]'
              }`}
              title={
                connectedWallet
                  ? `${connectedWallet.walletName}: ${connectedWallet.address}`
                  : `Connect a ${activeChain === 'kaspa' ? 'Kaspa' : 'BCH'} wallet`
              }
              aria-label={connectedWallet ? 'Wallet details' : 'Connect wallet'}
            >
              <Wallet className="h-4 w-4 shrink-0" />
              <span className="hidden xl:inline font-mono-code text-sm">
                {connectedWallet
                  ? `${connectedWallet.address.slice(0, 8)}…${connectedWallet.address.slice(-4)}`
                  : 'Wallet'}
              </span>
            </button>

            <button
              onClick={() => setDarkMode(!darkMode)}
              className="rounded-xl p-2 text-[var(--hw-ink-muted)] hover:bg-[var(--hw-surface-subtle)] hover:text-[var(--hw-ink)] transition-colors cursor-pointer"
              aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
              title={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
            >
              {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </nav>

          {/* Compact mobile menu toggle so the logo + coin switcher always fit */}
          <button
            type="button"
            onClick={() => setMobileMenuOpen((open) => !open)}
            className="relative sm:hidden inline-flex items-center justify-center rounded-xl p-2 text-[var(--hw-ink-muted)] hover:bg-[var(--hw-surface-subtle)] hover:text-[var(--hw-ink)] transition-colors cursor-pointer"
            aria-label={mobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
            aria-expanded={mobileMenuOpen}
          >
            {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
            {!mobileMenuOpen && (activeAttentionSwaps > 0 || pendingManualCount > 0) && (
              <span className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-[var(--hw-accent)]" />
            )}
          </button>
        </div>

        {mobileMenuOpen && (
          <div className="sm:hidden border-t border-[var(--hw-border)] bg-[var(--hw-surface)] px-4 py-3 space-y-1.5">
            <button
              type="button"
              onClick={() => navigate({ page: 'purchases' })}
              className={`w-full flex items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors cursor-pointer ${
                route.page === 'purchases'
                  ? 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                  : 'text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)]'
              }`}
            >
              <span className="inline-flex items-center gap-2.5">
                <ShoppingBag className="h-4 w-4" />
                Purchases
              </span>
              {savedSwapsCount > 0 && (
                <span
                  className={`inline-flex min-w-5 h-5 items-center justify-center rounded-full px-1.5 text-xs font-bold leading-none ${
                    activeAttentionSwaps > 0
                      ? 'bg-[var(--hw-accent)] text-[var(--hw-accent-fg)]'
                      : 'bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)]'
                  }`}
                >
                  {savedSwapsCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onMouseEnter={prefetchSellerRoutes}
              onFocus={prefetchSellerRoutes}
              onClick={() => {
                void refreshLiveState(false);
                navigate({ page: 'seller' });
              }}
              className={`w-full flex items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-sm font-semibold transition-colors cursor-pointer ${
                route.page === 'seller' || route.page === 'publish'
                  ? 'bg-[var(--hw-accent)] text-[var(--hw-accent-fg)]'
                  : 'bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
              }`}
            >
              <span className="inline-flex items-center gap-2.5">
                <LayoutDashboard className="h-4 w-4" />
                Sell
              </span>
              {pendingManualCount > 0 && (
                <span className="inline-flex min-w-5 h-5 items-center justify-center rounded-full px-1.5 text-xs font-bold bg-[var(--hw-lime)] text-[var(--hw-lime-fg)] leading-none">
                  {pendingManualCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                setMobileMenuOpen(false);
                setWalletModalOpen(true);
              }}
              className={`w-full flex items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors cursor-pointer ${
                connectedWallet
                  ? 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                  : 'text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)]'
              }`}
            >
              <span className="inline-flex items-center gap-2.5 min-w-0">
                <Wallet className="h-4 w-4 shrink-0" />
                <span className="truncate">
                  {connectedWallet
                    ? `${connectedWallet.walletName} (${connectedWallet.address.slice(0, 8)}…${connectedWallet.address.slice(-4)})`
                    : `Connect ${activeChain === 'kaspa' ? 'Kaspa' : 'BCH'} Wallet`}
                </span>
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setDarkMode(!darkMode);
                setMobileMenuOpen(false);
              }}
              className="w-full flex items-center gap-2.5 rounded-xl px-3 py-2.5 text-sm font-medium text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] transition-colors cursor-pointer"
            >
              {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              {darkMode ? 'Light mode' : 'Dark mode'}
            </button>
          </div>
        )}
      </header>

      {isLiveBackend && activeChain === 'bch' && activeNetwork === 'chipnet' && (
        <div className="border-b border-[var(--hw-warning)]/30 bg-[var(--hw-warning-soft)] px-4 py-2 text-center text-sm font-medium text-[var(--hw-warning)]">
          Live on BCH Chipnet (testnet) · test funds only
        </div>
      )}
      {isLiveBackend && activeChain === 'kaspa' && activeNetwork !== 'mainnet' && (
        <div className="border-b border-[var(--hw-warning)]/30 bg-[var(--hw-warning-soft)] px-4 py-2 text-center text-sm font-medium text-[var(--hw-warning)]">
          Live on Kaspa Testnet-10 · test funds only
        </div>
      )}

      {/* Main Full-Page Router Content */}
      <main className="flex-1 mx-auto w-full max-w-6xl px-4 sm:px-6 py-7 sm:py-10">
        {liveError && (
          <div
            role="status"
            className="mb-5 rounded-xl border border-[var(--hw-warning)]/30 bg-[var(--hw-warning-soft)] px-4 py-2.5 text-sm text-[var(--hw-warning)]"
          >
            Live storefront unavailable. Retrying automatically.
          </div>
        )}
        {requestsStale && showStaleBanners && (
          <div
            role="status"
            className="mb-5 rounded-xl border border-[var(--hw-warning)]/30 bg-[var(--hw-warning-soft)] px-4 py-2.5 text-sm text-[var(--hw-warning)]"
          >
            Storefront request list is unreachable — showing your last known sales and requests.
            Retrying automatically.
          </div>
        )}
        {route.page === 'creator' && (
          <CreatorPage
            creatorId={route.creatorId}
            chain={activeChain}
            listings={catalog}
            connectedWallet={connectedWallet}
            onOpenListing={(listingId) => navigate({ page: 'listing', listingId })}
            onBack={() => navigate({ page: 'catalog' })}
          />
        )}

        {route.page === 'listing' && (
          <>
            {activeListing ? (
              <ListingPage
                key={`${activeListing.id}:${activeResumeSwap?.id ?? 'fresh'}`}
                listing={activeListing}
                chain={activeChain}
                network={activeNetwork}
                liveMode={isLiveBackend}
                hasDevWallet={hasDevWallet}
                connectedWallet={connectedWallet}
                defaultRefundAddress={
                  buyerVault.defaultRefundAddress || connectedWallet?.address || ''
                }
                resumeSwap={activeResumeSwap}
                onRefreshLive={refreshLiveState}
                onVaultChange={bumpVaultVersion}
                onOpenSellerDash={() => {
                  void refreshLiveState();
                  navigate({ page: 'seller' });
                }}
                onOpenWalletConnect={() => setWalletModalOpen(true)}
                onOpenCreator={(creatorId) => navigate({ page: 'creator', creatorId })}
                onBack={() => navigate({ page: 'catalog' })}
              />
            ) : initialLoading || directListingLoading ? (
              <div className="py-20 flex flex-col items-center justify-center gap-3 text-sm text-[var(--hw-ink-muted)]">
                <Loader2 className="h-6 w-6 animate-spin text-[var(--hw-accent)]" />
                <span>Loading listing…</span>
              </div>
            ) : !listingsLoaded || directListingFailed ? (
              <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-12 text-center space-y-4">
                <h1 className="text-lg font-bold text-[var(--hw-ink)]">Storefront unreachable</h1>
                <p className="text-sm text-[var(--hw-ink-muted)]">
                  We couldn&apos;t load the catalog, so we can&apos;t confirm whether the listing{' '}
                  <code className="font-mono-code">{route.listingId}</code> exists. This is not a
                  missing listing — the storefront is temporarily unavailable
                  {listingsError ? ` (${listingsError})` : ''}.
                </p>
                <div className="flex items-center justify-center gap-3 pt-1">
                  <button
                    onClick={() => {
                      setDirectListingFailed(false);
                      setDirectRetryKey((k) => k + 1);
                      void refreshLiveState();
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] cursor-pointer"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Retry
                  </button>
                  <button
                    onClick={() => navigate({ page: 'catalog' })}
                    className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-semibold border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink)] cursor-pointer"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    Back to Marketplace
                  </button>
                </div>
              </div>
            ) : (
              <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-12 text-center space-y-4">
                <h1 className="text-lg font-bold text-[var(--hw-ink)]">Listing not found</h1>
                <p className="text-sm text-[var(--hw-ink-muted)]">
                  The listing <code className="font-mono-code">{route.listingId}</code> is not in
                  the active catalog. If you already paid for it, check{' '}
                  <strong>Purchases</strong> to recover your download or refund.
                </p>
                <div className="flex items-center justify-center gap-3 pt-1">
                  <button
                    onClick={() => navigate({ page: 'catalog' })}
                    className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] cursor-pointer"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    Back to Marketplace
                  </button>
                  <button
                    onClick={() => navigate({ page: 'purchases' })}
                    className="rounded-xl px-4 py-2 text-sm font-semibold border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink)] cursor-pointer"
                  >
                    Open Purchases
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        {route.page === 'purchases' && (
          <PurchasesPage
            chain={activeChain}
            network={activeNetwork}
            hasDevWallet={hasDevWallet}
            connectedWalletAddress={connectedWallet?.address ?? null}
            onResumeSwap={(swap) =>
              navigate({ page: 'listing', listingId: swap.listingId, swapId: swap.id })
            }
            onVaultChange={bumpVaultVersion}
            onRefreshLive={refreshLiveState}
            onBack={() => navigate({ page: 'catalog' })}
          />
        )}

        {route.page === 'seller' && (
          <LazyRoute>
            <SellerDashboardPage
              walletStatus={walletStatus}
              connectedWallet={connectedWallet}
              chain={activeChain}
              network={activeNetwork}
              requests={liveRequests}
              listingRows={mergedSellerListingRows}
              salesLoading={!requestsLoaded}
              storefrontRefreshing={refreshing}
              onOpenListing={(listingId) => navigate({ page: 'listing', listingId })}
              onEditListing={(listingId) => navigate({ page: 'edit-listing', listingId })}
              onOpenWalletConnect={() => setWalletModalOpen(true)}
              onOpenPublish={() => navigate({ page: 'publish' })}
              onRefresh={refreshLiveState}
              onBack={() => navigate({ page: 'catalog' })}
              initialPromptIdentity={promptSellerIdentity}
              onConsumePromptIdentity={() => setPromptSellerIdentity(false)}
            />
          </LazyRoute>
        )}

        {route.page === 'edit-listing' && (() => {
          const mergedRow =
            mergedSellerListingRows.find((r) => r.listingId === route.listingId) ?? null;
          const editingRow =
            fullEditRow?.listingId === route.listingId
              ? fullEditRow
              : mergedRow && !mergedRow.summaryOnly
                ? mergedRow
                : null;
          const editingNeedsFull = Boolean(mergedRow?.summaryOnly) && !editingRow;
          return editingNeedsFull ? (
            <div className="py-20 flex flex-col items-center justify-center gap-3 text-sm text-[var(--hw-ink-muted)]">
              <Loader2 className="h-6 w-6 animate-spin text-[var(--hw-accent)]" />
              <span>Loading listing…</span>
            </div>
          ) : editingRow ? (
            <LazyRoute>
              <PublishPage
                key={`edit:${editingRow.listingId}`}
              editingListing={editingRow}
              chain={activeChain}
              network={activeNetwork}
              liveMode={isLiveBackend}
              hasDevWallet={hasDevWallet}
              connectedWallet={connectedWallet}
              indexerInfo={indexerInfo}
              onOpenWalletConnect={() => setWalletModalOpen(true)}
              onPublished={refreshLiveState}
              onOpenListing={(listingId) => navigate({ page: 'listing', listingId })}
                onBack={() => navigate({ page: 'seller' })}
              />
            </LazyRoute>
          ) : (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 text-center space-y-3">
              <p className="text-base font-semibold text-[var(--hw-ink)]">Listing not found</p>
              <button
                type="button"
                onClick={() => navigate({ page: 'seller' })}
                className="rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] cursor-pointer"
              >
                Back to Seller Dashboard
              </button>
            </div>
          );
        })()}

        {route.page === 'moderation' && (
          <LazyRoute>
            <ModerationPage
              walletStatus={walletStatus}
              onRefresh={refreshLiveState}
              onBack={() => navigate({ page: 'catalog' })}
            />
          </LazyRoute>
        )}

        {route.page === 'about' && (
          <AboutPage
            chain={activeChain}
            onOpenHowItWorks={() => navigate({ page: 'how-it-works' })}
            onBack={() => navigate({ page: 'catalog' })}
          />
        )}

        {route.page === 'how-it-works' && (
          <LazyRoute>
            <HowItWorksPage
              chain={activeChain}
              onBackToAbout={() => navigate({ page: 'about' })}
            />
          </LazyRoute>
        )}

        {route.page === 'publish' && (
          <LazyRoute>
            <PublishPage
              chain={activeChain}
              network={activeNetwork}
              liveMode={isLiveBackend}
              hasDevWallet={hasDevWallet}
              connectedWallet={connectedWallet}
              indexerInfo={indexerInfo}
              onOpenWalletConnect={() => setWalletModalOpen(true)}
              onPublished={refreshLiveState}
              onOpenListing={(listingId) => navigate({ page: 'listing', listingId })}
              onBack={() => navigate({ page: 'catalog' })}
            />
          </LazyRoute>
        )}

        {route.page === 'catalog' && (
          <CatalogPage
            key={catalogViewKey}
            chain={activeChain}
            catalog={catalog}
            loading={!listingsLoaded && !listingsError}
            listingsLoaded={listingsLoaded}
            listingsStale={listingsStale && showStaleBanners}
            listingsError={listingsError}
            onRetry={() => void refreshLiveState()}
            searchQuery={searchQuery}
            onSearchChange={handleSearchChange}
            onOpenListing={(listingId) => navigate({ page: 'listing', listingId })}
            onOpenCreator={(creatorId) => navigate({ page: 'creator', creatorId })}
            onOpenHowItWorks={() => navigate({ page: 'how-it-works' })}
            onOpenAbout={() => navigate({ page: 'about' })}
            onOpenSeller={() => navigate({ page: 'seller' })}
            onOpenPublish={() => {
              if (!loadSellerVault() && !walletStatus) {
                setPromptSellerIdentity(true);
                navigate({ page: 'seller' });
                return;
              }
              navigate({ page: 'publish' });
            }}
          />
        )}
      </main>

      {/* Minimal Footer */}
      <footer className="mt-12 sm:mt-16 border-t border-[var(--hw-border)] bg-[var(--hw-surface)]/50">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-7 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 text-sm text-[var(--hw-ink-muted)]">
          <div className="flex flex-wrap items-center gap-5">
            <div className="flex items-center gap-2.5">
              <HashwickMark className="h-5 w-5" small />
              <span className="font-semibold text-[var(--hw-ink)]">{STOREFRONT_INFO.name}</span>
            </div>
            <button
              onClick={() => navigate({ page: 'about' })}
              className="hover:text-[var(--hw-ink)] transition-colors cursor-pointer"
            >
              About
            </button>
            <button
              onClick={() => navigate({ page: 'how-it-works' })}
              className="hover:text-[var(--hw-ink)] transition-colors cursor-pointer"
            >
              How It Works
            </button>
            <button
              onClick={openAboutContact}
              className="hover:text-[var(--hw-ink)] transition-colors cursor-pointer"
            >
              Contact
            </button>
          </div>
          <span className="text-sm text-[var(--hw-ink-faint)]">
            Powered by{' '}
            <a
              href="https://github.com/hurndev/hashwick"
              target="_blank"
              rel="noreferrer"
              className="font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-accent)] hover:underline"
            >
              Hashwick Protocol
            </a>
          </span>
        </div>
      </footer>
      <WalletConnectModal
        open={walletModalOpen}
        chain={activeChain}
        network={activeNetwork}
        connectedWallet={connectedWallet}
        onClose={() => setWalletModalOpen(false)}
      />
    </div>
  );
};

export default App;
