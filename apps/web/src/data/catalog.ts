export const CATEGORIES = [
  'All',
  'Music',
  'Books & Zines',
  'Software',
  'Datasets',
  'Audio & Samples',
  'Video',
  'Other',
] as const;

export type Category = (typeof CATEGORIES)[number];

export const LISTING_CATEGORIES = CATEGORIES.filter(
  (category): category is Exclude<Category, 'All'> => category !== 'All',
);

export type FulfillmentKind = 'instant' | 'next-block' | 'manual';

export interface FulfillmentInfo {
  kind: FulfillmentKind;
  badgeLabel: string;
  headline: string;
  explanation: string;
  typicalWait: string;
  refundAfterLabel: string;
  refundTimeoutBlocks: number;
  usesServer: boolean;
}

export interface SignedMediaSource {
  url: string;
  mimeType: string;
  sha256: string;
  sizeBytes: number;
  /**
   * Indexer thumbnail base (`<indexer>/thumbs/<sha256>`) when the cover is
   * indexer-hosted and raster: catalog surfaces append `?w=480|800|1200`.
   * Display-only derivative — never the image of record.
   */
  thumbBaseUrl?: string | null;
}

export type FreePreviewKind = 'audio' | 'pdf' | 'other';

export interface FreePreviewMedia {
  title: string;
  kind: FreePreviewKind;
  source: SignedMediaSource;
}

export interface ListingArtifactItem {
  id: string;
  label: string;
  filename: string;
  keySaltHex: string;
  plaintextSha256: string;
  plaintextSizeBytes: number;
  ciphertextSha256: string;
  ciphertextSizeBytes: number;
  mirrors: string[];
}

export interface ProvableSampleItem {
  artifactId: string;
  title: string;
  mimeType: string;
  tag16Hex: string;
  kItemHex: string;
  piSampleHex: string;
}

export type RandomSampleKind =
  | 'audio'
  | 'video'
  | 'image-bars'
  | 'pdf'
  | 'epub'
  | 'cbz'
  | 'text'
  | 'manual-preview'
  | 'unsupported';

export interface RandomSamplingFileStatus {
  filename: string;
  mimeType: string;
  sampled: boolean;
  kind: RandomSampleKind;
  sliceCount: number;
  reason?: string;
}

export type RandomSamplingSelectionMode = 'byte-weighted' | 'per-file';

export interface RandomSamplingInfo {
  version: 1;
  containerFormat: 'epub' | 'cbz' | 'bundle';
  originalFilename: string;
  originalMimeType: string;
  sliceArtifactIds: string[];
  containerShellArtifactId?: string;
  sampleCount: number;
  selectionMode?: RandomSamplingSelectionMode;
  fileStatuses?: RandomSamplingFileStatus[];
}

export interface Listing {
  id: string;
  revision?: number;
  title: string;
  subtitle: string;
  category: Exclude<Category, 'All'>;
  creatorName: string;
  creatorId: string; // Bech32m hash of ML-DSA-65 pubkey
  /** Seller's ML-KEM-768 encapsulation key for end-to-end encrypted funding notices. */
  sellerKemPubkeyHex?: string;
  /** Optional public tip/donation address (distinct from private per-offer sale payouts). */
  tipAddress?: string | null;
  /** Legacy static payoutAddress (omitted on v1.1+ privacy listings). */
  payoutAddress?: string;
  verifiedDomain: string | null;
  nostrNpub?: string | null;
  nostrVerified?: boolean;
  creatorLinks?: Array<{ label: string; url: string }>;
  priceBch: number;
  priceUsd: number;
  allowPayWhatYouWant?: boolean;
  isFreeRelease?: boolean;
  pricing?: {
    displayCurrency: 'USD' | 'EUR' | 'GBP';
    targetCents: number;
  } | null;
  fileSize: string;
  formatSummary: string;
  fulfillment: FulfillmentInfo;
  featured?: boolean;
  /** Catalog summary projection: full signed body must be fetched by ID before purchase/detail use. */
  summaryOnly?: boolean;
  publishedAt: string;
  description: string;
  contents: string[];
  /** Immutable per-artifact encrypted files (each encrypted under K_item derived from K_master). */
  artifacts?: ListingArtifactItem[];
  /** Cryptographically proven samples verified by 2-block `pi_sample` against `h_master`. */
  provableSamples?: ProvableSampleItem[];
  randomSampling?: RandomSamplingInfo | null;
  randomSamplingStatus?: 'none' | 'awaiting_block' | 'awaiting_reveal' | 'ready';
  randomSampleRevealedCount?: number;
  defectReportCount?: number;
  /** True when the listing is auto-hidden because the seller was inactive too long. */
  autoHidden?: boolean;
  /** Hours of seller inactivity that trigger auto-hide for this listing (profile-derived). */
  autoHideThresholdHours?: number | null;
  approvalStatus?: 'pending' | 'approved' | 'rejected';
  cover?: SignedMediaSource | null;
  previewMedia?: FreePreviewMedia[];
  protocol: {
    ciphertextHash: string;
    masterKeyCommitment: string;
    ipfsCid: string;
    mirrors?: string[];
    anchorTxId: string;
    daemonEndpoint: string | null;
    pqSignatureAlg: 'ML-DSA-65';
    zkProofSystem: 'SHA256-STARK (FRI)';
    escrowScript: 'OP_SHA256 + CSV';
  };
}

export const STOREFRONT_INFO = {
  name: 'Hashwick',
  network: 'BCH Chipnet',
  salesCutPercent: 0,
  listingFeeBch: 0.0025,
  listingFeeUsd: 1.0,
  feeAddress: 'bchtest:qres82q8hjp9z5a4dcggnl5xh7q5mqhh6sdq8nwsj3',
  indexerPolicy: 'Moderated · Non-refundable submission fee · Open protocol',
} as const;
