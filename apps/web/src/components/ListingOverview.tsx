import React from 'react';
import {
  AlertTriangle,
  Clock,
  Copy,
  Download,
  Globe,
  Heart,
  Lock,
  RotateCcw,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import type { Listing } from '../data/catalog';
import type { CheckoutStage } from '../lib/checkoutMachine';
import type { PurchaseMode } from '../lib/checkoutTypes';
import { BackButton } from './BackButton';
import { CoverArt } from './CoverArt';
import { FulfillmentBadge } from './FulfillmentBadge';

interface ListingOverviewProps {
  listing: Listing;
  refundAfterLabel: string;
  stage: CheckoutStage;
  isOwnListing: boolean;
  ownedSwapId: string | null;
  purchaseQuantity: number;
  onPurchaseQuantityChange: (qty: number) => void;
  showSupportPanel: boolean;
  onToggleSupportPanel: () => void;
  showExtraCopiesPanel: boolean;
  onToggleExtraCopiesPanel: () => void;
  onStartCheckout: (mode?: PurchaseMode) => void;
  onOpenSellerDash?: () => void;
  onOpenCreator?: (creatorId: string) => void;
  onBack: () => void;
  children: React.ReactNode;
}

export const ListingOverview: React.FC<ListingOverviewProps> = ({
  listing,
  refundAfterLabel,
  stage,
  isOwnListing,
  ownedSwapId,
  purchaseQuantity,
  onPurchaseQuantityChange,
  showSupportPanel,
  onToggleSupportPanel,
  showExtraCopiesPanel,
  onToggleExtraCopiesPanel,
  onStartCheckout,
  onOpenSellerDash,
  onOpenCreator,
  onBack,
  children,
}) => {
  const fulfillment = listing.fulfillment;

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
          <div className="overflow-hidden rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] aspect-[4/3] shadow-sm">
            <CoverArt
              variant={listing.coverVariant}
              imageUrl={listing.cover?.url ?? null}
              altText={`${listing.title} cover art`}
            />
          </div>

          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-3">
            <h3 className="text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
              Included files
            </h3>
            <ul className="space-y-2.5 text-sm text-[var(--hw-ink-muted)]">
              {listing.contents.map((item) => (
                <li key={item} className="flex items-start gap-2.5">
                  <span className="mt-2 h-1.5 w-1.5 rounded-full bg-[var(--hw-accent)] shrink-0" />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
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
                <FulfillmentBadge fulfillment={fulfillment} variant="pill" />
                <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)] text-sm">
                  <RotateCcw className="h-3 w-3 text-[var(--hw-verified)]" />
                  Refund after {refundAfterLabel}
                </span>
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
                    title="Verified via /.well-known/hashwick.json signed by ML-DSA-65"
                  >
                    <Globe className="h-3.5 w-3.5" />
                    {listing.verifiedDomain}
                  </span>
                )}
              </div>
            </div>

            <div className="pt-5 border-t border-[var(--hw-border)] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-center gap-2.5">
                <span className="inline-flex items-center rounded-full px-3.5 py-1.5 font-mono-code text-base font-bold leading-none bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]">
                  {listing.priceBch} BCH
                </span>
                <span className="text-sm text-[var(--hw-ink-muted)]">
                  ≈ ${listing.priceUsd.toFixed(2)}
                </span>
              </div>

              {stage === 'browse' &&
                (isOwnListing ? (
                  <div className="flex w-full flex-col gap-1.5 sm:w-auto sm:items-end">
                    <button
                      onClick={() => onOpenSellerDash?.()}
                      className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl px-6 py-3 text-sm font-bold border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)] transition-colors cursor-pointer"
                    >
                      <ShieldCheck className="h-4 w-4" />
                      Manage this listing
                    </button>
                    <span className="text-sm text-[var(--hw-ink-muted)]">
                      This is your own listing.
                    </span>
                  </div>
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
                      className={`flex-1 sm:flex-none inline-flex items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold border transition-colors cursor-pointer ${
                        showExtraCopiesPanel
                          ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                          : 'border-[var(--hw-border-strong)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)]'
                      }`}
                    >
                      <Copy className="h-4 w-4" />
                      Buy extra copies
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
                ) : (
                  <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto">
                    <div
                      className="inline-flex items-center rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)]"
                      aria-label="Quantity"
                    >
                      <button
                        type="button"
                        onClick={() => onPurchaseQuantityChange(Math.max(1, purchaseQuantity - 1))}
                        disabled={purchaseQuantity <= 1}
                        className="px-3 py-3 text-sm font-bold text-[var(--hw-ink)] hover:text-[var(--hw-accent)] disabled:opacity-40 cursor-pointer"
                        aria-label="Decrease quantity"
                      >
                        -
                      </button>
                      <span className="px-2.5 py-3 font-mono-code text-sm font-bold text-[var(--hw-ink)]">
                        {purchaseQuantity}×
                      </span>
                      <button
                        type="button"
                        onClick={() => onPurchaseQuantityChange(Math.min(99, purchaseQuantity + 1))}
                        className="px-3 py-3 text-sm font-bold text-[var(--hw-ink)] hover:text-[var(--hw-accent)] cursor-pointer"
                        aria-label="Increase quantity"
                      >
                        +
                      </button>
                    </div>
                    <button
                      onClick={() =>
                        onStartCheckout(
                          fulfillment.kind === 'manual' ? 'manual' : fulfillment.kind,
                        )
                      }
                      className="flex-1 sm:flex-none inline-flex items-center justify-center gap-2 rounded-xl px-7 py-3.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] shadow-sm hover:bg-[var(--hw-accent-hover)] transition-colors cursor-pointer"
                    >
                      {fulfillment.kind === 'instant' ? (
                        <Zap className="h-4 w-4" />
                      ) : fulfillment.kind === 'next-block' ? (
                        <Clock className="h-4 w-4" />
                      ) : (
                        <Lock className="h-4 w-4" />
                      )}
                      {fulfillment.kind === 'instant'
                        ? purchaseQuantity > 1
                          ? `Buy ${purchaseQuantity}× instantly`
                          : 'Buy instantly'
                        : fulfillment.kind === 'next-block'
                          ? purchaseQuantity > 1
                            ? `Buy ${purchaseQuantity}× now`
                            : 'Buy now'
                          : purchaseQuantity > 1
                            ? `Request ${purchaseQuantity} copies`
                            : 'Request purchase'}
                    </button>
                  </div>
                ))}
            </div>
          </div>
          {children}
        </div>
      </div>
    </div>
  );
};
