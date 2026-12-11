import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  Globe,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Zap,
} from 'lucide-react';
import { CATEGORIES, type Category, type Listing } from '../data/catalog';
import { chainTicker, chainUnit, type HashwickChain } from '../lib/chainConfig';
import { cleanCardFormatSummary } from '../lib/format';
import { prefetchListingById } from '../lib/liveApi';
import { buildCoverSrcSet, CoverArt } from './CoverArt';
import { FulfillmentBadge } from './FulfillmentBadge';
import { ListingCard } from './ListingCard';

interface CatalogPageProps {
  chain?: HashwickChain;
  catalog: Listing[];
  loading?: boolean;
  /** True once the listing catalog has loaded successfully at least once. */
  listingsLoaded?: boolean;
  /** True when the latest catalog refresh failed after a successful load. */
  listingsStale?: boolean;
  /** Reason for the most recent failed catalog fetch, if any. */
  listingsError?: string | null;
  /** Re-run the catalog fetch from the unreachable state. */
  onRetry?: () => void;
  searchQuery: string;
  onSearchChange: (value: string) => void;
  onOpenListing: (listingId: string) => void;
  onOpenCreator: (creatorId: string) => void;
  onOpenHowItWorks: () => void;
  onOpenAbout: () => void;
  onOpenPublish: () => void;
  onOpenSeller: () => void;
}

function pickFeaturedId(catalog: Listing[]): string | null {
  const pick = catalog.find((listing) => listing.fulfillment.kind === 'instant') ?? catalog[0];
  return pick?.id ?? null;
}

function matchesSearch(listing: Listing, query: string): boolean {
  if (!query) return true;
  return (
    listing.title.toLowerCase().includes(query) ||
    listing.subtitle.toLowerCase().includes(query) ||
    listing.creatorName.toLowerCase().includes(query) ||
    listing.category.toLowerCase().includes(query) ||
    Boolean(listing.verifiedDomain?.toLowerCase().includes(query))
  );
}

export const CatalogPage: React.FC<CatalogPageProps> = ({
  chain = 'bch',
  catalog,
  loading = false,
  listingsLoaded = true,
  listingsStale = false,
  listingsError = null,
  onRetry,
  searchQuery,
  onSearchChange,
  onOpenListing,
  onOpenCreator,
  onOpenHowItWorks,
  onOpenAbout,
  onOpenPublish,
  onOpenSeller,
}) => {
  const ticker = chainTicker(chain);
  const unit = chainUnit(chain);
  const [activeCategory, setActiveCategory] = useState<Category>('All');
  const [onlyInstant, setOnlyInstant] = useState(false);
  const [onlyVerifiedDomain, setOnlyVerifiedDomain] = useState(false);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const filterMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!filterMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (filterMenuRef.current && !filterMenuRef.current.contains(event.target as Node)) {
        setFilterMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFilterMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [filterMenuOpen]);

  const activeFilterCount = (onlyInstant ? 1 : 0) + (onlyVerifiedDomain ? 1 : 0);
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredListings = useMemo(
    () =>
      catalog.filter((listing) => {
        if (activeCategory !== 'All' && listing.category !== activeCategory) return false;
        if (onlyInstant && listing.fulfillment.kind !== 'instant') return false;
        if (onlyVerifiedDomain && !listing.verifiedDomain) return false;
        return matchesSearch(listing, normalizedQuery);
      }),
    [activeCategory, catalog, normalizedQuery, onlyInstant, onlyVerifiedDomain],
  );

  // Featured spotlight: latest instant listing, else latest overall. Chosen once
  // when the catalog first loads and then held steady, so a listing flipping
  // delivery speed as its seller comes/goes online never swaps the spotlight
  // mid-session. Re-picked only if the featured listing leaves the catalog.
  const [featuredId, setFeaturedId] = useState<string | null>(() => pickFeaturedId(catalog));
  useEffect(() => {
    if (catalog.length === 0) return;
    if (featuredId && catalog.some((listing) => listing.id === featuredId)) return;
    setFeaturedId(pickFeaturedId(catalog));
  }, [catalog, featuredId]);
  const featuredListing = featuredId
    ? catalog.find((listing) => listing.id === featuredId) ?? null
    : null;
  const showSpotlight =
    Boolean(featuredListing) &&
    activeCategory === 'All' &&
    !normalizedQuery &&
    !onlyInstant &&
    !onlyVerifiedDomain;
  const gridListings =
    showSpotlight && featuredListing
      ? filteredListings.filter((listing) => listing.id !== featuredListing.id)
      : filteredListings;

  const clearFilters = () => {
    setActiveCategory('All');
    onSearchChange('');
    setOnlyInstant(false);
    setOnlyVerifiedDomain(false);
  };

  const openListingFromKeyboard = (
    event: React.KeyboardEvent<HTMLElement>,
    listingId: string,
  ) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    onOpenListing(listingId);
  };

  return (
    <div className="space-y-8 sm:space-y-10">
      <section className="flex flex-col md:flex-row md:items-end justify-between gap-4 pb-6 border-b border-[var(--hw-border)]">
        <div className="max-w-2xl space-y-2">
          <h1 className="font-wordmark text-2xl sm:text-[2.15rem] font-bold leading-[1.15] tracking-[-0.03em] text-[var(--hw-ink)]">
            The digital goods marketplace.
          </h1>
          <p className="text-sm sm:text-base leading-relaxed text-[var(--hw-ink-muted)]">
            Sell and buy digital files for {ticker} with no middleman. Random verified samples prove
            the file isn&apos;t junk, and an atomic swap guarantees you get the decryption key the
            moment the seller gets paid.{' '}
            <a
              href="#/about"
              onClick={(event) => {
                event.preventDefault();
                onOpenAbout();
              }}
              className="font-medium text-[var(--hw-accent)] hover:underline whitespace-nowrap"
            >
              Learn more
            </a>
          </p>
        </div>

        <div className="flex flex-wrap gap-2 text-sm font-mono-code text-[var(--hw-ink-muted)]">
          <button
            onClick={onOpenHowItWorks}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3 py-1.5 hover:border-[var(--hw-ink)] hover:text-[var(--hw-ink)] transition-colors cursor-pointer"
          >
            <Zap className="h-3.5 w-3.5 text-[var(--hw-verified)]" />
            Post-Quantum ZK
          </button>
          <button
            onClick={onOpenAbout}
            className="inline-flex items-center gap-1.5 rounded-lg border border-transparent px-3 py-1.5 font-semibold bg-[var(--hw-lime)] text-[var(--hw-lime-fg)] hover:border-[var(--hw-ink)] transition-colors cursor-pointer"
          >
            <Zap className="h-3.5 w-3.5" />
            0% Sales Cut
          </button>
        </div>
      </section>

      {listingsStale && listingsLoaded && (
        <div
          role="status"
          className="rounded-xl border border-[var(--hw-warning)]/30 bg-[var(--hw-warning-soft)] px-4 py-2.5 text-sm text-[var(--hw-warning)]"
        >
          Storefront listings are unreachable — showing the last known catalog. Retrying
          automatically.
        </div>
      )}

      <div className="relative md:hidden">
        <Search className="h-4 w-4 text-[var(--hw-ink-faint)] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          type="search"
          value={searchQuery}
          onChange={(event) => onSearchChange(event.target.value)}
          placeholder="Search listings, creators, domains…"
          aria-label="Search listings, creators, domains"
          className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] pl-10 pr-4 py-2.5 text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-border-strong)]"
        />
      </div>

      <section className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 sm:gap-4">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Categories">
          {CATEGORIES.map((category) => {
            const active = activeCategory === category;
            return (
              <button
                key={category}
                onClick={() => setActiveCategory(category)}
                aria-pressed={active}
                className={`whitespace-nowrap rounded-xl px-3.5 py-2 text-sm font-medium transition-colors cursor-pointer ${
                  active
                    ? 'bg-[var(--hw-ink)] text-[var(--hw-surface)]'
                    : 'text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)]'
                }`}
              >
                {category}
              </button>
            );
          })}
        </div>

        <div className="relative w-full sm:w-auto" ref={filterMenuRef}>
          <button
            type="button"
            onClick={() => setFilterMenuOpen((previous) => !previous)}
            aria-expanded={filterMenuOpen}
            aria-haspopup="menu"
            className={`inline-flex w-full items-center justify-center gap-2 rounded-xl border px-3.5 py-2 text-sm font-medium transition-colors cursor-pointer sm:w-auto ${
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
            <div
              role="menu"
              className="absolute inset-x-0 z-20 mt-2 rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-2 shadow-xl space-y-1 sm:left-auto sm:right-0 sm:w-72"
            >
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={onlyInstant}
                onClick={() => setOnlyInstant((previous) => !previous)}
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
                role="menuitemcheckbox"
                aria-checked={onlyVerifiedDomain}
                onClick={() => setOnlyVerifiedDomain((previous) => !previous)}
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

      {showSpotlight && featuredListing && (
        <section>
          <article
            onClick={() => onOpenListing(featuredListing.id)}
            onMouseEnter={() => prefetchListingById(featuredListing.id)}
            onFocus={() => prefetchListingById(featuredListing.id)}
            onKeyDown={(event) => openListingFromKeyboard(event, featuredListing.id)}
            role="link"
            tabIndex={0}
            aria-label={`View ${featuredListing.title}`}
            className="group grid grid-cols-1 md:grid-cols-12 rounded-2xl overflow-hidden border border-[var(--hw-border)] bg-[var(--hw-surface)] shadow-[0_1px_2px_rgba(20,10,51,0.03)] hover:border-[var(--hw-border-strong)] hover:shadow-[0_16px_40px_rgba(20,10,51,0.08)] transition-all cursor-pointer"
          >
            <div className="relative md:col-span-6 aspect-square max-h-[20rem] md:aspect-auto md:max-h-none overflow-hidden bg-[var(--hw-surface-subtle)]">
              <CoverArt
                category={featuredListing.category}
                imageUrl={featuredListing.cover?.url ?? null}
                noCover={!featuredListing.cover}
                thumbSrcSet={
                  featuredListing.cover?.thumbBaseUrl
                    ? buildCoverSrcSet(featuredListing.cover.thumbBaseUrl)
                    : undefined
                }
                thumbSizes="(max-width: 768px) 100vw, 576px"
                altText={`${featuredListing.title} cover art`}
                fit="contain"
                className="absolute inset-0 h-full w-full group-hover:scale-[1.02] transition-transform duration-500"
              />
              <span className="absolute top-3 left-3 rounded-md bg-black/70 backdrop-blur-sm px-2 py-0.5 text-sm font-medium text-white">
                {featuredListing.category}
              </span>
            </div>

            <div className="md:col-span-6 p-5 sm:p-8 flex flex-col justify-between space-y-6">
              <div className="space-y-3">
                <div>
                  <FulfillmentBadge fulfillment={featuredListing.fulfillment} variant="pill" />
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
                      onOpenCreator(featuredListing.creatorId);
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
                      {featuredListing.defectReportCount} buyer{' '}
                      {featuredListing.defectReportCount === 1 ? 'report' : 'reports'}
                    </span>
                  )}
                </div>
              </div>

              <div className="space-y-3">
                <div className="font-mono-code text-sm text-[var(--hw-ink-faint)]">
                  {featuredListing.fileSize}
                  {cleanCardFormatSummary(featuredListing.formatSummary)
                    ? ` · ${cleanCardFormatSummary(featuredListing.formatSummary)}`
                    : ''}
                </div>
                <div className="pt-4 border-t border-[var(--hw-border)] flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-center gap-2.5">
                    <span className="inline-flex items-center rounded-full px-3 py-1 font-mono-code text-sm font-bold leading-none bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]">
                      {featuredListing.priceBch} {unit}
                    </span>
                    {featuredListing.priceUsd > 0 && (
                      <span className="font-mono-code text-sm text-[var(--hw-ink-muted)]">
                        ≈ ${featuredListing.priceUsd.toFixed(2)}
                      </span>
                    )}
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

      {(catalog.length > 0 || !showSpotlight) && (
        <section className="space-y-4">
          {gridListings.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
                {showSpotlight ? 'Recent Listings' : `Matching Listings (${filteredListings.length})`}
              </h2>
            </div>
          )}

          {catalog.length === 0 ? (
            loading ? (
              <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 sm:p-12 text-center space-y-3">
                <Loader2 className="mx-auto h-5 w-5 animate-spin text-[var(--hw-accent)]" />
                <p className="text-sm font-medium text-[var(--hw-ink-muted)]">Loading listings…</p>
              </div>
            ) : !listingsLoaded ? (
              <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 sm:p-12 text-center space-y-3">
                <AlertTriangle className="mx-auto h-6 w-6 text-[var(--hw-warning)]" />
                <p className="text-base font-semibold text-[var(--hw-ink)]">
                  Storefront unreachable
                </p>
                <p className="text-sm text-[var(--hw-ink-muted)] max-w-md mx-auto">
                  We couldn&apos;t load the listings
                  {listingsError ? ` (${listingsError})` : ''}. This is not an empty storefront —
                  please retry.
                </p>
                {onRetry && (
                  <button
                    onClick={onRetry}
                    className="mt-1 inline-flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] transition-colors cursor-pointer"
                  >
                    <RefreshCw className="h-4 w-4" />
                    Retry
                  </button>
                )}
              </div>
            ) : (
              <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 sm:p-12 text-center space-y-3">
                <p className="text-base font-semibold text-[var(--hw-ink)]">No listings yet</p>
                <p className="text-sm text-[var(--hw-ink-muted)] max-w-md mx-auto">
                  This storefront is empty. Connect a {ticker} wallet and add the first listing.
                </p>
                <button
                  onClick={onOpenPublish}
                  className="mt-1 inline-flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] transition-colors cursor-pointer"
                >
                  <Plus className="h-4 w-4" />
                  Add listing
                </button>
              </div>
            )
          ) : filteredListings.length === 0 ? (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 sm:p-12 text-center space-y-2">
              <p className="text-sm font-medium text-[var(--hw-ink)]">
                No listings match those filters.
              </p>
              <button
                onClick={clearFilters}
                className="text-sm font-medium text-[var(--hw-accent)] hover:underline cursor-pointer"
              >
                Clear filters
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5 sm:gap-6">
              {gridListings.map((listing) => (
                <ListingCard
                  key={listing.id}
                  listing={listing}
                  chain={chain}
                  onOpenListing={onOpenListing}
                  onOpenCreator={onOpenCreator}
                />
              ))}
              <button
                type="button"
                onClick={onOpenSeller}
                className="group flex h-full min-h-[18rem] flex-col items-center justify-center gap-4 rounded-2xl border-2 border-dashed border-[var(--hw-accent)]/35 bg-[var(--hw-accent-soft)]/50 p-6 text-center transition-colors cursor-pointer hover:border-[var(--hw-accent)]/70 hover:bg-[var(--hw-accent-soft)]"
              >
                <span className="inline-flex h-14 w-14 items-center justify-center rounded-full bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] transition-transform group-hover:scale-105">
                  <Plus className="h-7 w-7" strokeWidth={2.25} />
                </span>
                <span className="text-base font-semibold text-[var(--hw-accent)]">
                  List your own
                </span>
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  );
};
