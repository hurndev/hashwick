import React from 'react';
import {
  AlertTriangle,
  Clock,
  Copy,
  Download,
  Globe,
  Heart,
  Loader2,
  Lock,
  RotateCcw,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import type { Listing, ListingArtifactItem } from '../data/catalog';
import { chainTicker, type HashwickChain } from '../lib/chainConfig';
import type { CheckoutStage } from '../lib/checkoutMachine';
import type { PurchaseMode } from '../lib/checkoutTypes';
import { formatFiatCents } from '../lib/liveApi';
import { BackButton } from './BackButton';
import { VerifiedCoverArt } from './CoverArt';
import { FulfillmentBadge } from './FulfillmentBadge';

interface ListingOverviewProps {
  listing: Listing;
  chain?: HashwickChain;
  refundAfterLabel: string;
  stage: CheckoutStage;
  isOwnListing: boolean;
  ownedSwapId: string | null;
  liveQuotedUnitBch?: number | null;
  pwywBchInput?: string;
  onPwywBchInputChange?: (value: string) => void;
  freeDownloadBusy?: boolean;
  freeDownloadError?: string | null;
  onDownloadFreeRelease?: (artifact?: ListingArtifactItem) => void;
  showSupportPanel: boolean;
  onToggleSupportPanel: () => void;
  showExtraCopiesPanel: boolean;
  onToggleExtraCopiesPanel: () => void;
  onStartCheckout: (mode?: PurchaseMode) => void;
  onOpenSellerDash?: () => void;
  onOpenCreator?: (creatorId: string) => void;
  onBack: () => void;
  /** When true, disable starting a brand-new purchase (auto-hidden listing). */
  checkoutDisabled?: boolean;
  children: React.ReactNode;
}

export const ListingOverview: React.FC<ListingOverviewProps> = ({
  listing,
  chain = 'bch',
  refundAfterLabel,
  stage,
  isOwnListing,
  ownedSwapId,
  liveQuotedUnitBch = null,
  pwywBchInput = '',
  onPwywBchInputChange,
  freeDownloadBusy = false,
  freeDownloadError = null,
  onDownloadFreeRelease,
  showSupportPanel,
  onToggleSupportPanel,
  showExtraCopiesPanel,
  onToggleExtraCopiesPanel,
  onStartCheckout,
  onOpenSellerDash,
  onOpenCreator,
  onBack,
  checkoutDisabled = false,
  children,
}) => {
  const fulfillment = listing.fulfillment;
  const ticker = chainTicker(chain);
  const isFree = Boolean(listing.isFreeRelease || listing.priceBch === 0);
  const displayUnitBch = liveQuotedUnitBch ?? listing.priceBch;
  const minTotalBch = Number(displayUnitBch.toFixed(6));

  return (
    <div className="space-y-7">
      {/* Clean Breadcrumb Bar */}
      <div className="flex items-center justify-between gap-3">
        <BackButton onClick={onBack} />

        {(listing.defectReportCount ?? 0) > 0 && (
          <span
            className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)] font-mono-code text-sm font-semibold"
            title="Verified defect reports filed by buyers"
          >
            <AlertTriangle className="h-3.5 w-3.5" />
            {listing.defectReportCount} buyer defect report
            {listing.defectReportCount === 1 ? '' : 's'}
          </span>
        )}
      </div>

      {/* Main 2-Column Full Page Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        {/* Left Column: Artwork + Contents + Specs */}
        <div className="lg:col-span-5 space-y-5 lg:sticky lg:top-24">
          <div className="overflow-hidden rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface-subtle)] aspect-[4/3] shadow-sm">
            <VerifiedCoverArt
              cover={listing.cover}
              category={listing.category}
              altText={`${listing.title} cover art`}
              fit="contain"
            />
          </div>

          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-3">
            <h3 className="text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
              Included files
            </h3>
            {listing.randomSampling?.fileStatuses && listing.randomSampling.fileStatuses.length > 0 ? (
              <ul className="space-y-2.5 text-sm text-[var(--hw-ink-muted)]">
                {listing.randomSampling.fileStatuses.map((file, idx) => (
                  <li key={`${file.filename}-${idx}`} className="flex flex-col gap-1">
                    <div className="flex items-start justify-between gap-2">
                      <span className="flex items-start gap-2.5 min-w-0">
                        <span
                          className={`mt-2 h-1.5 w-1.5 rounded-full shrink-0 ${
                            file.sampled
                              ? 'bg-[var(--hw-verified)]'
                              : file.kind === 'manual-preview'
                                ? 'bg-[var(--hw-accent)]'
                                : 'bg-[var(--hw-ink-faint)]'
                          }`}
                        />
                        <span className="break-all">{file.filename}</span>
                      </span>
                      {!file.sampled && (
                        <span
                          className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium border ${
                            file.kind === 'manual-preview'
                              ? 'border-[var(--hw-accent)]/30 bg-[var(--hw-accent)]/10 text-[var(--hw-accent)]'
                              : 'border-[var(--hw-border-strong)] bg-[var(--hw-bg)] text-[var(--hw-ink-faint)]'
                          }`}
                        >
                          {file.kind === 'manual-preview'
                            ? 'Free preview'
                            : 'Excluded from sample'}
                        </span>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <ul className="space-y-2.5 text-sm text-[var(--hw-ink-muted)]">
                {listing.contents.map((item) => (
                  <li key={item} className="flex items-start gap-2.5">
                    <span className="mt-2 h-1.5 w-1.5 rounded-full bg-[var(--hw-accent)] shrink-0" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-3 text-sm">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--hw-ink-muted)]">Category</span>
              <span className="font-medium text-[var(--hw-ink)]">{listing.category}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--hw-ink-muted)]">Size</span>
              <span className="font-mono-code text-[var(--hw-ink)]">{listing.fileSize}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--hw-ink-muted)]">Added</span>
              <span className="font-mono-code text-[var(--hw-ink)]">{listing.publishedAt}</span>
            </div>
          </div>
        </div>

        {/* Right Column: Title, Price/CTA, Atomic Checkout, Description, Previews, Proofs */}
        <div className="lg:col-span-7 space-y-6">
          {/* Header & Price Card */}
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 sm:p-7 space-y-5">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                {isFree ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)] text-sm font-semibold">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    Free release · SHA-256 verified
                  </span>
                ) : (
                  <>
                    <FulfillmentBadge fulfillment={fulfillment} variant="pill" />
                    <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)] text-sm">
                      <RotateCcw className="h-3 w-3 text-[var(--hw-verified)]" />
                      Refund after {refundAfterLabel}
                    </span>
                    {listing.allowPayWhatYouWant && (
                      <span className="inline-flex items-center rounded-full px-2.5 py-1 bg-[var(--hw-accent-soft)] text-[var(--hw-accent)] text-sm font-medium">
                        Pay what you want
                      </span>
                    )}
                  </>
                )}
              </div>

              <h1 className="font-wordmark text-2xl sm:text-3xl font-bold tracking-[-0.025em] leading-tight text-[var(--hw-ink)]">
                {listing.title}
              </h1>
              <p className="text-base leading-relaxed text-[var(--hw-ink-muted)]">
                {listing.subtitle}
              </p>

              <div className="pt-1 flex flex-wrap items-center gap-2.5 text-sm">
                <button
                  type="button"
                  onClick={() => onOpenCreator?.(listing.creatorId)}
                  className="font-semibold text-[var(--hw-ink)] hover:text-[var(--hw-accent)] hover:underline cursor-pointer"
                >
                  {listing.creatorName}
                </button>
                {listing.verifiedDomain && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)] text-sm font-medium"
                    title="Verified via DNS TXT record"
                  >
                    <Globe className="h-3.5 w-3.5" />
                    {listing.verifiedDomain}
                  </span>
                )}
              </div>
            </div>

            <div className="pt-5 border-t border-[var(--hw-border)] space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex flex-wrap items-center gap-2.5">
                  {isFree ? (
                    <span className="inline-flex items-center rounded-full px-3.5 py-1.5 font-mono-code text-base font-bold leading-none bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]">
                      Free ($0)
                    </span>
                  ) : (
                    <>
                      <span className="inline-flex items-center rounded-full px-3.5 py-1.5 font-mono-code text-base font-bold leading-none bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]">
                        {displayUnitBch}
                        {listing.allowPayWhatYouWant ? '+' : ''} {ticker}
                      </span>
                      {listing.pricing ? (
                        <span className="text-sm text-[var(--hw-ink-muted)]">
                          {formatFiatCents(listing.pricing.targetCents, listing.pricing.displayCurrency)} · live quote
                        </span>
                      ) : listing.priceUsd > 0 ? (
                        <span className="text-sm text-[var(--hw-ink-muted)]">
                          ≈ ${listing.priceUsd.toFixed(2)}
                        </span>
                      ) : null}
                    </>
                  )}
                </div>

                {stage === 'browse' &&
                  (isFree ? (
                    <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto">
                      <button
                        type="button"
                        disabled={freeDownloadBusy}
                        onClick={() => onDownloadFreeRelease?.(listing.artifacts?.[0])}
                        className="flex-1 sm:flex-none inline-flex items-center justify-center gap-2 rounded-xl px-6 py-3 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 disabled:opacity-60 transition-opacity cursor-pointer"
                      >
                        {freeDownloadBusy ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Download className="h-4 w-4" />
                        )}
                        {freeDownloadBusy ? 'Verifying & downloading…' : 'Free download'}
                      </button>
                      {(listing.tipAddress || listing.payoutAddress) && (
                        <button
                          type="button"
                          onClick={onToggleSupportPanel}
                          className={`flex-1 sm:flex-none inline-flex items-center justify-center gap-2 rounded-xl px-5 py-3 text-sm font-semibold border transition-colors cursor-pointer ${
                            showSupportPanel
                              ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                              : 'border-[var(--hw-border-strong)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)]'
                          }`}
                        >
                          <Heart className="h-4 w-4" />
                          Tip creator
                        </button>
                      )}
                    </div>
                  ) : isOwnListing ? (
                    <button
                      onClick={() => onOpenSellerDash?.()}
                      className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl px-6 py-3 text-sm font-bold border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)] transition-colors cursor-pointer"
                    >
                      <ShieldCheck className="h-4 w-4" />
                      Manage this listing
                    </button>
                  ) : ownedSwapId ? (
                    <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto">
                      <a
                        href={`#/listing/${encodeURIComponent(listing.id)}?swap=${encodeURIComponent(ownedSwapId)}`}
                        className="flex-1 sm:flex-none inline-flex items-center justify-center gap-2 rounded-xl px-5 py-3 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 transition-opacity"
                      >
                        <Download className="h-4 w-4" />
                        Download
                      </a>
                      <button
                        type="button"
                        onClick={onToggleExtraCopiesPanel}
                        disabled={checkoutDisabled}
                        title={
                          checkoutDisabled
                            ? 'New orders are paused until the seller is back online'
                            : undefined
                        }
                        className={`flex-1 sm:flex-none inline-flex items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold border transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                          showExtraCopiesPanel
                            ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                            : 'border-[var(--hw-border-strong)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)]'
                        }`}
                      >
                        <Copy className="h-4 w-4" />
                        Buy extra copies
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto">
                      <button
                        onClick={() =>
                          onStartCheckout(
                            fulfillment.kind === 'manual' ? 'manual' : fulfillment.kind,
                          )
                        }
                        disabled={checkoutDisabled}
                        title={
                          checkoutDisabled
                            ? 'New orders are paused until the seller is back online'
                            : undefined
                        }
                        className="flex-1 sm:flex-none inline-flex items-center justify-center gap-2 rounded-xl px-7 py-3.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] shadow-sm hover:bg-[var(--hw-accent-hover)] disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer"
                      >
                        {fulfillment.kind === 'instant' ? (
                          <Zap className="h-4 w-4" />
                        ) : fulfillment.kind === 'next-block' ? (
                          <Clock className="h-4 w-4" />
                        ) : (
                          <Lock className="h-4 w-4" />
                        )}
                        {checkoutDisabled
                          ? 'Paused'
                          : fulfillment.kind === 'instant'
                            ? 'Buy instantly'
                            : fulfillment.kind === 'next-block'
                              ? 'Buy now'
                              : 'Request purchase'}
                      </button>
                    </div>
                  ))}
              </div>

              {stage === 'browse' && isFree && listing.artifacts && listing.artifacts.length > 1 && (
                <div className="flex flex-wrap gap-2 pt-2 border-t border-[var(--hw-border)]/70">
                  {listing.artifacts.map((artifact) => (
                    <button
                      key={artifact.id}
                      type="button"
                      disabled={freeDownloadBusy}
                      onClick={() => onDownloadFreeRelease?.(artifact)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3 py-1.5 text-sm font-medium text-[var(--hw-ink)] hover:border-[var(--hw-accent)] disabled:opacity-50 cursor-pointer"
                    >
                      <Download className="h-3.5 w-3.5 text-[var(--hw-verified)]" />
                      {artifact.label} ({artifact.filename})
                    </button>
                  ))}
                </div>
              )}

              {freeDownloadError && (
                <div className="rounded-xl border border-[var(--hw-warning)]/30 bg-[var(--hw-warning-soft)] px-3.5 py-2.5 text-sm text-[var(--hw-warning)]">
                  {freeDownloadError}
                </div>
              )}

              {stage === 'browse' &&
                !isFree &&
                !isOwnListing &&
                !ownedSwapId &&
                listing.allowPayWhatYouWant &&
                onPwywBchInputChange && (
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-3">
                    <div className="text-sm text-[var(--hw-ink-muted)]">
                      <span className="font-semibold text-[var(--hw-ink)]">Pay what you want</span>{' '}
                      (min {minTotalBch} {ticker})
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        inputMode="decimal"
                        value={pwywBchInput}
                        onChange={(e) => onPwywBchInputChange(e.target.value)}
                        placeholder={String(minTotalBch)}
                        aria-label={`Custom ${ticker} payment amount`}
                        className="w-36 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3 py-1.5 font-mono-code text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                      />
                      <span className="font-mono-code text-sm text-[var(--hw-ink-muted)]">{ticker}</span>
                    </div>
                  </div>
                )}
            </div>
          </div>
          {children}
        </div>
      </div>
    </div>
  );
};
