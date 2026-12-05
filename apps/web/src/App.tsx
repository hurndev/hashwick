import React, {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Check,
  Clock,
  Globe,
  Hourglass,
  LayoutDashboard,
  Loader2,
  Moon,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  ShoppingBag,
  SlidersHorizontal,
  Sun,
  Wallet,
  Zap,
} from 'lucide-react';
import { Category, LISTINGS, Listing, STOREFRONT_INFO } from './data/listings';
import { loadBuyerVault, type StoredBuyerSwap } from './lib/buyerVault';
import {
  fetchChainStatus,
  fetchIndexerInfoLive,
  fetchLiveListings,
  fetchLiveRequests,
  fetchLiveWalletStatus,
  mapRemoteRowToListing,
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
import { HashwickLogo, HashwickMark } from './components/Logo';
import { CoverArt } from './components/CoverArt';
import { AboutPage } from './components/AboutPage';
import { CreatorPage } from './components/CreatorPage';
import { HowItWorksPage } from './components/HowItWorksPage';
import { ListingPage } from './components/ListingPage';
import { ModerationPage } from './components/ModerationPage';
import { PublishPage } from './components/PublishPage';
import { PurchasesPage } from './components/PurchasesPage';
import { SellerDashboardPage } from './components/SellerDashboardPage';
import { WalletConnectModal } from './components/WalletConnectModal';

const CATEGORIES: Category[] = [
  'All',
  'Music',
  'Books & Zines',
  'Software',
  'Datasets',
  'Audio & Samples',
];

type AppRoute =
  | { page: 'catalog' }
  | { page: 'listing'; listingId: string; swapId?: string }
  | { page: 'creator'; creatorId: string }
  | { page: 'purchases' }
  | { page: 'seller' }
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
  const refundLabel =
    swap.refundTimeoutBlocks === 2
      ? '2 blocks (~20 min)'
      : `${Math.max(1, Math.round(swap.refundTimeoutBlocks / 6))} hours`;
  return {
    id: swap.listingId,
    title: swap.listingTitle,
    subtitle: 'Resumed from your browser recovery vault',
    category: (['Music', 'Books & Zines', 'Software', 'Datasets', 'Audio & Samples'].includes(
      swap.category,
    )
      ? swap.category
      : 'Software') as Listing['category'],
    creatorName: swap.creatorName,
    creatorId: 'hwk1recovered',
    verifiedDomain: null,
    priceBch: swap.priceBch,
    priceUsd: Number((swap.priceBch * 400).toFixed(2)),
    fileSize: swap.fileSize,
    formatSummary: swap.formatSummary,
    fulfillment: {
      kind: swap.fulfillmentKind,
      badgeLabel: swap.fulfillmentKind === 'instant' ? 'Instant' : swap.fulfillmentKind,
      headline:
        swap.fulfillmentKind === 'manual'
          ? 'Manual delivery'
          : swap.fulfillmentKind === 'instant'
            ? 'Instant delivery (~5 seconds)'
            : 'Automated delivery (~10 min)',
      explanation: `Recovered from browser buyer vault. Unilateral refund after ${refundLabel} (${swap.refundTimeoutBlocks} blocks).`,
      typicalWait: swap.fulfillmentKind === 'instant' ? '~5 seconds' : '~10 minutes',
      refundAfterLabel: refundLabel,
      refundTimeoutBlocks: swap.refundTimeoutBlocks,
      usesServer: swap.fulfillmentKind !== 'manual',
    },
    publishedAt: swap.createdAt.slice(0, 10),
    coverVariant: 'amber-telemetry',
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
  const [activeCategory, setActiveCategory] = useState<Category>('All');
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [onlyInstant, setOnlyInstant] = useState(false);
  const [onlyVerifiedDomain, setOnlyVerifiedDomain] = useState(false);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const filterMenuRef = useRef<HTMLDivElement | null>(null);

  const [walletStatus, setWalletStatus] = useState<LiveWalletStatus | null>(null);
  const [chainStatus, setChainStatus] = useState<LiveChainStatus | null>(null);
  const [indexerInfo, setIndexerInfo] = useState<LiveIndexerInfo | null>(null);
  const [connectedWallet, setConnectedWallet] = useState<ConnectedWalletState | null>(() =>
    bchWalletConnector.getState(),
  );
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [liveListings, setLiveListings] = useState<Listing[] | null>(null);
  const [liveListingRows, setLiveListingRows] = useState<RemoteSignedListingRow[]>([]);
  const [liveRequests, setLiveRequests] = useState<LivePurchaseRequest[]>([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [vaultVersion, setVaultVersion] = useState(0);

  const activeNetwork = chainStatus?.network ?? indexerInfo?.network ?? walletStatus?.network ?? 'chipnet';

  useEffect(() => {
    const unsub = bchWalletConnector.subscribe(setConnectedWallet);
    void bchWalletConnector.tryRestoreSession(activeNetwork);
    return unsub;
  }, [activeNetwork]);

  const buyerVault = useMemo(() => {
    void vaultVersion;
    return loadBuyerVault();
  }, [vaultVersion]);

  const navigate = useCallback((next: AppRoute) => {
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

  const refreshLiveState = useCallback(async (showActivity = true) => {
    if (showActivity) setRefreshing(true);
    try {
      const [status, chain, info, rows, requests] = await Promise.all([
        fetchLiveWalletStatus(),
        fetchChainStatus(),
        fetchIndexerInfoLive(),
        fetchLiveListings(),
        fetchLiveRequests(),
      ]);
      setWalletStatus((current) =>
        JSON.stringify(current) === JSON.stringify(status) ? current : status,
      );
      setChainStatus((current) =>
        JSON.stringify(current) === JSON.stringify(chain) ? current : chain,
      );
      setIndexerInfo((current) =>
        JSON.stringify(current) === JSON.stringify(info) ? current : info,
      );
      if (rows) {
        const nextListings = rows.map((row, index) => mapRemoteRowToListing(row, index));
        setLiveListingRows((current) =>
          JSON.stringify(current) === JSON.stringify(rows) ? current : rows,
        );
        setLiveListings((current) =>
          JSON.stringify(current) === JSON.stringify(nextListings) ? current : nextListings,
        );
      }
      setLiveRequests((current) =>
        JSON.stringify(current) === JSON.stringify(requests) ? current : requests,
      );
    } finally {
      setInitialLoading(false);
      if (showActivity) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void refreshLiveState();
    const timer = window.setInterval(() => {
      void refreshLiveState(false);
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [refreshLiveState]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, darkMode ? 'dark' : 'light');
    } catch {
      // ignore storage errors
    }
  }, [darkMode]);

  useEffect(() => {
    if (!filterMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (filterMenuRef.current && !filterMenuRef.current.contains(e.target as Node)) {
        setFilterMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFilterMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [filterMenuOpen]);

  const activeFilterCount = (onlyInstant ? 1 : 0) + (onlyVerifiedDomain ? 1 : 0);

  const catalog = liveListings !== null ? liveListings : LISTINGS;
  const activeBlockHeight = chainStatus?.blockHeight ?? walletStatus?.blockHeight ?? null;
  const isLiveBackend = Boolean((chainStatus || indexerInfo || walletStatus) && liveListings !== null);
  const hasDevWallet = Boolean(walletStatus);
  const pendingManualCount = liveRequests.filter(
    (r) => r.status === 'requested' || r.status === 'funded' || r.status === 'waiting_confirm',
  ).length;
  const savedSwapsCount = buyerVault.swaps.length;
  const activeAttentionSwaps = buyerVault.swaps.filter(
    (s) => s.status === 'requested' || s.status === 'waiting_confirm' || s.status === 'settling',
  ).length;

  const featuredListing = useMemo(
    () => catalog.find((item) => item.featured) ?? catalog[0],
    [catalog],
  );

  const filteredListings = useMemo(() => {
    const q = deferredSearchQuery.trim().toLowerCase();
    return catalog.filter((item) => {
      if (activeCategory !== 'All' && item.category !== activeCategory) return false;
      if (onlyInstant && item.fulfillment.kind !== 'instant') return false;
      if (onlyVerifiedDomain && !item.verifiedDomain) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.subtitle.toLowerCase().includes(q) ||
        item.creatorName.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q) ||
        (item.verifiedDomain && item.verifiedDomain.toLowerCase().includes(q))
      );
    });
  }, [catalog, activeCategory, deferredSearchQuery, onlyInstant, onlyVerifiedDomain]);

  const showSpotlight =
    Boolean(featuredListing) &&
    activeCategory === 'All' &&
    !searchQuery.trim() &&
    !onlyInstant &&
    !onlyVerifiedDomain;

  const gridListings =
    showSpotlight && featuredListing
      ? filteredListings.filter((item) => item.id !== featuredListing.id)
      : filteredListings;

  // Resolve current listing & optional resumed swap for #/listing/<id>
  const activeResumeSwap = useMemo(() => {
    if (route.page !== 'listing' || !route.swapId) return null;
    return buyerVault.swaps.find((s) => s.id === route.swapId) ?? null;
  }, [route, buyerVault.swaps]);

  const activeListing = useMemo(() => {
    if (route.page !== 'listing') return null;
    const found = catalog.find((item) => item.id === route.listingId);
    if (found) return found;
    if (activeResumeSwap) return buildFallbackListingFromSwap(activeResumeSwap);
    return null;
  }, [route, catalog, activeResumeSwap]);

  const handleSearchChange = (value: string) => {
    setSearchQuery(value);
    if (route.page !== 'catalog' && value.trim()) {
      navigate({ page: 'catalog' });
    }
  };

  const handleListingKeyDown = (event: React.KeyboardEvent<HTMLElement>, listingId: string) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    navigate({ page: 'listing', listingId });
  };

  return (
    <div className="min-h-screen flex flex-col bg-[var(--hw-bg)] text-[var(--hw-ink)] transition-colors duration-200">
      {/* Persistent Top Navigation */}
      <header className="sticky top-0 z-30 border-b border-[var(--hw-border)]/80 bg-[var(--hw-bg)]/90 backdrop-blur-xl">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 h-16 flex items-center justify-between gap-3 sm:gap-5">
          <div className="flex items-center gap-4 shrink-0">
            <button
              onClick={() => {
                setActiveCategory('All');
                setSearchQuery('');
                setOnlyInstant(false);
                setOnlyVerifiedDomain(false);
                navigate({ page: 'catalog' });
              }}
              className="rounded-lg cursor-pointer"
              aria-label="Hashwick home"
            >
              <HashwickLogo />
            </button>

            <button
              onClick={() => void refreshLiveState()}
              className="hidden sm:flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-[var(--hw-ink-muted)] hover:bg-[var(--hw-surface-subtle)] transition-colors cursor-pointer"
              title={
                isLiveBackend && activeBlockHeight !== null
                  ? `${activeNetwork.toUpperCase()} · Block ${activeBlockHeight} · Click to refresh`
                  : 'Offline preview · Click to retry the live connection'
              }
              aria-label="Refresh network status"
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  isLiveBackend
                    ? 'bg-[var(--hw-verified)]'
                    : initialLoading
                      ? 'bg-[var(--hw-accent)] animate-pulse'
                      : 'bg-[var(--hw-ink-faint)]'
                }`}
              />
              <span className="hidden lg:inline">
                {initialLoading ? 'Connecting' : isLiveBackend ? activeNetwork : 'Preview'}
              </span>
              <RefreshCw className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`} />
            </button>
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

          <nav className="flex items-center gap-1 sm:gap-1.5" aria-label="Main navigation">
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
                  : 'Connect a BCH wallet'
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
        </div>
      </header>

      {/* Main Full-Page Router Content */}
      <main className="flex-1 mx-auto w-full max-w-6xl px-4 sm:px-6 py-7 sm:py-10">
        {route.page === 'creator' && (
          <CreatorPage
            creatorId={route.creatorId}
            listings={catalog}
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
                liveMode={isLiveBackend}
                hasDevWallet={hasDevWallet}
                connectedWallet={connectedWallet}
                defaultRefundAddress={
                  buyerVault.defaultRefundAddress || connectedWallet?.address || ''
                }
                resumeSwap={activeResumeSwap}
                onRefreshLive={refreshLiveState}
                onVaultChange={() => setVaultVersion((v) => v + 1)}
                onOpenSellerDash={() => {
                  void refreshLiveState();
                  navigate({ page: 'seller' });
                }}
                onOpenCreator={(creatorId) => navigate({ page: 'creator', creatorId })}
                onBack={() => navigate({ page: 'catalog' })}
              />
            ) : initialLoading ? (
              <div className="py-20 flex flex-col items-center justify-center gap-3 text-sm text-[var(--hw-ink-muted)]">
                <Loader2 className="h-6 w-6 animate-spin text-[var(--hw-accent)]" />
                <span>Loading listing from BCH indexer…</span>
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
            hasDevWallet={hasDevWallet}
            connectedWalletAddress={connectedWallet?.address ?? null}
            onResumeSwap={(swap) =>
              navigate({ page: 'listing', listingId: swap.listingId, swapId: swap.id })
            }
            onVaultChange={() => setVaultVersion((v) => v + 1)}
            onRefreshLive={refreshLiveState}
            onBack={() => navigate({ page: 'catalog' })}
          />
        )}

        {route.page === 'seller' && (
          <SellerDashboardPage
            walletStatus={walletStatus}
            connectedWallet={connectedWallet}
            network={activeNetwork}
            requests={liveRequests}
            listingRows={liveListingRows}
            onOpenListing={(listingId) => navigate({ page: 'listing', listingId })}
            onOpenWalletConnect={() => setWalletModalOpen(true)}
            onOpenPublish={() => navigate({ page: 'publish' })}
            onRefresh={refreshLiveState}
            onBack={() => navigate({ page: 'catalog' })}
          />
        )}

        {route.page === 'moderation' && (
          <ModerationPage
            walletStatus={walletStatus}
            onRefresh={refreshLiveState}
            onBack={() => navigate({ page: 'catalog' })}
          />
        )}

        {route.page === 'about' && (
          <AboutPage
            onOpenHowItWorks={() => navigate({ page: 'how-it-works' })}
            onOpenPublish={() => navigate({ page: 'publish' })}
            onBack={() => navigate({ page: 'catalog' })}
          />
        )}

        {route.page === 'how-it-works' && (
          <HowItWorksPage
            onBackToAbout={() => navigate({ page: 'about' })}
            onBackToMarket={() => navigate({ page: 'catalog' })}
          />
        )}

        {route.page === 'publish' && (
          <PublishPage
            liveMode={isLiveBackend}
            hasDevWallet={hasDevWallet}
            connectedWallet={connectedWallet}
            indexerInfo={indexerInfo}
            onOpenWalletConnect={() => setWalletModalOpen(true)}
            onPublished={refreshLiveState}
            onOpenListing={(listingId) => navigate({ page: 'listing', listingId })}
            onBack={() => navigate({ page: 'catalog' })}
          />
        )}

        {route.page === 'catalog' && (
          <div className="space-y-8 sm:space-y-10">
            {/* Clean Geometric Intro Strip */}
            <section className="flex flex-col md:flex-row md:items-end justify-between gap-4 pb-6 border-b border-[var(--hw-border)]">
              <div className="max-w-2xl space-y-2">
                <h1 className="font-wordmark text-2xl sm:text-[2.15rem] font-bold leading-[1.15] tracking-[-0.03em] text-[var(--hw-ink)]">
                  The digital goods marketplace.
                </h1>
                <p className="text-sm sm:text-base leading-relaxed text-[var(--hw-ink-muted)]">
                  Buy and sell DRM-free music, books, software, and datasets directly, settled
                  atomically on Bitcoin Cash with cryptographic proofs, zero middlemen, and a 0%
                  sales cut.
                </p>
              </div>

              <div className="flex flex-wrap gap-2 text-sm font-mono-code text-[var(--hw-ink-muted)]">
                <button
                  onClick={() => navigate({ page: 'how-it-works' })}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3 py-1.5 hover:border-[var(--hw-ink)] hover:text-[var(--hw-ink)] transition-colors cursor-pointer"
                >
                  <ShieldCheck className="h-3.5 w-3.5 text-[var(--hw-verified)]" />
                  Post-Quantum ZK
                </button>
                <button
                  onClick={() => navigate({ page: 'about' })}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-transparent px-3 py-1.5 font-semibold bg-[var(--hw-lime)] text-[var(--hw-lime-fg)] hover:border-[var(--hw-ink)] transition-colors cursor-pointer"
                >
                  <Zap className="h-3.5 w-3.5" />
                  0% Sales Cut
                </button>
              </div>
            </section>

            {/* Mobile Search */}
            <div className="md:hidden relative">
              <Search className="h-4 w-4 text-[var(--hw-ink-faint)] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => handleSearchChange(e.target.value)}
                placeholder="Search listings, creators, domains…"
                className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] pl-10 pr-4 py-2.5 text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-border-strong)]"
              />
            </div>

            {/* Category & Filter Bar */}
            <section className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
              <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0">
                {CATEGORIES.map((cat) => {
                  const active = activeCategory === cat;
                  return (
                    <button
                      key={cat}
                      onClick={() => setActiveCategory(cat)}
                      className={`whitespace-nowrap rounded-xl px-3.5 py-2 text-sm font-medium transition-colors cursor-pointer ${
                        active
                          ? 'bg-[var(--hw-ink)] text-[var(--hw-surface)]'
                          : 'text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)]'
                      }`}
                    >
                      {cat}
                    </button>
                  );
                })}
              </div>

              <div className="relative shrink-0 self-start sm:self-auto" ref={filterMenuRef}>
                <button
                  type="button"
                  onClick={() => setFilterMenuOpen((prev) => !prev)}
                  aria-expanded={filterMenuOpen}
                  className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 text-sm font-medium transition-colors cursor-pointer ${
                    activeFilterCount > 0 || filterMenuOpen
                      ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                      : 'border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)]'
                  }`}
                >
                  <SlidersHorizontal className="h-4 w-4" />
                  <span>Filter</span>
                  {activeFilterCount > 0 && (
                    <span className="inline-flex items-center justify-center rounded-full px-1.5 py-0.5 text-sm font-bold leading-none bg-[var(--hw-accent)] text-[var(--hw-accent-fg)]">
                      {activeFilterCount}
                    </span>
                  )}
                </button>

                {filterMenuOpen && (
                  <div className="absolute right-0 mt-2 w-64 rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-2 shadow-xl z-20 space-y-1">
                    <button
                      type="button"
                      onClick={() => setOnlyInstant(!onlyInstant)}
                      className="w-full flex items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left text-sm hover:bg-[var(--hw-surface-subtle)] transition-colors cursor-pointer"
                    >
                      <span className="flex items-center gap-2.5 text-[var(--hw-ink)] font-medium">
                        <Zap className="h-4 w-4 text-[var(--hw-verified)] shrink-0" />
                        Instant delivery
                      </span>
                      <span
                        className={`h-4 w-4 rounded flex items-center justify-center border shrink-0 ${
                          onlyInstant
                            ? 'border-[var(--hw-verified)] bg-[var(--hw-verified)] text-[#09090d]'
                            : 'border-[var(--hw-border-strong)]'
                        }`}
                      >
                        {onlyInstant && <Check className="h-3 w-3 stroke-[3]" />}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setOnlyVerifiedDomain(!onlyVerifiedDomain)}
                      className="w-full flex items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left text-sm hover:bg-[var(--hw-surface-subtle)] transition-colors cursor-pointer"
                    >
                      <span className="flex items-center gap-2.5 text-[var(--hw-ink)] font-medium">
                        <Globe className="h-4 w-4 text-[var(--hw-accent)] shrink-0" />
                        Verified domain
                      </span>
                      <span
                        className={`h-4 w-4 rounded flex items-center justify-center border shrink-0 ${
                          onlyVerifiedDomain
                            ? 'border-[var(--hw-accent)] bg-[var(--hw-accent)] text-white'
                            : 'border-[var(--hw-border-strong)]'
                        }`}
                      >
                        {onlyVerifiedDomain && <Check className="h-3 w-3 stroke-[3]" />}
                      </span>
                    </button>

                    {activeFilterCount > 0 && (
                      <div className="pt-1 mt-1 border-t border-[var(--hw-border)]">
                        <button
                          type="button"
                          onClick={() => {
                            setOnlyInstant(false);
                            setOnlyVerifiedDomain(false);
                          }}
                          className="w-full rounded-xl px-3 py-2 text-sm font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] text-center transition-colors cursor-pointer"
                        >
                          Clear filters
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>

            {/* Featured Spotlight */}
            {showSpotlight && featuredListing && (
              <section>
                <article
                  onClick={() => navigate({ page: 'listing', listingId: featuredListing.id })}
                  onKeyDown={(event) => handleListingKeyDown(event, featuredListing.id)}
                  role="link"
                  tabIndex={0}
                  aria-label={`View ${featuredListing.title}`}
                  className="group grid grid-cols-1 md:grid-cols-12 rounded-2xl overflow-hidden border border-[var(--hw-border)] bg-[var(--hw-surface)] shadow-[0_1px_2px_rgba(20,10,51,0.03)] hover:border-[var(--hw-border-strong)] hover:shadow-[0_16px_40px_rgba(20,10,51,0.08)] transition-all cursor-pointer"
                >
                  <div className="md:col-span-6 aspect-[16/10] md:aspect-auto overflow-hidden">
                    <CoverArt
                      variant={featuredListing.coverVariant}
                      imageUrl={featuredListing.cover?.url ?? null}
                      altText={`${featuredListing.title} cover art`}
                      className="w-full h-full group-hover:scale-[1.02] transition-transform duration-500"
                    />
                  </div>

                  <div className="md:col-span-6 p-5 sm:p-8 flex flex-col justify-between space-y-6">
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                        <span className="font-mono-code uppercase tracking-[0.09em] text-[var(--hw-accent)] font-medium">
                          Featured · {featuredListing.category}
                        </span>
                        <span className="inline-flex items-center gap-1 text-[var(--hw-verified)] font-medium">
                          <Zap className="h-3.5 w-3.5" />
                          {featuredListing.fulfillment.badgeLabel}
                        </span>
                      </div>

                      <h2 className="text-xl sm:text-[1.75rem] font-bold tracking-[-0.025em] leading-tight text-[var(--hw-ink)] group-hover:text-[var(--hw-accent)] transition-colors">
                        {featuredListing.title}
                      </h2>

                      <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                        {featuredListing.subtitle}
                      </p>

                      <div className="flex flex-wrap items-center gap-2 pt-1 text-sm">
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation();
                            navigate({ page: 'creator', creatorId: featuredListing.creatorId });
                          }}
                          className="font-medium text-[var(--hw-ink)] hover:text-[var(--hw-accent)] hover:underline cursor-pointer"
                        >
                          {featuredListing.creatorName}
                        </button>
                        {featuredListing.verifiedDomain && (
                          <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)] text-sm font-medium">
                            <Globe className="h-3 w-3" />
                            {featuredListing.verifiedDomain}
                          </span>
                        )}
                        {(featuredListing.defectReportCount ?? 0) > 0 && (
                          <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)] text-sm font-mono-code">
                            <AlertTriangle className="h-3 w-3" />
                            {featuredListing.defectReportCount} PoP report
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="space-y-3">
                      <div className="font-mono-code text-sm text-[var(--hw-ink-faint)]">
                        {featuredListing.fileSize} · {featuredListing.formatSummary}
                      </div>
                      <div className="pt-4 border-t border-[var(--hw-border)] flex flex-wrap items-center justify-between gap-4">
                        <div className="flex items-center gap-2.5">
                          <span className="inline-flex items-center rounded-full px-3 py-1 font-mono-code text-sm font-bold leading-none bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]">
                            {featuredListing.priceBch} BCH
                          </span>
                          <span className="font-mono-code text-sm text-[var(--hw-ink-muted)]">
                            ≈ ${featuredListing.priceUsd.toFixed(2)}
                          </span>
                        </div>

                        <span className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] group-hover:bg-[var(--hw-accent-hover)] transition-colors">
                          View
                          <ArrowUpRight className="h-3.5 w-3.5" />
                        </span>
                      </div>
                    </div>
                  </div>
                </article>
              </section>
            )}

            {/* Catalog Grid */}
            {(gridListings.length > 0 || !showSpotlight) && (
            <section className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
                  {showSpotlight
                    ? 'Recent Listings'
                    : `Matching Listings (${filteredListings.length})`}
                </h2>
              </div>

              {catalog.length === 0 ? (
                <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 sm:p-12 text-center space-y-3">
                  <p className="text-base font-semibold text-[var(--hw-ink)]">
                    No listings yet
                  </p>
                  <p className="text-sm text-[var(--hw-ink-muted)] max-w-md mx-auto">
                    This storefront is empty. Connect a BCH wallet and add the first listing.
                  </p>
                  <button
                    onClick={() => navigate({ page: 'publish' })}
                    className="mt-1 inline-flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] transition-colors cursor-pointer"
                  >
                    <Plus className="h-4 w-4" />
                    Add listing
                  </button>
                </div>
              ) : gridListings.length === 0 ? (
                <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 sm:p-12 text-center space-y-2">
                  <p className="text-sm font-medium text-[var(--hw-ink)]">
                    No listings match those filters.
                  </p>
                  <button
                    onClick={() => {
                      setActiveCategory('All');
                      setSearchQuery('');
                      setOnlyInstant(false);
                      setOnlyVerifiedDomain(false);
                    }}
                    className="text-sm font-medium text-[var(--hw-accent)] hover:underline cursor-pointer"
                  >
                    Clear filters
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5 sm:gap-6">
                  {gridListings.map((item) => (
                    <article
                      key={item.id}
                      onClick={() => navigate({ page: 'listing', listingId: item.id })}
                      onKeyDown={(event) => handleListingKeyDown(event, item.id)}
                      role="link"
                      tabIndex={0}
                      aria-label={`View ${item.title}`}
                      className="group flex flex-col rounded-2xl overflow-hidden border border-[var(--hw-border)] bg-[var(--hw-surface)] shadow-[0_1px_2px_rgba(20,10,51,0.03)] hover:border-[var(--hw-accent)]/40 hover:-translate-y-1 hover:shadow-[0_14px_32px_rgba(20,10,51,0.09)] transition-all duration-200 cursor-pointer"
                    >
                      <div className="relative aspect-[16/10] overflow-hidden border-b border-[var(--hw-border)]">
                        <CoverArt
                          variant={item.coverVariant}
                          imageUrl={item.cover?.url ?? null}
                          altText={`${item.title} cover art`}
                          className="w-full h-full group-hover:scale-[1.03] transition-transform duration-500"
                        />
                        <span className="absolute top-3 left-3 rounded-md bg-black/70 backdrop-blur-sm px-2 py-0.5 text-sm font-medium text-white">
                          {item.category}
                        </span>
                        <span
                          className={`absolute top-3 right-3 inline-flex items-center gap-1 rounded-lg px-2.5 py-1 backdrop-blur-md font-mono-code text-sm font-semibold leading-none shadow-sm ${
                            item.fulfillment.kind === 'instant'
                              ? 'bg-emerald-950/85 text-emerald-300'
                              : item.fulfillment.kind === 'next-block'
                                ? 'bg-violet-950/85 text-violet-300'
                                : 'bg-amber-950/85 text-amber-300'
                          }`}
                          title={item.fulfillment.explanation}
                        >
                          {item.fulfillment.kind === 'instant' ? (
                            <Zap className="h-3 w-3" />
                          ) : item.fulfillment.kind === 'next-block' ? (
                            <Clock className="h-3 w-3" />
                          ) : (
                            <Hourglass className="h-3 w-3" />
                          )}
                          {item.fulfillment.badgeLabel}
                        </span>
                        {(item.defectReportCount ?? 0) > 0 && (
                          <span className="absolute bottom-3 right-3 inline-flex items-center gap-1 rounded-md bg-black/80 backdrop-blur-sm px-2 py-0.5 text-sm font-mono-code font-semibold text-[var(--hw-warning)]">
                            <AlertTriangle className="h-3 w-3" />
                            {item.defectReportCount}
                          </span>
                        )}
                      </div>

                      <div className="p-4 sm:p-5 flex-1 flex flex-col justify-between gap-4">
                        <div className="space-y-2">
                          <h3 className="font-semibold text-base leading-snug tracking-[-0.01em] text-[var(--hw-ink)] group-hover:text-[var(--hw-accent)] transition-colors">
                            {item.title}
                          </h3>

                          <div className="flex items-center gap-2 text-sm min-w-0">
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                navigate({ page: 'creator', creatorId: item.creatorId });
                              }}
                              className="min-w-0 truncate font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-accent)] hover:underline cursor-pointer"
                            >
                              {item.creatorName}
                            </button>
                            {item.verifiedDomain && (
                              <span
                                className="inline-flex items-center gap-1 rounded-full p-1 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)] shrink-0"
                                title={`Verified domain: ${item.verifiedDomain}`}
                                aria-label={`Verified domain: ${item.verifiedDomain}`}
                              >
                                <Globe className="h-3 w-3" />
                              </span>
                            )}
                          </div>

                          <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)] line-clamp-2 pt-0.5">
                            {item.subtitle}
                          </p>
                        </div>

                        <div className="space-y-3">
                          <div className="font-mono-code text-sm text-[var(--hw-ink-faint)] truncate">
                            {item.fileSize} · {item.formatSummary}
                          </div>

                          <div className="pt-3 border-t border-[var(--hw-border)] flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="inline-flex items-center rounded-full px-3 py-1 font-mono-code text-sm font-bold leading-none bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]">
                                {item.priceBch} BCH
                              </span>
                              <span className="font-mono-code text-sm text-[var(--hw-ink-muted)]">
                                ${item.priceUsd.toFixed(2)}
                              </span>
                            </div>

                            <span className="inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--hw-ink-faint)] group-hover:bg-[var(--hw-accent-soft)] group-hover:text-[var(--hw-accent)] transition-colors shrink-0">
                              <ArrowUpRight className="h-4 w-4" />
                            </span>
                          </div>
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
            )}
          </div>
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
          </div>
          <span className="text-sm text-[var(--hw-ink-faint)]">
            Powered by Hashwick Protocol
          </span>
        </div>
      </footer>
      <WalletConnectModal
        open={walletModalOpen}
        network={activeNetwork}
        connectedWallet={connectedWallet}
        onClose={() => setWalletModalOpen(false)}
      />
    </div>
  );
};

export default App;
