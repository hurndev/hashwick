import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
} from './lib/liveApi';
import {
  bchWalletConnector,
  type ConnectedWalletState,
} from './lib/walletConnector';
import { HashwickLogo, HashwickMark } from './components/Logo';
import { CoverArt } from './components/CoverArt';
import { AboutPage } from './components/AboutPage';
import { HowItWorksPage } from './components/HowItWorksPage';
import { ListingPage } from './components/ListingPage';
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
  | { page: 'purchases' }
  | { page: 'seller' }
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
  if (clean === '/publish') return { page: 'publish' };
  if (clean.startsWith('/listing/')) {
    const listingId = decodeURIComponent(clean.slice('/listing/'.length));
    if (listingId) {
      return { page: 'listing', listingId, swapId: params.get('swap') ?? undefined };
    }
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
    case 'publish':
      return '#/publish';
    case 'listing': {
      const base = `#/listing/${encodeURIComponent(route.listingId)}`;
      return route.swapId ? `${base}?swap=${encodeURIComponent(route.swapId)}` : base;
    }
  }
}

function buildFallbackListingFromSwap(swap: StoredBuyerSwap): Listing {
  const refundHours = Math.max(1, Math.round(swap.refundTimeoutBlocks / 6));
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
      explanation: `Recovered from browser buyer vault. Unilateral refund after ${refundHours} hours (${swap.refundTimeoutBlocks} blocks).`,
      typicalWait: swap.fulfillmentKind === 'instant' ? '~5 seconds' : '~10 minutes',
      refundAfterLabel: `${refundHours} hours`,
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

  const refreshLiveState = useCallback(async () => {
    setRefreshing(true);
    try {
      const [status, chain, info, rows, requests] = await Promise.all([
        fetchLiveWalletStatus(),
        fetchChainStatus(),
        fetchIndexerInfoLive(),
        fetchLiveListings(),
        fetchLiveRequests(),
      ]);
      setWalletStatus(status);
      setChainStatus(chain);
      setIndexerInfo(info);
      if (rows && rows.length > 0) {
        setLiveListings(rows.map((r, i) => mapRemoteRowToListing(r, i)));
      } else if (rows) {
        setLiveListings([]);
      }
      setLiveRequests(requests);
    } finally {
      setInitialLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void refreshLiveState();
    const timer = window.setInterval(() => {
      void refreshLiveState();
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
    const q = searchQuery.trim().toLowerCase();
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
  }, [catalog, activeCategory, searchQuery, onlyInstant, onlyVerifiedDomain]);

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

  return (
    <div className="min-h-screen flex flex-col bg-[var(--hw-bg)] text-[var(--hw-ink)] transition-colors duration-200">
      {/* Network Health Banner */}
      <div className="border-b border-[var(--hw-border)] bg-[var(--hw-surface)] px-3 sm:px-4 py-1.5">
        <div className="mx-auto max-w-6xl flex items-center justify-center gap-2 font-mono-code text-xs text-[var(--hw-ink-muted)]">
          <span
            className={`h-1.5 w-1.5 rounded-full shrink-0 ${
              isLiveBackend
                ? 'bg-[var(--hw-verified)] animate-pulse'
                : initialLoading
                  ? 'bg-[var(--hw-accent)] animate-pulse'
                  : 'bg-[var(--hw-ink-faint)]'
            }`}
          />
          {initialLoading ? (
            <span>Connecting to Hashwick BCH node…</span>
          ) : isLiveBackend && activeBlockHeight !== null ? (
            <>
              <span className="font-semibold text-[var(--hw-verified)]">
                {activeNetwork.toUpperCase()} LIVE
              </span>
              <span>·</span>
              <span>Block {activeBlockHeight}</span>
              {walletStatus && (
                <>
                  <span className="hidden sm:inline">·</span>
                  <span className="hidden sm:inline">
                    Dev Wallet {(walletStatus.balanceSats / 1e8).toFixed(5)}{' '}
                    {activeNetwork === 'mainnet' ? 'BCH' : 'tBCH'}
                  </span>
                </>
              )}
              <button
                onClick={() => void refreshLiveState()}
                className="ml-1 text-[var(--hw-ink-faint)] hover:text-[var(--hw-ink)] cursor-pointer"
                title="Refresh live chain state"
                aria-label="Refresh live chain state"
              >
                <RefreshCw className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`} />
              </button>
            </>
          ) : (
            <>
              <span className="font-semibold text-[var(--hw-ink)]">OFFLINE WASM PREVIEW</span>
              <span className="hidden sm:inline">·</span>
              <span className="hidden sm:inline">
                Run <code className="text-[var(--hw-ink)]">npm run dev:chipnet</code> for live
                on-chain BCH swaps
              </span>
              <button
                onClick={() => void refreshLiveState()}
                className="ml-1 text-[var(--hw-ink-faint)] hover:text-[var(--hw-ink)] cursor-pointer"
                title="Retry connecting to live backend"
              >
                <RefreshCw className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`} />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Persistent Top Navigation */}
      <header className="sticky top-0 z-30 border-b border-[var(--hw-border)] bg-[var(--hw-bg)]/90 backdrop-blur-md">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 h-16 flex items-center justify-between gap-2 sm:gap-4">
          <button
            onClick={() => {
              setActiveCategory('All');
              setSearchQuery('');
              setOnlyInstant(false);
              setOnlyVerifiedDomain(false);
              navigate({ page: 'catalog' });
            }}
            className="cursor-pointer focus:outline-none shrink-0"
            aria-label="Hashwick home"
          >
            <HashwickLogo />
          </button>

          {/* Search input */}
          <div className="hidden md:flex items-center flex-1 max-w-md relative">
            <Search className="h-4 w-4 text-[var(--hw-ink-faint)] absolute left-3.5 pointer-events-none" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => handleSearchChange(e.target.value)}
              placeholder="Search releases, creators, domains…"
              className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] pl-10 pr-4 py-2 text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-border-strong)] transition-colors"
            />
          </div>

          {/* Right page links */}
          <div className="flex items-center gap-1.5 sm:gap-2">
            <button
              onClick={() => navigate({ page: 'about' })}
              className={`hidden sm:inline-flex items-center rounded-xl px-3 py-2 text-sm font-medium transition-colors cursor-pointer ${
                route.page === 'about' || route.page === 'how-it-works'
                  ? 'text-[var(--hw-accent)] bg-[var(--hw-accent-soft)]'
                  : 'text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)]'
              }`}
            >
              About
            </button>

            <button
              onClick={() => navigate({ page: 'purchases' })}
              className={`relative inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-medium border transition-colors cursor-pointer ${
                route.page === 'purchases'
                  ? 'border-[var(--hw-verified)] bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                  : 'border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)]'
              }`}
              title="Purchases & browser refund vault"
            >
              <ShoppingBag className="h-4 w-4 text-[var(--hw-verified)]" />
              <span className="hidden lg:inline">Purchases</span>
              {savedSwapsCount > 0 && (
                <span
                  className={`inline-flex items-center justify-center rounded-full px-1.5 py-0.5 text-xs font-bold leading-none ${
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
                void refreshLiveState();
                navigate({ page: 'seller' });
              }}
              className={`relative inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-medium border transition-colors cursor-pointer ${
                route.page === 'seller'
                  ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                  : 'border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)]'
              }`}
              title="Seller Dashboard"
            >
              <LayoutDashboard className="h-4 w-4 text-[var(--hw-accent)]" />
              <span className="hidden sm:inline">Seller</span>
              {pendingManualCount > 0 && (
                <span className="inline-flex items-center justify-center rounded-full px-1.5 py-0.5 text-xs font-bold bg-[var(--hw-lime)] text-[var(--hw-lime-fg)] leading-none">
                  {pendingManualCount}
                </span>
              )}
            </button>

            <button
              onClick={() => setWalletModalOpen(true)}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-medium border transition-colors cursor-pointer ${
                connectedWallet
                  ? 'border-[var(--hw-verified)]/50 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                  : 'border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)]'
              }`}
              title={
                connectedWallet
                  ? `${connectedWallet.walletName}: ${connectedWallet.address}`
                  : 'Connect a BCH wallet (WizardConnect or WalletConnect)'
              }
            >
              <Wallet className="h-4 w-4 shrink-0" />
              <span className="hidden xl:inline font-mono-code text-xs">
                {connectedWallet
                  ? `${connectedWallet.address.slice(0, 11)}…${connectedWallet.address.slice(-4)}`
                  : 'Wallet'}
              </span>
            </button>

            <button
              onClick={() => navigate({ page: 'publish' })}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-bold transition-colors cursor-pointer ${
                route.page === 'publish'
                  ? 'bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]'
                  : 'bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)]'
              }`}
            >
              <Plus className="h-4 w-4" />
              <span>Publish</span>
            </button>

            <button
              onClick={() => setDarkMode(!darkMode)}
              className="rounded-xl p-2 border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] transition-colors cursor-pointer"
              aria-label="Toggle dark mode"
              title={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
            >
              {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </header>

      {/* Main Full-Page Router Content */}
      <main className="flex-1 mx-auto w-full max-w-6xl px-4 sm:px-6 py-7 sm:py-10">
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
                onBack={() => navigate({ page: 'catalog' })}
              />
            ) : initialLoading ? (
              <div className="py-20 flex flex-col items-center justify-center gap-3 text-sm text-[var(--hw-ink-muted)]">
                <Loader2 className="h-6 w-6 animate-spin text-[var(--hw-accent)]" />
                <span>Loading release from BCH indexer…</span>
              </div>
            ) : (
              <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-12 text-center space-y-4">
                <h1 className="text-lg font-bold text-[var(--hw-ink)]">Release not found</h1>
                <p className="text-sm text-[var(--hw-ink-muted)]">
                  The listing <code className="font-mono-code">{route.listingId}</code> is not in
                  the active catalog. If you already paid for it, check{' '}
                  <strong>Purchases</strong> to recover your download or refund.
                </p>
                <div className="flex items-center justify-center gap-3 pt-1">
                  <button
                    onClick={() => navigate({ page: 'catalog' })}
                    className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] cursor-pointer"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    Back to Marketplace
                  </button>
                  <button
                    onClick={() => navigate({ page: 'purchases' })}
                    className="rounded-xl px-4 py-2 text-xs font-semibold border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink)] cursor-pointer"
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
            onOpenWalletConnect={() => setWalletModalOpen(true)}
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

              <div className="flex flex-wrap gap-2 text-xs font-mono-code text-[var(--hw-ink-muted)]">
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
                placeholder="Search releases, creators, domains…"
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
                    <span className="inline-flex items-center justify-center rounded-full px-1.5 py-0.5 text-xs font-bold leading-none bg-[var(--hw-accent)] text-[var(--hw-accent-fg)]">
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
                          className="w-full rounded-xl px-3 py-2 text-xs font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] text-center transition-colors cursor-pointer"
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
                  className="group grid grid-cols-1 md:grid-cols-12 rounded-2xl overflow-hidden border border-[var(--hw-border)] bg-[var(--hw-surface)] hover:border-[var(--hw-border-strong)] transition-all cursor-pointer"
                >
                  <div className="md:col-span-6 aspect-[16/10] md:aspect-auto overflow-hidden">
                    <CoverArt
                      variant={featuredListing.coverVariant}
                      className="w-full h-full group-hover:scale-[1.02] transition-transform duration-500"
                    />
                  </div>

                  <div className="md:col-span-6 p-5 sm:p-8 flex flex-col justify-between space-y-6">
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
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

                      <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
                        <span className="font-medium text-[var(--hw-ink)]">
                          {featuredListing.creatorName}
                        </span>
                        {featuredListing.verifiedDomain && (
                          <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)] text-xs font-medium">
                            <Globe className="h-3 w-3" />
                            {featuredListing.verifiedDomain}
                          </span>
                        )}
                        {(featuredListing.defectReportCount ?? 0) > 0 && (
                          <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)] text-xs font-mono-code">
                            <AlertTriangle className="h-3 w-3" />
                            {featuredListing.defectReportCount} PoP report
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="space-y-3">
                      <div className="font-mono-code text-xs text-[var(--hw-ink-faint)]">
                        {featuredListing.fileSize} · {featuredListing.formatSummary}
                      </div>
                      <div className="pt-4 border-t border-[var(--hw-border)] flex flex-wrap items-center justify-between gap-4">
                        <div className="flex items-center gap-2.5">
                          <span className="inline-flex items-center rounded-full px-3 py-1 font-mono-code text-xs font-bold leading-none bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]">
                            {featuredListing.priceBch} BCH
                          </span>
                          <span className="font-mono-code text-xs text-[var(--hw-ink-muted)]">
                            ≈ ${featuredListing.priceUsd.toFixed(2)}
                          </span>
                        </div>

                        <span className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] group-hover:bg-[var(--hw-accent-hover)] transition-colors">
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
                <h2 className="text-xs font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
                  {showSpotlight
                    ? 'Recent Releases'
                    : `Matching Releases (${filteredListings.length})`}
                </h2>
              </div>

              {catalog.length === 0 ? (
                <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 sm:p-12 text-center space-y-3">
                  <p className="text-base font-semibold text-[var(--hw-ink)]">
                    No releases published yet
                  </p>
                  <p className="text-sm text-[var(--hw-ink-muted)] max-w-md mx-auto">
                    This storefront indexer is live and empty. Connect a BCH wallet and publish the
                    first release.
                  </p>
                  <button
                    onClick={() => navigate({ page: 'publish' })}
                    className="mt-1 inline-flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] transition-colors cursor-pointer"
                  >
                    <Plus className="h-4 w-4" />
                    Publish a Release
                  </button>
                </div>
              ) : gridListings.length === 0 ? (
                <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 sm:p-12 text-center space-y-2">
                  <p className="text-sm font-medium text-[var(--hw-ink)]">
                    No releases match those filters.
                  </p>
                  <button
                    onClick={() => {
                      setActiveCategory('All');
                      setSearchQuery('');
                      setOnlyInstant(false);
                      setOnlyVerifiedDomain(false);
                    }}
                    className="text-xs font-medium text-[var(--hw-accent)] hover:underline cursor-pointer"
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
                      className="group flex flex-col rounded-2xl overflow-hidden border border-[var(--hw-border)] bg-[var(--hw-surface)] hover:border-[var(--hw-border-strong)] hover:-translate-y-0.5 transition-all cursor-pointer"
                    >
                      <div className="relative aspect-[4/3] overflow-hidden border-b border-[var(--hw-border)]">
                        <CoverArt
                          variant={item.coverVariant}
                          className="w-full h-full group-hover:scale-[1.03] transition-transform duration-500"
                        />
                        <span className="absolute top-3 left-3 rounded-md bg-black/70 backdrop-blur-sm px-2 py-0.5 text-xs font-medium text-white">
                          {item.category}
                        </span>
                        {(item.defectReportCount ?? 0) > 0 && (
                          <span className="absolute top-3 right-3 inline-flex items-center gap-1 rounded-md bg-black/80 backdrop-blur-sm px-2 py-0.5 text-xs font-mono-code font-semibold text-[var(--hw-warning)]">
                            <AlertTriangle className="h-3 w-3" />
                            {item.defectReportCount}
                          </span>
                        )}
                      </div>

                      <div className="p-5 flex-1 flex flex-col justify-between gap-4">
                        <div className="space-y-2">
                          <h3 className="font-semibold text-base leading-snug text-[var(--hw-ink)] group-hover:text-[var(--hw-accent)] transition-colors">
                            {item.title}
                          </h3>

                          <div className="flex items-center gap-2 text-xs min-w-0">
                            <span className="font-medium text-[var(--hw-ink-muted)] truncate">
                              {item.creatorName}
                            </span>
                            {item.verifiedDomain && (
                              <span className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)] text-xs font-medium shrink-0">
                                <Globe className="h-3 w-3" />
                                {item.verifiedDomain}
                              </span>
                            )}
                          </div>

                          <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)] line-clamp-2 pt-0.5">
                            {item.subtitle}
                          </p>
                        </div>

                        <div className="space-y-3">
                          <div className="font-mono-code text-xs text-[var(--hw-ink-faint)] truncate">
                            {item.fileSize} · {item.formatSummary}
                          </div>

                          <div className="pt-3 border-t border-[var(--hw-border)] flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="inline-flex items-center rounded-full px-3 py-1 font-mono-code text-xs font-bold leading-none bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]">
                                {item.priceBch} BCH
                              </span>
                              <span className="font-mono-code text-xs text-[var(--hw-ink-muted)]">
                                ${item.priceUsd.toFixed(2)}
                              </span>
                            </div>

                            {item.fulfillment.kind === 'instant' && (
                              <span
                                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)] font-mono-code text-xs font-semibold leading-none shrink-0"
                                title={item.fulfillment.explanation}
                              >
                                <Zap className="h-3 w-3" />
                                {item.fulfillment.badgeLabel}
                              </span>
                            )}
                            {item.fulfillment.kind === 'next-block' && (
                              <span
                                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 bg-[var(--hw-accent-soft)] text-[var(--hw-accent)] font-mono-code text-xs font-semibold leading-none shrink-0"
                                title={item.fulfillment.explanation}
                              >
                                <Clock className="h-3 w-3" />
                                {item.fulfillment.badgeLabel}
                              </span>
                            )}
                            {item.fulfillment.kind === 'manual' && (
                              <span
                                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)] font-mono-code text-xs font-semibold leading-none shrink-0"
                                title={item.fulfillment.explanation}
                              >
                                <Hourglass className="h-3 w-3" />
                                {item.fulfillment.badgeLabel}
                              </span>
                            )}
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
            Powered by the Hashwick protocol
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
