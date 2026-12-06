import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ExternalLink,
  Globe,
  Hourglass,
  Loader2,
  ShieldCheck,
} from 'lucide-react';
import type { Listing } from '../data/catalog';
import {
  fetchCreatorDomainVerificationLive,
  type CreatorDomainVerification,
} from '../lib/liveApi';
import { BackButton } from './BackButton';
import { CopyableHash } from './CopyableHash';
import { ListingCard } from './ListingCard';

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
        <BackButton onClick={onBack} />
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

        {(profile?.nostrNpub || (profile?.creatorLinks && profile.creatorLinks.length > 0)) && (
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-5 space-y-3">
            <div className="text-sm font-semibold text-[var(--hw-ink)]">
              Web of Trust &amp; external creator links
            </div>
            {profile?.nostrNpub && (
              <div className="flex flex-wrap items-center gap-2.5 text-sm">
                <CopyableHash
                  label="Nostr:"
                  value={profile.nostrNpub}
                  head={12}
                  tail={8}
                  valueClassName="text-[var(--hw-ink)]"
                />
                {profile.nostrVerified && (
                  <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-sm font-semibold bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Cross-signed BIP-340 + ML-DSA-65
                  </span>
                )}
              </div>
            )}
            {profile?.creatorLinks && profile.creatorLinks.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {profile.creatorLinks.map((link) => (
                  <a
                    key={`${link.label}-${link.url}`}
                    href={link.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] px-3 py-1.5 text-sm font-medium text-[var(--hw-ink)] hover:border-[var(--hw-accent)]"
                  >
                    <ExternalLink className="h-3.5 w-3.5 text-[var(--hw-accent)]" />
                    {link.label}
                  </a>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {creatorListings.length === 0 ? (
        <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-5 py-6 text-sm text-[var(--hw-ink-muted)]">
          This creator has no active listings on this storefront.
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5 sm:gap-6">
          {creatorListings.map((listing) => (
            <ListingCard
              key={listing.id}
              listing={listing}
              onOpenListing={onOpenListing}
              showCreator={false}
            />
          ))}
        </div>
      )}
    </div>
  );
};
