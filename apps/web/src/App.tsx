import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Clock,
  Globe,
  Hourglass,
  LayoutDashboard,
  Moon,
  Plus,
  Search,
  ShieldCheck,
  Sun,
  Zap,
} from 'lucide-react';
import { Category, LISTINGS, Listing, STOREFRONT_INFO } from './data/listings';
import {
  fetchLiveListings,
  fetchLiveOrders,
  fetchLiveWalletStatus,
  mapRemoteRowToListing,
  type LiveManualOrder,
  type LiveWalletStatus,
} from './lib/liveApi';
import { HashwickLogo, HashwickMark } from './components/Logo';
import { CoverArt } from './components/CoverArt';
import { ListingModal } from './components/ListingModal';
import { PublishModal } from './components/PublishModal';
import { SellerDashboardModal } from './components/SellerDashboardModal';

const CATEGORIES: Category[] = [
  'All',
  'Music',
  'Books & Zines',
  'Software',
  'Datasets',
  'Audio & Samples',
];

export const App: React.FC = () => {
  const [darkMode, setDarkMode] = useState(true);
  const [activeCategory, setActiveCategory] = useState<Category>('All');
  const [searchQuery, setSearchQuery] = useState('');
  const [onlyInstant, setOnlyInstant] = useState(false);
  const [onlyVerifiedDomain, setOnlyVerifiedDomain] = useState(false);
  const [selectedListing, setSelectedListing] = useState<Listing | null>(null);
  const [showPublish, setShowPublish] = useState(false);
  const [showSellerDash, setShowSellerDash] = useState(false);
  const [walletStatus, setWalletStatus] = useState<LiveWalletStatus | null>(null);
  const [liveListings, setLiveListings] = useState<Listing[] | null>(null);
  const [liveOrders, setLiveOrders] = useState<LiveManualOrder[]>([]);

  const refreshLiveState = async () => {
    const [status, rows, orders] = await Promise.all([
      fetchLiveWalletStatus(),
      fetchLiveListings(),
      fetchLiveOrders(),
    ]);
    setWalletStatus(status);
    if (rows && rows.length > 0) {
      setLiveListings(rows.map((r, i) => mapRemoteRowToListing(r, i)));
    } else if (rows) {
      setLiveListings([]);
    }
    setLiveOrders(orders);
  };

  useEffect(() => {
    void refreshLiveState();
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
  }, [darkMode]);

  const catalog = liveListings && liveListings.length > 0 ? liveListings : LISTINGS;
  const isLiveBackend = Boolean(walletStatus && liveListings);
  const pendingManualCount = liveOrders.filter((o) => o.status === 'funded').length;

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
    activeCategory === 'All' && !searchQuery.trim() && !onlyInstant && !onlyVerifiedDomain;

  const gridListings = showSpotlight
    ? filteredListings.filter((item) => item.id !== featuredListing.id)
    : filteredListings;

  return (
    <div className="min-h-screen flex flex-col bg-[var(--hw-bg)] text-[var(--hw-ink)] transition-colors duration-200">
      {/* Thin Chipnet Network Banner */}
      <div className="border-b border-[var(--hw-border)] bg-[var(--hw-surface)] px-4 py-1.5 text-center">
        <div className="mx-auto max-w-6xl flex items-center justify-center gap-2 font-mono-code text-[11px] text-[var(--hw-ink-muted)]">
          <span className="h-1.5 w-1.5 rounded-full bg-[var(--hw-verified)] shrink-0" />
          {isLiveBackend && walletStatus ? (
            <>
              <span className="font-semibold text-[var(--hw-verified)]">CHIPNET LIVE</span>
              <span>·</span>
              <span>Block {walletStatus.blockHeight}</span>
              <span className="hidden sm:inline">·</span>
              <span className="hidden sm:inline">
                Wallet {(walletStatus.balanceSats / 1e8).toFixed(5)} tBCH
              </span>
            </>
          ) : (
            <>
              <span className="font-semibold text-[var(--hw-ink)]">CHIPNET</span>
              <span className="hidden sm:inline">·</span>
              <span className="hidden sm:inline">
                Browser WASM preview (run <code className="text-[var(--hw-ink)]">npm run dev:chipnet</code> for live on-chain swaps)
              </span>
            </>
          )}
        </div>
      </div>

      {/* Top Navigation */}
      <header className="sticky top-0 z-30 border-b border-[var(--hw-border)] bg-[var(--hw-bg)]/90 backdrop-blur-md">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <button
            onClick={() => {
              setActiveCategory('All');
              setSearchQuery('');
              setOnlyInstant(false);
              setOnlyVerifiedDomain(false);
            }}
            className="cursor-pointer focus:outline-none"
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
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search releases, creators, domains…"
              className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] pl-10 pr-4 py-2 text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-border-strong)] transition-colors"
            />
          </div>

          {/* Right actions */}
          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                void refreshLiveState();
                setShowSellerDash(true);
              }}
              className="relative inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
            >
              <LayoutDashboard className="h-3.5 w-3.5 text-[var(--hw-accent)]" />
              <span className="hidden sm:inline">Seller</span>
              {pendingManualCount > 0 && (
                <span className="inline-flex items-center justify-center rounded-full px-1.5 py-0.5 text-[10px] font-bold bg-[var(--hw-lime)] text-[var(--hw-lime-fg)] leading-none">
                  {pendingManualCount}
                </span>
              )}
            </button>

            <button
              onClick={() => setShowPublish(true)}
              className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] transition-colors cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              Publish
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

      <main className="flex-1 mx-auto w-full max-w-6xl px-4 sm:px-6 py-8 sm:py-10 space-y-10">
        {/* Clean Geometric Intro Strip */}
        <section className="flex flex-col md:flex-row md:items-end justify-between gap-6 pb-8 border-b border-[var(--hw-border)]">
          <div className="max-w-2xl space-y-2.5">
            <h1 className="font-wordmark text-2xl sm:text-[2.15rem] font-bold leading-[1.15] tracking-[-0.03em] text-[var(--hw-ink)]">
              The digital goods marketplace.
            </h1>
            <p className="text-sm sm:text-[15px] leading-relaxed text-[var(--hw-ink-muted)]">
              Buy and sell DRM-free music, books, software, and datasets directly—settled atomically
              on Bitcoin Cash with post-quantum proofs, zero middlemen, and a 0% sales cut.
            </p>
          </div>

          <div className="flex flex-wrap gap-2 text-[11px] font-mono-code text-[var(--hw-ink-muted)]">
            <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] px-2.5 py-1.5">
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--hw-verified)]" />
              PQ Sealed (ML-DSA + STARK)
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-semibold bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]">
              <Zap className="h-3.5 w-3.5" />
              0% Sales Cut
            </span>
          </div>
        </section>

        {/* Mobile Search */}
        <div className="md:hidden relative">
          <Search className="h-4 w-4 text-[var(--hw-ink-faint)] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search releases, creators, domains…"
            className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] pl-10 pr-4 py-2.5 text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-border-strong)]"
          />
        </div>

        {/* Category & Filter Bar */}
        <section className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0">
            {CATEGORIES.map((cat) => {
              const active = activeCategory === cat;
              return (
                <button
                  key={cat}
                  onClick={() => setActiveCategory(cat)}
                  className={`whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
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

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => setOnlyInstant(!onlyInstant)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                onlyInstant
                  ? 'border-[var(--hw-verified)] bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                  : 'border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)]'
              }`}
              title="Only show sellers running an automated instant-delivery server"
            >
              <Zap className="h-3.5 w-3.5" />
              Instant delivery
            </button>
            <button
              onClick={() => setOnlyVerifiedDomain(!onlyVerifiedDomain)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                onlyVerifiedDomain
                  ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                  : 'border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)]'
              }`}
            >
              <Globe className="h-3.5 w-3.5" />
              Verified domain
            </button>
          </div>
        </section>

        {/* Featured Spotlight */}
        {showSpotlight && (
          <section>
            <article
              onClick={() => setSelectedListing(featuredListing)}
              className="group grid grid-cols-1 md:grid-cols-12 rounded-2xl overflow-hidden border border-[var(--hw-border)] bg-[var(--hw-surface)] hover:border-[var(--hw-border-strong)] transition-all cursor-pointer"
            >
              <div className="md:col-span-6 aspect-[16/10] md:aspect-auto overflow-hidden">
                <CoverArt
                  variant={featuredListing.coverVariant}
                  className="w-full h-full group-hover:scale-[1.02] transition-transform duration-500"
                />
              </div>

              <div className="md:col-span-6 p-6 sm:p-8 flex flex-col justify-between space-y-6">
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-mono-code uppercase tracking-[0.09em] text-[var(--hw-accent)] font-medium">
                      Featured · {featuredListing.category}
                    </span>
                    <span
                      className="inline-flex items-center gap-1 text-[var(--hw-verified)] font-medium"
                      title={featuredListing.fulfillment.explanation}
                    >
                      <Zap className="h-3.5 w-3.5" />
                      {featuredListing.fulfillment.badgeLabel} · auto-refund{' '}
                      {featuredListing.fulfillment.refundAfterLabel}
                    </span>
                  </div>

                  <h2 className="text-2xl sm:text-[1.75rem] font-bold tracking-[-0.025em] leading-tight text-[var(--hw-ink)] group-hover:text-[var(--hw-accent)] transition-colors">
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
                      <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)] text-[11px] font-medium">
                        <Globe className="h-3 w-3" />
                        {featuredListing.verifiedDomain}
                      </span>
                    )}
                  </div>
                </div>

                <div className="space-y-3">
                  <div className="font-mono-code text-[11px] text-[var(--hw-ink-faint)]">
                    {featuredListing.fileSize} · {featuredListing.formatSummary}
                  </div>
                  <div className="pt-4 border-t border-[var(--hw-border)] flex items-center justify-between gap-4">
                    <div className="flex items-center gap-2.5">
                      <span className="inline-flex items-center rounded-full px-3 py-1 font-mono-code text-xs font-bold leading-none bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]">
                        {featuredListing.priceBch} BCH
                      </span>
                      <span className="font-mono-code text-xs text-[var(--hw-ink-muted)]">
                        ≈ ${featuredListing.priceUsd.toFixed(2)}
                      </span>
                    </div>

                    <span className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] group-hover:bg-[var(--hw-accent-hover)] transition-colors">
                      Inspect &amp; Preview
                      <ArrowUpRight className="h-3.5 w-3.5" />
                    </span>
                  </div>
                </div>
              </div>
            </article>
          </section>
        )}

        {/* Catalog Grid */}
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
              {showSpotlight ? 'Recent Releases' : `Matching Releases (${filteredListings.length})`}
            </h2>
            <span className="font-mono-code text-[11px] text-[var(--hw-ink-faint)]">
              Anchored on BCH · Indexed by {STOREFRONT_INFO.name}
            </span>
          </div>

          {gridListings.length === 0 ? (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-12 text-center space-y-2">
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
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
              {gridListings.map((item) => (
                <article
                  key={item.id}
                  onClick={() => setSelectedListing(item)}
                  className="group flex flex-col rounded-2xl overflow-hidden border border-[var(--hw-border)] bg-[var(--hw-surface)] hover:border-[var(--hw-border-strong)] hover:-translate-y-0.5 transition-all cursor-pointer"
                >
                  <div className="relative aspect-[4/3] overflow-hidden border-b border-[var(--hw-border)]">
                    <CoverArt
                      variant={item.coverVariant}
                      className="w-full h-full group-hover:scale-[1.03] transition-transform duration-500"
                    />
                    <span className="absolute top-3 left-3 rounded-md bg-black/70 backdrop-blur-sm px-2 py-0.5 text-[10px] font-medium text-white">
                      {item.category}
                    </span>
                  </div>

                  <div className="p-5 flex-1 flex flex-col justify-between gap-4">
                    <div className="space-y-2">
                      <h3 className="font-semibold text-[15px] leading-snug text-[var(--hw-ink)] group-hover:text-[var(--hw-accent)] transition-colors">
                        {item.title}
                      </h3>

                      <div className="flex items-center gap-2 text-xs min-w-0">
                        <span className="font-medium text-[var(--hw-ink-muted)] truncate">
                          {item.creatorName}
                        </span>
                        {item.verifiedDomain ? (
                          <span className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)] text-[11px] font-medium shrink-0">
                            <Globe className="h-2.5 w-2.5" />
                            {item.verifiedDomain}
                          </span>
                        ) : (
                          <span className="font-mono-code text-[10px] text-[var(--hw-ink-faint)] shrink-0">
                            {item.creatorId.slice(0, 10)}…
                          </span>
                        )}
                      </div>

                      <p className="text-xs leading-relaxed text-[var(--hw-ink-muted)] line-clamp-2 pt-0.5">
                        {item.subtitle}
                      </p>
                    </div>

                    <div className="space-y-3">
                      <div className="font-mono-code text-[11px] text-[var(--hw-ink-faint)] truncate">
                        {item.fileSize} · {item.formatSummary}
                      </div>

                      <div className="pt-3 border-t border-[var(--hw-border)] flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="inline-flex items-center rounded-full px-2.5 py-1 font-mono-code text-xs font-bold leading-none bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]">
                            {item.priceBch} BCH
                          </span>
                          <span className="font-mono-code text-[11px] text-[var(--hw-ink-muted)]">
                            ${item.priceUsd.toFixed(2)}
                          </span>
                        </div>

                        {item.fulfillment.kind === 'instant' && (
                          <span
                            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)] font-mono-code text-[11px] font-semibold leading-none shrink-0"
                            title={item.fulfillment.explanation}
                          >
                            <Zap className="h-3 w-3" />
                            {item.fulfillment.badgeLabel}
                          </span>
                        )}
                        {item.fulfillment.kind === 'next-block' && (
                          <span
                            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 bg-[var(--hw-accent-soft)] text-[var(--hw-accent)] font-mono-code text-[11px] font-semibold leading-none shrink-0"
                            title={item.fulfillment.explanation}
                          >
                            <Clock className="h-3 w-3" />
                            {item.fulfillment.badgeLabel}
                          </span>
                        )}
                        {item.fulfillment.kind === 'manual' && (
                          <span
                            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)] font-mono-code text-[11px] font-semibold leading-none shrink-0"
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
      </main>

      {/* Understated Storefront Indexer Footer */}
      <footer className="mt-16 border-t border-[var(--hw-border)] bg-[var(--hw-surface)]/50">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-8 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 text-xs text-[var(--hw-ink-muted)]">
          <div className="flex items-center gap-3">
            <HashwickMark className="h-6 w-6" small />
            <div>
              <div className="font-medium text-[var(--hw-ink)]">
                {STOREFRONT_INFO.name} · Open Settlement Protocol
              </div>
              <div className="text-[11px] text-[var(--hw-ink-faint)]">
                {STOREFRONT_INFO.indexerPolicy} ({STOREFRONT_INFO.listingFeeBch} BCH submission fee,
                0% sales cut)
              </div>
            </div>
          </div>

          <div className="font-mono-code text-[11px] text-[var(--hw-ink-faint)] flex flex-wrap gap-x-4 gap-y-1">
            <span>OP_SHA256 Escrow</span>
            <span>ML-DSA-65 Identity</span>
            <span>SHA256-STARK Proofs</span>
          </div>
        </div>
      </footer>

      {selectedListing && (
        <ListingModal
          listing={selectedListing}
          liveMode={isLiveBackend}
          onRefreshLive={refreshLiveState}
          onOpenSellerDash={() => {
            setSelectedListing(null);
            void refreshLiveState();
            setShowSellerDash(true);
          }}
          onClose={() => setSelectedListing(null)}
        />
      )}
      {showPublish && (
        <PublishModal
          liveMode={isLiveBackend}
          onPublished={refreshLiveState}
          onClose={() => setShowPublish(false)}
        />
      )}
      {showSellerDash && (
        <SellerDashboardModal
          walletStatus={walletStatus}
          orders={liveOrders}
          onRefresh={refreshLiveState}
          onClose={() => setShowSellerDash(false)}
        />
      )}
    </div>
  );
};

export default App;
