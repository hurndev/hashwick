import React from 'react';
import { AlertTriangle, ArrowUpRight, Globe, Pause } from 'lucide-react';
import type { Listing } from '../data/catalog';
import { chainTicker, type HashwickChain } from '../lib/chainConfig';
import { cleanCardFormatSummary } from '../lib/format';
import { formatFiatCents, prefetchListingById } from '../lib/liveApi';
import { buildCoverSrcSet, CoverArt } from './CoverArt';
import { FulfillmentBadge } from './FulfillmentBadge';

interface ListingCardProps {
  listing: Listing;
  chain?: HashwickChain;
  onOpenListing: (listingId: string) => void;
  onOpenCreator?: (creatorId: string) => void;
  showCreator?: boolean;
  /** Mute the card and show a paused badge (for auto-hidden listings). */
  paused?: boolean;
  pausedLabel?: string;
}

export const ListingCard: React.FC<ListingCardProps> = ({
  listing,
  chain = 'bch',
  onOpenListing,
  onOpenCreator,
  showCreator = true,
  paused = false,
  pausedLabel = 'Paused (away)',
}) => {
  const ticker = chainTicker(chain);
  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onOpenListing(listing.id);
    }
  };

  return (
    <article
      onClick={() => onOpenListing(listing.id)}
      onMouseEnter={() => prefetchListingById(listing.id)}
      onFocus={() => prefetchListingById(listing.id)}
      onKeyDown={handleKeyDown}
      role="link"
      tabIndex={0}
      aria-label={`View ${listing.title}${paused ? ' (paused)' : ''}`}
      className={`group flex flex-col rounded-2xl overflow-hidden border border-[var(--hw-border)] bg-[var(--hw-surface)] shadow-[0_1px_2px_rgba(20,10,51,0.03)] hover:border-[var(--hw-accent)]/40 hover:-translate-y-1 hover:shadow-[0_14px_32px_rgba(20,10,51,0.09)] transition-all duration-200 cursor-pointer${
        paused ? ' opacity-70 saturate-50' : ''
      }`}
    >
      <div className="relative aspect-square max-h-72 overflow-hidden border-b border-[var(--hw-border)] bg-[var(--hw-surface-subtle)]">
        <CoverArt
          category={listing.category}
          imageUrl={listing.cover?.url ?? null}
          noCover={!listing.cover}
          thumbSrcSet={
            listing.cover?.thumbBaseUrl ? buildCoverSrcSet(listing.cover.thumbBaseUrl) : undefined
          }
          thumbSizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 384px"
          altText={`${listing.title} cover art`}
          fit="contain"
          className="w-full h-full group-hover:scale-[1.03] transition-transform duration-500"
        />
        <span className="absolute top-3 left-3 rounded-md bg-black/70 backdrop-blur-sm px-2 py-0.5 text-sm font-medium text-white">
          {listing.category}
        </span>
        <FulfillmentBadge
          fulfillment={listing.fulfillment}
          variant="overlay"
          className="absolute top-3 right-3"
        />
        {paused && (
          <span className="absolute bottom-3 left-3 inline-flex items-center gap-1 rounded-md bg-black/80 backdrop-blur-sm px-2 py-0.5 text-sm font-semibold text-[var(--hw-warning)]">
            <Pause className="h-3 w-3" />
            {pausedLabel}
          </span>
        )}
        {(listing.defectReportCount ?? 0) > 0 && (
          <span className="absolute bottom-3 right-3 inline-flex items-center gap-1 rounded-md bg-black/80 backdrop-blur-sm px-2 py-0.5 text-sm font-mono-code font-semibold text-[var(--hw-warning)]">
            <AlertTriangle className="h-3 w-3" />
            {listing.defectReportCount}
          </span>
        )}
      </div>

      <div className="p-4 sm:p-5 flex-1 flex flex-col justify-between gap-4">
        <div className="space-y-2">
          <h3 className="font-semibold text-base leading-snug tracking-[-0.01em] text-[var(--hw-ink)] group-hover:text-[var(--hw-accent)] transition-colors">
            {listing.title}
          </h3>

          {showCreator && (
            <div className="flex items-center gap-2 text-sm min-w-0">
              {onOpenCreator ? (
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenCreator(listing.creatorId);
                  }}
                  className="min-w-0 truncate font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-accent)] hover:underline cursor-pointer"
                >
                  {listing.creatorName}
                </button>
              ) : (
                <span className="min-w-0 truncate font-medium text-[var(--hw-ink-muted)]">
                  {listing.creatorName}
                </span>
              )}
              {listing.verifiedDomain && (
                <span
                  className="inline-flex items-center gap-1 rounded-full p-1 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)] shrink-0"
                  title={`Verified domain: ${listing.verifiedDomain}`}
                  aria-label={`Verified domain: ${listing.verifiedDomain}`}
                >
                  <Globe className="h-3 w-3" />
                </span>
              )}
            </div>
          )}

          <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)] line-clamp-2 pt-0.5">
            {listing.subtitle}
          </p>
        </div>

        <div className="space-y-3">
          <div className="font-mono-code text-sm text-[var(--hw-ink-faint)] truncate">
            {listing.fileSize}
            {cleanCardFormatSummary(listing.formatSummary)
              ? ` · ${cleanCardFormatSummary(listing.formatSummary)}`
              : ''}
          </div>

          <div className="pt-3 border-t border-[var(--hw-border)] flex items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {listing.isFreeRelease || listing.priceBch === 0 ? (
                <span className="inline-flex items-center rounded-full px-3 py-1 font-mono-code text-sm font-bold leading-none bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]">
                  Free
                </span>
              ) : (
                <>
                  <span className="inline-flex items-center rounded-full px-3 py-1 font-mono-code text-sm font-bold leading-none bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]">
                    {listing.priceBch}
                    {listing.allowPayWhatYouWant ? '+' : ''} {ticker}
                  </span>
                  {listing.pricing ? (
                    <span className="font-mono-code text-sm text-[var(--hw-ink-muted)]">
                      {formatFiatCents(listing.pricing.targetCents, listing.pricing.displayCurrency)}
                    </span>
                  ) : (
                    listing.priceUsd > 0 && (
                      <span className="font-mono-code text-sm text-[var(--hw-ink-muted)]">
                        ${listing.priceUsd.toFixed(2)}
                      </span>
                    )
                  )}
                </>
              )}
            </div>

            <span className="inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--hw-ink-faint)] group-hover:bg-[var(--hw-accent-soft)] group-hover:text-[var(--hw-accent)] transition-colors shrink-0">
              <ArrowUpRight className="h-4 w-4" />
            </span>
          </div>
        </div>
      </div>
    </article>
  );
};
