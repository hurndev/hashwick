import {
  KASPA_ESCROW_SPEND_COMPUTE_MASS,
  KASPA_ESCROW_SPEND_FLOOR_FEE_SOMPI,
  buildKaspaRefundTx,
  buildSignedRefundTxBrowser,
  deriveHashLockEscrowAddress,
  deriveKaspaEscrowAddress,
  derivePubkeyHex,
  extractPreimageFromClaimTxBrowser,
  extractPreimageFromKaspaSignatureScript,
  extractPreimageFromKaspaTx,
  kaspaBytesToHex,
  kaspaPrivateKeyToXOnlyPublicKey,
  kaspaTxToRestModel,
  type BrowserBchNetwork,
  type KaspaTransaction,
  type KaspaUtxo,
} from '@hashwick/contracts/browser';
import {
  getActiveChain,
  getActiveKaspaNetwork,
  getActiveNetwork,
  getInstantRefundTimeoutBlocks,
  hoursToRefundBlocks,
  isKaspaChain,
  setActiveChain,
  type HashwickChain,
  type HashwickNetwork,
} from './chainConfig';
import { LISTING_CATEGORIES } from '../data/catalog';
import type {
  FreePreviewKind,
  Listing,
  RandomSamplingInfo,
  SignedMediaSource,
} from '../data/catalog';
import type { LiveSignedDirectInvoice, LiveSignedWrappedOffer } from './checkoutTypes';
import {
  computeLiveUsdEstimate,
  formatExpectedReplyHours,
  formatFileSize,
  formatRefundWindow,
  formatWaitBadge,
} from './format';
import { sha256BlobStreamHex, type WasmSealedEnvelope } from './wasmCrypto';

export const INDEXER_URL =
  (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_HASHWICK_INDEXER_URL ??
  'http://127.0.0.1:4787';

/**
 * Local-only dev wallet bridge (`:4789`). Never point production traffic at it.
 *
 * - An explicit `VITE_HASHWICK_WALLET_URL` wins, including an empty string (public deployments).
 * - Otherwise only local Vite dev (`import.meta.env.DEV === true`) falls back to loopback.
 * - Production builds without the env var use `''`, which disables every bridge call.
 */
export const WALLET_BRIDGE_URL: string = (() => {
  const env = (
    import.meta as unknown as { env?: { VITE_HASHWICK_WALLET_URL?: string; DEV?: boolean } }
  ).env;
  if (env?.VITE_HASHWICK_WALLET_URL !== undefined) {
    return env.VITE_HASHWICK_WALLET_URL.trim();
  }
  return env?.DEV === true ? 'http://127.0.0.1:4789' : '';
})();

export const INSTANT_REFUND_TIMEOUT_BLOCKS = 2;
export const INSTANT_OFFER_TIMEOUT_MS = 30_000;
export const SELLER_HEARTBEAT_INTERVAL_MS = 15_000;
export const SELLER_PRESENCE_TTL_MS = 45_000;

export interface LiveWalletStatus {
  network: 'chipnet' | 'mainnet';
  blockHeight: number;
  funderAddress: string;
  buyerPubkeyHex: string;
  balanceSats: number;
  utxoCount: number;
  sellerHotPubkeyHex: string;
  sellerColdAddress: string;
  coldBalanceSats: number;
  storefrontFeeAddress: string;
  creatorId: string;
  indexerUrl: string;
  outboundDaemonRunning: boolean;
}

export type LivePurchaseRequestStatus =
  | 'requested'
  | 'offered'
  | 'cancelled'
  | 'funded'
  | 'waiting_confirm'
  | 'claimed'
  | 'refunded';

export interface LivePurchaseRequest {
  requestId: string;
  listingId: string;
  creatorId: string;
  buyerKemPubkeyHex: string;
  purchaseMode: 'instant' | 'next-block' | 'manual';
  quantity?: number;
  offerSats?: number | null;
  requestKind?: 'escrow' | 'direct_invoice';
  offerDeadlineAt: string | null;
  status: LivePurchaseRequestStatus;
  offerId: string | null;
  sealedOfferEnvelope: WasmSealedEnvelope | null;
  sealedFundingEnvelope?: WasmSealedEnvelope | null;
  sealedClaimEnvelope?: WasmSealedEnvelope | null;
  escrowAddress: string | null;
  escrowTxId: string | null;
  escrowVout: number | null;
  buyerPubkeyHex: string | null;
  hashLockHex: string | null;
  amountSats: number | null;
  refundTimeoutBlocks: number | null;
  claimTxId: string | null;
  claimTxHex: string | null;
  statusNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LiveChainStatus {
  chain?: HashwickChain;
  network: HashwickNetwork;
  blockHeight: number;
  virtualDaaScore?: number;
}

export interface LiveIndexerInfo {
  name: string;
  chain?: HashwickChain;
  network: HashwickNetwork;
  policy: 'free' | 'fee';
  feeAddress: string | null;
  minFeeSats: number;
  salesCutPercent: number;
  approvalRequired: boolean;
  moderatorKemPubkeyHex?: string | null;
  /** Always true on current storefronts: new Kaspa listings require an HWK1 content-bound anchor. */
  kaspaAnchorBinding?: boolean;
}

export interface LiveEscrowStatus {
  blockHeight: number;
  virtualDaaScore?: number;
  confirmations: number;
  blocksRemaining: number;
  canRefund: boolean;
  spent: boolean;
  /** True when an unconfirmed (mempool) seller claim spend is known. */
  claimPending?: boolean;
  /** The claim transaction id when a seller claim is known (pending or confirmed). */
  claimTxId?: string | null;
  /** The revealed preimage when the indexer could extract it from the claim. */
  preimageHex?: string | null;
  utxos: Array<{
    txid: string;
    vout: number;
    satoshis: number;
    blockDaaScore?: number;
    scriptPublicKeyHex?: string;
  }>;
}

export interface LiveSignedSellerReportReply {
  body: {
    version: 1;
    listingId: string;
    escrowTxId: string;
    escrowVout: number;
    creatorId: string;
    replyText: string;
    createdAt: string;
  };
  creatorPublicKeyHex: string;
  signatureHex: string;
}

export interface LiveDefectReport {
  version: 1;
  listingId: string;
  settlement?: 'escrow' | 'direct';
  escrowTxId: string;
  escrowVout: number;
  buyerBchPubkeyHex: string;
  reason: 'corrupted' | 'misrepresented' | 'empty' | 'other';
  details: string;
  buyerSignatureHex: string;
  createdAt: string;
  signedOffer?: LiveSignedWrappedOffer;
  signedInvoice?: LiveSignedDirectInvoice;
  fraudProof?: {
    preimageTHex: string;
    artifactId?: string;
    failureKind: 'gcm_auth_failed' | 'plaintext_sha256_mismatch';
  };
  fraudProofVerified?: boolean;
  moderatorSealedKeyEnvelope?: WasmSealedEnvelope;
  sellerReply?: LiveSignedSellerReportReply | null;
}

export interface RemoteCreatorProfileLink {
  label: string;
  url: string;
}

export interface RemoteCreatorProfileBody {
  version: 1;
  creatorId: string;
  revision: number;
  creatorName: string;
  verifiedDomain: string | null;
  nostrNpub: string | null;
  nostrAttestation: {
    id: string;
    pubkey: string;
    created_at: number;
    kind: number;
    tags: string[][];
    content: string;
    sig: string;
  } | null;
  creatorLinks: RemoteCreatorProfileLink[];
  tipAddress: string | null;
  /** Expected manual reply time in whole hours (1..720). */
  expectedReplyHours?: number | null;
  /** Manual refund timeout in whole hours (1..720; >= expectedReplyHours when both set). */
  manualRefundHours?: number | null;
  updatedAt: string;
}

export interface RemoteSignedCreatorProfile {
  body: RemoteCreatorProfileBody;
  creatorPublicKeyHex: string;
  signatureHex: string;
}

export interface RemoteSignedListingRow {
  listingId: string;
  creatorId: string;
  revision: number;
  status: 'active' | 'delisted';
  approvalStatus: 'pending' | 'approved' | 'rejected';
  anchorTxId: string;
  feePaidSats: number;
  listingSha256: string;
  updatedAt?: string;
  sellerOnline?: boolean;
  liveFulfillmentMode?: 'instant' | 'next-block' | 'manual';
  /** True when the seller was inactive long enough that this listing was auto-hidden. */
  autoHidden?: boolean;
  /** Hours of seller inactivity that trigger auto-hide (profile-derived). */
  autoHideThresholdHours?: number | null;
  pendingRequestsCount?: number;
  defectReportCount?: number;
  randomSamplingStatus?: 'none' | 'awaiting_block' | 'awaiting_reveal' | 'ready';
  randomSampleRevealedCount?: number;
  /** Global creator profile; overrides stale per-listing profile fields when present. */
  creatorProfile?: RemoteSignedCreatorProfile | null;
  /**
   * True for lean catalog summaries (`GET /api/listings?summary=true`): the signed
   * body is a projection without sample proofs/artifacts manifest, so anything
   * needing the full signed listing must refetch by ID before use.
   */
  summaryOnly?: boolean;
  signedListing: {
    body: {
      listingId: string;
      creatorId: string;
      creatorName: string;
      verifiedDomain: string | null;
      nostrNpub?: string | null;
      nostrAttestation?: { id: string; pubkey: string; sig: string } | null;
      creatorLinks?: Array<{ label: string; url: string }>;
      sellerKemPubkeyHex?: string;
      tipAddress?: string | null;
      sellerBchPubkeyHex?: string;
      payoutAddress?: string;
      title: string;
      subtitle: string;
      description: string;
      category: string;
      formatSummary: string;
      contents: string[];
      priceSats: number;
      allowPayWhatYouWant?: boolean;
      isFreeRelease?: boolean;
      pricing?: {
        displayCurrency: 'USD' | 'EUR' | 'GBP';
        targetCents: number;
      } | null;
      fulfillment: {
        mode: 'instant' | 'next-block' | 'manual';
        daemonEndpoint: string | null;
        typicalWaitLabel: string;
        refundTimeoutBlocks: number;
      };
      masterKeyCommitment: string;
      archive: {
        sha256: string;
        sizeBytes: number;
        mirrors: string[];
      };
      artifacts?: Array<{
        id: string;
        label: string;
        filename: string;
        keySaltHex: string;
        plaintextSha256: string;
        plaintextSizeBytes: number;
        source: {
          sha256: string;
          sizeBytes: number;
          mimeType: string;
          mirrors: string[];
        };
      }>;
      cover: {
        sha256: string;
        sizeBytes: number;
        mimeType: string;
        mirrors: string[];
      } | null;
      previews: Array<{
        title: string;
        source: {
          sha256: string;
          sizeBytes: number;
          mimeType: string;
          mirrors: string[];
        };
      }>;
      provableSamples?: Array<{
        artifactId: string;
        title: string;
        mimeType: string;
        tag16Hex: string;
        kItemHex: string;
        piSampleHex: string;
      }>;
      randomSampling?: RandomSamplingInfo | null;
      /** Precomputed total plaintext size; present on summary rows (no artifacts manifest). */
      fileSizeBytes?: number;
      publishedAt: string;
    };
    creatorPublicKeyHex: string;
    signatureHex: string;
  };
}

/**
 * Wire shape of one `GET /api/listings?summary=true` row (see the indexer's
 * `toSummaryRow`): catalog-rendering fields only — no sample proofs, no
 * artifacts manifest, slim creator profile, empty signature placeholders.
 */
export interface SummaryListingRow {
  listingId: string;
  creatorId: string;
  revision: number;
  status: 'active' | 'delisted';
  approvalStatus: 'pending' | 'approved' | 'rejected';
  anchorTxId: string;
  feePaidSats: number;
  listingSha256: string;
  updatedAt?: string;
  createdAt?: string;
  sellerOnline?: boolean;
  liveFulfillmentMode?: 'instant' | 'next-block' | 'manual';
  autoHidden?: boolean;
  autoHideThresholdHours?: number | null;
  pendingRequestsCount?: number;
  defectReportCount?: number;
  randomSamplingStatus?: 'none' | 'awaiting_block' | 'awaiting_reveal' | 'ready';
  randomSampleRevealedCount?: number;
  summaryOnly: true;
  artifactCount?: number;
  fileSizeBytes?: number;
  creatorProfile?: { body: Record<string, unknown> } | null;
  signedListing: {
    body: Record<string, unknown> & { fileSizeBytes?: number };
    creatorPublicKeyHex: string;
    signatureHex: string;
  };
}

/**
 * Adapt a summary wire row into the `RemoteSignedListingRow` shape the rest
 * of the app consumes (the mapper, dashboard, catalog all read the same
 * fields), flagging it `summaryOnly` so full-body consumers refetch by ID.
 */
export function adaptSummaryRow(row: SummaryListingRow): RemoteSignedListingRow {
  return {
    ...(row as unknown as RemoteSignedListingRow),
    summaryOnly: true,
    signedListing: {
      body: {
        ...row.signedListing.body,
        previews: [],
        provableSamples: [],
      } as unknown as RemoteSignedListingRow['signedListing']['body'],
      creatorPublicKeyHex: row.signedListing.creatorPublicKeyHex ?? '',
      signatureHex: row.signedListing.signatureHex ?? '',
    },
  };
}

export interface LiveRandomSampleRevealEntry {
  artifactId: string;
  sliceIndex: number;
  title: string;
  mimeType: string;
  tag16Hex: string;
  kItemHex: string;
  piSampleSha256: string;
  piSampleMirrors?: string[];
}

export interface LiveSignedRandomSampleSet {
  body: {
    version: 1;
    listingId: string;
    revision: number;
    anchorBlockHash: string;
    anchorBlockHeight: number;
    samples: LiveRandomSampleRevealEntry[];
    createdAt: string;
  };
  creatorPublicKeyHex: string;
  signatureHex: string;
}

export interface LiveRandomSampleResponse {
  listingId: string;
  anchorBlock: {
    listingId: string;
    anchorTxId: string;
    confirmed: boolean;
    anchorBlockHash: string | null;
    anchorBlockHeight: number | null;
    confirmations: number;
  };
  randomSampling: RandomSamplingInfo | null;
  selectedSlices: Array<{
    artifactId: string;
    sliceIndex: number;
    byteOffset: number;
    plaintextSizeBytes: number;
  }> | null;
  sampleSet: LiveSignedRandomSampleSet | null;
}

export async function fetchRandomSamplesLive(listingId: string): Promise<LiveRandomSampleResponse> {
  const res = await fetch(
    `${INDEXER_URL}/api/listings/${encodeURIComponent(listingId)}/random-samples`,
    { signal: AbortSignal.timeout(15_000) },
  );
  const data = (await res.json().catch(() => null)) as
    | (LiveRandomSampleResponse & { error?: string })
    | null;
  if (!res.ok || !data) throw new Error(data?.error ?? `Random sample lookup failed (${res.status})`);
  return data;
}

export interface LiveBlobUploadRetry {
  attempt: number;
  delayMs: number;
  status: number;
  message: string;
}

export interface LiveBlobUploadOptions {
  maxAttempts?: number;
  /** First backoff delay in ms (default 1000); doubles each attempt. */
  initialDelayMs?: number;
  /** Called before each retry so the UI can show why the upload is waiting. */
  onRetry?: (retry: LiveBlobUploadRetry) => void;
}

function parseRetryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Upload an opaque blob, transparently retrying rate limits (429) and transient 5xx/network
 * failures with backoff. Sliced EPUB/CBZ/bundle listings upload hundreds of small blobs, so a
 * fixed-window storefront limit is expected and must not fail the whole publish.
 */
export async function uploadBlobWithRetry(
  bytes: Blob,
  options?: LiveBlobUploadOptions,
): Promise<{ sha256: string; sizeBytes: number }> {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 12);
  let delayMs = Math.max(1, options?.initialDelayMs ?? 1_000);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let res: Response | null = null;
    let networkMessage = '';
    try {
      res = await fetch(`${INDEXER_URL}/api/blobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: bytes,
      });
    } catch (error) {
      networkMessage = error instanceof Error ? error.message : 'Network error';
    }

    if (res) {
      const data = (await res.json().catch(() => null)) as
        | { sha256?: string; sizeBytes?: number; error?: string }
        | null;
      if (res.ok && data?.sha256) {
        return { sha256: data.sha256, sizeBytes: data.sizeBytes ?? bytes.size };
      }
      const message = data?.error ?? `Blob upload failed (${res.status})`;
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt === maxAttempts) throw new Error(message);
      // `Retry-After` is not a CORS-safelisted header, so browsers/proxies may hide it. A 429 is
      // our per-minute window, so fall back to waiting a full minute rather than a short backoff
      // that keeps landing inside the same window.
      const serverWait = parseRetryAfterMs(res.headers.get('retry-after'));
      const waitMs =
        res.status === 429
          ? Math.min(serverWait ?? 60_000, 120_000)
          : Math.min(delayMs, 30_000);
      options?.onRetry?.({ attempt, delayMs: waitMs, status: res.status, message });
      await sleep(waitMs);
    } else {
      if (attempt === maxAttempts) {
        throw new Error(networkMessage || 'Blob upload failed (network error).');
      }
      options?.onRetry?.({ attempt, delayMs, status: 0, message: networkMessage });
      await sleep(delayMs);
    }

    delayMs = Math.min(delayMs * 2, 30_000);
  }

  throw new Error('Blob upload failed after retries.');
}

export async function uploadOpaqueBlobLive(bytes: Blob): Promise<{ sha256: string; sizeBytes: number }> {
  return uploadBlobWithRetry(bytes);
}

export async function publishRandomSamplesLive(sampleSet: LiveSignedRandomSampleSet): Promise<void> {
  const res = await fetch(
    `${INDEXER_URL}/api/listings/${encodeURIComponent(sampleSet.body.listingId)}/random-samples`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(sampleSet),
    },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(data?.error ?? `Random sample reveal failed (${res.status})`);
  }
}

function remoteSourceToMedia(
  source: { sha256: string; sizeBytes: number; mimeType: string; mirrors: string[] },
): SignedMediaSource {
  const cleanSha = source.sha256?.trim().toLowerCase() ?? '';
  const localFallback =
    /^[0-9a-f]{64}$/.test(cleanSha) ? `${INDEXER_URL.replace(/\/+$/, '')}/blobs/${cleanSha}` : '';
  return {
    url: source.mirrors[0] ?? localFallback,
    mimeType: source.mimeType,
    sha256: source.sha256,
    sizeBytes: source.sizeBytes,
  };
}

const THUMBNAIL_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
]);

/**
 * Indexer thumbnail base for a cover, when the indexer actually hosts the
 * blob (first mirror is this storefront's `/blobs/<sha>`) and the mime is a
 * raster image the indexer can derive from. Seller-hosted mirrors return
 * null — catalog surfaces fall back to the full cover URL there.
 */
export function coverThumbBaseUrl(source: {
  sha256: string;
  mimeType: string;
  mirrors: string[];
}): string | null {
  const mime = source.mimeType.split(';')[0]?.trim().toLowerCase();
  if (!mime || !THUMBNAIL_MIME_TYPES.has(mime)) return null;
  const first = source.mirrors[0] ?? '';
  const blobPath = `/blobs/${source.sha256}`;
  let hosted = first.startsWith(blobPath);
  if (!hosted) {
    try {
      const u = new URL(first);
      const base = new URL(INDEXER_URL);
      hosted = u.origin === base.origin && u.pathname === blobPath;
    } catch {
      hosted = false;
    }
  }
  return hosted ? `${INDEXER_URL}/thumbs/${source.sha256}` : null;
}

function previewKindFor(mimeType: string): FreePreviewKind {
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType === 'application/pdf') return 'pdf';
  return 'other';
}

export function mapRemoteRowToListing(row: RemoteSignedListingRow, index: number): Listing {
  const b = row.signedListing.body;
  // A global Creator Profile is authoritative: when it exists, its fields override stale
  // per-listing metadata (including a cleared `verifiedDomain: null`).
  const profileBody = row.creatorProfile?.body ?? null;
  const chain = getActiveChain();
  const ticker = chain === 'kaspa' ? 'KAS' : 'BCH';
  const priceBch = Number((b.priceSats / 1e8).toFixed(6));
  const priceUsd = computeLiveUsdEstimate(priceBch, getCachedUsdPerCoin(chain));
  const mode = row.liveFulfillmentMode ?? (row.sellerOnline ? b.fulfillment.mode : 'manual');
  // A Creator Profile's hours-based timeouts are authoritative over stale per-listing values.
  const typicalWaitLabel = profileBody?.expectedReplyHours
    ? formatExpectedReplyHours(profileBody.expectedReplyHours)
    : b.fulfillment.typicalWaitLabel;
  const refundTimeoutBlocks =
    mode === 'instant'
      ? getInstantRefundTimeoutBlocks(chain)
      : profileBody?.manualRefundHours
        ? hoursToRefundBlocks(profileBody.manualRefundHours, chain)
        : b.fulfillment.refundTimeoutBlocks;
  const refundAfterLabel = formatRefundWindow(refundTimeoutBlocks, chain);

  const badgeLabel =
    mode === 'instant'
      ? 'Instant'
      : mode === 'next-block'
        ? chain === 'kaspa'
          ? '~10s'
          : '~10 min'
        : `Manual · ${formatWaitBadge(typicalWaitLabel)}`;

  const headline =
    mode === 'instant'
      ? chain === 'kaspa'
        ? 'Automatic delivery · usually ~10 seconds'
        : 'Automatic delivery · usually seconds'
      : mode === 'next-block'
        ? chain === 'kaspa'
          ? 'Automated delivery (~10s · next block)'
          : 'Automated delivery (~10 min · next block)'
        : `Manual approval · usually within ${typicalWaitLabel}`;

  const explanation =
    mode === 'instant'
      ? `An automatic seller client is online now. Storefront never sees your decryption key. Unilateral refund after ${refundAfterLabel} if unclaimed.`
      : mode === 'next-block'
        ? `An automatic seller client is online and waits for 1 ${ticker === 'KAS' ? 'Kaspa' : 'BCH'} block. Storefront never sees your decryption key. Unilateral refund after ${refundAfterLabel}.`
        : `Request purchase with zero ${ticker} locked. Once a seller client seals your post-quantum offer, pay and unlock. Unilateral refund after ${refundAfterLabel} if unclaimed.`;

  return {
    id: b.listingId,
    revision: row.revision,
    title: b.title,
    subtitle: b.subtitle,
    category: (LISTING_CATEGORIES.includes(b.category as Listing['category'])
      ? b.category
      : 'Other') as Listing['category'],
    creatorName: profileBody ? profileBody.creatorName : b.creatorName,
    creatorId: b.creatorId,
    sellerKemPubkeyHex: b.sellerKemPubkeyHex,
    tipAddress: profileBody ? profileBody.tipAddress : b.tipAddress ?? null,
    payoutAddress: b.payoutAddress,
    verifiedDomain: profileBody ? profileBody.verifiedDomain : b.verifiedDomain,
    nostrNpub: profileBody ? profileBody.nostrNpub : b.nostrNpub ?? null,
    nostrVerified: profileBody
      ? Boolean(profileBody.nostrAttestation)
      : Boolean(b.nostrNpub && b.nostrAttestation?.sig),
    creatorLinks: profileBody ? profileBody.creatorLinks ?? [] : b.creatorLinks ?? [],
    priceBch,
    priceUsd,
    allowPayWhatYouWant: Boolean(b.allowPayWhatYouWant),
    isFreeRelease: Boolean(b.isFreeRelease || b.priceSats === 0),
    pricing: b.pricing ?? null,
    fileSize: formatFileSize(
      b.fileSizeBytes ??
        (b.artifacts && b.artifacts.length > 0
          ? b.artifacts.reduce((sum, item) => sum + item.plaintextSizeBytes, 0)
          : b.archive.sizeBytes),
    ),
    formatSummary: b.formatSummary,
    fulfillment: {
      kind: mode,
      badgeLabel,
      headline,
      explanation,
      typicalWait: typicalWaitLabel,
      refundAfterLabel,
      refundTimeoutBlocks,
      usesServer: mode !== 'manual',
    },
    featured: index === 0,
    summaryOnly: Boolean(row.summaryOnly),
    publishedAt: b.publishedAt.slice(0, 10),
    description: b.description,
    contents: b.contents,
    artifacts: b.artifacts?.map((item) => ({
      id: item.id,
      label: item.label,
      filename: item.filename,
      keySaltHex: item.keySaltHex,
      plaintextSha256: item.plaintextSha256,
      plaintextSizeBytes: item.plaintextSizeBytes,
      ciphertextSha256: item.source.sha256,
      ciphertextSizeBytes: item.source.sizeBytes,
      mirrors: item.source.mirrors,
    })),
    cover: b.cover
      ? { ...remoteSourceToMedia(b.cover), thumbBaseUrl: coverThumbBaseUrl(b.cover) }
      : null,
    previewMedia:
      b.previews?.map((preview) => ({
        title: preview.title,
        kind: previewKindFor(preview.source.mimeType),
        source: remoteSourceToMedia(preview.source),
      })) ?? [],
    provableSamples: b.provableSamples ?? [],
    randomSampling: b.randomSampling ?? null,
    randomSamplingStatus: row.randomSamplingStatus ?? 'none',
    randomSampleRevealedCount: row.randomSampleRevealedCount ?? 0,
    defectReportCount: row.defectReportCount ?? 0,
    autoHidden: Boolean(row.autoHidden),
    autoHideThresholdHours: row.autoHideThresholdHours ?? null,
    approvalStatus: row.approvalStatus,
    protocol: {
      ciphertextHash: b.archive.sha256,
      masterKeyCommitment: b.masterKeyCommitment,
      ipfsCid: b.archive.mirrors[0] ?? '',
      mirrors: b.archive.mirrors,
      anchorTxId: row.anchorTxId,
      daemonEndpoint: b.fulfillment.daemonEndpoint,
      pqSignatureAlg: 'ML-DSA-65',
      zkProofSystem: 'SHA256-STARK (FRI)',
      escrowScript: 'OP_SHA256 + CSV',
    },
  };
}

export interface CreatorDomainVerification {
  status: 'verified' | 'unverified' | 'unreachable' | 'invalid';
  domain: string | null;
  creatorId: string;
  creatorPublicKeyHex: string | null;
  message: string;
  checkedAt: string;
}

export async function fetchCreatorDomainVerificationLive(
  creatorId: string,
  domain?: string,
  opts?: { refresh?: boolean },
): Promise<CreatorDomainVerification | null> {
  try {
    const url = new URL(
      `${INDEXER_URL}/api/creators/${encodeURIComponent(creatorId)}/verify-domain`,
    );
    if (domain) url.searchParams.set('domain', domain);
    if (opts?.refresh) url.searchParams.set('refresh', '1');
    const res = await fetch(url.toString(), { signal: AbortSignal.timeout(15_000) });
    const data = (await res.json().catch(() => null)) as CreatorDomainVerification | null;
    if (!data) return null;
    // 400/404 responses still carry a useful status/message for the seller's check.
    if (!res.ok && data.status !== 'invalid' && data.status !== 'unverified') return null;
    return data;
  } catch {
    return null;
  }
}

/** Fetch the global, listing-independent Creator Profile (null when none published yet). */
export async function fetchCreatorProfileLive(
  creatorId: string,
): Promise<RemoteSignedCreatorProfile | null> {
  try {
    const res = await fetch(
      `${INDEXER_URL}/api/creators/${encodeURIComponent(creatorId)}/profile`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as
      | { profile?: RemoteSignedCreatorProfile | null }
      | null;
    return data?.profile ?? null;
  } catch {
    return null;
  }
}

/** Publish a fresh signed Creator Profile revision (409 when the remote revision is newer). */
export async function publishCreatorProfileLive(
  profile: RemoteSignedCreatorProfile,
): Promise<RemoteSignedCreatorProfile> {
  const res = await fetch(
    `${INDEXER_URL}/api/creators/${encodeURIComponent(profile.body.creatorId)}/profile`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(profile),
      signal: AbortSignal.timeout(15_000),
    },
  );
  const data = (await res.json().catch(() => null)) as
    | { profile?: RemoteSignedCreatorProfile; error?: string; currentRevision?: number }
    | null;
  if (!res.ok || !data?.profile) {
    const current =
      typeof data?.currentRevision === 'number' ? ` (server revision ${data.currentRevision})` : '';
    throw new Error(data?.error ?? `Creator profile update failed (${res.status})${current}`);
  }
  return data.profile;
}

/**
 * Raw-text memoization for polled GET endpoints: when the wire text is
 * unchanged, the previously parsed object is returned by reference so
 * callers can skip state updates with a cheap `===` check instead of
 * serializing both payloads for comparison. Errors/non-2xx evict the entry.
 */
const polledTextCache = new Map<string, { text: string; data: unknown }>();

/** Test hook: forget all memoized polled responses. */
export function resetPolledFetchCacheForTests(): void {
  polledTextCache.clear();
}

async function fetchPolledJson<T>(
  key: string,
  url: string,
  timeoutMs: number,
): Promise<T | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      polledTextCache.delete(key);
      return null;
    }
    const text = await res.text();
    const hit = polledTextCache.get(key);
    if (hit && hit.text === text) return hit.data as T;
    const data = JSON.parse(text) as T;
    polledTextCache.set(key, { text, data });
    return data;
  } catch {
    return null;
  }
}

export async function fetchLiveWalletStatus(): Promise<LiveWalletStatus | null> {
  // Public deployments have no wallet bridge; never poll the web origin for one.
  if (!WALLET_BRIDGE_URL) return null;
  return fetchPolledJson<LiveWalletStatus>(
    'wallet-status',
    `${WALLET_BRIDGE_URL}/api/wallet/status`,
    10_000,
  );
}

let cachedNetwork: BrowserBchNetwork = 'chipnet';

export async function fetchIndexerInfoLive(): Promise<LiveIndexerInfo | null> {
  const data = await fetchPolledJson<LiveIndexerInfo>(
    'indexer-info',
    `${INDEXER_URL}/api/indexer-info`,
    8_000,
  );
  if (!data) return null;
  const chain: HashwickChain = data.chain === 'kaspa' ? 'kaspa' : 'bch';
  setActiveChain(chain, data.network);
  if (data.network === 'mainnet' || data.network === 'chipnet') {
    cachedNetwork = data.network;
  }
  return data;
}

export interface LiveFaucetStatus {
  enabled: boolean;
  chain?: HashwickChain;
  network?: HashwickNetwork;
  address?: string;
  dripSats?: number;
  balanceSats?: number | null;
  cooldownHours?: number;
}

export function fetchFaucetStatusLive(): Promise<LiveFaucetStatus | null> {
  return fetchPolledJson<LiveFaucetStatus>('faucet-status', `${INDEXER_URL}/api/faucet/status`, 8_000);
}

function formatRetryAfter(sec: number): string {
  const days = Math.floor(sec / 86_400);
  const hours = Math.floor((sec % 86_400) / 3_600);
  const minutes = Math.max(1, Math.ceil((sec % 3_600) / 60));
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (parts.length === 0 || minutes > 0) parts.push(`${minutes}m`);
  return parts.join(' ');
}

export async function claimFaucetLive(
  address: string,
): Promise<{ txid: string; amountSats: number }> {
  const res = await fetch(`${INDEXER_URL}/api/faucet`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address }),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => null)) as {
    txid?: string;
    amountSats?: number;
    error?: string;
    retryAfterSec?: number;
  } | null;
  if (!res.ok || !json?.txid) {
    const base = json?.error ?? `Faucet request failed (${res.status})`;
    throw new Error(
      json?.retryAfterSec
        ? `${base} You can claim again in ${formatRetryAfter(json.retryAfterSec)}.`
        : base,
    );
  }
  return { txid: json.txid, amountSats: json.amountSats ?? 0 };
}

export async function fetchChainStatus(): Promise<LiveChainStatus | null> {
  const data = await fetchPolledJson<LiveChainStatus>(
    'chain-status',
    `${INDEXER_URL}/api/chain/status`,
    10_000,
  );
  if (!data) return null;
  const chain: HashwickChain = data.chain === 'kaspa' ? 'kaspa' : 'bch';
  setActiveChain(chain, data.network);
  if (data.network === 'mainnet' || data.network === 'chipnet') {
    cachedNetwork = data.network;
  }
  return data;
}

function toXOnlyHex(pubkeyHex: string): string {
  const trimmed = pubkeyHex.trim();
  // 33-byte compressed secp256k1 pubkey (02/03 prefix + 32-byte x) -> 32-byte x-only.
  return /^[0-9a-f]{66}$/i.test(trimmed) ? trimmed.slice(2) : trimmed;
}

export async function computeEscrowAddressLive(params: {
  buyerPubkeyHex: string;
  sellerPubkeyHex: string;
  hashLockHex: string;
  refundTimeoutBlocks: number;
  priceSats?: number;
  buyerChangePkhHex?: string;
  network?: BrowserBchNetwork;
}): Promise<{ escrowAddress: string; buyerPubkeyHex: string }> {
  if (isKaspaChain()) {
    const derived = deriveKaspaEscrowAddress({
      buyerPubkeyHex: toXOnlyHex(params.buyerPubkeyHex),
      sellerPubkeyHex: toXOnlyHex(params.sellerPubkeyHex),
      hashLockHex: params.hashLockHex,
      refundTimeoutDaaScores: params.refundTimeoutBlocks,
      network: getActiveKaspaNetwork(),
    });
    return {
      escrowAddress: derived.escrowAddress,
      buyerPubkeyHex: params.buyerPubkeyHex,
    };
  }
  // Pure browser-native deterministic CashScript P2SH32 derivation — zero trust in indexer!
  const derived = deriveHashLockEscrowAddress({
    buyerPubkeyHex: params.buyerPubkeyHex,
    sellerPubkeyHex: params.sellerPubkeyHex,
    hashLockHex: params.hashLockHex,
    refundTimeoutBlocks: params.refundTimeoutBlocks,
    ...(params.priceSats && params.buyerChangePkhHex
      ? { priceSats: params.priceSats, buyerChangePkhHex: params.buyerChangePkhHex }
      : {}),
    network: params.network ?? cachedNetwork,
  });
  return {
    escrowAddress: derived.escrowAddress,
    buyerPubkeyHex: params.buyerPubkeyHex,
  };
}

export interface LiveEscrowUtxo {
  txid: string;
  vout: number;
  satoshis: number;
  blockDaaScore?: number;
  scriptPublicKeyHex?: string;
}

export async function fetchEscrowUtxosLive(address: string): Promise<LiveEscrowUtxo[]> {
  const urls = [`${INDEXER_URL}/api/chain/utxos?address=${encodeURIComponent(address)}`];
  if (WALLET_BRIDGE_URL) {
    urls.push(
      `${WALLET_BRIDGE_URL}/api/wallet/escrow-utxos?address=${encodeURIComponent(address)}`,
    );
  }
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      if (res.ok) {
        const json = (await res.json()) as { utxos: LiveEscrowUtxo[] };
        return json.utxos;
      }
    } catch {
      // try next
    }
  }
  return [];
}

/** Fee/mass estimate for a Kaspa transaction. Falls back to a feerate-only response server-side. */
export async function fetchKaspaFeeEstimateLive(
  transaction?: KaspaTransaction | Record<string, unknown>,
): Promise<{ feeSompi?: number; mass?: number; feerate: number }> {
  const res = await fetch(`${INDEXER_URL}/api/chain/fee-estimate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(transaction ? { transaction } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as {
    feeSompi?: number;
    mass?: number;
    feerate?: number;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(json.error ?? `Kaspa fee estimate failed (${res.status})`);
  }
  return {
    ...(typeof json.feeSompi === 'number' ? { feeSompi: json.feeSompi } : {}),
    ...(typeof json.mass === 'number' ? { mass: json.mass } : {}),
    feerate: typeof json.feerate === 'number' && json.feerate > 0 ? json.feerate : 1,
  };
}

/**
 * Resolve the fee for a Kaspa escrow spend (claim or refund) so it can never underpay the
 * network's minimum: the node rejects a transaction whose fee is below mass x feerate
 * ("fees under the required amount"). The live feerate is fetched first; with it, the fee is
 * computed from the node-reported draft mass (or the measured escrow-spend mass when the
 * mass call fails). Only when even the feerate is unavailable does a fixed floor apply —
 * never a small constant that current feerates reject outright.
 */
export async function resolveKaspaEscrowSpendFeeSompi(
  draft: KaspaTransaction | Record<string, unknown>,
): Promise<bigint> {
  let feerate = 0;
  try {
    const rate = await fetchKaspaFeeEstimateLive();
    if (Number.isFinite(rate.feerate) && rate.feerate > 0) feerate = rate.feerate;
  } catch {
    // Feerate unavailable; the fixed floor clears observed network minimums.
  }
  if (feerate > 0) {
    try {
      const estimate = await fetchKaspaFeeEstimateLive(draft);
      const mass =
        typeof estimate.mass === 'number' && estimate.mass > 0
          ? estimate.mass
          : KASPA_ESCROW_SPEND_COMPUTE_MASS;
      return BigInt(Math.ceil(mass * feerate * 1.25));
    } catch {
      return BigInt(Math.ceil(KASPA_ESCROW_SPEND_COMPUTE_MASS * feerate * 1.25));
    }
  }
  return KASPA_ESCROW_SPEND_FLOOR_FEE_SOMPI;
}

export async function fetchEscrowStatusLive(params: {
  escrowAddress: string;
  fundTxId?: string;
  refundTimeoutBlocks: number;
  /** Optional hash lock so the indexer can verify the preimage it recovers. */
  hashLockHex?: string;
}): Promise<LiveEscrowStatus | null> {
  const urls = [`${INDEXER_URL}/api/chain/escrow-status`];
  if (WALLET_BRIDGE_URL) urls.push(`${WALLET_BRIDGE_URL}/api/wallet/escrow-status`);
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        return (await res.json()) as LiveEscrowStatus;
      }
    } catch {
      // try next
    }
  }
  return null;
}

export async function extractPreimageLive(params: {
  claimTxId?: string;
  claimTxHex?: string;
  claimTxJson?: unknown;
  hashLockHex: string;
}): Promise<string> {
  // Always extract locally in-browser first so claimTxHex & hashLockHex never leak to the indexer.
  if (isKaspaChain()) {
    let local: Uint8Array | null = null;
    const candidate = params.claimTxJson ?? params.claimTxHex;
    if (candidate && typeof candidate === 'object') {
      local = extractPreimageFromKaspaTx(
        candidate as { inputs?: Array<{ signature_script?: string; signatureScript?: string }> },
        params.hashLockHex,
      );
    } else if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.startsWith('{')) {
        try {
          local = extractPreimageFromKaspaTx(JSON.parse(trimmed), params.hashLockHex);
        } catch {
          local = null;
        }
      }
      if (!local) {
        local = extractPreimageFromKaspaSignatureScript(trimmed, params.hashLockHex);
      }
    }
    if (local) return kaspaBytesToHex(local);
  } else if (params.claimTxHex) {
    const localPreimage = extractPreimageFromClaimTxBrowser(
      params.claimTxHex,
      params.hashLockHex,
    );
    if (localPreimage) return localPreimage;
  }
  const urls = [`${INDEXER_URL}/api/chain/extract-preimage`];
  if (WALLET_BRIDGE_URL) urls.push(`${WALLET_BRIDGE_URL}/api/wallet/extract-preimage`);
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const json = (await res.json()) as { preimageTHex: string };
        return json.preimageTHex;
      }
    } catch {
      // try next
    }
  }
  throw new Error('Failed to extract preimage from claim transaction');
}

export async function claimRefundLive(params: {
  buyerPrivateKeyHex?: string;
  sellerPubkeyHex: string;
  hashLockHex: string;
  refundTimeoutBlocks: number;
  priceSats?: number;
  buyerChangePkhHex?: string;
  refundAddress?: string;
  fundTxId?: string;
  requestId?: string;
  /** 64-char hex secret bound to the request at creation; required by secured storefronts. */
  cancelToken?: string;
  network?: BrowserBchNetwork;
}): Promise<{ refundTxId: string; refundTxHex: string; refundAddress: string }> {
  // 0. Kaspa relative-timeout refund signed in-browser.
  if (isKaspaChain() && params.buyerPrivateKeyHex && params.refundAddress?.trim()) {
    const cleanRefundAddr = params.refundAddress.trim();
    const buyerXOnlyHex = kaspaBytesToHex(
      kaspaPrivateKeyToXOnlyPublicKey(params.buyerPrivateKeyHex),
    );
    const derivedEscrow = deriveKaspaEscrowAddress({
      buyerPubkeyHex: buyerXOnlyHex,
      sellerPubkeyHex: toXOnlyHex(params.sellerPubkeyHex),
      hashLockHex: params.hashLockHex,
      refundTimeoutDaaScores: params.refundTimeoutBlocks,
      network: getActiveKaspaNetwork(),
    });
    const escrowUtxos = await fetchEscrowUtxosLive(derivedEscrow.escrowAddress);
    if (escrowUtxos.length === 0) {
      throw new Error('No unspent UTXO found at escrow address (already claimed or refunded).');
    }
    const preferred =
      (params.fundTxId ? escrowUtxos.find((u) => u.txid === params.fundTxId) : undefined) ??
      escrowUtxos[0];
    const targetUtxos = escrowUtxos.length > 1 && !params.fundTxId ? escrowUtxos : [preferred];

    const kaspaUtxos: KaspaUtxo[] = targetUtxos.map((utxo) => ({
      outpoint: { transactionId: utxo.txid, index: utxo.vout },
      utxoEntry: {
        amount: utxo.satoshis,
        scriptPublicKey: {
          version: 0,
          scriptPublicKey: utxo.scriptPublicKeyHex ?? derivedEscrow.scriptPublicKeyHex,
        },
        ...(utxo.blockDaaScore === undefined
          ? {}
          : { blockDaaScore: utxo.blockDaaScore }),
      },
    }));
    const totalIn = targetUtxos.reduce((sum, utxo) => sum + BigInt(utxo.satoshis), 0n);

    const draft = buildKaspaRefundTx({
      utxos: kaspaUtxos,
      buyerPrivateKeyHex: params.buyerPrivateKeyHex,
      redeemScriptHex: derivedEscrow.redeemScriptHex,
      refundAddress: cleanRefundAddr,
      refundTimeoutDaaScores: params.refundTimeoutBlocks,
      feeSompi: KASPA_ESCROW_SPEND_FLOOR_FEE_SOMPI,
      dustThresholdSompi: 10_000n,
    });

    let feeSompi = await resolveKaspaEscrowSpendFeeSompi(kaspaTxToRestModel(draft.transaction));
    if (totalIn - feeSompi < 10_000n) {
      feeSompi = totalIn > 10_000n ? totalIn - 10_000n : feeSompi;
    }

    const signed = buildKaspaRefundTx({
      utxos: kaspaUtxos,
      buyerPrivateKeyHex: params.buyerPrivateKeyHex,
      redeemScriptHex: derivedEscrow.redeemScriptHex,
      refundAddress: cleanRefundAddr,
      refundTimeoutDaaScores: params.refundTimeoutBlocks,
      feeSompi,
      dustThresholdSompi: 10_000n,
    });

    const bcastRes = await fetch(`${INDEXER_URL}/api/chain/broadcast`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transaction: kaspaTxToRestModel(signed.transaction) }),
      signal: AbortSignal.timeout(20_000),
    });
    const bcastJson = (await bcastRes.json()) as { txid?: string; error?: string };
    if (!bcastRes.ok || !bcastJson.txid) {
      throw new Error(
        bcastJson.error ??
          `Kaspa refund broadcast rejected (${bcastRes.status}) — check that the DAA timeout has elapsed.`,
      );
    }

    if (params.requestId) {
      void fetch(`${INDEXER_URL}/api/requests/${encodeURIComponent(params.requestId)}/refund`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params.cancelToken ? { cancelToken: params.cancelToken } : {}),
      }).catch(() => {});
    }

    return {
      refundTxId: bcastJson.txid,
      refundTxHex: JSON.stringify(kaspaTxToRestModel(signed.transaction)),
      refundAddress: cleanRefundAddr,
    };
  }

  // 1. Pure browser-native CashScript refund signing (zero :4789 dev bridge needed!)
  if (params.buyerPrivateKeyHex && params.refundAddress?.trim()) {
    const cleanRefundAddr = params.refundAddress.trim();
    const network: BrowserBchNetwork =
      params.network ??
      (cleanRefundAddr.startsWith('bitcoincash:') ? 'mainnet' : cachedNetwork);
    const buyerPubkeyHex = derivePubkeyHex(params.buyerPrivateKeyHex);
    const escrowParams = {
      buyerPubkeyHex,
      sellerPubkeyHex: params.sellerPubkeyHex,
      hashLockHex: params.hashLockHex,
      refundTimeoutBlocks: params.refundTimeoutBlocks,
      ...(params.priceSats && params.buyerChangePkhHex
        ? { priceSats: params.priceSats, buyerChangePkhHex: params.buyerChangePkhHex }
        : {}),
      network,
    };
    const { escrowAddress } = deriveHashLockEscrowAddress(escrowParams);
    const utxos = await fetchEscrowUtxosLive(escrowAddress);
    if (utxos.length === 0) {
      throw new Error('No unspent UTXO found at escrow address (already claimed or refunded).');
    }
    // Prefer sweeping all UTXOs if none specifically requested, or try all UTXOs first (and fallback to target UTXO if one is still unmatured).
    const preferredUtxo =
      (params.fundTxId ? utxos.find((u) => u.txid === params.fundTxId) : null) ?? utxos[0];
    const targetUtxos = utxos.length > 1 && !params.fundTxId ? utxos : [preferredUtxo];

    const signed = buildSignedRefundTxBrowser({
      escrowParams,
      escrowUtxos: targetUtxos,
      buyerPrivateKeyHex: params.buyerPrivateKeyHex,
      refundAddress: cleanRefundAddr,
    });

    const bcastRes = await fetch(`${INDEXER_URL}/api/chain/broadcast`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rawTxHex: signed.rawTxHex }),
      signal: AbortSignal.timeout(20_000),
    });
    const bcastJson = (await bcastRes.json()) as { txid?: string; error?: string };
    if (!bcastRes.ok || !bcastJson.txid) {
      const rawError = bcastJson.error ?? '';
      if (/non-bip68-final|bip68/i.test(rawError)) {
        throw new Error(
          'The chain provider still treats this escrow as too young for its relative timelock, even though the confirmation counter shows enough blocks. No funds moved. This is a node/provider sync issue — retry shortly or point HASHWICK_ELECTRUM_HOST at a healthy Chipnet server.',
        );
      }
      throw new Error(
        bcastJson.error ??
          `Refund broadcast rejected (${bcastRes.status}) — check that CSV timeout blocks have elapsed.`,
      );
    }

    if (params.requestId) {
      // Do not send refundTxId to the storefront so refunded UTXOs stay unlinkable to the listing.
      void fetch(`${INDEXER_URL}/api/requests/${encodeURIComponent(params.requestId)}/refund`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          params.cancelToken ? { cancelToken: params.cancelToken } : {},
        ),
      }).catch(() => {});
    }

    return {
      refundTxId: bcastJson.txid,
      refundTxHex: signed.rawTxHex,
      refundAddress: cleanRefundAddr,
    };
  }

  // 2. Fallback to local dev wallet bridge if user didn't supply a refund address
  if (!params.refundAddress?.trim()) {
    if (!WALLET_BRIDGE_URL) {
      throw new Error(
        `Enter a Default Refund Address in Purchases (or connect your ${getActiveChain() === 'kaspa' ? 'Kaspa' : 'BCH'} wallet) to broadcast a browser-native refund.`,
      );
    }
    try {
      const res = await fetch(`${WALLET_BRIDGE_URL}/api/wallet/refund-escrow`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(20_000),
      });
      const json = (await res.json()) as {
        refundTxId?: string;
        refundTxHex?: string;
        refundAddress?: string;
        error?: string;
      };
      if (!res.ok || !json.refundTxId || !json.refundTxHex || !json.refundAddress) {
        throw new Error(json.error ?? `Refund broadcast failed (${res.status})`);
      }
      return {
        refundTxId: json.refundTxId,
        refundTxHex: json.refundTxHex,
        refundAddress: json.refundAddress,
      };
    } catch (err) {
      if (!params.refundAddress?.trim()) {
        throw new Error(
          `Enter a Default Refund Address in Purchases (or connect your ${getActiveChain() === 'kaspa' ? 'Kaspa' : 'BCH'} wallet) to broadcast a browser-native refund.`,
        );
      }
      throw err;
    }
  }

  throw new Error('Missing buyer private key for unilateral refund.');
}

export async function submitDefectReportLive(report: LiveDefectReport): Promise<void> {
  const res = await fetch(`${INDEXER_URL}/api/reports`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(report),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as { error?: string };
  if (!res.ok) {
    throw new Error(json.error ?? `Report submission failed (${res.status})`);
  }
}

export async function submitSellerReportReplyLive(
  reply: LiveSignedSellerReportReply,
): Promise<void> {
  const res = await fetch(`${INDEXER_URL}/api/reports/reply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(reply),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as { error?: string };
  if (!res.ok) {
    throw new Error(json.error ?? `Failed to submit signed seller reply (${res.status})`);
  }
}

export async function fetchDefectReportsLive(listingId?: string): Promise<LiveDefectReport[]> {
  try {
    const qs = listingId ? `?listingId=${encodeURIComponent(listingId)}` : '';
    const res = await fetch(`${INDEXER_URL}/api/reports${qs}`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as { reports: LiveDefectReport[] };
    return json.reports ?? [];
  } catch {
    return [];
  }
}

export async function fetchAdminListingsLive(
  adminToken?: string,
): Promise<RemoteSignedListingRow[]> {
  if (adminToken) {
    const res = await fetch(
      `${INDEXER_URL}/api/listings?includePending=true&includeDelisted=true`,
      {
        headers: { 'x-admin-token': adminToken },
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (!res.ok) throw new Error(`Admin listing fetch failed (${res.status})`);
    const json = (await res.json()) as { listings: RemoteSignedListingRow[] };
    return json.listings;
  }
  if (!WALLET_BRIDGE_URL) {
    throw new Error(
      'Admin listing access requires a storefront admin token in public deployments (the local wallet bridge is disabled).',
    );
  }
  const res = await fetch(`${WALLET_BRIDGE_URL}/api/admin/listings`, {
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`Local admin fetch failed (${res.status})`);
  const json = (await res.json()) as { listings: RemoteSignedListingRow[] };
  return json.listings;
}

export interface ModerateListingResult {
  purgedBlobCount?: number;
}

export async function moderateListingLive(
  listingId: string,
  approvalStatus: 'pending' | 'approved' | 'rejected',
  adminToken?: string,
  purgeBlobs?: boolean,
): Promise<ModerateListingResult> {
  const moderationBody = {
    approvalStatus,
    ...(typeof purgeBlobs === 'boolean' ? { purgeBlobs } : {}),
  };

  if (adminToken) {
    const res = await fetch(
      `${INDEXER_URL}/api/admin/listings/${encodeURIComponent(listingId)}/moderate`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-admin-token': adminToken,
        },
        body: JSON.stringify(moderationBody),
        signal: AbortSignal.timeout(10_000),
      },
    );
    const json = (await res.json().catch(() => null)) as
      | { purgedBlobCount?: number; error?: string }
      | null;
    if (!res.ok) {
      throw new Error(json?.error ?? `Moderation failed (${res.status})`);
    }
    return typeof json?.purgedBlobCount === 'number'
      ? { purgedBlobCount: json.purgedBlobCount }
      : {};
  }
  if (!WALLET_BRIDGE_URL) {
    throw new Error(
      'Moderation requires a storefront admin token in public deployments (the local wallet bridge is disabled).',
    );
  }
  const res = await fetch(`${WALLET_BRIDGE_URL}/api/admin/moderate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ listingId, ...moderationBody }),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json().catch(() => null)) as
    | { purgedBlobCount?: number; error?: string }
    | null;
  if (!res.ok) {
    throw new Error(json?.error ?? `Moderation failed (${res.status})`);
  }
  return typeof json?.purgedBlobCount === 'number'
    ? { purgedBlobCount: json.purgedBlobCount }
    : {};
}

/**
 * Fetch a content-addressed blob through the storefront. Pending/rejected listing media is
 * only readable with the admin token, so moderators pass it while the public catalog does not.
 */
export async function fetchAdminBlobObjectUrl(
  sha256: string,
  adminToken?: string,
): Promise<string | null> {
  try {
    const res = await fetch(`${INDEXER_URL}/blobs/${sha256}`, {
      headers: adminToken ? { 'x-admin-token': adminToken } : {},
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return null;
    return URL.createObjectURL(await res.blob());
  } catch {
    return null;
  }
}

export interface LiveBannedCreator {
  creatorId: string;
  reason: string;
  bannedAt: string;
}

export async function fetchBannedCreatorsLive(
  adminToken: string,
): Promise<LiveBannedCreator[]> {
  const res = await fetch(`${INDEXER_URL}/api/admin/banned-creators`, {
    headers: { 'x-admin-token': adminToken },
    signal: AbortSignal.timeout(8_000),
  });
  const json = (await res.json().catch(() => null)) as
    | { bannedCreators?: LiveBannedCreator[]; error?: string }
    | null;
  if (!res.ok) {
    throw new Error(json?.error ?? `Banned creator fetch failed (${res.status})`);
  }
  return json?.bannedCreators ?? [];
}

export interface LiveCreatorBanResult {
  banned: true;
  creatorId: string;
  rejectedListings: number;
  purgedBlobCount: number;
}

export async function banCreatorLive(
  creatorId: string,
  adminToken: string,
  reason?: string,
): Promise<LiveCreatorBanResult> {
  const res = await fetch(
    `${INDEXER_URL}/api/admin/creators/${encodeURIComponent(creatorId)}/ban`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-admin-token': adminToken,
      },
      body: JSON.stringify({
        ...(reason?.trim() ? { reason: reason.trim() } : {}),
        rejectListings: true,
      }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  const json = (await res.json().catch(() => null)) as
    | {
        creatorId?: string;
        rejectedListings?: number;
        purgedBlobCount?: number;
        error?: string;
      }
    | null;
  if (!res.ok) {
    throw new Error(json?.error ?? `Creator ban failed (${res.status})`);
  }
  return {
    banned: true,
    creatorId: json?.creatorId ?? creatorId,
    rejectedListings: json?.rejectedListings ?? 0,
    purgedBlobCount: json?.purgedBlobCount ?? 0,
  };
}

export async function unbanCreatorLive(
  creatorId: string,
  adminToken: string,
): Promise<{ banned: false; creatorId: string }> {
  const res = await fetch(
    `${INDEXER_URL}/api/admin/creators/${encodeURIComponent(creatorId)}/unban`,
    {
      method: 'POST',
      headers: { 'x-admin-token': adminToken },
      signal: AbortSignal.timeout(10_000),
    },
  );
  const json = (await res.json().catch(() => null)) as
    | { creatorId?: string; error?: string }
    | null;
  if (!res.ok) {
    throw new Error(json?.error ?? `Creator unban failed (${res.status})`);
  }
  return { banned: false, creatorId: json?.creatorId ?? creatorId };
}

/**
 * Outcome of loading the public listing catalog. A failed or timed-out fetch is NOT the same as
 * "no listings": callers must keep their last known data instead of rendering an empty storefront
 * (which previously made a transient outage look like a marketplace with nothing for sale).
 */
export type LiveListingsResult =
  | { ok: true; listings: RemoteSignedListingRow[] }
  | { ok: false; error: string };

/**
 * Persistent catalog snapshot (stale-while-revalidate): the last successful
 * summary rows, kept in localStorage keyed by chain+network+indexer so the
 * catalog can paint instantly from disk and revalidate silently. Public
 * catalog data only — never vault/request data. Guarded to a few MB; rows
 * are the lean summaries, so typical snapshots are tens of KB.
 */
const CATALOG_SNAPSHOT_PREFIX = 'hashwick.catalogSnapshot.v1:';
const CATALOG_SNAPSHOT_MAX_BYTES = 4_000_000;

function catalogSnapshotKey(): string {
  return `${CATALOG_SNAPSHOT_PREFIX}${getActiveChain()}:${getActiveNetwork()}:${INDEXER_URL}`;
}

export function loadCatalogSnapshot(): RemoteSignedListingRow[] | null {
  try {
    const raw = window.localStorage.getItem(catalogSnapshotKey());
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { rows?: unknown };
    if (!Array.isArray(parsed.rows) || parsed.rows.length === 0) return null;
    const rows = parsed.rows as RemoteSignedListingRow[];
    if (!rows.every((r) => typeof r?.listingId === 'string' && r?.signedListing?.body)) {
      return null;
    }
    return rows;
  } catch {
    return null;
  }
}

export function saveCatalogSnapshot(rows: RemoteSignedListingRow[]): void {
  try {
    const text = JSON.stringify({ savedAt: new Date().toISOString(), rows });
    if (text.length > CATALOG_SNAPSHOT_MAX_BYTES) return;
    window.localStorage.setItem(catalogSnapshotKey(), text);
  } catch {
    // ignore storage quota/unavailable errors; the snapshot is an optimization
  }
}

/**
 * Catalog fetch over the lean summary projection, following the server's
 * limit/offset pagination transparently (100 rows/page) so transport stays
 * chunked as catalogs grow. Rows are adapted to the usual row shape with
 * `summaryOnly: true`; the listing detail route refetches the full signed
 * row by ID before rendering purchase/sample UI.
 */
export async function fetchLiveListings(): Promise<LiveListingsResult> {
  const PAGE_SIZE = 100;
  const MAX_PAGES = 50;
  const adapted: RemoteSignedListingRow[] = [];
  const pageTexts: string[] = [];
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const offset = page * PAGE_SIZE;
      const res = await fetch(
        `${INDEXER_URL}/api/listings?summary=true&limit=${PAGE_SIZE}&offset=${offset}`,
        { signal: AbortSignal.timeout(8_000) },
      );
      if (!res.ok) {
        // A failure after page 1 keeps the rows already loaded (the next poll
        // retries from scratch); failing the first page is a hard failure.
        polledTextCache.delete('listings:all');
        return page === 0
          ? { ok: false, error: `Storefront returned ${res.status}` }
          : { ok: true, listings: adapted };
      }
      const text = await res.text();
      pageTexts.push(text);
      const json = JSON.parse(text) as {
        listings?: SummaryListingRow[];
        hasMore?: boolean;
      };
      const rows = json.listings ?? [];
      for (const row of rows) adapted.push(adaptSummaryRow(row));
      if (!json.hasMore || rows.length === 0) break;
    }
    // Unchanged wire text across all pages returns the previously adapted
    // array by reference (see fetchPolledJson).
    const combined = pageTexts.join('\n');
    const hit = polledTextCache.get('listings:all');
    if (hit && hit.text === combined) {
      return { ok: true, listings: hit.data as RemoteSignedListingRow[] };
    }
    polledTextCache.set('listings:all', { text: combined, data: adapted });
    return { ok: true, listings: adapted };
  } catch (err) {
    if (adapted.length > 0) return { ok: true, listings: adapted };
    const message =
      err instanceof DOMException && err.name === 'TimeoutError'
        ? 'Listing fetch timed out'
        : err instanceof Error
          ? err.message
          : 'Storefront unreachable';
    return { ok: false, error: message };
  }
}

/**
 * Short-lived full-row cache for detail prefetches (card hover/focus): the
 * catalog only carries summaries, so clicking a card otherwise waits a full
 * round-trip for the signed body. 30s TTL keeps seller-online/price a fresh
 * as the badges already are; concurrent requests share one in-flight fetch.
 */
const listingDetailCache = new Map<string, { at: number; row: RemoteSignedListingRow }>();
const listingDetailInflight = new Map<string, Promise<ListingByIdResult>>();
const LISTING_DETAIL_TTL_MS = 30_000;
const LISTING_DETAIL_CACHE_MAX = 50;

/** Warm the detail cache for a listing (hover/focus prefetch); fire-and-forget. */
export function prefetchListingById(listingId: string): void {
  void fetchListingByIdLive(listingId);
}

export type ListingByIdResult =
  | { status: 'ok'; row: RemoteSignedListingRow }
  | { status: 'not-found' }
  | { status: 'unavailable' };

/**
 * Fetch a single listing row by ID, distinguishing a definitive 404 from a
 * transient failure so callers can retry the latter without misreporting
 * genuinely absent listings. Only successes are cached (30s TTL).
 */
export async function fetchListingByIdLiveDetailed(
  listingId: string,
): Promise<ListingByIdResult> {
  const hit = listingDetailCache.get(listingId);
  if (hit && Date.now() - hit.at < LISTING_DETAIL_TTL_MS) {
    return { status: 'ok', row: hit.row };
  }
  const pending = listingDetailInflight.get(listingId);
  if (pending) return pending;
  const request = (async (): Promise<ListingByIdResult> => {
    try {
      const res = await fetch(`${INDEXER_URL}/api/listings/${encodeURIComponent(listingId)}`, {
        signal: AbortSignal.timeout(8_000),
      });
      if (res.status === 404) return { status: 'not-found' };
      if (!res.ok) return { status: 'unavailable' };
      const json = (await res.json().catch(() => null)) as
        | { listing?: RemoteSignedListingRow }
        | null;
      const row = json?.listing ?? null;
      if (!row) return { status: 'unavailable' };
      if (listingDetailCache.size >= LISTING_DETAIL_CACHE_MAX) {
        const oldest = listingDetailCache.keys().next().value;
        if (oldest !== undefined) listingDetailCache.delete(oldest);
      }
      listingDetailCache.set(listingId, { at: Date.now(), row });
      return { status: 'ok', row };
    } catch {
      return { status: 'unavailable' };
    } finally {
      listingDetailInflight.delete(listingId);
    }
  })();
  listingDetailInflight.set(listingId, request);
  return request;
}

/** Fetch a single listing row by ID, including auto-hidden listings (null on 404/error). */
export async function fetchListingByIdLive(
  listingId: string,
): Promise<RemoteSignedListingRow | null> {
  const result = await fetchListingByIdLiveDetailed(listingId);
  return result.status === 'ok' ? result.row : null;
}

/** Fetch all of a creator's listings, including auto-hidden ones (empty array on failure). */
export async function fetchCreatorListingsLive(
  creatorId: string,
): Promise<RemoteSignedListingRow[]> {
  try {
    const res = await fetch(
      `${INDEXER_URL}/api/listings?creatorId=${encodeURIComponent(creatorId)}&includeAutoHidden=true&summary=true`,
      { signal: AbortSignal.timeout(8_000) },
    );
    if (!res.ok) return [];
    const json = (await res.json().catch(() => null)) as
      | { listings?: SummaryListingRow[] }
      | null;
    return Array.isArray(json?.listings) ? json.listings.map(adaptSummaryRow) : [];
  } catch {
    return [];
  }
}

/** Fresh seller-presence check immediately before funding an Instant escrow. */
export async function fetchListingAvailabilityLive(
  listingId: string,
): Promise<{ sellerOnline: boolean; mode: 'instant' | 'next-block' | 'manual' } | null> {
  try {
    const res = await fetch(`${INDEXER_URL}/api/listings/${encodeURIComponent(listingId)}`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { listing?: RemoteSignedListingRow };
    const row = json.listing;
    if (!row) return null;
    const declaredMode = row.signedListing.body.fulfillment.mode;
    return {
      sellerOnline: Boolean(row.sellerOnline),
      mode: row.liveFulfillmentMode ?? (row.sellerOnline ? declaredMode : 'manual'),
    };
  } catch {
    return null;
  }
}

async function hashCancelToken(cancelToken: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cancelToken)),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function createPurchaseRequestLive(
  listingId: string,
  buyerKemPubkeyHex: string,
  cancelToken: string,
  purchaseMode: 'instant' | 'next-block' | 'manual' = 'manual',
  options?: {
    quantity?: number;
    offerSats?: number;
    requestKind?: 'escrow' | 'direct_invoice';
  },
): Promise<{ request: LivePurchaseRequest; sellerOnline: boolean }> {
  const cancelTokenHash = await hashCancelToken(cancelToken);
  const res = await fetch(`${INDEXER_URL}/api/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      listingId,
      buyerKemPubkeyHex,
      cancelTokenHash,
      purchaseMode,
      ...(options?.quantity && options.quantity > 1 ? { quantity: options.quantity } : {}),
      ...(typeof options?.offerSats === 'number' && options.offerSats > 0
        ? { offerSats: options.offerSats }
        : {}),
      ...(options?.requestKind ? { requestKind: options.requestKind } : {}),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as {
    request?: LivePurchaseRequest;
    sellerOnline?: boolean;
    error?: string;
  };
  if (!res.ok || !json.request) {
    throw new Error(json.error ?? `Failed to create purchase request (${res.status})`);
  }
  return { request: json.request, sellerOnline: Boolean(json.sellerOnline) };
}

export async function cancelPurchaseRequestLive(
  requestId: string,
  cancelToken: string,
): Promise<LivePurchaseRequest> {
  const res = await fetch(`${INDEXER_URL}/api/requests/${encodeURIComponent(requestId)}/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cancelToken }),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as { request?: LivePurchaseRequest; error?: string };
  if (!res.ok || !json.request) {
    throw new Error(json.error ?? `Failed to cancel purchase request (${res.status})`);
  }
  return json.request;
}

export async function fetchPurchaseRequestLive(
  requestId: string,
): Promise<LivePurchaseRequest | null> {
  try {
    const res = await fetch(`${INDEXER_URL}/api/requests/${encodeURIComponent(requestId)}`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { request: LivePurchaseRequest };
    return json.request;
  } catch {
    return null;
  }
}

/**
 * Outcome of loading the public request list. A failed or timed-out fetch is NOT the same as
 * "no requests": callers must keep their last known data instead of rendering an empty state
 * (which previously made a transient outage look like lost sales).
 */
export type LiveRequestsResult =
  | { ok: true; requests: LivePurchaseRequest[] }
  | { ok: false };

export interface LiveAdminFaucetStatus extends LiveFaucetStatus {
  claims24h?: number;
  keySource?: string | null;
  wif?: string;
}

/** Admin faucet view (address/balance for funding; WIF only when reveal=true). */
export async function fetchAdminFaucetLive(
  adminToken: string,
  reveal = false,
): Promise<LiveAdminFaucetStatus> {
  const res = await fetch(
    `${INDEXER_URL}/api/admin/faucet${reveal ? '?reveal=1' : ''}`,
    {
      headers: { 'x-admin-token': adminToken },
      signal: AbortSignal.timeout(8_000),
    },
  );
  const json = (await res.json().catch(() => null)) as
    | (LiveAdminFaucetStatus & { error?: string })
    | null;
  if (!res.ok || !json) {
    throw new Error(json?.error ?? `Faucet status fetch failed (${res.status})`);
  }
  return json;
}

export async function fetchLiveRequests(): Promise<LiveRequestsResult> {
  const json = await fetchPolledJson<{ requests: LivePurchaseRequest[] }>(
    'requests',
    `${INDEXER_URL}/api/requests`,
    8_000,
  );
  if (!json) return { ok: false };
  return { ok: true, requests: json.requests ?? [] };
}

export async function markRequestFundedLive(
  requestId: string,
  payload:
    | {
        sealedFundingEnvelope: WasmSealedEnvelope;
        refundTimeoutBlocks: number;
        /** 64-char hex secret bound to the request at creation; required by secured storefronts. */
        cancelToken?: string;
      }
    | {
        escrowAddress: string;
        escrowTxId: string;
        escrowVout: number;
        buyerPubkeyHex: string;
        hashLockHex: string;
        amountSats: number;
        refundTimeoutBlocks: number;
        /** 64-char hex secret bound to the request at creation; required by secured storefronts. */
        cancelToken?: string;
      },
): Promise<LivePurchaseRequest> {
  const res = await fetch(`${INDEXER_URL}/api/requests/${encodeURIComponent(requestId)}/fund`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as { request?: LivePurchaseRequest; error?: string };
  if (!res.ok || !json.request) {
    throw new Error(json.error ?? `Failed to record funded escrow (${res.status})`);
  }
  return json.request;
}

export async function toggleOutboundDaemonLive(
  enabled: boolean,
): Promise<{ outboundDaemonRunning: boolean }> {
  if (!WALLET_BRIDGE_URL) {
    throw new Error('Seller server controls are unavailable: the local wallet bridge is disabled.');
  }
  const res = await fetch(`${WALLET_BRIDGE_URL}/api/seller/daemon-toggle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled }),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as { outboundDaemonRunning?: boolean; error?: string };
  if (!res.ok || typeof json.outboundDaemonRunning !== 'boolean') {
    throw new Error(json.error ?? `Failed to toggle seller server (${res.status})`);
  }
  return { outboundDaemonRunning: json.outboundDaemonRunning };
}

export async function approveManualRequestLive(requestId: string): Promise<LivePurchaseRequest> {
  if (!WALLET_BRIDGE_URL) {
    throw new Error('Seller approvals require the local wallet bridge, which is disabled here.');
  }
  const res = await fetch(`${WALLET_BRIDGE_URL}/api/seller/approve-request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId }),
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json()) as { request?: LivePurchaseRequest; error?: string };
  if (!res.ok || !json.request) {
    throw new Error(json.error ?? `Approve & seal offer failed (${res.status})`);
  }
  return json.request;
}

export async function claimManualRequestLive(requestId: string): Promise<{
  request: LivePurchaseRequest;
  claimTxId: string;
  claimTxHex: string;
}> {
  if (!WALLET_BRIDGE_URL) {
    throw new Error('Seller claims require the local wallet bridge, which is disabled here.');
  }
  const res = await fetch(`${WALLET_BRIDGE_URL}/api/seller/claim-request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId }),
    signal: AbortSignal.timeout(25_000),
  });
  const json = (await res.json()) as {
    request?: LivePurchaseRequest;
    claimTxId?: string;
    claimTxHex?: string;
    error?: string;
  };
  if (!res.ok || !json.request || !json.claimTxId || !json.claimTxHex) {
    throw new Error(json.error ?? `Claim failed (${res.status})`);
  }
  return { request: json.request, claimTxId: json.claimTxId, claimTxHex: json.claimTxHex };
}

export interface LiveFiatRates {
  bchPerCurrency: Record<'USD' | 'EUR' | 'GBP', number>;
  updatedAt: string;
  source: string;
}

const UNAVAILABLE_FIAT_RATES: LiveFiatRates = {
  bchPerCurrency: { USD: 0, EUR: 0, GBP: 0 },
  updatedAt: new Date(0).toISOString(),
  source: 'unavailable',
};

let cachedBrowserRates: {
  chain: HashwickChain;
  snapshot: LiveFiatRates;
  fetchedAtMs: number;
} | null = null;

function isLiveRateSnapshot(snapshot: LiveFiatRates | null | undefined): boolean {
  return Boolean(
    snapshot &&
      snapshot.source !== 'fallback-reference' &&
      snapshot.source !== 'unavailable' &&
      typeof snapshot.bchPerCurrency?.USD === 'number' &&
      Number.isFinite(snapshot.bchPerCurrency.USD) &&
      snapshot.bchPerCurrency.USD > 0,
  );
}

/** Return the last live USD/coin rate cached for `chain`, or `undefined` when unavailable. */
export function getCachedUsdPerCoin(chain: HashwickChain = getActiveChain()): number | undefined {
  if (
    cachedBrowserRates &&
    cachedBrowserRates.chain === chain &&
    isLiveRateSnapshot(cachedBrowserRates.snapshot)
  ) {
    return cachedBrowserRates.snapshot.bchPerCurrency.USD;
  }
  return undefined;
}

export async function fetchFiatRatesLive(): Promise<LiveFiatRates> {
  const chain = getActiveChain();
  const now = Date.now();
  if (
    cachedBrowserRates &&
    cachedBrowserRates.chain === chain &&
    isLiveRateSnapshot(cachedBrowserRates.snapshot) &&
    now - cachedBrowserRates.fetchedAtMs < 60_000
  ) {
    return cachedBrowserRates.snapshot;
  }
  try {
    const res = await fetch(`${INDEXER_URL}/api/rates`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (res.ok) {
      const snapshot = (await res.json()) as LiveFiatRates & { chain?: HashwickChain };
      if (isLiveRateSnapshot(snapshot)) {
        const snapshotChain = snapshot.chain ?? chain;
        cachedBrowserRates = { chain: snapshotChain, snapshot, fetchedAtMs: now };
        return snapshot;
      }
    }
  } catch {
    // fallback
  }
  if (
    cachedBrowserRates &&
    cachedBrowserRates.chain === chain &&
    isLiveRateSnapshot(cachedBrowserRates.snapshot)
  ) {
    return cachedBrowserRates.snapshot;
  }
  return UNAVAILABLE_FIAT_RATES;
}

export function formatFiatCents(
  targetCents: number,
  currency: 'USD' | 'EUR' | 'GBP',
): string {
  const symbol = currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : '$';
  return `${symbol}${(targetCents / 100).toFixed(2)} ${currency}`;
}

export function convertFiatCentsToSats(
  targetCents: number,
  currency: 'USD' | 'EUR' | 'GBP',
  rates: LiveFiatRates,
): number {
  const bchPrice = rates.bchPerCurrency[currency];
  if (!bchPrice || bchPrice <= 0) return 0;
  return Math.max(2000, Math.round(((targetCents / 100) / bchPrice) * 1e8));
}

/**
 * Build deduplicated download URLs for a content-addressed blob.
 * When `expectedSha256` is known, tries the current storefront's `/blobs/<sha256>` endpoint first
 * so listings mirrored verbatim from another storefront stay fast and keep working even if the
 * original storefront in `mirrors[]` goes offline, then falls back to all explicit `mirrors[]`.
 */
export function buildBlobMirrorCandidates(
  mirrors: string[],
  expectedSha256?: string,
  indexerUrl: string = INDEXER_URL,
): string[] {
  const base = indexerUrl.replace(/\/+$/, '');
  const candidates: string[] = [];
  const pushUnique = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const normalized =
      trimmed.startsWith('http://') || trimmed.startsWith('https://')
        ? trimmed
        : trimmed.startsWith('/')
          ? `${base}${trimmed}`
          : `${base}/${trimmed}`;
    if (!candidates.includes(normalized)) {
      candidates.push(normalized);
    }
  };
  const cleanSha = expectedSha256?.trim().toLowerCase() ?? '';
  if (/^[0-9a-f]{64}$/.test(cleanSha) && base) {
    pushUnique(`${base}/blobs/${cleanSha}`);
  }
  for (const mirror of mirrors) {
    pushUnique(mirror);
  }
  return candidates;
}

/**
 * Download a content-addressed blob trying the current storefront (when `expectedSha256` is
 * present) and every explicit mirror in order (storefront, Arweave, custom HTTPS), using HTTP
 * `Range` chunked requests with automatic resume on transient failures, and verifying the final
 * SHA-256 digest before returning.
 */
export async function fetchBlobWithMirrorsAndResume(
  mirrors: string[],
  expectedSha256?: string,
  opts?: {
    chunkSizeBytes?: number;
    maxChunkRetries?: number;
    onProgress?: (progress: { loadedBytes: number; totalBytes: number; mirrorUrl: string }) => void;
  },
): Promise<{ blob: Blob; mirrorUrl: string }> {
  const uniqueMirrors = buildBlobMirrorCandidates(mirrors, expectedSha256);
  if (uniqueMirrors.length === 0) {
    throw new Error('No download mirrors available for this file.');
  }
  const chunkSize = opts?.chunkSizeBytes ?? 2 * 1024 * 1024;
  const maxRetries = opts?.maxChunkRetries ?? 2;
  let lastError = 'Mirror download failed';

  for (const mirrorUrl of uniqueMirrors) {
    try {
      // Probe total size & Range support via HEAD (optional — fallback to direct GET if HEAD disallowed)
      let totalBytes = 0;
      let supportsRanges = false;
      try {
        const headRes = await fetch(mirrorUrl, {
          method: 'HEAD',
          signal: AbortSignal.timeout(8_000),
        });
        if (headRes.ok) {
          const len = Number(headRes.headers.get('content-length') ?? '0');
          if (Number.isFinite(len) && len > 0) totalBytes = len;
          supportsRanges = (headRes.headers.get('accept-ranges') ?? '').toLowerCase().includes('bytes');
        }
      } catch {
        // Proceed with standard GET if HEAD fails (e.g. some CORS gateways)
      }

      let resultBlob: Blob;
      if (supportsRanges && totalBytes > chunkSize) {
        const parts: BlobPart[] = [];
        let offset = 0;
        while (offset < totalBytes) {
          const end = Math.min(totalBytes - 1, offset + chunkSize - 1);
          let chunkBuf: ArrayBuffer | null = null;
          let attempt = 0;
          while (attempt <= maxRetries) {
            try {
              const rangeRes = await fetch(mirrorUrl, {
                headers: { Range: `bytes=${offset}-${end}` },
                signal: AbortSignal.timeout(25_000),
              });
              if (rangeRes.status === 206) {
                chunkBuf = await rangeRes.arrayBuffer();
                break;
              }
              if (rangeRes.status === 200) {
                // Mirror ignored Range and sent full body
                const full = await rangeRes.blob();
                parts.length = 0;
                parts.push(full);
                offset = totalBytes;
                chunkBuf = null;
                break;
              }
              throw new Error(`HTTP ${rangeRes.status}`);
            } catch (err) {
              attempt += 1;
              if (attempt > maxRetries) throw err;
              await new Promise((r) => setTimeout(r, 350 * attempt));
            }
          }
          if (chunkBuf) {
            parts.push(chunkBuf);
            offset += chunkBuf.byteLength;
            opts?.onProgress?.({ loadedBytes: offset, totalBytes, mirrorUrl });
          }
        }
        resultBlob = new Blob(parts);
      } else {
        const res = await fetch(mirrorUrl, { signal: AbortSignal.timeout(30_000) });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} from ${mirrorUrl}`);
        }
        resultBlob = await res.blob();
        opts?.onProgress?.({
          loadedBytes: resultBlob.size,
          totalBytes: resultBlob.size,
          mirrorUrl,
        });
      }

      if (expectedSha256 && /^[0-9a-f]{64}$/i.test(expectedSha256)) {
        const actualSha256 = await sha256BlobStreamHex(resultBlob);
        if (actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
          throw new Error(`SHA-256 mismatch from mirror ${mirrorUrl}`);
        }
      }
      return { blob: resultBlob, mirrorUrl };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  throw new Error(`All download mirrors failed: ${lastError}`);
}

export async function publishListingLive(payload: {
  title: string;
  subtitle: string;
  description: string;
  category: string;
  priceSats: number;
  autoSpeed?: 'instant' | 'next-block';
  typicalWaitLabel: string;
  refundTimeoutBlocks: number;
  fileName: string;
  fileContentBase64: string;
  cover?: { mimeType: string; contentBase64: string };
  previews?: Array<{ title: string; mimeType: string; contentBase64: string }>;
  anchorTxHex?: string;
  anchorTxId?: string;
}): Promise<{
  listingId: string;
  anchorTxId?: string;
  ciphertextSha256: string;
  hMasterHex: string;
  creatorId: string;
  sellerOnline?: boolean;
}> {
  if (!WALLET_BRIDGE_URL) {
    throw new Error(
      `Publishing through the local wallet bridge is disabled here. Connect a ${getActiveChain() === 'kaspa' ? 'Kaspa' : 'BCH'} wallet to publish instead.`,
    );
  }
  const res = await fetch(`${WALLET_BRIDGE_URL}/api/seller/publish`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const json = (await res.json()) as {
    listingId?: string;
    anchorTxId?: string;
    ciphertextSha256?: string;
    hMasterHex?: string;
    creatorId?: string;
    sellerOnline?: boolean;
    error?: string;
  };
  if (!res.ok || !json.listingId || !json.creatorId) {
    throw new Error(json.error ?? `Adding listing failed (${res.status})`);
  }
  return json as {
    listingId: string;
    anchorTxId?: string;
    ciphertextSha256: string;
    hMasterHex: string;
    creatorId: string;
    sellerOnline?: boolean;
  };
}
