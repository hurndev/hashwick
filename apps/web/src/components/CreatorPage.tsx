import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Globe,
  Hourglass,
  Loader2,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import type { Listing } from '../data/listings';
import {
  fetchCreatorDomainVerificationLive,
  type CreatorDomainVerification,
} from '../lib/liveApi';
import { CoverArt } from './CoverArt';
import { CopyableHash } from './CopyableHash';

interface CreatorPageProps {
  creatorId: string;
  listings: Listing[];
  onOpenListing: (listingId: string) => void;
  onBack: () => void;
}

export const CreatorPage: React.FC<CreatorPageProps> = ({
  creatorId,
  listings,
  onOpenListing,
  onBack,
}) => {
  const creatorListings = useMemo(
    () => listings.filter((listing) => listing.creatorId === creatorId),
    [creatorId, listings],
  );
  const profile = creatorListings[0] ?? null;
  const [verification, setVerification] = useState<CreatorDomainVerification | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    let active = true;
    setChecking(true);
    void fetchCreatorDomainVerificationLive(creatorId)
      .then((result) => {
        if (active) setVerification(result);
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, [creatorId]);

  const statusIcon =
    verification?.status === 'verified' ? (
      <CheckCircle2 className="h-4 w-4 shrink-0" />
    ) : verification?.status === 'unreachable' ? (
      <Hourglass className="h-4 w-4 shrink-0" />
    ) : (
      <ShieldCheck className="h-4 w-4 shrink-0" />
    );

  const statusColor =
    verification?.status === 'verified'
      ? 'text-[var(--hw-verified)]'
      : verification?.status === 'unreachable'
        ? 'text-[var(--hw-warning)]'
        : 'text-[var(--hw-ink-muted)]';

  return (
    <div className="space-y-7">
      <div className="flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-2 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3.5 py-2 text-sm font-medium text-[var(--hw-ink)] transition-colors hover:border-[var(--hw-border-strong)] cursor-pointer"
        >
          <ArrowLeft className="h-4 w-4" />
          Back
        </button>
      </div>

      <section className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 sm:p-8 space-y-5">
        <div className="space-y-3">
          <div className="text-sm font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
            Creator profile
          </div>
          <h1 className="font-wordmark text-3xl font-bold tracking-[-0.025em] text-[var(--hw-ink)]">
            {profile?.creatorName ?? 'Creator'}
          </h1>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <CopyableHash
              label="ID:"
              value={creatorId}
              head={12}
              tail={8}
              valueClassName="text-[var(--hw-ink)] font-semibold"
            />
            <span className="rounded-full bg-[var(--hw-surface-subtle)] px-2.5 py-0.5 text-[var(--hw-ink-muted)]">
              {creatorListings.length} listing{creatorListings.length === 1 ? '' : 's'}
            </span>
          </div>
        </div>

        <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
              <Globe className="h-4 w-4 text-[var(--hw-accent)]" />
              Domain verification
            </span>
            {checking && (
              <span className="inline-flex items-center gap-2 text-sm text-[var(--hw-ink-muted)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Checking live…
              </span>
            )}
          </div>

          <div className={`flex items-start gap-2 text-sm font-medium ${statusColor}`}>
            {statusIcon}
            <div className="min-w-0 space-y-1">
              <div className="break-words">
                {verification?.domain ?? profile?.verifiedDomain ?? 'No domain claimed'}
              </div>
              <div className="font-normal text-[var(--hw-ink-muted)]">
                {verification?.message ??
                  'No signed listing from this creator claims a domain yet.'}
              </div>
              {verification?.checkedAt && (
                <div className="font-mono-code text-[var(--hw-ink-faint)]">
                  Checked {new Date(verification.checkedAt).toLocaleString()}
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      {creatorListings.length === 0 ? (
        <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-5 py-6 text-sm text-[var(--hw-ink-muted)]">
          This creator has no active listings on this storefront.
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5 sm:gap-6">
          {creatorListings.map((listing) => (
            <button
              key={listing.id}
              type="button"
              onClick={() => onOpenListing(listing.id)}
              className="group flex flex-col rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] text-left transition-all hover:-translate-y-1 hover:border-[var(--hw-accent)]/40 hover:shadow-[0_14px_32px_rgba(20,10,51,0.09)] cursor-pointer"
            >
              <div className="relative aspect-[16/10] overflow-hidden border-b border-[var(--hw-border)]">
                <CoverArt
                  variant={listing.coverVariant}
                  imageUrl={listing.cover?.url ?? null}
                  altText={`${listing.title} cover art`}
                  className="w-full h-full transition-transform duration-500 group-hover:scale-[1.03]"
                />
              </div>
              <div className="flex flex-1 flex-col gap-3 p-4">
                <div className="space-y-1">
                  <div className="text-sm font-bold leading-tight text-[var(--hw-ink)] group-hover:text-[var(--hw-accent)]">
                    {listing.title}
                  </div>
                  <div className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                    {listing.subtitle}
                  </div>
                </div>
                <div className="mt-auto flex items-center justify-between gap-2 text-sm">
                  <span className="font-mono-code font-semibold text-[var(--hw-ink)]">
                    {listing.priceBch} BCH
                  </span>
                  <span className="inline-flex items-center gap-1 text-[var(--hw-verified)]">
                    {listing.fulfillment.kind === 'instant' && <Zap className="h-3.5 w-3.5" />}
                    {listing.fulfillment.badgeLabel}
                  </span>
                </div>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
