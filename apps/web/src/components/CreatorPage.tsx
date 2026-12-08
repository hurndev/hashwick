import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ExternalLink,
  Globe,
  Heart,
} from 'lucide-react';
import type { Listing } from '../data/catalog';
import type { HashwickChain } from '../lib/chainConfig';
import {
  fetchCreatorDomainVerificationLive,
  fetchCreatorListingsLive,
  fetchCreatorProfileLive,
  mapRemoteRowToListing,
  type CreatorDomainVerification,
  type RemoteSignedCreatorProfile,
} from '../lib/liveApi';
import type { ConnectedWalletState } from '../lib/walletConnector';
import { BackButton } from './BackButton';
import { CopyableHash } from './CopyableHash';
import { DirectSupportPanel } from './DirectSupportPanel';
import { ListingCard } from './ListingCard';

interface CreatorPageProps {
  creatorId: string;
  chain?: HashwickChain;
  listings: Listing[];
  connectedWallet?: ConnectedWalletState | null;
  onOpenListing: (listingId: string) => void;
  onBack: () => void;
}

export const CreatorPage: React.FC<CreatorPageProps> = ({
  creatorId,
  chain = 'bch',
  listings,
  connectedWallet = null,
  onOpenListing,
  onBack,
}) => {
  const [verification, setVerification] = useState<CreatorDomainVerification | null>(null);
  const [signedProfile, setSignedProfile] = useState<RemoteSignedCreatorProfile | null>(null);
  const [liveCreatorListings, setLiveCreatorListings] = useState<Listing[] | null>(null);
  const [showTipPanel, setShowTipPanel] = useState(false);

  useEffect(() => {
    let active = true;
    setVerification(null);
    setSignedProfile(null);
    setLiveCreatorListings(null);
    setShowTipPanel(false);
    void Promise.all([
      fetchCreatorDomainVerificationLive(creatorId),
      fetchCreatorProfileLive(creatorId),
    ]).then(([result, profileResult]) => {
      if (!active) return;
      setVerification(result);
      setSignedProfile(profileResult);
    });
    // Include auto-hidden listings so an inactive creator's profile does not look empty.
    void fetchCreatorListingsLive(creatorId).then((rows) => {
      if (!active || rows.length === 0) return;
      setLiveCreatorListings(rows.map((row, index) => mapRemoteRowToListing(row, index)));
    });
    return () => {
      active = false;
    };
  }, [creatorId]);

  const creatorListings = useMemo(
    () =>
      (liveCreatorListings ?? listings).filter((listing) => listing.creatorId === creatorId),
    [creatorId, listings, liveCreatorListings],
  );
  const profile = creatorListings[0] ?? null;

  // The global signed profile is authoritative when present (even with zero listings).
  const profileBody = signedProfile?.body ?? null;
  const claimedDomain = profileBody
    ? profileBody.verifiedDomain
    : (verification?.domain ??
      creatorListings.find((listing) => listing.verifiedDomain)?.verifiedDomain ??
      null);
  const domainVerified =
    Boolean(claimedDomain) &&
    verification?.status === 'verified' &&
    (!verification.domain || verification.domain === claimedDomain);
  const nostrListing = creatorListings.find((listing) => listing.nostrNpub) ?? null;
  const nostrNpub = profileBody ? profileBody.nostrNpub : nostrListing?.nostrNpub ?? null;
  const nostrVerified = profileBody
    ? Boolean(profileBody.nostrAttestation)
    : Boolean(nostrListing?.nostrVerified);
  const creatorLinks = profileBody
    ? profileBody.creatorLinks ?? []
    : (creatorListings.find((listing) => listing.creatorLinks && listing.creatorLinks.length > 0)
        ?.creatorLinks ?? []);
  const tipAddress = profileBody
    ? profileBody.tipAddress
    : (creatorListings.find((listing) => listing.tipAddress)?.tipAddress ??
      creatorListings.find((listing) => listing.payoutAddress)?.payoutAddress ??
      null);
  const creatorName = profileBody?.creatorName ?? profile?.creatorName ?? 'Creator';
  const domainHref = claimedDomain
    ? /^https?:\/\//i.test(claimedDomain)
      ? claimedDomain
      : `https://${claimedDomain}`
    : null;

  return (
    <div className="space-y-7">
      <div className="flex items-center justify-between gap-3">
        <BackButton onClick={onBack} />
      </div>

      <section className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 sm:p-8 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
          <div className="space-y-3">
            <div className="text-sm font-semibold uppercase tracking-[0.09em] text-[var(--hw-ink-faint)]">
              Creator profile
            </div>
            <h1 className="font-wordmark text-3xl font-bold tracking-[-0.025em] text-[var(--hw-ink)]">
              {creatorName}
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

          {tipAddress && (
            <button
              type="button"
              onClick={() => setShowTipPanel((open) => !open)}
              className={`self-start inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold border transition-colors cursor-pointer shrink-0 ${
                showTipPanel
                  ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                  : 'border-[var(--hw-border-strong)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)]'
              }`}
            >
              <Heart className="h-4 w-4 text-[var(--hw-accent)]" />
              Tip creator
            </button>
          )}
        </div>

        <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-5 py-4 flex flex-wrap items-center gap-x-6 gap-y-2.5 text-sm">
          <div className="inline-flex items-center gap-2 min-w-0">
            <Globe
              className={`h-4 w-4 shrink-0 ${
                domainVerified
                  ? 'text-[var(--hw-verified)]'
                  : claimedDomain
                    ? 'text-[var(--hw-accent)]'
                    : 'text-[var(--hw-ink-faint)]'
              }`}
            />
            {claimedDomain && domainHref ? (
              <a
                href={domainHref}
                target="_blank"
                rel="noreferrer"
                title={
                  domainVerified
                    ? 'Domain verified via DNS TXT record'
                    : 'Domain claimed — not verified yet'
                }
                className="font-medium text-[var(--hw-ink)] hover:text-[var(--hw-accent)] hover:underline truncate"
              >
                {claimedDomain}
              </a>
            ) : (
              <span className="text-[var(--hw-ink-muted)]">No domain claimed</span>
            )}
            {domainVerified && (
              <CheckCircle2
                className="h-3.5 w-3.5 shrink-0 text-[var(--hw-verified)]"
                aria-label="Verified domain"
              />
            )}
          </div>

          {nostrNpub && (
            <a
              href={`https://njump.me/${encodeURIComponent(nostrNpub)}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 font-medium text-[var(--hw-ink)] hover:text-[var(--hw-accent)] hover:underline"
            >
              <ExternalLink className="h-4 w-4 shrink-0 text-[var(--hw-accent)]" />
              <span>Nostr (njump.me)</span>
              {nostrVerified && (
                <CheckCircle2
                  className="h-3.5 w-3.5 shrink-0 text-[var(--hw-verified)]"
                  aria-label="Verified Nostr profile"
                />
              )}
            </a>
          )}

          {creatorLinks.map((link) => (
            <a
              key={`${link.label}-${link.url}`}
              href={link.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 font-medium text-[var(--hw-ink)] hover:text-[var(--hw-accent)] hover:underline"
            >
              <ExternalLink className="h-4 w-4 shrink-0 text-[var(--hw-accent)]" />
              {link.label}
            </a>
          ))}
        </div>

        {showTipPanel && tipAddress && (
          <DirectSupportPanel
            creatorName={creatorName}
            payoutAddress={tipAddress}
            connectedWallet={connectedWallet}
            onClose={() => setShowTipPanel(false)}
          />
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
              chain={chain}
              paused={Boolean(listing.autoHidden)}
              pausedLabel="Paused (away)"
              onOpenListing={onOpenListing}
              showCreator={false}
            />
          ))}
        </div>
      )}
    </div>
  );
};
