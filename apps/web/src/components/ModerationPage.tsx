import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  Download,
  Droplets,
  Eye,
  EyeOff,
  Flag,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { BackButton } from './BackButton';
import { chainUnit, getActiveChain } from '../lib/chainConfig';
import {
  banCreatorLive,
  fetchAdminBlobObjectUrl,
  fetchAdminListingsLive,
  fetchAdminFaucetLive,
  fetchBannedCreatorsLive,
  fetchDefectReportsLive,
  moderateListingLive,
  unbanCreatorLive,
  type LiveAdminFaucetStatus,
  type LiveBannedCreator,
  type LiveDefectReport,
  type LiveWalletStatus,
  type RemoteSignedListingRow,
} from '../lib/liveApi';
import { formatFileSize } from '../lib/format';
import { CopyableHash } from './CopyableHash';

interface ModerationPageProps {
  walletStatus: LiveWalletStatus | null;
  onRefresh: () => Promise<void>;
  onBack: () => void;
}

type ModerationTab = 'listings' | 'reports' | 'banned' | 'faucet';

type ListingBody = RemoteSignedListingRow['signedListing']['body'];
type ListingPreview = ListingBody['previews'][number];

const ADMIN_TOKEN_STORAGE_KEY = 'hashwick.moderation.admin-token.v1';

function readStoredAdminToken(): string {
  try {
    return window.localStorage.getItem(ADMIN_TOKEN_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function writeStoredAdminToken(token: string): void {
  try {
    const trimmed = token.trim();
    if (trimmed) window.localStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, trimmed);
    else window.localStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);
  } catch {
    // Storage can be unavailable in private browsing; in-memory state still works.
  }
}

const RANDOM_SAMPLING_LABELS: Record<string, string> = {
  none: 'Not enabled',
  awaiting_block: 'Awaiting anchor block',
  awaiting_reveal: 'Awaiting seller reveal',
  ready: 'Samples revealed',
};

function listingPriceLabel(body: ListingBody): string {
  if (body.isFreeRelease || body.priceSats === 0) return 'Free';
  const isKaspa = getActiveChain() === 'kaspa';
  const amount = (body.priceSats / 1e8).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
  return `${amount} ${chainUnit()} · ${body.priceSats.toLocaleString()} ${isKaspa ? 'sompi' : 'sats'}`;
}

function safePreviewKind(mimeType: string): 'image' | 'audio' | 'video' | 'pdf' | 'other' {
  const mime = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mime === 'image/svg+xml') return 'other';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'application/pdf') return 'pdf';
  return 'other';
}

const ModerationInspectPanel: React.FC<{
  row: RemoteSignedListingRow;
  adminToken: string;
}> = ({ row, adminToken }) => {
  const body = row.signedListing.body;
  const coverSha256 = body.cover?.sha256 ?? null;
  const [coverUrl, setCoverUrl] = useState<string | null>(null);
  const [coverFailed, setCoverFailed] = useState(false);
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({});
  const [previewErrors, setPreviewErrors] = useState<Record<string, string>>({});
  const [previewBusy, setPreviewBusy] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const coverUrlRef = useRef<string | null>(null);
  const previewUrlRef = useRef<Record<string, string>>({});

  useEffect(() => {
    mountedRef.current = true;
    const urls = previewUrlRef.current;
    return () => {
      mountedRef.current = false;
      if (coverUrlRef.current) URL.revokeObjectURL(coverUrlRef.current);
      Object.values(urls).forEach((url) => URL.revokeObjectURL(url));
    };
  }, []);

  useEffect(() => {
    let active = true;
    setCoverUrl(null);
    setCoverFailed(false);
    if (!coverSha256) return;
    void fetchAdminBlobObjectUrl(coverSha256, adminToken.trim() || undefined).then((url) => {
      if (!active) {
        if (url) URL.revokeObjectURL(url);
        return;
      }
      if (!url) {
        setCoverFailed(true);
        return;
      }
      if (coverUrlRef.current) URL.revokeObjectURL(coverUrlRef.current);
      coverUrlRef.current = url;
      setCoverUrl(url);
    });
    return () => {
      active = false;
    };
  }, [adminToken, coverSha256]);

  const handleLoadPreview = async (preview: ListingPreview) => {
    const sha256 = preview.source.sha256;
    if (previewUrlRef.current[sha256] || previewBusy === sha256) return;
    setPreviewBusy(sha256);
    setPreviewErrors((prev) => {
      const next = { ...prev };
      delete next[sha256];
      return next;
    });
    const url = await fetchAdminBlobObjectUrl(sha256, adminToken.trim() || undefined);
    if (!mountedRef.current) {
      if (url) URL.revokeObjectURL(url);
      return;
    }
    setPreviewBusy(null);
    if (!url) {
      setPreviewErrors((prev) => ({
        ...prev,
        [sha256]: 'Preview unavailable (blob not approved yet or fetch failed).',
      }));
      return;
    }
    const existing = previewUrlRef.current[sha256];
    if (existing) URL.revokeObjectURL(existing);
    previewUrlRef.current[sha256] = url;
    setPreviewUrls((prev) => ({ ...prev, [sha256]: url }));
  };

  const renderLoadedPreview = (preview: ListingPreview, url: string) => {
    const kind = safePreviewKind(preview.source.mimeType);
    if (kind === 'image') {
      return (
        <img
          src={url}
          alt={preview.title}
          className="max-h-72 rounded-lg border border-[var(--hw-border)]"
        />
      );
    }
    if (kind === 'audio') {
      return (
        <audio controls controlsList="nodownload" src={url} className="w-full">
          <track kind="captions" />
        </audio>
      );
    }
    if (kind === 'video') {
      return (
        <video
          controls
          controlsList="nodownload"
          playsInline
          src={url}
          className="w-full max-h-96 rounded-lg border border-[var(--hw-border)] bg-black"
        />
      );
    }
    if (kind === 'pdf') {
      return (
        <iframe
          src={url}
          title={preview.title}
          className="h-96 w-full rounded-lg border border-[var(--hw-border)] bg-white"
        />
      );
    }
    return (
      <a
        href={url}
        download={preview.title || 'preview'}
        className="inline-flex items-center gap-2 rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-accent)]"
      >
        <Download className="h-4 w-4 text-[var(--hw-accent)]" />
        Download preview
      </a>
    );
  };

  return (
    <div className="space-y-5 border-t border-[var(--hw-border)] pt-5">
      <div className="grid grid-cols-1 gap-5 sm:grid-cols-[minmax(0,220px)_minmax(0,1fr)]">
        <div className="space-y-2">
          <div className="flex aspect-[4/3] items-center justify-center overflow-hidden rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)]">
            {coverUrl ? (
              <img
                src={coverUrl}
                alt={`${body.title} cover art`}
                className="h-full w-full object-cover"
              />
            ) : body.cover ? (
              coverFailed ? (
                <span className="px-3 text-center text-sm text-[var(--hw-warning)]">
                  Cover art unavailable
                </span>
              ) : (
                <Loader2 className="h-5 w-5 animate-spin text-[var(--hw-ink-muted)]" />
              )
            ) : (
              <span className="px-3 text-center text-sm text-[var(--hw-ink-faint)]">
                No cover art
              </span>
            )}
          </div>
          {body.cover && (
            <CopyableHash
              label="Cover SHA-256:"
              value={body.cover.sha256}
              valueClassName="text-[var(--hw-ink-faint)]"
            />
          )}
        </div>

        <div className="min-w-0 space-y-3">
          <div>
            <h3 className="text-base font-bold text-[var(--hw-ink)]">{body.title}</h3>
            {body.subtitle && (
              <p className="text-sm text-[var(--hw-ink-muted)]">{body.subtitle}</p>
            )}
          </div>
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-[var(--hw-ink-muted)]">
            {body.description || 'No description provided.'}
          </p>
          <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-[var(--hw-ink-faint)]">Category</dt>
              <dd className="font-semibold text-[var(--hw-ink)]">{body.category}</dd>
            </div>
            <div>
              <dt className="text-[var(--hw-ink-faint)]">Price</dt>
              <dd className="font-mono-code font-semibold text-[var(--hw-ink)]">
                {listingPriceLabel(body)}
              </dd>
            </div>
            <div>
              <dt className="text-[var(--hw-ink-faint)]">Delivery</dt>
              <dd className="font-semibold text-[var(--hw-ink)]">{body.fulfillment.mode}</dd>
            </div>
            <div>
              <dt className="text-[var(--hw-ink-faint)]">Published</dt>
              <dd className="font-semibold text-[var(--hw-ink)]">
                {new Date(body.publishedAt).toLocaleString()}
              </dd>
            </div>
          </dl>
          <div className="space-y-1">
            <div className="text-sm font-semibold text-[var(--hw-ink)]">{body.creatorName}</div>
            <CopyableHash label="Creator ID:" value={body.creatorId} />
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-semibold text-[var(--hw-ink)]">Random sampling</span>
          <span className="rounded-full bg-[var(--hw-surface-subtle)] px-2.5 py-0.5 font-mono-code text-sm font-semibold text-[var(--hw-ink)]">
            {RANDOM_SAMPLING_LABELS[row.randomSamplingStatus ?? 'none'] ??
              row.randomSamplingStatus ??
              'none'}
          </span>
        </div>
        {body.randomSampling ? (
          <p className="text-sm text-[var(--hw-ink-muted)]">
            {body.randomSampling.sampleCount} sample
            {body.randomSampling.sampleCount === 1 ? '' : 's'} ·{' '}
            {body.randomSampling.containerFormat} · revealed{' '}
            {row.randomSampleRevealedCount ?? 0}
          </p>
        ) : (
          <p className="text-sm text-[var(--hw-ink-muted)]">
            No random-sampling proof configured for this listing.
          </p>
        )}
      </div>

      <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 space-y-2.5">
        <div className="text-sm font-semibold text-[var(--hw-ink)]">
          Files &amp; artifacts
          {body.artifacts && body.artifacts.length > 0
            ? ` (${body.artifacts.length})`
            : ''}
        </div>
        {body.artifacts && body.artifacts.length > 0 ? (
          <div className="divide-y divide-[var(--hw-border)]">
            {body.artifacts.map((artifact) => (
              <div
                key={artifact.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2.5"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="shrink-0 rounded-full border border-[var(--hw-border)] bg-[var(--hw-surface)] px-2.5 py-0.5 text-sm font-semibold text-[var(--hw-ink)]">
                    {artifact.label}
                  </span>
                  <span className="truncate font-mono-code text-sm text-[var(--hw-ink-muted)]">
                    {artifact.filename}
                  </span>
                </div>
                <span className="shrink-0 font-mono-code text-sm text-[var(--hw-ink-faint)]">
                  {formatFileSize(artifact.plaintextSizeBytes)}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-[var(--hw-ink-muted)]">
            Single archive · {formatFileSize(body.archive.sizeBytes)}
          </p>
        )}
        <CopyableHash
          label="Archive SHA-256:"
          value={body.archive.sha256}
          valueClassName="text-[var(--hw-ink-faint)]"
        />
      </div>

      <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 space-y-3">
        <div className="text-sm font-semibold text-[var(--hw-ink)]">
          Free previews ({body.previews.length})
        </div>
        {body.previews.length === 0 ? (
          <p className="text-sm text-[var(--hw-ink-muted)]">No free previews provided.</p>
        ) : (
          body.previews.map((preview) => {
            const sha256 = preview.source.sha256;
            const url = previewUrls[sha256];
            const error = previewErrors[sha256];
            return (
              <div
                key={`${preview.title}-${sha256}`}
                className="space-y-2.5 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-semibold text-[var(--hw-ink)]">
                      {preview.title}
                    </div>
                    <div className="font-mono-code text-sm text-[var(--hw-ink-faint)]">
                      {preview.source.mimeType} · {formatFileSize(preview.source.sizeBytes)}
                    </div>
                  </div>
                  {!url && (
                    <button
                      type="button"
                      onClick={() => void handleLoadPreview(preview)}
                      disabled={previewBusy === sha256}
                      className="inline-flex items-center gap-2 rounded-xl bg-[var(--hw-verified)] px-3.5 py-2 text-sm font-bold text-[#09090d] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                    >
                      {previewBusy === sha256 ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <ShieldCheck className="h-4 w-4" />
                      )}
                      Load preview
                    </button>
                  )}
                </div>
                {error && <p className="text-sm text-[var(--hw-warning)]">{error}</p>}
                {url && <div className="pt-1">{renderLoadedPreview(preview, url)}</div>}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};

export const ModerationPage: React.FC<ModerationPageProps> = ({
  walletStatus,
  onRefresh,
  onBack,
}) => {
  const [activeTab, setActiveTab] = useState<ModerationTab>('listings');
  const [adminToken, setAdminToken] = useState(() => readStoredAdminToken());
  const [listings, setListings] = useState<RemoteSignedListingRow[]>([]);
  const [reports, setReports] = useState<LiveDefectReport[]>([]);
  const [bannedCreators, setBannedCreators] = useState<LiveBannedCreator[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyListingId, setBusyListingId] = useState<string | null>(null);
  const [busyCreatorId, setBusyCreatorId] = useState<string | null>(null);
  const [expandedListingId, setExpandedListingId] = useState<string | null>(null);
  const [banConfirmListingId, setBanConfirmListingId] = useState<string | null>(null);
  const [banReason, setBanReason] = useState('');
  const [faucetStatus, setFaucetStatus] = useState<LiveAdminFaucetStatus | null>(null);
  const [faucetWif, setFaucetWif] = useState<string | null>(null);
  const [faucetRevealBusy, setFaucetRevealBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const token = adminToken.trim();
      const [nextReports, nextListings, nextBannedCreators, nextFaucetStatus] = await Promise.all([
        fetchDefectReportsLive(),
        walletStatus || token
          ? fetchAdminListingsLive(token || undefined).catch(() => [])
          : Promise.resolve([]),
        token ? fetchBannedCreatorsLive(token).catch(() => []) : Promise.resolve([]),
        token ? fetchAdminFaucetLive(token).catch(() => null) : Promise.resolve(null),
      ]);
      setReports(nextReports);
      setListings(nextListings);
      setBannedCreators(nextBannedCreators);
      setFaucetStatus(nextFaucetStatus);
    } finally {
      setLoading(false);
    }
  }, [adminToken, walletStatus]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const formatFaucetSats = (sats: number | null | undefined) =>
    sats === null || sats === undefined
      ? '—'
      : `${(sats / 1e8).toFixed(8).replace(/\.?0+$/, '')} ${chainUnit()}`;

  const handleRevealFaucetKey = async () => {
    const confirmed = window.confirm(
      'Reveal the faucet private key (WIF)? Anyone with this key controls the faucet wallet. Only reveal it to back it up privately.',
    );
    if (!confirmed) return;
    setFaucetRevealBusy(true);
    setErrorMessage(null);
    try {
      const status = await fetchAdminFaucetLive(adminToken.trim(), true);
      setFaucetStatus(status);
      setFaucetWif(status.wif ?? null);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setFaucetRevealBusy(false);
    }
  };

  const handleModerate = async (
    listingId: string,
    approvalStatus: 'pending' | 'approved' | 'rejected',
  ) => {
    if (approvalStatus === 'rejected') {
      const confirmed = window.confirm(
        'Reject this listing? Rejection permanently deletes the uploaded blobs from the storefront.',
      );
      if (!confirmed) return;
    }
    setBusyListingId(listingId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const result = await moderateListingLive(
        listingId,
        approvalStatus,
        adminToken.trim() || undefined,
        approvalStatus === 'rejected' ? true : undefined,
      );
      const purged =
        typeof result.purgedBlobCount === 'number' && result.purgedBlobCount > 0
          ? ` Purged ${result.purgedBlobCount} blob${result.purgedBlobCount === 1 ? '' : 's'}.`
          : '';
      setStatusMessage(`Listing "${listingId}" marked as ${approvalStatus}.${purged}`);
      setExpandedListingId(null);
      setBanConfirmListingId(null);
      setBanReason('');
      await Promise.all([onRefresh(), loadData()]);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyListingId(null);
    }
  };

  const handleBanCreator = async (creatorId: string) => {
    const token = adminToken.trim();
    if (!token) {
      setErrorMessage('Enter a storefront admin token to ban creators.');
      return;
    }
    setBusyCreatorId(creatorId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const result = await banCreatorLive(creatorId, token, banReason);
      setStatusMessage(
        `Banned creator ${creatorId}. Rejected ${result.rejectedListings} listing${
          result.rejectedListings === 1 ? '' : 's'
        } and purged ${result.purgedBlobCount} blob${
          result.purgedBlobCount === 1 ? '' : 's'
        }.`,
      );
      setBanConfirmListingId(null);
      setBanReason('');
      setExpandedListingId(null);
      await Promise.all([onRefresh(), loadData()]);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyCreatorId(null);
    }
  };

  const handleUnbanCreator = async (creatorId: string) => {
    const token = adminToken.trim();
    if (!token) {
      setErrorMessage('Enter a storefront admin token to unban creators.');
      return;
    }
    setBusyCreatorId(creatorId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await unbanCreatorLive(creatorId, token);
      setStatusMessage(`Unbanned creator ${creatorId}.`);
      await Promise.all([onRefresh(), loadData()]);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyCreatorId(null);
    }
  };

  const toggleInspect = (listingId: string) => {
    setExpandedListingId((current) => (current === listingId ? null : listingId));
    setBanConfirmListingId(null);
    setBanReason('');
  };

  const pendingCount = listings.filter((listing) => listing.approvalStatus === 'pending').length;
  const showAdminTokenPanel =
    !walletStatus || !adminToken.trim() || activeTab === 'banned';

  const tabClass = (tab: ModerationTab) =>
    `inline-flex items-center gap-2 whitespace-nowrap rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors cursor-pointer ${
      activeTab === tab
        ? 'bg-[var(--hw-ink)] text-[var(--hw-surface)]'
        : 'border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)]'
    }`;

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[var(--hw-border)] pb-6">
        <div className="space-y-3">
          <BackButton onClick={onBack} />
          <div>
            <h1 className="font-wordmark text-2xl font-bold tracking-[-0.025em] text-[var(--hw-ink)] sm:text-3xl">
              Moderation
            </h1>
            <p className="mt-1 text-sm text-[var(--hw-ink-muted)] sm:text-base">
              Inspect listings, review buyer defect reports, and manage banned creators.
            </p>
          </div>
        </div>
        <button
          onClick={() => void loadData()}
          className="rounded-xl p-2.5 text-[var(--hw-ink-muted)] transition-colors hover:bg-[var(--hw-surface-subtle)] hover:text-[var(--hw-ink)] cursor-pointer"
          aria-label="Refresh moderation data"
          title="Refresh"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setActiveTab('listings')}
          className={tabClass('listings')}
        >
          Listing queue
          {pendingCount > 0 && (
            <span className="rounded-full bg-[var(--hw-lime)] px-1.5 py-0.5 text-sm font-bold leading-none text-[var(--hw-lime-fg)]">
              {pendingCount}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('reports')}
          className={tabClass('reports')}
        >
          Defect reports
          {reports.length > 0 && (
            <span className="rounded-full bg-[var(--hw-surface-subtle)] px-1.5 py-0.5 text-sm font-bold leading-none text-[var(--hw-ink)]">
              {reports.length}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('banned')}
          className={tabClass('banned')}
        >
          <Ban className="h-4 w-4" />
          Banned creators
          {bannedCreators.length > 0 && (
            <span className="rounded-full bg-[var(--hw-warning-soft)] px-1.5 py-0.5 text-sm font-bold leading-none text-[var(--hw-warning)]">
              {bannedCreators.length}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('faucet')}
          className={tabClass('faucet')}
        >
          <Droplets className="h-4 w-4" />
          Faucet
        </button>
      </div>

      {showAdminTokenPanel && (
        <div className="max-w-xl space-y-2.5 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5">
          <label
            htmlFor="moderation-admin-token"
            className="block text-sm font-semibold text-[var(--hw-ink)]"
          >
            Storefront admin token
          </label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              id="moderation-admin-token"
              type="password"
              value={adminToken}
              onChange={(event) => {
                setAdminToken(event.target.value);
                writeStoredAdminToken(event.target.value);
              }}
              placeholder="Paste HASHWICK_ADMIN_TOKEN"
              autoComplete="off"
              className="hw-input min-w-0 flex-1 rounded-xl px-3.5 py-2 font-mono-code text-sm"
            />
            <button
              type="button"
              onClick={() => void loadData()}
              className="rounded-xl bg-[var(--hw-accent)] px-4 py-2 text-sm font-bold text-[var(--hw-accent-fg)] cursor-pointer"
            >
              Load data
            </button>
            {adminToken.trim() && (
              <button
                type="button"
                onClick={() => {
                  setAdminToken('');
                  writeStoredAdminToken('');
                }}
                className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-4 py-2 text-sm font-semibold text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer"
              >
                Forget
              </button>
            )}
          </div>
          <p className="text-sm text-[var(--hw-ink-faint)]">
            Saved in this browser so you only enter it once. Use Forget to remove it.
          </p>
        </div>
      )}

      {statusMessage && (
        <div className="rounded-xl border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)] px-4 py-3 font-mono-code text-sm break-all text-[var(--hw-verified)]">
          {statusMessage}
        </div>
      )}
      {errorMessage && (
        <div className="rounded-xl border border-[var(--hw-warning)]/30 bg-[var(--hw-warning-soft)] px-4 py-3 text-sm text-[var(--hw-warning)]">
          {errorMessage}
        </div>
      )}

      {activeTab === 'listings' && (
        <div className="space-y-4">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-[var(--hw-ink-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading listings…
            </div>
          ) : listings.length === 0 ? (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 text-center text-sm text-[var(--hw-ink-muted)]">
              No listings found. Start the local stack or enter a storefront admin token.
            </div>
          ) : (
            <div className="space-y-3">
              {listings.map((row) => {
                const isExpanded = expandedListingId === row.listingId;
                const body = row.signedListing.body;
                const isBusy =
                  busyListingId === row.listingId || busyCreatorId === body.creatorId;
                return (
                  <div
                    key={row.listingId}
                    className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-4"
                  >
                    <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
                      <div className="min-w-0 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-base font-bold text-[var(--hw-ink)]">
                            {body.title}
                          </span>
                          <span
                            className={`rounded-full px-2.5 py-0.5 font-mono-code text-sm font-semibold ${
                              row.approvalStatus === 'approved'
                                ? 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                                : row.approvalStatus === 'pending'
                                  ? 'bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                                  : 'bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]'
                            }`}
                          >
                            {row.approvalStatus}
                          </span>
                          {(row.defectReportCount ?? 0) > 0 && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--hw-warning-soft)] px-2.5 py-0.5 font-mono-code text-sm text-[var(--hw-warning)]">
                              <AlertTriangle className="h-3 w-3" />
                              {row.defectReportCount} report
                              {row.defectReportCount === 1 ? '' : 's'}
                            </span>
                          )}
                        </div>
                        <div className="truncate font-mono-code text-sm text-[var(--hw-ink-faint)]">
                          {row.listingId} · rev {row.revision} · fee {row.feePaidSats} sats ·{' '}
                          {body.fulfillment.mode}
                        </div>
                        <div className="truncate text-sm text-[var(--hw-ink-muted)]">
                          {body.creatorName} · {listingPriceLabel(body)} · {body.category}
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => toggleInspect(row.listingId)}
                          aria-expanded={isExpanded}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] cursor-pointer"
                        >
                          {isExpanded ? (
                            <EyeOff className="h-4 w-4" />
                          ) : (
                            <Eye className="h-4 w-4" />
                          )}
                          {isExpanded ? 'Close' : 'Inspect'}
                        </button>
                        {row.approvalStatus !== 'approved' && (
                          <button
                            type="button"
                            onClick={() => void handleModerate(row.listingId, 'approved')}
                            disabled={isBusy}
                            className="rounded-xl bg-[var(--hw-verified)] px-3.5 py-2 text-sm font-bold text-[#09090d] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                          >
                            Approve
                          </button>
                        )}
                        {row.approvalStatus !== 'pending' && (
                          <button
                            type="button"
                            onClick={() => void handleModerate(row.listingId, 'pending')}
                            disabled={isBusy}
                            className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] disabled:opacity-50 cursor-pointer"
                          >
                            Hold
                          </button>
                        )}
                        {row.approvalStatus !== 'rejected' && (
                          <button
                            type="button"
                            onClick={() => void handleModerate(row.listingId, 'rejected')}
                            disabled={isBusy}
                            title="Reject this listing and permanently delete its uploaded blobs"
                            className="rounded-xl border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-warning)] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                          >
                            Reject
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            if (banConfirmListingId === row.listingId) {
                              setBanConfirmListingId(null);
                              setBanReason('');
                            } else {
                              setBanConfirmListingId(row.listingId);
                              setBanReason('');
                            }
                          }}
                          disabled={isBusy}
                          title="Ban this creator, reject all their listings, and purge their blobs"
                          className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--hw-warning)]/40 bg-[var(--hw-surface)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-warning)] hover:bg-[var(--hw-warning-soft)] disabled:opacity-50 cursor-pointer"
                        >
                          <Ban className="h-3.5 w-3.5" />
                          Ban creator
                        </button>
                      </div>
                    </div>

                    {banConfirmListingId === row.listingId && (
                      <div className="space-y-2.5 rounded-xl border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)]/30 p-3.5">
                        <p className="text-sm text-[var(--hw-warning)]">
                          Ban <span className="font-mono-code break-all">{body.creatorId}</span>?
                          All their listings will be rejected and their uploaded blobs purged.
                        </p>
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                          <input
                            type="text"
                            value={banReason}
                            onChange={(event) => setBanReason(event.target.value)}
                            placeholder="Optional reason for the ban"
                            className="hw-input min-w-0 flex-1 rounded-xl px-3.5 py-2 text-sm"
                          />
                          <button
                            type="button"
                            onClick={() => void handleBanCreator(body.creatorId)}
                            disabled={isBusy}
                            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[var(--hw-warning)] px-3.5 py-2 text-sm font-bold text-[#09090d] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                          >
                            {busyCreatorId === body.creatorId ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : (
                              <Ban className="h-4 w-4" />
                            )}
                            Confirm ban
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setBanConfirmListingId(null);
                              setBanReason('');
                            }}
                            className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] cursor-pointer"
                          >
                            <X className="h-4 w-4" />
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {isExpanded && (
                      <ModerationInspectPanel
                        row={row}
                        adminToken={adminToken.trim()}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {activeTab === 'reports' && (
        <div className="space-y-4">
          {reports.length === 0 ? (
            <div className="space-y-2 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 text-center">
              <ShieldCheck className="mx-auto h-6 w-6 text-[var(--hw-verified)]" />
              <p className="text-sm font-semibold text-[var(--hw-ink)]">No defect reports filed</p>
              <p className="mx-auto max-w-md text-sm text-[var(--hw-ink-muted)]">
                Only buyers with a funded escrow can submit signed reports.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {reports.map((report) => (
                <div
                  key={`${report.escrowTxId}:${report.escrowVout}`}
                  className="space-y-3 rounded-2xl border border-[var(--hw-warning)]/30 bg-[var(--hw-surface)] p-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Flag className="h-4 w-4 shrink-0 text-[var(--hw-warning)]" />
                      <span className="text-sm font-bold text-[var(--hw-ink)]">
                        {report.listingId}
                      </span>
                      <span className="rounded-full bg-[var(--hw-warning-soft)] px-2.5 py-0.5 font-mono-code text-sm font-semibold text-[var(--hw-warning)]">
                        {report.reason}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleModerate(report.listingId, 'rejected')}
                      disabled={busyListingId === report.listingId}
                      title="Reject this listing and permanently delete its uploaded blobs"
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-warning)] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                    >
                      <ShieldAlert className="h-3.5 w-3.5" />
                      Reject listing
                    </button>
                  </div>
                  <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                    {report.details}
                  </p>
                  <div className="space-y-1 pt-1">
                    <CopyableHash label="Escrow tx:" value={report.escrowTxId} />
                    <CopyableHash label="Buyer pubkey:" value={report.buyerBchPubkeyHex} />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {activeTab === 'banned' && (
        <div className="space-y-4">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-[var(--hw-ink-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading banned creators…
            </div>
          ) : !adminToken.trim() ? (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 text-center text-sm text-[var(--hw-ink-muted)]">
              Enter a storefront admin token above to view banned creators.
            </div>
          ) : bannedCreators.length === 0 ? (
            <div className="space-y-2 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 text-center">
              <ShieldCheck className="mx-auto h-6 w-6 text-[var(--hw-verified)]" />
              <p className="text-sm font-semibold text-[var(--hw-ink)]">No banned creators</p>
              <p className="mx-auto max-w-md text-sm text-[var(--hw-ink-muted)]">
                Creators banned from the storefront appear here with their reason and date.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {bannedCreators.map((banned) => (
                <div
                  key={banned.creatorId}
                  className="flex flex-col justify-between gap-4 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:flex-row sm:items-center"
                >
                  <div className="min-w-0 space-y-1.5">
                    <CopyableHash label="Creator ID:" value={banned.creatorId} />
                    <p className="text-sm text-[var(--hw-ink)]">{banned.reason}</p>
                    <p className="text-sm text-[var(--hw-ink-faint)]">
                      Banned {new Date(banned.bannedAt).toLocaleString()}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleUnbanCreator(banned.creatorId)}
                    disabled={busyCreatorId === banned.creatorId}
                    className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[var(--hw-verified)] px-3.5 py-2 text-sm font-bold text-[#09090d] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                  >
                    {busyCreatorId === banned.creatorId ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <ShieldCheck className="h-4 w-4" />
                    )}
                    Unban
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {activeTab === 'faucet' && (
        <div className="space-y-4">
          {!adminToken.trim() ? (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 text-center text-sm text-[var(--hw-ink-muted)]">
              Enter a storefront admin token above to view the faucet.
            </div>
          ) : !faucetStatus?.enabled ? (
            <div className="space-y-2 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-10 text-center">
              <Droplets className="mx-auto h-6 w-6 text-[var(--hw-ink-faint)]" />
              <p className="text-sm font-semibold text-[var(--hw-ink)]">Faucet is disabled</p>
              <p className="mx-auto max-w-md text-sm text-[var(--hw-ink-muted)]">
                Set HASHWICK_FAUCET_ENABLED=1 on the indexer and restart it to enable testnet
                drips. The faucet key is generated and stored server-side — no key env vars.
              </p>
            </div>
          ) : (
            <div className="space-y-4 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6">
              <div className="space-y-1">
                <h3 className="text-base font-bold text-[var(--hw-ink)]">Testnet faucet</h3>
                <p className="text-sm text-[var(--hw-ink-muted)]">
                  Send chipnet coins to this address to fund the faucet. Visitors claim fixed
                  drips from the wallet modal; one drip per address per week.
                </p>
              </div>
              <CopyableHash
                label="Faucet address:"
                value={faucetStatus.address ?? ''}
                defaultExpanded
                expandable={false}
              />
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 text-sm">
                <div>
                  <div className="text-[var(--hw-ink-faint)]">Balance</div>
                  <div className="font-mono-code font-semibold text-[var(--hw-ink)]">
                    {formatFaucetSats(faucetStatus.balanceSats)}
                  </div>
                </div>
                <div>
                  <div className="text-[var(--hw-ink-faint)]">Drip</div>
                  <div className="font-mono-code font-semibold text-[var(--hw-ink)]">
                    {formatFaucetSats(faucetStatus.dripSats)}
                  </div>
                </div>
                <div>
                  <div className="text-[var(--hw-ink-faint)]">Claims (24h)</div>
                  <div className="font-mono-code font-semibold text-[var(--hw-ink)]">
                    {faucetStatus.claims24h ?? '—'}
                  </div>
                </div>
                <div>
                  <div className="text-[var(--hw-ink-faint)]">Key source</div>
                  <div className="font-semibold text-[var(--hw-ink)]">
                    {faucetStatus.keySource ?? '—'}
                  </div>
                </div>
              </div>
              {faucetWif ? (
                <div className="space-y-2 rounded-xl border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)] p-4">
                  <p className="text-sm font-semibold text-[var(--hw-warning)]">
                    Faucet private key (WIF) — anyone with this key controls the faucet wallet.
                    Store it privately and never share screenshots showing it.
                  </p>
                  <p className="break-all font-mono-code text-sm text-[var(--hw-ink)]">{faucetWif}</p>
                  <button
                    type="button"
                    onClick={() => setFaucetWif(null)}
                    className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)] cursor-pointer"
                  >
                    <EyeOff className="h-4 w-4" />
                    Hide key
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleRevealFaucetKey()}
                  disabled={faucetRevealBusy}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-accent)] disabled:opacity-50 cursor-pointer"
                >
                  {faucetRevealBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Eye className="h-4 w-4" />
                  )}
                  Reveal faucet key (backup)
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
