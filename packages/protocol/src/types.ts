import type { SealedEnvelope } from './pq.js';

/** Content-addressed off-chain blob (HTTPS mirrors, optional ipfs:// / ar:// later). */
export interface ContentSource {
  sha256: string; // 64-char lowercase hex
  sizeBytes: number;
  mimeType: string;
  mirrors: string[];
}

/** One immutable encrypted file/format inside a multi-artifact listing. */
export interface ListingArtifact {
  /** Stable item identifier within the listing (e.g. "flac", "mp3", "linux-x64"). */
  id: string;
  /** Human-readable format or platform label (e.g. "24-bit FLAC", "Windows (.zip)"). */
  label: string;
  /** Original filename suggested when the buyer downloads this file. */
  filename: string;
  /** 32-byte random salt hex for `tag16 = SHA256("hashwick:item:v1" || id || salt32)[0..16]`. */
  keySaltHex: string;
  /** SHA-256 of the unencrypted plaintext bytes (for verification & objective fraud proofs). */
  plaintextSha256: string;
  /** Unencrypted plaintext size in bytes. */
  plaintextSizeBytes: number;
  /** Content-addressed encrypted blob encrypted under `K_item = SHA256(tag16 || K_master)`. */
  source: ContentSource;
}

/**
 * Cryptographically proven hand-selected sample derived directly from a listing's committed
 * `masterKeyCommitment` (`h_master`) and `artifacts[]` ciphertext via 2-block KKW ZK proof `pi_sample`.
 */
export interface ProvableSample {
  /** ID of the artifact in `ListingBody.artifacts[]` whose committed ciphertext this sample decrypts. */
  artifactId: string;
  /** Human-readable preview title shown on the listing page. */
  title: string;
  /** MIME type of the decrypted plaintext (e.g. "audio/mpeg", "application/pdf", "image/png"). */
  mimeType: string;
  /** Public 16-byte item tag hex (`SHA256("hashwick:item:v1" || artifactId || salt32)[0..16]`). */
  tag16Hex: string;
  /** Revealed derived subkey `K_item = SHA256(tag16 || K_master)` (reveals 0 bits of K_master). */
  kItemHex: string;
  /** 2-block KKW post-quantum ZK proof `pi_sample` proving `K_item` derives from `h_master`. */
  piSampleHex: string;
}

export type RandomSamplingContainerFormat = 'epub' | 'cbz' | 'bundle';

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

/**
 * Opt-in BCH block-hash random sampling commitment included in `ListingBody` BEFORE
 * the listing's OP_RETURN anchor transaction confirms in a BCH block.
 */
export type RandomSamplingSelectionMode = 'byte-weighted' | 'per-file';

export interface RandomSamplingSpec {
  version: 1;
  /** Container type: 'epub' (sliced XHTML chapters), 'cbz' (comic image pages), or 'bundle' (multi-file pack). */
  containerFormat: RandomSamplingContainerFormat;
  /** Original container filename to reconstruct on download (e.g. "novel.epub" or "issue-01.cbz"). */
  originalFilename: string;
  /** Original container MIME type (e.g. "application/epub+zip", "application/vnd.comicbook+zip"). */
  originalMimeType: string;
  /** Ordered list of artifact IDs in `ListingBody.artifacts[]` eligible for random sampling. */
  sliceArtifactIds: string[];
  /** Optional encrypted container shell artifact ID (EPUB/CBZ non-slice assets + reassembly manifest). */
  containerShellArtifactId?: string;
  /** Target number of unique slices deterministically selected by the confirmed anchor block hash (1..15). */
  sampleCount: number;
  /** Optional selection weighting mode: 'per-file' (equal chance per file, byte-weighted inside each file) or legacy 'byte-weighted'. */
  selectionMode?: RandomSamplingSelectionMode;
  /** Optional signed per-file sampling eligibility & format breakdown for buyer transparency. */
  fileStatuses?: RandomSamplingFileStatus[];
}

/** One randomly selected slice revealed post-confirmation with a content-addressed `pi_sample` proof blob. */
export interface RandomSampleRevealEntry {
  artifactId: string;
  sliceIndex: number;
  title: string;
  mimeType: string;
  /** Public 16-byte item tag hex (`SHA256("hashwick:item:v1" || artifactId || salt32)[0..16]`). */
  tag16Hex: string;
  /** Revealed derived subkey `K_item = SHA256(tag16 || K_master)`. */
  kItemHex: string;
  /** SHA-256 of the binary 2-block `pi_sample` proof stored in `/blobs/:piSampleSha256` (keeps catalog JSON tiny). */
  piSampleSha256: string;
  /** Optional HTTPS mirrors serving the binary `pi_sample` proof blob. */
  piSampleMirrors?: string[];
}

/** Signed post-confirmation reveal sidecar proving the seller unveiled the EXACT block-hash-picked slices. */
export interface RandomSampleSetBody {
  version: 1;
  listingId: string;
  revision: number;
  /** Confirmed 64-char hex BCH block hash containing the listing's OP_RETURN anchor tx. */
  anchorBlockHash: string;
  /** Confirmed BCH block height containing the listing's anchor tx. */
  anchorBlockHeight: number;
  /** Exact ordered list of revealed slices matching deterministic byte-weighted selection. */
  samples: RandomSampleRevealEntry[];
  createdAt: string;
}

export interface SignedRandomSampleSet {
  body: RandomSampleSetBody;
  creatorPublicKeyHex: string;
  signatureHex: string;
}

export interface AnchorBlockInfo {
  listingId: string;
  anchorTxId: string;
  confirmed: boolean;
  anchorBlockHash: string | null;
  anchorBlockHeight: number | null;
  confirmations: number;
}

export type FulfillmentMode = 'instant' | 'next-block' | 'manual';

/** Purchase-specific terms; seller implementation (server, browser, CLI) is irrelevant. */
export const INSTANT_REFUND_TIMEOUT_BLOCKS = 2;
/** Kaspa instant refund timeout in DAA scores (~20 min at 10 BPS, matching 2 BCH blocks). */
export const KASPA_INSTANT_REFUND_TIMEOUT_DAA = 12_000;
/** Kaspa default manual refund timeout in DAA scores (~24 hours at 10 BPS, matching 144 BCH blocks). */
export const KASPA_DEFAULT_MANUAL_REFUND_TIMEOUT_DAA = 864_000;
export const INSTANT_OFFER_TIMEOUT_MS = 30_000;

export function getInstantRefundTimeoutBlocks(chain: HashwickChain = 'bch'): number {
  return chain === 'kaspa' ? KASPA_INSTANT_REFUND_TIMEOUT_DAA : INSTANT_REFUND_TIMEOUT_BLOCKS;
}

export interface FulfillmentSpec {
  mode: FulfillmentMode;
  /** Seller's automated daemon base URL (required for 'instant' and 'next-block', null for 'manual'). */
  daemonEndpoint: string | null;
  /** Human-readable expected wait for manual sellers (e.g. "~2 hours", "~6 hours"). */
  typicalWaitLabel: string;
  /** Relative CSV timelock in BCH blocks after which buyer unilaterally reclaims 100% of BCH. */
  refundTimeoutBlocks: number;
}

export type ListingCategory =
  | 'Music'
  | 'Books & Zines'
  | 'Software'
  | 'Datasets'
  | 'Audio & Samples'
  | 'Other';

export type ListingStatus = 'active' | 'delisted';

/** Signed Nostr NIP-01 event proving a Nostr `npub` controls a Hashwick `hwk1...` creator identity. */
export interface NostrIdentityAttestation {
  id: string; // 64-char lowercase hex SHA-256 of serialized [0, pubkey, created_at, kind, tags, content]
  pubkey: string; // 64-char lowercase hex x-only secp256k1 pubkey matching npub
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string; // 128-char lowercase hex BIP-340 Schnorr signature
}

export interface CreatorExternalLink {
  label: string;
  url: string;
}

/** Alias kept for callers that refer to the Nostr attestation without the `Identity` qualifier. */
export type NostrAttestation = NostrIdentityAttestation;

/** One external creator link shown on the global creator profile. */
export interface CreatorProfileLink {
  label: string;
  url: string;
}

/**
 * Global, creator-signed profile applied to every past and future listing.
 * Revisions are monotonic: the indexer rejects stale or replayed updates.
 */
export interface CreatorProfileBody {
  version: 1;
  creatorId: string;
  revision: number;
  creatorName: string;
  verifiedDomain: string | null;
  nostrNpub: string | null;
  nostrAttestation: NostrAttestation | null;
  creatorLinks: CreatorProfileLink[];
  tipAddress: string | null;
  /**
   * Self-reported expected reply time in whole hours (drives paid-listing inactivity
   * auto-hide). Omitted/`null` on legacy profiles that predate inactivity tracking, in
   * which case the listing's `fulfillment.typicalWaitLabel` is parsed instead.
   */
  expectedReplyHours?: number | null;
  /**
   * Self-reported manual fulfilment refund timeout in whole hours. When present this
   * overrides the per-listing `fulfillment.refundTimeoutBlocks` for manual offers.
   */
  manualRefundHours?: number | null;
  updatedAt: string;
}

export interface SignedCreatorProfile {
  body: CreatorProfileBody;
  creatorPublicKeyHex: string;
  signatureHex: string;
}

export type FiatCurrencyCode = 'USD' | 'EUR' | 'GBP';

/** Optional live fiat-pegged unit price converted to locked sats at offer time. */
export interface FiatPricingSpec {
  displayCurrency: FiatCurrencyCode;
  /** Target unit price in minor units (e.g. 1200 = $12.00). */
  targetCents: number;
}

/** Snapshot of 1 BCH priced in major fiat currencies for live fiat-pegged quoting. */
export interface FiatRatesSnapshot {
  bchPerCurrency: Record<FiatCurrencyCode, number>;
  updatedAt: string;
  source: string;
}

/** Unsigned canonical listing body signed by the creator's ML-DSA-65 identity key. */
export interface ListingBody {
  version: 1;
  listingId: string;
  revision: number;
  status: ListingStatus;
  creatorId: string; // hwk1... Bech32m hash of ML-DSA-65 public key
  creatorName: string;
  verifiedDomain: string | null;
  /** Optional creator Nostr npub (bech32 `npub1...`) for Web-of-Trust cross-verification. */
  nostrNpub?: string | null;
  /** Signed Nostr NIP-01 event mutually binding `nostrNpub` <-> `creatorId`. */
  nostrAttestation?: NostrIdentityAttestation | null;
  /** Optional creator external profile links (GitHub/Codeberg, Bandcamp, YouTube, etc.). */
  creatorLinks?: CreatorExternalLink[];
  /**
   * Seller's ML-KEM-768 encapsulation key used by buyers to end-to-end encrypt funding notices
   * so storefront relays cannot link listings to on-chain BCH escrow transactions.
   */
  sellerKemPubkeyHex?: string;
  /**
   * Optional public tip/donation BCH address (strictly opt-in; never used for private sale payouts).
   */
  tipAddress?: string | null;
  /**
   * Legacy static 33-byte compressed BCH secp256k1 pubkey.
   * Omitted on privacy-preserving v1.1+ listings (derived fresh per offer inside WrappedOfferBody).
   */
  sellerBchPubkeyHex?: string;
  /**
   * Legacy static cold BCH payout address.
   * Omitted on privacy-preserving v1.1+ listings (derived fresh per offer from watch-only xpub).
   */
  payoutAddress?: string;
  title: string;
  subtitle: string;
  description: string;
  category: ListingCategory;
  formatSummary: string;
  contents: string[];
  /** Unit price in satoshis (`0` for unencrypted `$0` free releases). */
  priceSats: number;
  /** When true, buyers may propose `offerSats >= priceSats * quantity` in one atomic escrow. */
  allowPayWhatYouWant?: boolean;
  /** When true (with `priceSats === 0`), files are unencrypted free releases verified by SHA-256. */
  isFreeRelease?: boolean;
  /** Optional fiat-pegged unit pricing converted to locked sats at offer time. */
  pricing?: FiatPricingSpec | null;
  fulfillment: FulfillmentSpec;
  /** SHA-256 commitment to the master symmetric encryption key K_master (`h_master`). */
  masterKeyCommitment: string;
  /** Primary content-addressed encrypted archive `C` (points to `artifacts[0].source` on v1.2+). */
  archive: ContentSource;
  /**
   * Optional immutable multi-artifact file list (each encrypted under its own 1-block subkey
   * `K_item = SHA256(tag16 || K_master)`). Omitted on legacy single-archive v1.0 listings.
   */
  artifacts?: ListingArtifact[];
  /** Optional unencrypted cover image (SHA-256 verified & cached by storefronts). */
  cover: ContentSource | null;
  /** Optional unencrypted preview tracks / sample files (legacy). */
  previews: Array<{ title: string; source: ContentSource }>;
  /** Cryptographically proven samples verified by 2-block `pi_sample` against `masterKeyCommitment`. */
  provableSamples?: ProvableSample[];
  /** Optional BCH block-hash random sampling commitment (non-interactive cut-and-choose). */
  randomSampling?: RandomSamplingSpec | null;
  publishedAt: string; // ISO-8601
}

export interface SignedListing {
  body: ListingBody;
  /** Raw ML-DSA-65 public key hex (1952 bytes -> 3904 hex chars). */
  creatorPublicKeyHex: string;
  /** ML-DSA-65 signature hex over canonicalListingPayload(body). */
  signatureHex: string;
}

/** Per-buyer wrapped key offer with PQ ZK proof `pi_wrap` and per-offer derived BCH keys. */
export interface WrappedOfferBody {
  version: 1;
  offerId: string;
  listingId: string;
  revision: number;
  /** On-chain BCH OP_SHA256 hash lock `h_t = SHA256(t)`. */
  hashLockHex: string;
  /** Wrapped key `e = K_master XOR SHA256("hashwick:wrap:v1" || t)`. */
  wrappedKeyHex: string;
  /** Binary KKW PQ ZK proof `pi_wrap` (hex-encoded). */
  piWrapHex: string;
  /** Fresh per-offer 33-byte compressed BCH secp256k1 pubkey for HashLockEscrow. */
  sellerBchPubkeyHex: string;
  /** Fresh per-offer BCH payout address (e.g. derived from seller's watch-only HD xpub). */
  payoutAddress?: string;
  /** Seller's ML-KEM-768 encapsulation key for encrypting the buyer's funding notice. */
  sellerKemPubkeyHex?: string;
  /** Number of copies/licenses purchased in this offer (default 1). */
  quantity?: number;
  priceSats: number;
  /** Optional only for backwards compatibility with offers signed before purchase modes. */
  purchaseMode?: FulfillmentMode;
  refundTimeoutBlocks: number;
  expiresAt: string;
}

export interface SignedWrappedOffer {
  body: WrappedOfferBody;
  creatorPublicKeyHex: string;
  signatureHex: string;
}

/**
 * Lightweight creator-signed invoice for buying additional copies/seats when the buyer
 * already owns `K_master` (skips `pi_wrap` and `HashLockEscrow` — settles in 1 direct BCH tx).
 */
export interface DirectPaymentInvoiceBody {
  version: 1;
  invoiceId: string;
  listingId: string;
  revision: number;
  quantity: number;
  unitPriceSats: number;
  amountSats: number;
  payoutAddress: string;
  expiresAt: string;
}

export interface SignedDirectPaymentInvoice {
  body: DirectPaymentInvoiceBody;
  creatorPublicKeyHex: string;
  signatureHex: string;
}

/** Unified portable `.hashwick-receipt` format for both atomic escrow and direct extra-copy purchases. */
export interface HashwickReceipt {
  schema: 'hashwick.receipt.v1';
  settlement: 'escrow' | 'direct';
  listingId: string;
  listingTitle: string;
  creatorId: string;
  creatorName: string;
  quantity: number;
  unitPriceSats: number;
  amountSats: number;
  txid: string;
  vout: number;
  kMasterHex?: string;
  hMasterHex: string;
  mirrors: string[];
  signedOffer?: SignedWrappedOffer;
  signedInvoice?: SignedDirectPaymentInvoice;
  createdAt: string;
}

/**
 * Portable, self-contained buyer swap backup (`.hashwick-swap` / `hashwick.swap.v1`).
 * Contains the buyer-side secrets required to claim, refund, or recover a purchase
 * after the original browser session is gone. Storefronts never see this payload.
 */
export interface HashwickSwapBackup {
  schema: 'hashwick.swap.v1';
  storefrontUrl: string;
  chain: HashwickChain;
  network: HashwickNetwork;
  requestId: string;
  listingId: string;
  creatorId: string;
  listingTitle: string;
  masterKeyCommitment: string;
  buyerKemPubkeyHex: string;
  buyerKemSecretKeyHex: string;
  buyerEscrowPrivateKeyHex: string;
  buyerEscrowPubkeyHex: string;
  cancelTokenHex?: string | null;
  signedOffer?: SignedWrappedOffer | null;
  escrowAddress?: string | null;
  escrowTxId?: string | null;
  escrowVout?: number | null;
  amountSats?: number | null;
  refundTimeoutBlocks?: number | null;
  buyerChangePkhHex?: string | null;
  claimTxId?: string | null;
  preimageTHex?: string | null;
  kMasterHex?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Supported settlement blockchains for a Hashwick storefront deployment. */
export type HashwickChain = 'bch' | 'kaspa';

/** Supported networks across BCH (`chipnet`/`mainnet`) and Kaspa (`testnet-10`/`mainnet`). */
export type HashwickNetwork = 'chipnet' | 'testnet-10' | 'mainnet';

/** Optional discovery capabilities advertised by a Storefront API v1 indexer. */
export interface IndexerCapabilities {
  chainHelper: boolean;
  sse: boolean;
  randomSampling: boolean;
  pagination: boolean;
  swapExportFormat: 'hashwick.swap.v1';
}

/** Chain-specific defaults (fees, ticker names, atomic units) advertised to clients. */
export interface IndexerChainDefaults {
  instantRefundTimeoutUnits: number;
  defaultManualRefundHours: number;
  unitLabel: 'blocks' | 'daa';
  ticker: 'BCH' | 'KAS';
  minorUnitName: 'satoshis' | 'sompi';
  atomicUnitsPerCoin: number;
}

/** Storefront indexer discovery policy returned by `GET /api/indexer-info`. */
export interface IndexerInfo {
  name: string;
  chain?: HashwickChain;
  network: HashwickNetwork;
  policy: 'fee' | 'free' | 'burn';
  feeAddress: string | null;
  minFeeSats: number;
  salesCutPercent: 0;
  approvalRequired: boolean;
  nonRefundableIfModerated: boolean;
  maxUploadBytes: number;
  /** Optional storefront moderator ML-KEM-768 pubkey for opt-in private dispute inspection. */
  moderatorKemPubkeyHex?: string | null;
  /**
   * True when new Kaspa listings must anchor content via an HWK1 tx payload (fee or free,
   * sampled or not). False only when a storefront operator enabled the dev override.
   */
  kaspaAnchorBinding?: boolean;
  /**
   * True only when a storefront operator enabled `HASHWICK_ALLOW_SYNTHETIC_ANCHORS`, which accepts
   * free Kaspa listings without an on-chain anchor (`kaspa-free-*`). Clients use this to keep the
   * frictionless dev flow; production storefronts omit it or report `false`.
   */
  kaspaSyntheticAnchors?: boolean;
  /** Storefront API major version (v1 indexers advertise `1`). */
  apiVersion?: number;
  /** Wire/protocol version (v1.2 indexers advertise `'1.2'`). */
  protocolVersion?: string;
  /** Optional feature flags for clients that negotiate capabilities. */
  capabilities?: IndexerCapabilities;
  /** Optional chain-specific timeout/unit defaults. */
  chainDefaults?: IndexerChainDefaults;
}

/** Objective cryptographic proof that an unlocked listing's ciphertext failed GCM auth or plaintextSha256. */
export interface ObjectiveFraudProof {
  preimageTHex: string;
  artifactId?: string;
  failureKind: 'gcm_auth_failed' | 'plaintext_sha256_mismatch';
}

/** Signed creator response to a buyer ProofOfPurchaseReport. */
export interface SellerReportReplyBody {
  version: 1;
  listingId: string;
  escrowTxId: string;
  escrowVout: number;
  creatorId: string;
  replyText: string;
  createdAt: string;
}

export interface SignedSellerReportReply {
  body: SellerReportReplyBody;
  creatorPublicKeyHex: string;
  signatureHex: string;
}

/** Buyer-verified negative defect report (anti-review-bombing). */
export interface ProofOfPurchaseReport {
  version: 1;
  listingId: string;
  /** Settlement path: atomic escrow (default) or direct extra-copy invoice. */
  settlement?: 'escrow' | 'direct';
  escrowTxId: string;
  escrowVout: number;
  buyerBchPubkeyHex: string;
  reason: 'corrupted_archive' | 'wrong_content' | 'seller_unresponsive' | 'other';
  details: string;
  createdAt: string;
  /** secp256k1 Schnorr/ECDSA signature by buyerBchPubkeyHex over canonical report payload. */
  buyerSignatureHex: string;
  /**
   * Dispute-only disclosure: creator's ML-DSA-65 signed WrappedOffer proving that the
   * ephemeral per-offer sellerBchPubkeyHex and hashLockHex belonged to this listing.
   */
  signedOffer?: SignedWrappedOffer;
  /**
   * Dispute-only disclosure for direct extra-copy purchases: creator's ML-DSA-65 signed
   * DirectPaymentInvoice proving the direct txid paid at least the listing price.
   */
  signedInvoice?: SignedDirectPaymentInvoice;
  /** Optional objective cryptographic fraud proof (verified deterministically by indexer/buyers). */
  fraudProof?: ObjectiveFraudProof;
  /** Server-verified flag set to true only after deterministic fraud proof verification passes. */
  fraudProofVerified?: boolean;
  /** Optional ML-KEM-768 envelope encrypting K_master strictly to storefront moderatorKemPubkeyHex. */
  moderatorSealedKeyEnvelope?: SealedEnvelope;
  /** Optional ML-DSA-65 signed creator reply to this report. */
  sellerReply?: SignedSellerReportReply | null;
}

/** Plaintext funding details sealed inside `sealedFundingEnvelope` to the seller's ML-KEM-768 key. */
export interface FundedEscrowNotice {
  version: 1;
  requestId: string;
  offerId: string;
  escrowAddress: string;
  escrowTxId: string;
  escrowVout: number;
  buyerPubkeyHex: string;
  /** Optional 20-byte P2PKH hash160 for HashLockEscrow trustless surplus change output. */
  buyerChangePkhHex?: string;
  hashLockHex: string;
  amountSats: number;
  refundTimeoutBlocks: number;
}

/** Plaintext claim details sealed inside `sealedClaimEnvelope` to the buyer's ML-KEM-768 key. */
export interface ClaimedEscrowNotice {
  version: 1;
  requestId: string;
  offerId: string;
  claimTxId: string;
  claimTxHex: string;
}

/** Lifecycle status of a blind post-quantum sealed mailbox purchase request. */
export type PurchaseRequestStatus =
  | 'requested'
  | 'offered'
  | 'cancelled'
  | 'funded'
  | 'waiting_confirm'
  | 'claimed'
  | 'refunded';

/**
 * Blind PQ-sealed purchase request relayed through an untrusted storefront indexer.
 * The indexer NEVER sees plaintext wrapped keys (`e`), `k_master`, or on-chain escrow txids —
 * only opaque `ML-KEM-768` envelopes addressed between buyer and seller.
 */
export type PurchaseRequestKind = 'escrow' | 'direct_invoice';

export interface PurchaseRequestRecord {
  requestId: string;
  listingId: string;
  creatorId: string;
  buyerKemPubkeyHex: string;
  /** Defaults to manual for requests created before purchase-specific modes. */
  purchaseMode: FulfillmentMode;
  /** Number of copies/licenses requested (default 1). */
  quantity?: number;
  /** Optional buyer-proposed total sats (PWYW >= minimum or fiat-pegged quote). */
  offerSats?: number | null;
  /** 'escrow' for standard atomic key swap; 'direct_invoice' for existing owners buying extra copies. */
  requestKind?: PurchaseRequestKind;
  /** Instant offers must arrive before this pre-funding deadline; null for manual requests. */
  offerDeadlineAt: string | null;
  status: PurchaseRequestStatus;
  offerId: string | null;
  sealedOfferEnvelope: SealedEnvelope | null;
  /** ML-KEM-768 encrypted FundedEscrowNotice addressed to the seller's KEM pubkey. */
  sealedFundingEnvelope?: SealedEnvelope | null;
  /** ML-KEM-768 encrypted ClaimedEscrowNotice addressed to the buyer's KEM pubkey. */
  sealedClaimEnvelope?: SealedEnvelope | null;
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

/** Signed outbound seller heartbeat toggling listings between live Instant and Manual fallback. */
export interface SellerHeartbeatBody {
  version: 1;
  creatorId: string;
  listingIds: string[];
  mode: 'instant' | 'next-block';
  offline?: boolean;
  /** Optional per-client session identifier so one client going offline doesn't clear another. */
  clientId?: string;
  timestampMs: number;
}

export interface SignedSellerHeartbeat {
  body: SellerHeartbeatBody;
  creatorPublicKeyHex: string;
  signatureHex: string;
}

/** Signed seller request to list their own active listings (including pending moderation). */
export interface SellerListingsRequestBody {
  creatorId: string;
  timestampMs: number;
}

export interface SignedSellerListingsRequest {
  body: SellerListingsRequestBody;
  creatorPublicKeyHex: string;
  signatureHex: string;
}

/** Signed creator attestation binding a blind ML-KEM-768 sealed envelope to a purchase request. */
export interface MailboxOfferSubmissionBody {
  version: 1;
  requestId: string;
  listingId: string;
  offerId: string;
  envelopeSha256: string;
}

export interface SignedMailboxOfferSubmission {
  body: MailboxOfferSubmissionBody;
  sealedOfferEnvelope: SealedEnvelope;
  creatorPublicKeyHex: string;
  signatureHex: string;
}

/** Signed creator attestation binding a blind ML-KEM-768 sealed claim envelope to a purchase request. */
export interface MailboxClaimSubmissionBody {
  version: 1;
  requestId: string;
  listingId: string;
  envelopeSha256: string;
}

export interface SignedMailboxClaimSubmission {
  body: MailboxClaimSubmissionBody;
  sealedClaimEnvelope: SealedEnvelope;
  creatorPublicKeyHex: string;
  signatureHex: string;
}
