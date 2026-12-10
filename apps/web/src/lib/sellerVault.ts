// Browser-native self-custodial Seller Vault (zero BCH stored in browser).
// Holds ML-DSA-65 creator identity, 0-balance BCH escrow claim keypair, per-listing K_master,
// and active swap preimages `t` — enabling manual publishing, offer sealing, and escrow claiming
// directly in the browser without any local Node.js bridge.

import {
  KASPA_ESCROW_SPEND_FLOOR_FEE_SOMPI,
  buildKaspaClaimTx,
  buildSignedClaimTxBrowser,
  deriveHashLockEscrowAddress,
  deriveKaspaEscrowAddress,
  deriveKaspaPayoutAddressFromXpub,
  derivePayoutAddressFromXpub,
  derivePerOfferKaspaSellerKeypair,
  derivePerOfferSellerKeypairBrowser,
  derivePubkeyHex,
  deriveSellerSeedMaterialFromPhrase,
  generateSellerRecoveryPhrase,
  isValidHdXpub,
  kaspaBytesToHex,
  kaspaPrivateKeyToXOnlyPublicKey,
  kaspaTxToRestModel,
  selectEscrowClaimUtxos,
  validateSellerRecoveryPhrase,
  type BrowserBchNetwork,
  type KaspaUtxo,
} from '@hashwick/contracts/browser';
import {
  getActiveChain,
  getActiveKaspaNetwork,
  getActiveNetwork,
  getInstantRefundTimeoutBlocks,
  hoursToRefundBlocks,
  type HashwickChain,
  type HashwickNetwork,
} from './chainConfig';
import type { RandomSamplingFileStatus } from '../data/catalog';
import {
  bytesToHex,
  hexToBytes,
  sha256BlobStreamHex,
  wasmCrypto,
  type WasmIdentity,
} from './wasmCrypto';
import {
  fetchFiatRatesLive,
  fetchLiveListings,
  INDEXER_URL,
  resolveKaspaEscrowSpendFeeSompi,
  uploadBlobWithRetry,
  type LivePurchaseRequest,
  type LiveBlobUploadRetry,
  type RemoteSignedCreatorProfile,
  type RemoteSignedListingRow,
} from './liveApi';

const LEGACY_SELLER_VAULT_STORAGE_KEY = 'hashwick.seller.vault.v1';

/** Chain+network-scoped localStorage key so BCH and Kaspa seller vaults can never collide. */
export function sellerVaultStorageKey(
  chain: HashwickChain = getActiveChain(),
  network: HashwickNetwork = getActiveNetwork(),
): string {
  return `${LEGACY_SELLER_VAULT_STORAGE_KEY}:${chain}:${network}`;
}

function isKaspaAddressOrXpub(value: string | undefined | null): boolean {
  const trimmed = value?.trim().toLowerCase() ?? '';
  if (!trimmed) return false;
  return (
    trimmed.startsWith('kaspa:') ||
    trimmed.startsWith('kaspatest:') ||
    trimmed.startsWith('kaspasim:') ||
    trimmed.startsWith('kaspadev:') ||
    trimmed.startsWith('kpub') ||
    trimmed.startsWith('ktpub')
  );
}

function isBchAddressOrXpub(value: string | undefined | null): boolean {
  const trimmed = value?.trim().toLowerCase() ?? '';
  if (!trimmed) return false;
  return (
    trimmed.startsWith('bitcoincash:') ||
    trimmed.startsWith('bchtest:') ||
    trimmed.startsWith('bchreg:')
  );
}

function isLegacySellerVaultCompatibleWithChain(
  parsed: Partial<SellerVault>,
  chain: HashwickChain,
): boolean {
  const values = [parsed.payoutAddress, parsed.payoutXpub, parsed.tipAddress];
  if (chain === 'bch') {
    return !values.some(isKaspaAddressOrXpub);
  }
  return !values.some(isBchAddressOrXpub);
}

export interface SellerCatalogEntry {
  listingId: string;
  title: string;
  revision: number;
  priceSats: number;
  pricing?: {
    displayCurrency: 'USD' | 'EUR' | 'GBP';
    targetCents: number;
  } | null;
  refundTimeoutBlocks: number;
  kMasterHex: string;
  hMasterHex: string;
  ciphertextSha256: string;
  sizeBytes: number;
  createdAt: string;
}

export interface BrowserNostrAttestation {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export interface CreatorProfileLink {
  label: string;
  url: string;
}

export interface CreatorProfileBody {
  version: 1;
  creatorId: string;
  revision: number;
  creatorName: string;
  verifiedDomain: string | null;
  nostrNpub: string | null;
  nostrAttestation: BrowserNostrAttestation | null;
  creatorLinks: CreatorProfileLink[];
  tipAddress: string | null;
  /** Expected manual reply time in whole hours (1..720). */
  expectedReplyHours?: number | null;
  /** Manual refund timeout in whole hours (1..720; >= expectedReplyHours when both set). */
  manualRefundHours?: number | null;
  updatedAt: string;
}

export interface SignedCreatorProfile {
  body: CreatorProfileBody;
  creatorPublicKeyHex: string;
  signatureHex: string;
}

export interface BrowserContentSource {
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  mirrors: string[];
}

export interface BrowserFreePreview {
  title: string;
  source: BrowserContentSource;
}

export interface BrowserListingArtifact {
  id: string;
  label: string;
  filename: string;
  keySaltHex: string;
  plaintextSha256: string;
  plaintextSizeBytes: number;
  source: BrowserContentSource;
}

export interface BrowserProvableSample {
  artifactId: string;
  title: string;
  mimeType: string;
  tag16Hex: string;
  kItemHex: string;
  piSampleHex: string;
}

/** Auto-suggest a concise format or platform label from an uploaded filename. */
export function suggestArtifactLabel(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.includes('flac')) return 'FLAC Audio';
  if (lower.includes('mp3')) return 'MP3 Audio';
  if (lower.includes('wav')) return 'WAV Audio';
  if (lower.includes('aiff') || lower.includes('aif')) return 'AIFF Audio';
  if (lower.includes('stems')) return 'Stems';
  if (lower.endsWith('.epub')) return 'EPUB Ebook';
  if (lower.endsWith('.pdf')) return 'PDF';
  if (lower.endsWith('.cbz') || lower.endsWith('.cbr')) return 'Comic Archive';
  if (lower.endsWith('.dmg') || lower.includes('macos') || lower.includes('darwin') || lower.includes('osx')) {
    return 'macOS';
  }
  if (lower.endsWith('.exe') || lower.endsWith('.msi') || lower.includes('win64') || lower.includes('windows')) {
    return 'Windows';
  }
  if (
    lower.endsWith('.appimage') ||
    lower.endsWith('.deb') ||
    lower.endsWith('.rpm') ||
    lower.includes('linux')
  ) {
    return 'Linux';
  }
  if (lower.endsWith('.apk')) return 'Android';
  const ext = fileName.split('.').pop()?.trim().toUpperCase();
  if (ext && ext.length <= 8 && ext !== fileName.toUpperCase()) return ext;
  return 'Download';
}

export interface SellerOfferSession {
  requestId: string;
  offerId: string;
  listingId: string;
  buyerKemPubkeyHex: string;
  preimageTHex: string;
  hashLockHex: string;
  wrappedKeyHex: string;
  priceSats: number;
  refundTimeoutBlocks: number;
  /** Per-offer derived BCH escrow claim keypair (omitted on legacy pre-1.1 sessions). */
  sellerBchPrivKeyHex?: string;
  sellerBchPubKeyHex?: string;
  /** Per-offer derived cold payout address (omitted on legacy pre-1.1 sessions). */
  payoutAddress?: string;
  payoutIndex?: number;
  /** Claim transaction id recorded locally after a successful browser claim. */
  claimTxId?: string;
  /** Net payout in sats/sompi recorded locally after a successful browser claim. */
  payoutSats?: number;
  /** Timestamp of the successful browser claim (used for sales history). */
  claimedAt?: string;
  /** Chain the escrow was claimed on (restored vaults may contain both BCH and Kaspa sessions). */
  claimChain?: 'bch' | 'kaspa';
  createdAt: string;
}

export interface SellerVault {
  version: 1;
  creatorName: string;
  verifiedDomain: string;
  nostrNpub?: string;
  nostrAttestation?: BrowserNostrAttestation | null;
  creatorLinks?: Array<{ label: string; url: string }>;
  /** Fallback single BCH CashAddress (never published in v1.1+ listings). */
  payoutAddress: string;
  /** Recommended watch-only BIP32 xpub/tpub for deriving a fresh payout address per sale. */
  payoutXpub?: string;
  /** Monotonic BIP44 external receive index (0/<index>) for payoutXpub derivation. */
  nextPayoutIndex?: number;
  /** Optional public BCH tip address (opt-in only; separate from private sale payouts). */
  tipAddress?: string;
  identity: WasmIdentity;
  /** ML-KEM-768 keypair for decrypting buyer-encrypted funding notices. */
  kemKey?: {
    encapsKeyHex: string;
    decapsKeyHex: string;
  };
  /** 0-balance root secp256k1 secret used to derive unique per-offer escrow signing keys. */
  escrowClaimKey: {
    privateKeyHex: string;
    publicKeyHex: string;
  };
  /** 0-balance root BIP-340 Schnorr secret used to derive unique per-offer Kaspa claim keys. */
  kaspaClaimKey?: {
    privateKeyHex: string;
    publicKeyHex: string;
  };
  catalog: Record<string, SellerCatalogEntry>;
  sessions: Record<string, SellerOfferSession>;
  /** Expected manual reply time in whole hours (1..720); undefined until first set. */
  expectedReplyHours?: number;
  /** Manual refund timeout in whole hours (1..720; >= expectedReplyHours). */
  manualRefundHours?: number;
  /** Last Creator Profile revision signed & published from this vault. */
  profileRevision?: number;
  /**
   * 24-word BIP39 recovery phrase that deterministically derives every seller key.
   * Absent only on legacy vaults created before phrase-based recovery.
   */
  recoveryPhrase?: string;
  createdAt: string;
  updatedAt: string;
}

/** Resolve the Kaspa master claim key, degrading to the legacy escrow key on older vaults. */
export function resolveKaspaClaimKey(vault: SellerVault): {
  privateKeyHex: string;
  publicKeyHex: string;
} {
  const stored = vault.kaspaClaimKey;
  if (stored?.privateKeyHex) {
    const publicKeyHex =
      stored.publicKeyHex ||
      kaspaBytesToHex(kaspaPrivateKeyToXOnlyPublicKey(stored.privateKeyHex));
    return { privateKeyHex: stored.privateKeyHex, publicKeyHex };
  }
  const privateKeyHex = vault.escrowClaimKey.privateKeyHex;
  return {
    privateKeyHex,
    publicKeyHex: kaspaBytesToHex(kaspaPrivateKeyToXOnlyPublicKey(privateKeyHex)),
  };
}

export function hasSellerPayoutConfigured(vault: SellerVault | null): boolean {
  return Boolean(vault && (vault.payoutXpub?.trim() || vault.payoutAddress?.trim()));
}

export function sellerPayoutDisplayValue(vault: SellerVault | null): string {
  if (!vault) return '';
  return vault.payoutXpub?.trim() || vault.payoutAddress?.trim() || '';
}

export function canonicalMailboxClaimSubmissionBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:mailbox-claim:v1\n${canonicalJson(body)}`);
}

export function canonicalReportReplyBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:report-reply:v1\n${canonicalJson(body)}`);
}

/** Sign a creator ML-DSA-65 reply to a buyer ProofOfPurchaseReport. */
export async function buildSignedSellerReportReply(
  vault: SellerVault,
  params: {
    listingId: string;
    escrowTxId: string;
    escrowVout: number;
    replyText: string;
  },
) {
  const body = {
    version: 1 as const,
    listingId: params.listingId,
    escrowTxId: params.escrowTxId,
    escrowVout: params.escrowVout,
    creatorId: vault.identity.creator_id,
    replyText: params.replyText.trim(),
    createdAt: new Date().toISOString(),
  };
  const { signature_hex } = await wasmCrypto.sign(
    vault.identity.public_key_hex,
    vault.identity.secret_key_hex,
    canonicalReportReplyBytesBrowser(body),
  );
  return {
    body,
    creatorPublicKeyHex: vault.identity.public_key_hex,
    signatureHex: signature_hex,
  };
}

/** Deterministic canonical JSON matching @hashwick/protocol's `canonicalJson`. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/** Browser alias for the shared canonical JSON encoder. */
export function canonicalJsonBrowser(value: unknown): string {
  return canonicalJson(value);
}

/** Canonical bytes signed by the global, listing-independent Creator Profile. */
export function canonicalCreatorProfileBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:creator-profile:v1\n${canonicalJsonBrowser(body)}`);
}

/** Build and ML-DSA-65 sign the global Creator Profile that overlays every listing. */
export async function buildAndSignCreatorProfile(
  vault: SellerVault,
  revision: number,
): Promise<SignedCreatorProfile> {
  const normalizedDomain = normalizeDomainInput(vault.verifiedDomain || '');
  const body: CreatorProfileBody = {
    version: 1,
    creatorId: vault.identity.creator_id,
    revision,
    creatorName: vault.creatorName.trim() || 'Independent Creator',
    verifiedDomain: normalizedDomain || null,
    nostrNpub: vault.nostrNpub?.trim() || null,
    nostrAttestation: vault.nostrAttestation ?? null,
    creatorLinks: (vault.creatorLinks ?? [])
      .map((link) => ({ label: link.label.trim(), url: link.url.trim() }))
      .filter((link) => link.label && link.url),
    tipAddress: vault.tipAddress?.trim() || null,
    expectedReplyHours: vault.expectedReplyHours ?? null,
    manualRefundHours: vault.manualRefundHours ?? null,
    updatedAt: new Date().toISOString(),
  };
  const { signature_hex } = await wasmCrypto.sign(
    vault.identity.public_key_hex,
    vault.identity.secret_key_hex,
    canonicalCreatorProfileBytesBrowser(body),
  );
  return {
    body,
    creatorPublicKeyHex: vault.identity.public_key_hex,
    signatureHex: signature_hex,
  };
}

export async function sha256HexBrowser(data: Uint8Array | string): Promise<string> {
  const raw = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
  return bytesToHex(digest);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/**
 * Deterministically derive a listing's `K_master` from the creator ML-DSA-65 secret key
 * so one exported keyfile can unlock every current and future listing.
 *
 * Matches the Node backend byte-for-byte:
 * `seed = SHA-256("hashwick:listing-seed:v1\n" || secretKeyBytes)`
 * `K_master = SHA-256("hashwick:listing-kmaster:v1\n" || seed || "\n" || listingId)`
 */
export async function deriveListingMasterKeyHex(
  creatorSecretKeyHex: string,
  listingId: string,
): Promise<string> {
  const cleanSecret = creatorSecretKeyHex.trim().toLowerCase();
  if (!/^(?:[0-9a-f]{2})+$/.test(cleanSecret)) {
    throw new Error('Invalid ML-DSA-65 creator secret key hex.');
  }
  const encoder = new TextEncoder();
  const seed = new Uint8Array(
    await crypto.subtle.digest(
      'SHA-256',
      concatBytes(encoder.encode('hashwick:listing-seed:v1\n'), hexToBytes(cleanSecret)),
    ),
  );
  const kMaster = new Uint8Array(
    await crypto.subtle.digest(
      'SHA-256',
      concatBytes(
        encoder.encode('hashwick:listing-kmaster:v1\n'),
        seed,
        encoder.encode(`\n${listingId}`),
      ),
    ),
  );
  return bytesToHex(kMaster);
}

/**
 * Resolve a listing's `K_master` from the vault, preferring the stored value and falling
 * back to deterministic derivation (so a fresh browser or older export-once backup can
 * still fulfil listings it never saw). Every candidate is verified against the listing's
 * on-chain `H_master` commitment.
 */
export async function resolveListingMasterKeyHex(
  vault: SellerVault,
  listingId: string,
  expectedHMasterHex: string,
): Promise<string | null> {
  const expected = expectedHMasterHex.trim().toLowerCase();
  const stored = vault.catalog[listingId]?.kMasterHex?.trim().toLowerCase();
  if (stored) {
    if (!expected) return stored;
    if ((await sha256HexBrowser(hexToBytes(stored))) === expected) return stored;
  }
  // Free releases have no K_master commitment; never invent one for them.
  if (!expected) return null;
  const derived = await deriveListingMasterKeyHex(vault.identity.secret_key_hex, listingId);
  if ((await sha256HexBrowser(hexToBytes(derived))) === expected) return derived;
  return null;
}

export function canonicalListingBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:listing:v1\n${canonicalJson(body)}`);
}

export function canonicalOfferBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:offer:v1\n${canonicalJson(body)}`);
}

export function canonicalDirectInvoiceBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:direct-invoice:v1\n${canonicalJson(body)}`);
}

export function canonicalMailboxOfferSubmissionBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:mailbox-offer:v1\n${canonicalJson(body)}`);
}

export function canonicalHeartbeatBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:heartbeat:v1\n${canonicalJson(body)}`);
}

/** Normalize a user-entered domain: strip scheme/path/port, lowercase, trim a trailing dot. */
export function normalizeDomainInput(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.$/, '');
}

export function isValidDomain(domain: string): boolean {
  return (
    domain.length > 0 &&
    domain.length <= 253 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(domain)
  );
}

/** DNS TXT record name/value that proves domain control for a creator identity. */
export function domainTxtRecordName(domain: string): string {
  return `_hashwick.${domain}`;
}

export function domainTxtRecordValue(creatorId: string): string {
  return `hashwick-verify=${creatorId}`;
}

/** Cover images are display-only (catalog thumbnails, ~800px featured), so cap them
 *  well under 1 MiB: downscale to at most 1600px and re-encode as JPEG, stepping
 *  quality/size down until under the cap. Returns the original bytes untouched when
 *  compression is unsupported, not applicable (GIF/SVG), or not smaller. */
export const COVER_MAX_BYTES = 1024 * 1024;

async function compressCoverImage(
  bytes: Uint8Array,
  mimeType: string,
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const original = { bytes, mimeType };
  if (
    !mimeType.startsWith('image/') ||
    mimeType === 'image/gif' ||
    mimeType === 'image/svg+xml' ||
    typeof document === 'undefined' ||
    typeof createImageBitmap !== 'function'
  ) {
    return original;
  }
  let bitmap: ImageBitmap | null = null;
  try {
    const part = new Uint8Array(bytes.byteLength);
    part.set(bytes);
    bitmap = await createImageBitmap(new Blob([part], { type: mimeType }));
    const attempts: Array<{ dimension: number; quality: number }> = [
      { dimension: 1600, quality: 0.82 },
      { dimension: 1600, quality: 0.72 },
      { dimension: 1200, quality: 0.75 },
      { dimension: 1024, quality: 0.7 },
      { dimension: 800, quality: 0.65 },
    ];
    let best: { bytes: Uint8Array; size: number } | null = null;
    for (const { dimension, quality } of attempts) {
      const scale = Math.min(1, dimension / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return original;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(bitmap, 0, 0, width, height);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', quality),
      );
      if (!blob) return original;
      if (!best || blob.size < best.size) {
        best = { bytes: new Uint8Array(await blob.arrayBuffer()), size: blob.size };
      }
      if (blob.size <= COVER_MAX_BYTES) break;
    }
    if (best && best.size < bytes.byteLength) {
      return { bytes: best.bytes, mimeType: 'image/jpeg' };
    }
    return original;
  } catch {
    return original;
  } finally {
    bitmap?.close?.();
  }
}

/**
 * Upload an unencrypted public media blob (cover art / free preview) to the storefront.
 * With `{ compress: true }` (covers only — previews must stay pixel-exact for
 * reassembly), still images are downscaled/re-encoded to land well under 1 MiB.
 */
export async function uploadPublicMediaBlob(
  bytes: Uint8Array,
  mimeType: string,
  options?: { compress?: boolean },
): Promise<BrowserContentSource> {
  const prepared = options?.compress ? await compressCoverImage(bytes, mimeType) : { bytes, mimeType };
  const upload = new Uint8Array(prepared.bytes.byteLength);
  upload.set(prepared.bytes);
  const res = await fetch(`${INDEXER_URL}/api/blobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: upload,
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error ?? `Media upload failed (${res.status})`);
  }
  const stored = (await res.json()) as { sha256: string; sizeBytes: number };
  return {
    sha256: stored.sha256,
    sizeBytes: stored.sizeBytes,
    mimeType: prepared.mimeType,
    mirrors: [`${INDEXER_URL}/blobs/${stored.sha256}`],
  };
}

let cachedBrowserPresenceClientId: string | null = null;
function getBrowserPresenceClientId(): string {
  if (!cachedBrowserPresenceClientId) {
    cachedBrowserPresenceClientId = `browser-${generateUuid()}`;
  }
  return cachedBrowserPresenceClientId;
}

/** Advertise the same implementation-neutral automatic fulfilment presence as any seller client. */
export async function sendBrowserSellerHeartbeat(
  vault: SellerVault,
  offline = false,
  listingIdsOverride?: string[],
): Promise<{
  listingsUpdated: number;
  ttlMs?: number;
  restoredFromInactivity?: { count: number; thresholdHours: number };
}> {
  const listingIds = listingIdsOverride ?? Object.keys(vault.catalog);
  const body = {
    version: 1 as const,
    creatorId: vault.identity.creator_id,
    listingIds,
    mode: 'instant' as const,
    ...(offline ? { offline: true } : {}),
    clientId: getBrowserPresenceClientId(),
    timestampMs: Date.now(),
  };
  const { signature_hex } = await wasmCrypto.sign(
    vault.identity.public_key_hex,
    vault.identity.secret_key_hex,
    canonicalHeartbeatBytesBrowser(body),
  );
  const res = await fetch(`${INDEXER_URL}/api/seller/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      body,
      creatorPublicKeyHex: vault.identity.public_key_hex,
      signatureHex: signature_hex,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json()) as {
    listingsUpdated?: number;
    ttlMs?: number;
    restoredFromInactivity?: { count: number; thresholdHours: number };
    error?: string;
  };
  if (!res.ok) throw new Error(data.error ?? `Seller presence update failed (${res.status})`);
  return {
    listingsUpdated: data.listingsUpdated ?? 0,
    ttlMs: data.ttlMs,
    ...(data.restoredFromInactivity
      ? { restoredFromInactivity: data.restoredFromInactivity }
      : {}),
  };
}

function canonicalSellerListingsRequestBytesBrowser(body: {
  creatorId: string;
  timestampMs: number;
}): Uint8Array {
  return new TextEncoder().encode(`hashwick:seller-listings:v1\n${canonicalJson(body)}`);
}

/**
 * Fetch all active listings owned by this browser seller vault, including listings awaiting
 * storefront moderation approval, using an ML-DSA-65 signed request.
 */
export async function fetchBrowserSellerListings(
  vault: SellerVault,
): Promise<RemoteSignedListingRow[] | null> {
  const body = {
    creatorId: vault.identity.creator_id,
    timestampMs: Date.now(),
  };
  const { signature_hex } = await wasmCrypto.sign(
    vault.identity.public_key_hex,
    vault.identity.secret_key_hex,
    canonicalSellerListingsRequestBytesBrowser(body),
  );
  const res = await fetch(`${INDEXER_URL}/api/seller/listings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      body,
      creatorPublicKeyHex: vault.identity.public_key_hex,
      signatureHex: signature_hex,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { listings?: RemoteSignedListingRow[] };
  return Array.isArray(data.listings) ? data.listings : null;
}

function generateRandomHex32(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function generateUuid(): string {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = bytesToHex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Load existing browser seller vault from localStorage, or null if not initialized yet. */
export function loadSellerVault(
  chain: HashwickChain = getActiveChain(),
  network: HashwickNetwork = getActiveNetwork(),
): SellerVault | null {
  try {
    const scopedKey = sellerVaultStorageKey(chain, network);
    let raw = window.localStorage.getItem(scopedKey);
    let migratedFromLegacy = false;
    if (!raw) {
      const legacyRaw = window.localStorage.getItem(LEGACY_SELLER_VAULT_STORAGE_KEY);
      if (legacyRaw) {
        const legacyParsed = JSON.parse(legacyRaw) as Partial<SellerVault>;
        if (!isLegacySellerVaultCompatibleWithChain(legacyParsed, chain)) {
          return null;
        }
        raw = legacyRaw;
        migratedFromLegacy = true;
      }
    }
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SellerVault>;
    if (
      parsed.version === 1 &&
      parsed.identity?.creator_id &&
      parsed.identity?.public_key_hex &&
      parsed.identity?.secret_key_hex &&
      parsed.escrowClaimKey?.privateKeyHex &&
      parsed.escrowClaimKey?.publicKeyHex
    ) {
      const normalized: SellerVault = {
        version: 1,
        creatorName: parsed.creatorName ?? 'Independent Creator',
        verifiedDomain: parsed.verifiedDomain ?? '',
        ...(parsed.nostrNpub ? { nostrNpub: parsed.nostrNpub } : {}),
        ...(Array.isArray(parsed.creatorLinks) ? { creatorLinks: parsed.creatorLinks } : {}),
        payoutAddress: parsed.payoutAddress ?? '',
        ...(parsed.payoutXpub ? { payoutXpub: parsed.payoutXpub } : {}),
        ...(typeof parsed.nextPayoutIndex === 'number'
          ? { nextPayoutIndex: parsed.nextPayoutIndex }
          : {}),
        ...(parsed.tipAddress ? { tipAddress: parsed.tipAddress } : {}),
        identity: parsed.identity,
        ...(parsed.kemKey?.encapsKeyHex && parsed.kemKey?.decapsKeyHex
          ? { kemKey: parsed.kemKey }
          : {}),
        escrowClaimKey: parsed.escrowClaimKey,
        ...(parsed.kaspaClaimKey?.privateKeyHex
          ? {
              kaspaClaimKey: {
                privateKeyHex: parsed.kaspaClaimKey.privateKeyHex,
                publicKeyHex:
                  parsed.kaspaClaimKey.publicKeyHex ||
                  kaspaBytesToHex(
                    kaspaPrivateKeyToXOnlyPublicKey(parsed.kaspaClaimKey.privateKeyHex),
                  ),
              },
            }
          : {}),
        catalog: parsed.catalog ?? {},
        sessions: parsed.sessions ?? {},
        ...(typeof parsed.expectedReplyHours === 'number'
          ? { expectedReplyHours: parsed.expectedReplyHours }
          : {}),
        ...(typeof parsed.manualRefundHours === 'number'
          ? { manualRefundHours: parsed.manualRefundHours }
          : {}),
        ...(typeof parsed.profileRevision === 'number'
          ? { profileRevision: parsed.profileRevision }
          : {}),
        ...(parsed.recoveryPhrase ? { recoveryPhrase: parsed.recoveryPhrase } : {}),
        createdAt: parsed.createdAt ?? new Date().toISOString(),
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      };
      if (migratedFromLegacy) {
        try {
          window.localStorage.setItem(scopedKey, JSON.stringify(normalized));
        } catch {
          // ignore storage quota errors during lazy migration
        }
      }
      return normalized;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

export function saveSellerVault(
  vault: SellerVault,
  chain: HashwickChain = getActiveChain(),
  network: HashwickNetwork = getActiveNetwork(),
): SellerVault {
  const next: SellerVault = {
    ...vault,
    updatedAt: new Date().toISOString(),
  };
  window.localStorage.setItem(sellerVaultStorageKey(chain, network), JSON.stringify(next));
  return next;
}

/** Lazily ensure the vault has a persistent ML-KEM-768 keypair for blind funding notices. */
export async function ensureSellerKemKey(vault: SellerVault): Promise<SellerVault> {
  if (vault.kemKey?.encapsKeyHex && vault.kemKey?.decapsKeyHex) {
    return vault;
  }
  const kem = await wasmCrypto.generateKem();
  return saveSellerVault({
    ...vault,
    kemKey: {
      encapsKeyHex: kem.encaps_key_hex,
      decapsKeyHex: kem.decaps_key_hex,
    },
  });
}

function applyPayoutInput(
  vault: SellerVault,
  rawPayoutInput: string,
): Pick<SellerVault, 'payoutAddress' | 'payoutXpub'> {
  const trimmed = rawPayoutInput.trim();
  if (!trimmed) {
    return { payoutAddress: '', payoutXpub: undefined };
  }
  if (isValidHdXpub(trimmed)) {
    return { payoutAddress: vault.payoutAddress, payoutXpub: trimmed };
  }
  return { payoutAddress: trimmed, payoutXpub: undefined };
}

/** Create a brand-new browser seller vault (ML-DSA-65 identity + ML-KEM-768 + 0-balance escrow claim key). */
export async function ensureSellerVault(defaults?: {
  creatorName?: string;
  payoutAddress?: string;
  forceNew?: boolean;
}): Promise<SellerVault> {
  const existing = defaults?.forceNew ? null : loadSellerVault();
  if (existing) {
    let next = await ensureSellerKemKey(existing);
    if (defaults?.payoutAddress && !hasSellerPayoutConfigured(next)) {
      const payoutFields = applyPayoutInput(next, defaults.payoutAddress);
      next = saveSellerVault({ ...next, ...payoutFields });
    }
    return next;
  }

  const recoveryPhrase = generateSellerRecoveryPhrase();
  const material = deriveSellerSeedMaterialFromPhrase(recoveryPhrase);
  const [identity, kem] = await Promise.all([
    wasmCrypto.generateIdentity(material.mldsaSeedHex),
    wasmCrypto.generateKem(material.mlkemSeedHex),
  ]);
  const now = new Date().toISOString();
  const rawPayout = defaults?.payoutAddress?.trim() || '';
  const isXpub = isValidHdXpub(rawPayout);

  const fresh: SellerVault = {
    version: 1,
    creatorName: defaults?.creatorName?.trim() || 'Independent Creator',
    verifiedDomain: '',
    payoutAddress: isXpub ? '' : rawPayout,
    ...(isXpub ? { payoutXpub: rawPayout, nextPayoutIndex: 0 } : {}),
    identity,
    kemKey: {
      encapsKeyHex: kem.encaps_key_hex,
      decapsKeyHex: kem.decaps_key_hex,
    },
    escrowClaimKey: {
      privateKeyHex: material.escrowClaimPrivateKeyHex,
      publicKeyHex: material.escrowClaimPublicKeyHex,
    },
    kaspaClaimKey: {
      privateKeyHex: material.kaspaClaimPrivateKeyHex,
      publicKeyHex: material.kaspaClaimPublicKeyHex,
    },
    recoveryPhrase: material.normalizedPhrase,
    catalog: {},
    sessions: {},
    createdAt: now,
    updatedAt: now,
  };
  return saveSellerVault(fresh);
}

/**
 * Restore (or switch to) a seller identity from a 24-word BIP39 recovery phrase.
 *
 * Validates the phrase, deterministically re-derives the ML-DSA-65 creator identity,
 * ML-KEM-768 KEM keypair, and BCH escrow claim key in WASM, then saves the fresh vault.
 * Catalog/session state is intentionally empty: those are rebuilt from the storefront.
 */
export async function restoreSellerVaultFromPhrase(
  phrase: string,
  defaults?: { creatorName?: string; payoutAddress?: string },
): Promise<SellerVault> {
  const validation = validateSellerRecoveryPhrase(phrase);
  if (!validation.valid) {
    throw new Error(validation.error);
  }
  const material = deriveSellerSeedMaterialFromPhrase(validation.normalizedPhrase);
  const [identity, kem] = await Promise.all([
    wasmCrypto.generateIdentity(material.mldsaSeedHex),
    wasmCrypto.generateKem(material.mlkemSeedHex),
  ]);
  const now = new Date().toISOString();
  const rawPayout = defaults?.payoutAddress?.trim() || '';
  const isXpub = isValidHdXpub(rawPayout);

  const restored: SellerVault = {
    version: 1,
    creatorName: defaults?.creatorName?.trim() || 'Independent Creator',
    verifiedDomain: '',
    payoutAddress: isXpub ? '' : rawPayout,
    ...(isXpub ? { payoutXpub: rawPayout, nextPayoutIndex: 0 } : {}),
    identity,
    kemKey: {
      encapsKeyHex: kem.encaps_key_hex,
      decapsKeyHex: kem.decaps_key_hex,
    },
    escrowClaimKey: {
      privateKeyHex: material.escrowClaimPrivateKeyHex,
      publicKeyHex: material.escrowClaimPublicKeyHex,
    },
    kaspaClaimKey: {
      privateKeyHex: material.kaspaClaimPrivateKeyHex,
      publicKeyHex: material.kaspaClaimPublicKeyHex,
    },
    recoveryPhrase: material.normalizedPhrase,
    catalog: {},
    sessions: {},
    createdAt: now,
    updatedAt: now,
  };
  return saveSellerVault(restored);
}

export function updateSellerVaultProfile(updates: {
  creatorName?: string;
  verifiedDomain?: string;
  nostrNpub?: string;
  nostrAttestation?: BrowserNostrAttestation | null;
  creatorLinks?: Array<{ label: string; url: string }>;
  payoutAddress?: string;
  tipAddress?: string;
  expectedReplyHours?: number | null;
  manualRefundHours?: number | null;
}): SellerVault {
  const vault = loadSellerVault();
  if (!vault) throw new Error('Seller identity is not initialized yet');
  const payoutPatch =
    updates.payoutAddress !== undefined ? applyPayoutInput(vault, updates.payoutAddress) : {};
  const nextNpub =
    updates.nostrNpub !== undefined ? updates.nostrNpub.trim() : vault.nostrNpub;
  const npubChanged =
    updates.nostrNpub !== undefined && nextNpub !== (vault.nostrNpub ?? '');
  const nextAttestation =
    updates.nostrAttestation !== undefined
      ? updates.nostrAttestation
      : npubChanged
        ? null
        : vault.nostrAttestation ?? null;
  return saveSellerVault({
    ...vault,
    ...(updates.creatorName !== undefined ? { creatorName: updates.creatorName.trim() } : {}),
    ...(updates.verifiedDomain !== undefined
      ? {
          verifiedDomain: updates.verifiedDomain.trim()
            ? normalizeDomainInput(updates.verifiedDomain)
            : '',
        }
      : {}),
    ...(updates.nostrNpub !== undefined ? { nostrNpub: nextNpub } : {}),
    nostrAttestation: nextAttestation,
    ...(updates.creatorLinks !== undefined ? { creatorLinks: updates.creatorLinks } : {}),
    ...payoutPatch,
    ...(updates.tipAddress !== undefined ? { tipAddress: updates.tipAddress.trim() } : {}),
    ...(updates.expectedReplyHours !== undefined
      ? { expectedReplyHours: updates.expectedReplyHours ?? undefined }
      : {}),
    ...(updates.manualRefundHours !== undefined
      ? { manualRefundHours: updates.manualRefundHours ?? undefined }
      : {}),
  });
}

/**
 * Merge a published Creator Profile back into a local vault (used on restore, import, and mount).
 * Keeps the new hours-based timeout fields in sync so a fresh browser immediately honors them.
 */
export function applyRemoteCreatorProfileToVault(
  vault: SellerVault,
  profile: RemoteSignedCreatorProfile,
): SellerVault {
  return saveSellerVault({
    ...vault,
    creatorName: profile.body.creatorName,
    verifiedDomain: profile.body.verifiedDomain ?? '',
    nostrNpub: profile.body.nostrNpub ?? '',
    nostrAttestation: profile.body.nostrAttestation ?? null,
    creatorLinks: profile.body.creatorLinks ?? [],
    tipAddress: profile.body.tipAddress ?? '',
    ...(profile.body.expectedReplyHours !== undefined
      ? { expectedReplyHours: profile.body.expectedReplyHours ?? undefined }
      : {}),
    ...(profile.body.manualRefundHours !== undefined
      ? { manualRefundHours: profile.body.manualRefundHours ?? undefined }
      : {}),
    profileRevision: profile.body.revision,
  });
}

const NOSTR_BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function nostrBech32Polymod(values: number[]): number {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((b >>> i) & 1) chk ^= GEN[i];
    }
  }
  return chk;
}

/** Encode a 64-char hex Nostr x-only public key to standard NIP-19 `npub1...`. */
export function encodeNpubBrowser(pubkeyHex: string): string {
  const clean = pubkeyHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error('Expected 64-char lowercase hex Nostr public key');
  }
  const bytes: number[] = [];
  for (let i = 0; i < 32; i++) {
    bytes.push(parseInt(clean.slice(i * 2, i * 2 + 2), 16));
  }
  let acc = 0;
  let bits = 0;
  const words: number[] = [];
  for (const value of bytes) {
    acc = (acc << 8) | value;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >>> bits) & 31);
    }
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  const hrp = [3, 3, 3, 3, 0, 14, 16, 21, 2]; // hrpExpand('npub')
  const polymod = nostrBech32Polymod([...hrp, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (polymod >>> (5 * (5 - i))) & 31);
  return `npub1${[...words, ...checksum].map((v) => NOSTR_BECH32_CHARSET[v]).join('')}`;
}

/**
 * Sign a mutual Nostr <-> Hashwick identity attestation via a NIP-07 browser extension
 * (e.g. Alby, nos2x, Flamingo) and persist both `nostrNpub` and `nostrAttestation` in the vault.
 */
export async function signNostrAttestationWithNip07(vault: SellerVault): Promise<{
  vault: SellerVault;
  npub: string;
  attestation: BrowserNostrAttestation;
}> {
  if (typeof window === 'undefined' || !window.nostr?.signEvent) {
    throw new Error('No NIP-07 Nostr extension detected (install Alby or nos2x).');
  }
  const unsigned = {
    kind: 30078,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['d', 'hashwick-identity'],
      ['hashwick', vault.identity.creator_id],
    ],
    content: `Hashwick creator identity attestation: ${vault.identity.creator_id}`,
  };
  const signed = await window.nostr.signEvent(unsigned);
  if (
    !signed ||
    !/^[0-9a-f]{64}$/i.test(signed.id) ||
    !/^[0-9a-f]{64}$/i.test(signed.pubkey) ||
    !/^[0-9a-f]{128}$/i.test(signed.sig)
  ) {
    throw new Error('NIP-07 extension returned an invalid signed Nostr event.');
  }
  const attestation: BrowserNostrAttestation = {
    id: signed.id.toLowerCase(),
    pubkey: signed.pubkey.toLowerCase(),
    created_at: signed.created_at,
    kind: signed.kind,
    tags: signed.tags,
    content: signed.content,
    sig: signed.sig.toLowerCase(),
  };
  const npub = encodeNpubBrowser(attestation.pubkey);
  const updated = saveSellerVault({
    ...vault,
    nostrNpub: npub,
    nostrAttestation: attestation,
  });
  return { vault: updated, npub, attestation };
}

export function exportSellerVaultJson(vault: SellerVault): string {
  return JSON.stringify(
    {
      schema: 'hashwick.seller-vault.v1',
      exportedAt: new Date().toISOString(),
      warning:
        'Keep this file private: it contains your ML-DSA-65 creator signing key, listing master keys (K_master), and active swap preimages. No wallet seed is stored here.',
      vault,
    },
    null,
    2,
  );
}

export function importSellerVaultJson(rawText: string): SellerVault {
  const parsed = JSON.parse(rawText) as { schema?: string; vault?: SellerVault };
  const candidate = parsed.vault ?? (parsed as unknown as SellerVault);
  if (
    !candidate?.identity?.creator_id ||
    !candidate?.identity?.public_key_hex ||
    !candidate?.identity?.secret_key_hex ||
    !candidate?.escrowClaimKey?.privateKeyHex
  ) {
    throw new Error('Invalid Hashwick seller backup file');
  }
  const normalized: SellerVault = {
    version: 1,
    creatorName: candidate.creatorName || 'Independent Creator',
    verifiedDomain: candidate.verifiedDomain || '',
    payoutAddress: candidate.payoutAddress || '',
    ...(candidate.payoutXpub ? { payoutXpub: candidate.payoutXpub } : {}),
    ...(typeof candidate.nextPayoutIndex === 'number'
      ? { nextPayoutIndex: candidate.nextPayoutIndex }
      : {}),
    ...(candidate.tipAddress ? { tipAddress: candidate.tipAddress } : {}),
    ...(candidate.nostrNpub ? { nostrNpub: candidate.nostrNpub } : {}),
    ...(candidate.nostrAttestation ? { nostrAttestation: candidate.nostrAttestation } : {}),
    ...(candidate.creatorLinks?.length ? { creatorLinks: candidate.creatorLinks } : {}),
    identity: candidate.identity,
    ...(candidate.kemKey?.encapsKeyHex && candidate.kemKey?.decapsKeyHex
      ? { kemKey: candidate.kemKey }
      : {}),
    escrowClaimKey: {
      privateKeyHex: candidate.escrowClaimKey.privateKeyHex,
      publicKeyHex:
        candidate.escrowClaimKey.publicKeyHex ||
        derivePubkeyHex(candidate.escrowClaimKey.privateKeyHex),
    },
    ...(candidate.kaspaClaimKey?.privateKeyHex
      ? {
          kaspaClaimKey: {
            privateKeyHex: candidate.kaspaClaimKey.privateKeyHex,
            publicKeyHex:
              candidate.kaspaClaimKey.publicKeyHex ||
              kaspaBytesToHex(
                kaspaPrivateKeyToXOnlyPublicKey(candidate.kaspaClaimKey.privateKeyHex),
              ),
          },
        }
      : {}),
    catalog: candidate.catalog ?? {},
    sessions: candidate.sessions ?? {},
    ...(typeof candidate.expectedReplyHours === 'number'
      ? { expectedReplyHours: candidate.expectedReplyHours }
      : {}),
    ...(typeof candidate.manualRefundHours === 'number'
      ? { manualRefundHours: candidate.manualRefundHours }
      : {}),
    ...(typeof candidate.profileRevision === 'number'
      ? { profileRevision: candidate.profileRevision }
      : {}),
    ...(candidate.recoveryPhrase ? { recoveryPhrase: candidate.recoveryPhrase } : {}),
    createdAt: candidate.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  return saveSellerVault(normalized);
}

export interface BrowserListingBody {
  version: 1;
  listingId: string;
  revision: number;
  status: 'active' | 'delisted';
  creatorId: string;
  creatorName: string;
  verifiedDomain: string | null;
  nostrNpub?: string | null;
  nostrAttestation?: BrowserNostrAttestation | null;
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
  archive: BrowserContentSource;
  artifacts?: BrowserListingArtifact[];
  cover: BrowserContentSource | null;
  previews: BrowserFreePreview[];
  provableSamples?: BrowserProvableSample[];
  randomSampling?: {
    version: 1;
    containerFormat: 'epub' | 'cbz' | 'bundle';
    originalFilename: string;
    originalMimeType: string;
    sliceArtifactIds: string[];
    containerShellArtifactId?: string;
    sampleCount: number;
    selectionMode?: 'byte-weighted' | 'per-file';
    fileStatuses?: RandomSamplingFileStatus[];
  } | null;
  publishedAt: string;
}

export interface BrowserSignedListing {
  body: BrowserListingBody;
  creatorPublicKeyHex: string;
  signatureHex: string;
}

export interface BrowserPreparedListing {
  listingId: string;
  signedListing: BrowserSignedListing;
  listingSha256: string;
  creatorIdPrefixHex: string;
  catalogEntry: SellerCatalogEntry;
  /** Local private payout destination (xpub or CashAddress) kept in Seller Vault, never published. */
  privatePayoutInput?: string;
}

/**
 * Step 1 of browser-native publishing:
 * 1. Encrypt file locally in WASM (K_master stays in Browser Seller Vault)
 * 2. Upload opaque encrypted ciphertext to storefront `/api/blobs`
 * 3. Sign canonical listing JSON with ML-DSA-65 in WASM
 * Returns the signed listing + `listingSha256` ready to anchor on Bitcoin Cash via connected wallet.
 */
export async function prepareListingFromBrowserVault(params: {
  vault: SellerVault;
  title: string;
  subtitle: string;
  description: string;
  category: string;
  priceSats: number;
  allowPayWhatYouWant?: boolean;
  isFreeRelease?: boolean;
  pricing?: {
    displayCurrency: 'USD' | 'EUR' | 'GBP';
    targetCents: number;
  } | null;
  extraMirrors?: string[];
  autoSpeed: 'instant' | 'next-block';
  typicalWaitLabel: string;
  refundTimeoutBlocks: number;
  fileName: string;
  fileSource: Blob;
  /** Optional multi-artifact list (overrides single fileName/fileSource when non-empty). */
  files?: Array<{
    id?: string;
    file: Blob;
    fileName: string;
    label?: string;
    mimeType?: string;
    provableSample?: boolean;
  }>;
  randomSampling?: {
    containerFormat: 'epub' | 'cbz' | 'bundle';
    originalFilename: string;
    originalMimeType: string;
    sliceArtifactIds: string[];
    containerShellArtifactId: string;
    sampleCount: number;
    selectionMode?: 'byte-weighted' | 'per-file';
    fileStatuses?: RandomSamplingFileStatus[];
  } | null;
  /** Original files (never slices) for catalog display; used when randomSampling is set. */
  sourceFiles?: Array<{ filename: string; mimeType: string }>;
  onEncryptionProgress?: (progress: {
    processedBytes: number;
    totalBytes: number;
  }) => void;
  /** Called when a blob upload is retried (rate limit or transient failure). */
  onUploadRetry?: (retry: LiveBlobUploadRetry) => void;
  cover?: { bytes: Uint8Array; mimeType: string } | null;
  previews?: Array<{ title: string; bytes: Uint8Array; mimeType: string }>;
  payoutAddress: string;
  tipAddress?: string;
  creatorName: string;
}): Promise<BrowserPreparedListing> {
  const isFreeRelease = Boolean(params.isFreeRelease || params.priceSats === 0);
  if (!isFreeRelease && !params.payoutAddress.trim()) {
    throw new Error(
      `Connect a ${getActiveChain() === 'kaspa' ? 'Kaspa' : 'BCH'} wallet or enter a payout xpub / address before adding a paid listing.`,
    );
  }
  const vaultWithKem = await ensureSellerKemKey(params.vault);
  const cleanExtraMirrors = (params.extraMirrors ?? [])
    .map((m) => m.trim())
    .filter((m) => /^https?:\/\/.+/i.test(m));

  const inputFiles =
    params.files && params.files.length > 0
      ? params.files
      : [
          {
            file: params.fileSource,
            fileName: params.fileName,
            label: suggestArtifactLabel(params.fileName),
            mimeType: params.fileSource.type || 'application/octet-stream',
            provableSample: false,
          },
        ];

  if (params.randomSampling) {
    if (isFreeRelease) throw new Error('Random sampling requires an encrypted paid listing.');
    const ids = inputFiles.map((entry) => entry.id);
    if (ids.some((id) => !id)) {
      throw new Error('Random sampling slices require stable artifact IDs.');
    }
    for (const id of [...params.randomSampling.sliceArtifactIds, params.randomSampling.containerShellArtifactId]) {
      if (!ids.includes(id)) throw new Error(`Random sampling input is missing artifact ${id}.`);
    }
  }

  // Deterministically derive K_master from the creator identity + listing ID so one keyfile
  // can unlock this listing on any browser or Instant server.
  const slug =
    params.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 36) || 'listing';
  const listingId = `${slug}-${Date.now().toString(36).slice(-4)}`;

  // 1. For paid releases: derive K_master and encrypt every artifact under 1-block K_item.
  //    For $0 free releases: upload unencrypted plaintext directly (SHA-256 verified, no K_master).
  const kMasterHex = isFreeRelease
    ? ''
    : await deriveListingMasterKeyHex(vaultWithKem.identity.secret_key_hex, listingId);
  const hMasterHex = isFreeRelease
    ? ''
    : await sha256HexBrowser(hexToBytes(kMasterHex));

  const totalInputBytes = inputFiles.reduce((sum, entry) => sum + entry.file.size, 0);
  let completedBytes = 0;
  const usedIds = new Set<string>();
  const artifacts: BrowserListingArtifact[] = [];
  const provableSamples: BrowserProvableSample[] = [];

  for (let idx = 0; idx < inputFiles.length; idx++) {
    const entry = inputFiles[idx];
    const label = entry.label?.trim() || suggestArtifactLabel(entry.fileName);
    const baseSlug =
      label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 20) || `file-${idx + 1}`;
    let itemId = entry.id?.trim() || baseSlug;
    let suffix = 2;
    while (usedIds.has(itemId)) {
      itemId = `${entry.id?.trim() || baseSlug}-${suffix++}`;
    }
    usedIds.add(itemId);

    if (isFreeRelease) {
      const plaintextSha256 = await sha256BlobStreamHex(entry.file, {
        onProgress: (processed) =>
          params.onEncryptionProgress?.({
            processedBytes: completedBytes + processed,
            totalBytes: totalInputBytes,
          }),
      });
      completedBytes += entry.file.size;
      params.onEncryptionProgress?.({
        processedBytes: completedBytes,
        totalBytes: totalInputBytes,
      });

      const storedBlob = await uploadBlobWithRetry(entry.file, {
        onRetry: (retry) => params.onUploadRetry?.(retry),
      });

      artifacts.push({
        id: itemId,
        label,
        filename: entry.fileName,
        keySaltHex: '',
        plaintextSha256,
        plaintextSizeBytes: entry.file.size,
        source: {
          sha256: storedBlob.sha256,
          sizeBytes: storedBlob.sizeBytes ?? entry.file.size,
          mimeType: entry.mimeType || entry.file.type || 'application/octet-stream',
          mirrors: [`${INDEXER_URL}/blobs/${storedBlob.sha256}`, ...cleanExtraMirrors],
        },
      });
      continue;
    }

    const keySaltHex = generateRandomHex32();
    const { k_item_hex } = await wasmCrypto.deriveItemKey(kMasterHex, itemId, keySaltHex);

    const enc = await wasmCrypto.encryptArchiveStream(
      entry.file,
      (progress) =>
        params.onEncryptionProgress?.({
          processedBytes: completedBytes + progress.processedBytes,
          totalBytes: totalInputBytes,
        }),
      k_item_hex,
    );
    completedBytes += entry.file.size;

    let storedBlob: { sha256: string; sizeBytes: number };
    try {
      storedBlob = await uploadBlobWithRetry(enc.archive.blob, {
        onRetry: (retry) => params.onUploadRetry?.(retry),
      });
    } finally {
      await enc.archive.dispose();
    }

    artifacts.push({
      id: itemId,
      label,
      filename: entry.fileName,
      keySaltHex,
      plaintextSha256: enc.plaintextSha256,
      plaintextSizeBytes: entry.file.size,
      source: {
        sha256: storedBlob.sha256,
        sizeBytes: storedBlob.sizeBytes,
        mimeType: 'application/octet-stream',
        mirrors: [`${INDEXER_URL}/blobs/${storedBlob.sha256}`, ...cleanExtraMirrors],
      },
    });

    if (entry.provableSample) {
      const sampleProof = await wasmCrypto.proveSample(kMasterHex, itemId, keySaltHex);
      provableSamples.push({
        artifactId: itemId,
        title: label,
        mimeType: entry.mimeType || entry.file.type || 'application/octet-stream',
        tag16Hex: sampleProof.tag16_hex,
        kItemHex: sampleProof.k_item_hex,
        piSampleHex: sampleProof.pi_sample_hex,
      });
    }
  }

  const coverSource = params.cover
    ? await uploadPublicMediaBlob(params.cover.bytes, params.cover.mimeType, { compress: true })
    : null;
  const previewSources: BrowserFreePreview[] = [];
  for (const preview of params.previews ?? []) {
    previewSources.push({
      title: preview.title.trim() || 'Free preview',
      source: await uploadPublicMediaBlob(preview.bytes, preview.mimeType),
    });
  }

  // 3. Build & ML-DSA-65 sign privacy-preserving ListingBody (NO static BCH keys or payoutAddress!)
  const cleanTip = params.tipAddress?.trim() || vaultWithKem.tipAddress?.trim() || null;
  const primaryArtifact = artifacts[0];
  const formatSummary = params.randomSampling
    ? params.randomSampling.containerFormat === 'bundle'
      ? (() => {
          const count = params.sourceFiles?.length ?? 0;
          if (count === 1) {
            const only = params.sourceFiles![0];
            return only.filename.split('.').pop()?.toUpperCase() || '1 file';
          }
          return `${count} file${count === 1 ? '' : 's'}`;
        })()
      : params.randomSampling.containerFormat.toUpperCase()
    : artifacts.length === 1
      ? primaryArtifact.filename.split('.').pop()?.toUpperCase() || primaryArtifact.label
      : artifacts.map((a) => a.label).join(' · ');

  const body: BrowserListingBody = {
    version: 1,
    listingId,
    revision: 1,
    status: 'active',
    creatorId: vaultWithKem.identity.creator_id,
    creatorName: params.creatorName.trim() || vaultWithKem.creatorName,
    verifiedDomain: vaultWithKem.verifiedDomain || null,
    ...(vaultWithKem.nostrNpub ? { nostrNpub: vaultWithKem.nostrNpub } : {}),
    ...(vaultWithKem.nostrAttestation ? { nostrAttestation: vaultWithKem.nostrAttestation } : {}),
    ...(vaultWithKem.creatorLinks?.length ? { creatorLinks: vaultWithKem.creatorLinks } : {}),
    sellerKemPubkeyHex: vaultWithKem.kemKey!.encapsKeyHex,
    ...(cleanTip ? { tipAddress: cleanTip } : {}),
    title: params.title.trim(),
    subtitle: params.subtitle.trim(),
    description: params.description.trim(),
    category: params.category,
    formatSummary,
    contents: params.randomSampling
      ? (params.sourceFiles?.map((file) => file.filename) ?? [
          params.randomSampling.originalFilename,
        ])
      : artifacts.map((a) => a.filename),
    priceSats: isFreeRelease ? 0 : params.priceSats,
    ...(!isFreeRelease && params.allowPayWhatYouWant ? { allowPayWhatYouWant: true } : {}),
    ...(isFreeRelease ? { isFreeRelease: true } : {}),
    ...(!isFreeRelease && params.pricing ? { pricing: params.pricing } : {}),
    fulfillment: {
      mode: params.autoSpeed,
      daemonEndpoint: null,
      typicalWaitLabel: params.typicalWaitLabel,
      refundTimeoutBlocks: params.refundTimeoutBlocks,
    },
    masterKeyCommitment: hMasterHex,
    archive: primaryArtifact.source,
    artifacts,
    cover: coverSource,
    previews: previewSources,
    ...(provableSamples.length > 0 ? { provableSamples } : {}),
    ...(params.randomSampling ? { randomSampling: { version: 1 as const, ...params.randomSampling } } : {}),
    publishedAt: new Date().toISOString(),
  };

  const { signature_hex } = await wasmCrypto.sign(
    vaultWithKem.identity.public_key_hex,
    vaultWithKem.identity.secret_key_hex,
    canonicalListingBytesBrowser(body),
  );

  const signedListing = {
    body,
    creatorPublicKeyHex: vaultWithKem.identity.public_key_hex,
    signatureHex: signature_hex,
  };
  const listingSha256 = await sha256HexBrowser(canonicalJson(signedListing));

  const totalCiphertextBytes = artifacts.reduce((sum, a) => sum + a.source.sizeBytes, 0);
  const catalogEntry: SellerCatalogEntry = {
    listingId,
    title: body.title,
    revision: body.revision,
    priceSats: body.priceSats,
    ...(body.pricing ? { pricing: body.pricing } : {}),
    refundTimeoutBlocks: body.fulfillment.refundTimeoutBlocks,
    kMasterHex,
    hMasterHex,
    ciphertextSha256: primaryArtifact.source.sha256,
    sizeBytes: totalCiphertextBytes,
    createdAt: body.publishedAt,
  };

  return {
    listingId,
    signedListing,
    listingSha256,
    creatorIdPrefixHex: vaultWithKem.identity.creator_id_prefix_hex,
    catalogEntry,
    privatePayoutInput: params.payoutAddress.trim(),
  };
}

/**
 * Sign a free listing revision in the browser. The encrypted archive, master key commitment,
 * cover, and previews remain unchanged; only mutable listing metadata is updated.
 */
export async function prepareListingRevisionFromBrowserVault(params: {
  vault: SellerVault;
  current: BrowserSignedListing;
  status?: 'active' | 'delisted';
  updates?: {
    title?: string;
    subtitle?: string;
    description?: string;
    category?: string;
    payoutAddress?: string;
    tipAddress?: string;
    priceSats?: number;
    allowPayWhatYouWant?: boolean;
    pricing?: {
      displayCurrency: 'USD' | 'EUR' | 'GBP';
      targetCents: number;
    } | null;
    autoSpeed?: 'instant' | 'next-block';
    typicalWaitLabel?: string;
    refundTimeoutBlocks?: number;
    /** Tri-state cover handling: undefined keeps the current cover, null removes it,
     *  bytes/mimeType uploads a replacement public cover blob. */
    cover?: { bytes: Uint8Array; mimeType: string } | null;
  };
}): Promise<BrowserPreparedListing> {
  if (params.current.creatorPublicKeyHex !== params.vault.identity.public_key_hex) {
    throw new Error('This listing was signed by a different seller identity.');
  }
  const vaultWithKem = await ensureSellerKemKey(params.vault);
  const current = params.current.body;
  // Strip legacy static BCH keys on revision and attach sellerKemPubkeyHex for privacy!
  const { sellerBchPubkeyHex: _legacyPk, payoutAddress: _legacyPayout, ...restCurrent } = current;
  void _legacyPk;
  void _legacyPayout;
  const nextTip =
    params.updates?.tipAddress !== undefined
      ? params.updates.tipAddress.trim() || null
      : current.tipAddress ?? null;
  const nextCover =
    params.updates?.cover !== undefined
      ? params.updates.cover
        ? await uploadPublicMediaBlob(params.updates.cover.bytes, params.updates.cover.mimeType, {
            compress: true,
          })
        : null
      : (current.cover ?? null);
  const nextBody: BrowserListingBody = {
    ...restCurrent,
    revision: current.revision + 1,
    status: params.status ?? current.status,
    verifiedDomain: vaultWithKem.verifiedDomain || null,
    ...(vaultWithKem.nostrNpub ? { nostrNpub: vaultWithKem.nostrNpub } : {}),
    ...(vaultWithKem.nostrAttestation ? { nostrAttestation: vaultWithKem.nostrAttestation } : {}),
    ...(vaultWithKem.creatorLinks?.length ? { creatorLinks: vaultWithKem.creatorLinks } : {}),
    sellerKemPubkeyHex: vaultWithKem.kemKey!.encapsKeyHex,
    ...(nextTip ? { tipAddress: nextTip } : {}),
    title: params.updates?.title?.trim() || current.title,
    subtitle: params.updates?.subtitle?.trim() ?? current.subtitle,
    description: params.updates?.description?.trim() ?? current.description,
    category: params.updates?.category ?? current.category,
    cover: nextCover,
    priceSats: params.updates?.priceSats ?? current.priceSats,
    ...(params.updates?.allowPayWhatYouWant !== undefined
      ? { allowPayWhatYouWant: params.updates.allowPayWhatYouWant }
      : {}),
    ...(params.updates?.pricing !== undefined ? { pricing: params.updates.pricing } : {}),
    fulfillment: {
      ...current.fulfillment,
      ...(params.updates?.autoSpeed ? { mode: params.updates.autoSpeed } : {}),
      ...(params.updates?.typicalWaitLabel
        ? { typicalWaitLabel: params.updates.typicalWaitLabel }
        : {}),
      ...(params.updates?.refundTimeoutBlocks
        ? { refundTimeoutBlocks: params.updates.refundTimeoutBlocks }
        : {}),
    },
  };

  const { signature_hex } = await wasmCrypto.sign(
    vaultWithKem.identity.public_key_hex,
    vaultWithKem.identity.secret_key_hex,
    canonicalListingBytesBrowser(nextBody),
  );
  const signedListing: BrowserSignedListing = {
    body: nextBody,
    creatorPublicKeyHex: vaultWithKem.identity.public_key_hex,
    signatureHex: signature_hex,
  };
  const listingSha256 = await sha256HexBrowser(canonicalJson(signedListing));

  let existingCatalogEntry = vaultWithKem.catalog[nextBody.listingId];
  if (!existingCatalogEntry) {
    const resolvedKMaster = await resolveListingMasterKeyHex(
      vaultWithKem,
      nextBody.listingId,
      nextBody.masterKeyCommitment,
    );
    if (!resolvedKMaster && nextBody.masterKeyCommitment) {
      throw new Error(
        `Master key (K_master) for "${nextBody.listingId}" could not be found or derived from this seller identity. Import the backup that created it.`,
      );
    }
    existingCatalogEntry = {
      listingId: nextBody.listingId,
      title: nextBody.title,
      revision: current.revision,
      priceSats: current.priceSats,
      pricing: current.pricing ?? null,
      refundTimeoutBlocks: current.fulfillment.refundTimeoutBlocks,
      kMasterHex: resolvedKMaster ?? '',
      hMasterHex: nextBody.masterKeyCommitment,
      ciphertextSha256: nextBody.archive.sha256,
      sizeBytes: nextBody.archive.sizeBytes,
      createdAt: nextBody.publishedAt,
    };
  }
  const catalogEntry: SellerCatalogEntry = {
    ...existingCatalogEntry,
    title: nextBody.title,
    revision: nextBody.revision,
    priceSats: nextBody.priceSats,
    pricing: nextBody.pricing ?? null,
    refundTimeoutBlocks: nextBody.fulfillment.refundTimeoutBlocks,
  };

  return {
    listingId: nextBody.listingId,
    signedListing,
    listingSha256,
    creatorIdPrefixHex: vaultWithKem.identity.creator_id_prefix_hex,
    catalogEntry,
    privatePayoutInput: params.updates?.payoutAddress?.trim() || undefined,
  };
}

/**
 * Step 2 of browser-native publishing: save `K_master` into Browser Seller Vault
 * and submit the signed listing + BCH anchor tx to the storefront indexer.
 */
export async function finalizeBrowserListingSubmission(params: {
  vault: SellerVault;
  prepared: BrowserPreparedListing;
  /** Optional: Kaspa free/fee listings may anchor by creator signature + optional fee txid. */
  anchorTxHex?: string;
  anchorTxId?: string;
}): Promise<{ listingId: string; anchorTxId: string; approvalStatus: string }> {
  // Reload latest vault (in case ensureSellerKemKey upgraded it during prepare)
  const latestVault = loadSellerVault() ?? params.vault;
  const payoutPatch = params.prepared.privatePayoutInput
    ? applyPayoutInput(latestVault, params.prepared.privatePayoutInput)
    : {};
  // Persist K_master locally BEFORE submitting so seller can always fulfill orders
  saveSellerVault({
    ...latestVault,
    creatorName: params.prepared.signedListing.body.creatorName,
    ...payoutPatch,
    catalog: {
      ...latestVault.catalog,
      [params.prepared.listingId]: params.prepared.catalogEntry,
    },
  });

  const res = await fetch(`${INDEXER_URL}/api/listings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      signedListing: params.prepared.signedListing,
      anchorTxHex: params.anchorTxHex,
      anchorTxId: params.anchorTxId,
    }),
  });
  const data = (await res.json()) as {
    listing?: {
      listingId?: string;
      anchorTxId?: string;
      approvalStatus?: string;
    };
    listingId?: string;
    anchorTxId?: string;
    approvalStatus?: string;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error ?? `Storefront listing submission failed (${res.status})`);
  }
  return {
    listingId: data.listing?.listingId ?? data.listingId ?? params.prepared.listingId,
    anchorTxId: data.listing?.anchorTxId ?? data.anchorTxId ?? params.anchorTxId ?? '',
    approvalStatus: data.listing?.approvalStatus ?? data.approvalStatus ?? 'approved',
  };
}

/**
 * Approve & seal a buyer's purchase request entirely in the browser (zero `:4789` bridge!):
 * Derives a fresh per-offer seller BCH key + optional watch-only HD xpub payout address,
 * generates `(t, h_t, e, pi_wrap)` in WASM, seals strictly to buyer's `ML-KEM-768` key,
 * saves `preimageTHex` in the Browser Seller Vault, and posts the opaque envelope to the mailbox.
 */
export async function approveRequestFromBrowserVault(
  vault: SellerVault,
  request: LivePurchaseRequest,
  chain: HashwickChain = getActiveChain(),
  network?: BrowserBchNetwork,
): Promise<LivePurchaseRequest> {
  const bchNetwork: BrowserBchNetwork =
    network ?? (getActiveNetwork() === 'mainnet' ? 'mainnet' : 'chipnet');
  const isKaspa = chain === 'kaspa';
  const kaspaNetwork = getActiveKaspaNetwork();
  const vaultWithKem = await ensureSellerKemKey(vault);
  let item = vaultWithKem.catalog[request.listingId];
  let listingKMasterHex: string | null = null;
  if (item) {
    listingKMasterHex =
      item.kMasterHex ||
      (await resolveListingMasterKeyHex(vaultWithKem, item.listingId, item.hMasterHex));
  } else {
    // Export-once recovery: rebuild a missing catalog entry from the storefront listing and
    // derive K_master deterministically from the creator identity.
    const result = await fetchLiveListings();
    const row = result.ok
      ? result.listings.find((candidate) => candidate.listingId === request.listingId)
      : undefined;
    if (!row || row.creatorId !== vaultWithKem.identity.creator_id) {
      throw new Error(
        `Master key (K_master) for "${request.listingId}" is not in this browser's seller backup.`,
      );
    }
    const body = row.signedListing.body;
    listingKMasterHex = await resolveListingMasterKeyHex(
      vaultWithKem,
      request.listingId,
      body.masterKeyCommitment,
    );
    if (listingKMasterHex) {
      item = {
        listingId: body.listingId,
        title: body.title,
        revision: row.revision,
        priceSats: body.priceSats,
        pricing: body.pricing ?? null,
        refundTimeoutBlocks: body.fulfillment.refundTimeoutBlocks,
        kMasterHex: listingKMasterHex,
        hMasterHex: body.masterKeyCommitment,
        ciphertextSha256: body.archive.sha256,
        sizeBytes: body.archive.sizeBytes,
        createdAt: body.publishedAt,
      };
    }
  }
  if (!item || !listingKMasterHex) {
    throw new Error(
      `Master key (K_master) for "${request.listingId}" could not be found or derived from this seller backup.`,
    );
  }

  const purchaseMode = request.purchaseMode;
  const quantity = Math.max(1, Math.min(100, Math.floor(request.quantity ?? 1)));
  let quotedUnitSats = item.priceSats;
  let minUnitSats = item.priceSats;
  if (item.pricing) {
    try {
      const rates = await fetchFiatRatesLive();
      const bchPrice = rates.bchPerCurrency[item.pricing.displayCurrency];
      if (bchPrice && bchPrice > 0) {
        quotedUnitSats = Math.max(
          1000,
          Math.round(((item.pricing.targetCents / 100) / bchPrice) * 1e8),
        );
        minUnitSats = Math.floor(quotedUnitSats * 0.98);
      }
    } catch {
      // Fall back to static publish-time priceSats if rate fetch fails
    }
  }
  const minTotalSats = minUnitSats * quantity;
  let totalPriceSats = quotedUnitSats * quantity;
  if (typeof request.offerSats === 'number' && Number.isInteger(request.offerSats)) {
    if (request.offerSats < minTotalSats) {
      throw new Error(
        `Buyer offerSats (${request.offerSats}) is below listing minimum (${minTotalSats} sats).`,
      );
    }
    totalPriceSats = request.offerSats;
  }
  let offerPayoutAddress = vaultWithKem.payoutAddress.trim();
  let payoutIndex: number | undefined;
  let nextPayoutIndex = vaultWithKem.nextPayoutIndex ?? 0;
  if (vaultWithKem.payoutXpub && isValidHdXpub(vaultWithKem.payoutXpub)) {
    payoutIndex = nextPayoutIndex;
    offerPayoutAddress = isKaspa
      ? deriveKaspaPayoutAddressFromXpub(vaultWithKem.payoutXpub, payoutIndex, kaspaNetwork)
      : derivePayoutAddressFromXpub(vaultWithKem.payoutXpub, payoutIndex, bchNetwork);
    nextPayoutIndex = payoutIndex + 1;
  }

  // Existing-owner extra-copy direct invoice: skip pi_wrap & HashLockEscrow!
  if (request.requestKind === 'direct_invoice') {
    if (!offerPayoutAddress) {
      throw new Error(
        `Set a ${isKaspa ? 'Kaspa' : 'BCH'} payout xpub or address in Settings & Backup to issue direct invoices.`,
      );
    }
    const invoiceId = generateUuid();
    const invoiceBody = {
      version: 1 as const,
      invoiceId,
      listingId: item.listingId,
      revision: item.revision,
      quantity,
      unitPriceSats: Math.floor(totalPriceSats / quantity),
      amountSats: totalPriceSats,
      payoutAddress: offerPayoutAddress,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    };
    const { signature_hex: invSig } = await wasmCrypto.sign(
      vaultWithKem.identity.public_key_hex,
      vaultWithKem.identity.secret_key_hex,
      canonicalDirectInvoiceBytesBrowser(invoiceBody),
    );
    const signedInvoice = {
      body: invoiceBody,
      creatorPublicKeyHex: vaultWithKem.identity.public_key_hex,
      signatureHex: invSig,
    };
    const sealedOfferEnvelope = await wasmCrypto.sealEnvelope(
      request.buyerKemPubkeyHex,
      new TextEncoder().encode(JSON.stringify(signedInvoice)),
    );
    if (vaultWithKem.payoutXpub) {
      saveSellerVault({ ...vaultWithKem, nextPayoutIndex });
    }
    const subBody = {
      version: 1 as const,
      requestId: request.requestId,
      listingId: request.listingId,
      offerId: invoiceId,
      envelopeSha256: await sha256HexBrowser(canonicalJson(sealedOfferEnvelope)),
    };
    const { signature_hex: subSig } = await wasmCrypto.sign(
      vaultWithKem.identity.public_key_hex,
      vaultWithKem.identity.secret_key_hex,
      canonicalMailboxOfferSubmissionBytesBrowser(subBody),
    );
    const res = await fetch(`${INDEXER_URL}/api/requests/${request.requestId}/offer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        body: subBody,
        sealedOfferEnvelope,
        creatorPublicKeyHex: vaultWithKem.identity.public_key_hex,
        signatureHex: subSig,
      }),
    });
    const data = (await res.json()) as { request?: LivePurchaseRequest; error?: string };
    if (!res.ok || !data.request) {
      throw new Error(data.error ?? `Failed to post sealed direct invoice (${res.status})`);
    }
    return data.request;
  }

  const refundTimeoutBlocks =
    purchaseMode === 'instant'
      ? getInstantRefundTimeoutBlocks(chain)
      : vaultWithKem.manualRefundHours
        ? hoursToRefundBlocks(vaultWithKem.manualRefundHours, chain)
        : item.refundTimeoutBlocks;
  const proven = await wasmCrypto.proveWrap(listingKMasterHex);
  const offerId = generateUuid();
  const perOfferKey = isKaspa
    ? derivePerOfferKaspaSellerKeypair(
        resolveKaspaClaimKey(vaultWithKem).privateKeyHex,
        offerId,
        kaspaNetwork,
      )
    : derivePerOfferSellerKeypairBrowser(
        vaultWithKem.escrowClaimKey.privateKeyHex,
        offerId,
        bchNetwork,
      );

  const offerBody = {
    version: 1 as const,
    offerId,
    listingId: item.listingId,
    revision: item.revision,
    hashLockHex: proven.h_t_hex,
    wrappedKeyHex: proven.e_hex,
    piWrapHex: proven.pi_wrap_hex,
    sellerBchPubkeyHex: perOfferKey.publicKeyHex,
    ...(offerPayoutAddress ? { payoutAddress: offerPayoutAddress } : {}),
    sellerKemPubkeyHex: vaultWithKem.kemKey!.encapsKeyHex,
    ...(quantity > 1 ? { quantity } : {}),
    priceSats: totalPriceSats,
    purchaseMode,
    refundTimeoutBlocks,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  };

  const { signature_hex: offerSig } = await wasmCrypto.sign(
    vaultWithKem.identity.public_key_hex,
    vaultWithKem.identity.secret_key_hex,
    canonicalOfferBytesBrowser(offerBody),
  );

  const signedOffer = {
    body: offerBody,
    creatorPublicKeyHex: vaultWithKem.identity.public_key_hex,
    signatureHex: offerSig,
  };

  // Seal strictly to buyer's ML-KEM-768 encapsulation key — storefront never sees `e` or BCH keys!
  const sealedOfferEnvelope = await wasmCrypto.sealEnvelope(
    request.buyerKemPubkeyHex,
    new TextEncoder().encode(JSON.stringify(signedOffer)),
  );

  // Persist preimage `t` & per-offer derived keys locally BEFORE posting so seller can always claim!
  const session: SellerOfferSession = {
    requestId: request.requestId,
    offerId,
    listingId: item.listingId,
    buyerKemPubkeyHex: request.buyerKemPubkeyHex,
    preimageTHex: proven.preimage_t_hex,
    hashLockHex: proven.h_t_hex,
    wrappedKeyHex: proven.e_hex,
    priceSats: totalPriceSats,
    refundTimeoutBlocks,
    sellerBchPrivKeyHex: perOfferKey.privateKeyHex,
    sellerBchPubKeyHex: perOfferKey.publicKeyHex,
    payoutAddress: offerPayoutAddress || undefined,
    payoutIndex,
    createdAt: new Date().toISOString(),
  };
  saveSellerVault({
    ...vaultWithKem,
    ...(vaultWithKem.payoutXpub ? { nextPayoutIndex } : {}),
    sessions: {
      ...vaultWithKem.sessions,
      [request.requestId]: session,
    },
  });

  const subBody = {
    version: 1 as const,
    requestId: request.requestId,
    listingId: request.listingId,
    offerId,
    envelopeSha256: await sha256HexBrowser(canonicalJson(sealedOfferEnvelope)),
  };
  const { signature_hex: subSig } = await wasmCrypto.sign(
    vaultWithKem.identity.public_key_hex,
    vaultWithKem.identity.secret_key_hex,
    canonicalMailboxOfferSubmissionBytesBrowser(subBody),
  );

  const res = await fetch(`${INDEXER_URL}/api/requests/${request.requestId}/offer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      body: subBody,
      sealedOfferEnvelope,
      creatorPublicKeyHex: vaultWithKem.identity.public_key_hex,
      signatureHex: subSig,
    }),
  });
  const data = (await res.json()) as { request?: LivePurchaseRequest; error?: string };
  if (!res.ok || !data.request) {
    throw new Error(data.error ?? `Failed to post sealed offer (${res.status})`);
  }
  return data.request;
}

/**
 * Claim a funded HashLockEscrow directly from the browser (zero `:4789` bridge!):
 * Unseals encrypted funding notices (if used), signs `HashLockEscrow.claim(sellerSig, t)`
 * with the per-offer derived key straight to the per-offer payout address, broadcasts via
 * `/api/chain/broadcast`, and sends a blind ML-KEM-768 sealed claim notice to the buyer.
 */
function toXOnlyHex(pubkeyHex: string | null | undefined): string {
  const trimmed = (pubkeyHex ?? '').trim();
  return /^[0-9a-f]{66}$/i.test(trimmed) ? trimmed.slice(2) : trimmed;
}

/**
 * Persist a successful claim back onto the local offer session so the seller immediately has the
 * claim txid and net payout even for blind orders the indexer cannot see.
 */
function persistClaimedSession(
  vault: SellerVault,
  request: LivePurchaseRequest,
  session: SellerOfferSession,
  result: { claimTxId: string; payoutSats: number },
  chain: 'bch' | 'kaspa',
): void {
  const latest = loadSellerVault() ?? vault;
  let key = request.requestId;
  if (!latest.sessions[key]) {
    const match = Object.entries(latest.sessions).find(
      ([, candidate]) =>
        candidate.offerId === session.offerId ||
        ((session.hashLockHex?.length ?? 0) > 0 &&
          candidate.hashLockHex === session.hashLockHex),
    );
    if (match) key = match[0];
  }
  const base = latest.sessions[key] ?? session;
  const updated: SellerOfferSession = {
    ...base,
    requestId: base.requestId || request.requestId,
    claimTxId: result.claimTxId,
    payoutSats: result.payoutSats,
    claimedAt: new Date().toISOString(),
    claimChain: chain,
  };
  const sessions: Record<string, SellerOfferSession> = {
    ...latest.sessions,
    [key]: updated,
  };
  // Always make the canonical requestId key resolvable, even for legacy sessions stored under
  // an offer id or hash lock from an older backup.
  if (key !== request.requestId) {
    sessions[request.requestId] = { ...updated, requestId: request.requestId };
  }
  saveSellerVault({ ...latest, sessions });
}

/** Claim a funded Kaspa HashLockEscrow in-browser (confirmed UTXO only). */
/**
 * Bounded wait for a freshly funded Kaspa escrow UTXO. The buyer funds the escrow moments before
 * the claim attempt runs, and the public Kaspa explorer can lag the accepting node by several
 * seconds — an empty UTXO list right after funding means "not indexed yet", not "already
 * claimed or refunded". Only after this window passes is the spent/absent diagnosis likely.
 */
const KASPA_ESCROW_UTXO_WAIT_MS = 12_000;
const KASPA_ESCROW_UTXO_POLL_MS = 4_000;

async function claimKaspaRequestFromBrowserVault(
  vault: SellerVault,
  request: LivePurchaseRequest,
): Promise<{ claimTxId: string; payoutSats: number }> {
  const kaspaNetwork = getActiveKaspaNetwork();
  let escrowTxId = request.escrowTxId;
  let buyerPubkeyHex = request.buyerPubkeyHex;
  let hashLockHex = request.hashLockHex;
  let refundTimeoutBlocks = request.refundTimeoutBlocks;

  if (request.sealedFundingEnvelope) {
    if (!vault.kemKey?.decapsKeyHex) {
      throw new Error(
        'Cannot decrypt buyer funding notice: seller identity is missing its ML-KEM-768 decryption key.',
      );
    }
    const openedBytes = await wasmCrypto.openEnvelope(
      vault.kemKey.decapsKeyHex,
      request.sealedFundingEnvelope,
    );
    const notice = JSON.parse(new TextDecoder().decode(openedBytes)) as {
      requestId: string;
      escrowAddress: string;
      escrowTxId: string;
      buyerPubkeyHex: string;
      hashLockHex: string;
      refundTimeoutBlocks: number;
    };
    if (notice.requestId !== request.requestId) {
      throw new Error('Decrypted funding notice requestId mismatch.');
    }
    escrowTxId = notice.escrowTxId;
    buyerPubkeyHex = notice.buyerPubkeyHex;
    hashLockHex = notice.hashLockHex;
    refundTimeoutBlocks = notice.refundTimeoutBlocks;
  }

  const session =
    vault.sessions[request.requestId] ??
    Object.values(vault.sessions).find(
      (s) => s.offerId === request.offerId || (hashLockHex && s.hashLockHex === hashLockHex),
    );
  if (!session) {
    throw new Error(
      `Preimage for request ${request.requestId.slice(0, 8)}… not found in this browser's seller data.`,
    );
  }

  const kaspaClaimKey = resolveKaspaClaimKey(vault);
  const perOfferKey = session.sellerBchPrivKeyHex
    ? { privateKeyHex: session.sellerBchPrivKeyHex }
    : derivePerOfferKaspaSellerKeypair(kaspaClaimKey.privateKeyHex, session.offerId, kaspaNetwork);

  const derivedEscrow = deriveKaspaEscrowAddress({
    buyerPubkeyHex: toXOnlyHex(buyerPubkeyHex),
    sellerPubkeyHex: toXOnlyHex(
      session.sellerBchPubKeyHex ?? kaspaClaimKey.publicKeyHex,
    ),
    hashLockHex: session.hashLockHex,
    refundTimeoutDaaScores: refundTimeoutBlocks ?? session.refundTimeoutBlocks,
    network: kaspaNetwork,
  });

  let utxos: Array<{
    txid: string;
    vout: number;
    satoshis: number;
    blockDaaScore?: number;
    scriptPublicKeyHex?: string;
  }> = [];
  const utxoDeadlineMs = Date.now() + KASPA_ESCROW_UTXO_WAIT_MS;
  for (;;) {
    const utxoRes = await fetch(
      `${INDEXER_URL}/api/chain/utxos?address=${encodeURIComponent(derivedEscrow.escrowAddress)}`,
    );
    if (!utxoRes.ok) {
      throw new Error(`Failed to fetch Kaspa escrow UTXOs (${utxoRes.status})`);
    }
    const body = (await utxoRes.json()) as { utxos: typeof utxos };
    utxos = body.utxos;
    if (utxos.length > 0) break;
    if (Date.now() >= utxoDeadlineMs) {
      throw new Error(
        'No spendable UTXO found at escrow address; it may have already been claimed or refunded.',
      );
    }
    await new Promise<void>((resolve) => setTimeout(resolve, KASPA_ESCROW_UTXO_POLL_MS));
  }
  const confirmed = utxos.filter(
    (utxo) =>
      utxo.blockDaaScore !== undefined && Number.isFinite(Number(utxo.blockDaaScore)),
  );
  if (confirmed.length === 0) {
    throw new Error(
      'Waiting for Kaspa block confirmation before claiming… the funded escrow will be claimed automatically once indexed.',
    );
  }
  const target = escrowTxId
    ? confirmed.filter((utxo) => utxo.txid === escrowTxId)
    : [];
  const selected = target.length > 0 ? target : confirmed;
  const totalIn = selected.reduce((sum, utxo) => sum + BigInt(utxo.satoshis), 0n);
  if (totalIn < BigInt(session.priceSats)) {
    throw new Error(
      `Escrow balance (${totalIn} sompi) is below required offer price (${session.priceSats} sompi).`,
    );
  }

  const payoutAddress =
    session.payoutAddress?.trim() ||
    (vault.payoutXpub && isValidHdXpub(vault.payoutXpub)
      ? deriveKaspaPayoutAddressFromXpub(
          vault.payoutXpub,
          vault.nextPayoutIndex ?? 0,
          kaspaNetwork,
        )
      : vault.payoutAddress.trim());
  if (!payoutAddress) {
    throw new Error('Set a Kaspa payout xpub or address in Settings & Backup before claiming.');
  }

  const kaspaUtxos: KaspaUtxo[] = selected.map((utxo) => ({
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

  const draft = buildKaspaClaimTx({
    utxos: kaspaUtxos,
    sellerPrivateKeyHex: perOfferKey.privateKeyHex,
    preimageHex: session.preimageTHex,
    redeemScriptHex: derivedEscrow.redeemScriptHex,
    hashLockHex: session.hashLockHex,
    payoutAddress,
    feeSompi: KASPA_ESCROW_SPEND_FLOOR_FEE_SOMPI,
    dustThresholdSompi: 10_000n,
  });

  const feeSompi = await resolveKaspaEscrowSpendFeeSompi(kaspaTxToRestModel(draft.transaction));
  if (totalIn < feeSompi + 10_000n) {
    throw new Error(
      `Escrow balance (${totalIn} sompi) cannot cover the estimated ${feeSompi} sompi Kaspa fee.`,
    );
  }

  const signed = buildKaspaClaimTx({
    utxos: kaspaUtxos,
    sellerPrivateKeyHex: perOfferKey.privateKeyHex,
    preimageHex: session.preimageTHex,
    redeemScriptHex: derivedEscrow.redeemScriptHex,
    hashLockHex: session.hashLockHex,
    payoutAddress,
    feeSompi,
    dustThresholdSompi: 10_000n,
  });

  const bcastRes = await fetch(`${INDEXER_URL}/api/chain/broadcast`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ transaction: kaspaTxToRestModel(signed.transaction) }),
  });
  const bcastData = (await bcastRes.json()) as { txid?: string; error?: string };
  if (!bcastRes.ok || !bcastData.txid) {
    throw new Error(bcastData.error ?? `Kaspa claim broadcast failed (${bcastRes.status})`);
  }

  // Record the successful claim locally before notifying the buyer so a mailbox hiccup can never
  // hide the payout/txid from the seller's own sales history.
  const payoutSats = Number(signed.outputSompi);
  persistClaimedSession(
    vault,
    request,
    session,
    { claimTxId: bcastData.txid, payoutSats },
    'kaspa',
  );

  const claimTxHex = JSON.stringify(kaspaTxToRestModel(signed.transaction));
  if (request.sealedFundingEnvelope) {
    const claimNotice = {
      version: 1 as const,
      requestId: request.requestId,
      offerId: session.offerId,
      claimTxId: bcastData.txid,
      claimTxHex,
      // Kaspa nodes prune transactions after ~30 h; include the plaintext preimage so buyer
      // decryption survives even after the claim tx disappears from public APIs.
      preimageTHex: session.preimageTHex,
    };
    const sealedClaimEnvelope = await wasmCrypto.sealEnvelope(
      request.buyerKemPubkeyHex,
      new TextEncoder().encode(JSON.stringify(claimNotice)),
    );
    const subBody = {
      version: 1 as const,
      requestId: request.requestId,
      listingId: request.listingId,
      envelopeSha256: await sha256HexBrowser(canonicalJson(sealedClaimEnvelope)),
    };
    const { signature_hex: subSig } = await wasmCrypto.sign(
      vault.identity.public_key_hex,
      vault.identity.secret_key_hex,
      canonicalMailboxClaimSubmissionBytesBrowser(subBody),
    );
    await fetch(`${INDEXER_URL}/api/requests/${request.requestId}/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        body: subBody,
        sealedClaimEnvelope,
        creatorPublicKeyHex: vault.identity.public_key_hex,
        signatureHex: subSig,
      }),
    });
  } else {
    await fetch(`${INDEXER_URL}/api/requests/${request.requestId}/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        claimTxId: bcastData.txid,
        claimTxHex,
      }),
    });
  }

  return { claimTxId: bcastData.txid, payoutSats };
}

export async function claimRequestFromBrowserVault(
  vault: SellerVault,
  request: LivePurchaseRequest,
  chain: HashwickChain = getActiveChain(),
  network?: BrowserBchNetwork,
): Promise<{ claimTxId: string; payoutSats: number }> {
  if (chain === 'kaspa') {
    return claimKaspaRequestFromBrowserVault(vault, request);
  }
  const bchNetwork: BrowserBchNetwork =
    network ?? (getActiveNetwork() === 'mainnet' ? 'mainnet' : 'chipnet');
  const isPrivateFunding = Boolean(request.sealedFundingEnvelope);
  let escrowAddress = request.escrowAddress;
  let escrowTxId = request.escrowTxId;
  let buyerPubkeyHex = request.buyerPubkeyHex;
  let buyerChangePkhHex: string | undefined;
  let hashLockHex = request.hashLockHex;
  let refundTimeoutBlocks = request.refundTimeoutBlocks;

  if (request.sealedFundingEnvelope) {
    if (!vault.kemKey?.decapsKeyHex) {
      throw new Error(
        'Cannot decrypt buyer funding notice: seller identity is missing its ML-KEM-768 decryption key.',
      );
    }
    const openedBytes = await wasmCrypto.openEnvelope(
      vault.kemKey.decapsKeyHex,
      request.sealedFundingEnvelope,
    );
    const notice = JSON.parse(new TextDecoder().decode(openedBytes)) as {
      requestId: string;
      escrowAddress: string;
      escrowTxId: string;
      buyerPubkeyHex: string;
      buyerChangePkhHex?: string;
      hashLockHex: string;
      refundTimeoutBlocks: number;
    };
    if (notice.requestId !== request.requestId) {
      throw new Error('Decrypted funding notice requestId mismatch.');
    }
    escrowAddress = notice.escrowAddress;
    escrowTxId = notice.escrowTxId;
    buyerPubkeyHex = notice.buyerPubkeyHex;
    buyerChangePkhHex = notice.buyerChangePkhHex;
    hashLockHex = notice.hashLockHex;
    refundTimeoutBlocks = notice.refundTimeoutBlocks;
  }

  const session =
    vault.sessions[request.requestId] ??
    Object.values(vault.sessions).find(
      (s) => s.offerId === request.offerId || (hashLockHex && s.hashLockHex === hashLockHex),
    );
  if (!session) {
    throw new Error(
      `Preimage for request ${request.requestId.slice(0, 8)}… not found in this browser's seller data.`,
    );
  }
  const payoutAddress =
    session.payoutAddress?.trim() ||
    (vault.payoutXpub && isValidHdXpub(vault.payoutXpub)
      ? derivePayoutAddressFromXpub(vault.payoutXpub, vault.nextPayoutIndex ?? 0, bchNetwork)
      : vault.payoutAddress.trim());
  if (!payoutAddress) {
    throw new Error(
      `Set a ${getActiveChain() === 'kaspa' ? 'Kaspa' : 'BCH'} payout xpub or address in Settings & Backup before claiming.`,
    );
  }
  if (!escrowAddress || !buyerPubkeyHex) {
    throw new Error('Request is missing escrow address or buyer pubkey.');
  }

  const sellerPrivKeyHex = session.sellerBchPrivKeyHex || vault.escrowClaimKey.privateKeyHex;
  const sellerPubKeyHex = session.sellerBchPubKeyHex || vault.escrowClaimKey.publicKeyHex;

  const escrowParams = {
    buyerPubkeyHex,
    sellerPubkeyHex: sellerPubKeyHex,
    hashLockHex: session.hashLockHex,
    refundTimeoutBlocks: refundTimeoutBlocks ?? session.refundTimeoutBlocks,
    ...(buyerChangePkhHex
      ? { priceSats: session.priceSats, buyerChangePkhHex }
      : {}),
    network: bchNetwork,
  };
  const derivedEscrow = deriveHashLockEscrowAddress(escrowParams);

  // Fetch funded escrow UTXOs from stateless indexer chain helper (always query derived address!)
  const utxoRes = await fetch(
    `${INDEXER_URL}/api/chain/utxos?address=${encodeURIComponent(derivedEscrow.escrowAddress)}`,
  );
  if (!utxoRes.ok) {
    throw new Error(`Failed to fetch escrow UTXOs (${utxoRes.status})`);
  }
  const { utxos } = (await utxoRes.json()) as {
    utxos: Array<{ txid: string; vout: number; satoshis: number }>;
  };
  const selectedUtxos = selectEscrowClaimUtxos(utxos, session.priceSats, escrowTxId ?? undefined);
  if (!selectedUtxos || selectedUtxos.length === 0) {
    const totalFound = utxos.reduce((sum, u) => sum + u.satoshis, 0);
    throw new Error(
      utxos.length === 0
        ? 'No spendable UTXO found at escrow address (already claimed or refunded).'
        : `Escrow balance (${totalFound} sats) is below required offer price (${session.priceSats} sats).`,
    );
  }

  // Build & Schnorr-sign CashScript claim() tx directly in the browser (v1 or v2 with multi-UTXO + surplus refund)!
  const signed = buildSignedClaimTxBrowser({
    escrowParams,
    escrowUtxos: selectedUtxos,
    sellerPrivateKeyHex: sellerPrivKeyHex,
    preimageTHex: session.preimageTHex,
    payoutAddress,
  });

  // Broadcast signed tx via stateless indexer chain relay
  const bcastRes = await fetch(`${INDEXER_URL}/api/chain/broadcast`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ rawTxHex: signed.rawTxHex }),
  });
  const bcastData = (await bcastRes.json()) as { txid?: string; error?: string };
  if (!bcastRes.ok || !bcastData.txid) {
    throw new Error(bcastData.error ?? `BCH claim broadcast failed (${bcastRes.status})`);
  }

  // Record the successful claim locally before notifying the buyer.
  const payoutSats = signed.payoutSats;
  persistClaimedSession(
    vault,
    request,
    session,
    { claimTxId: bcastData.txid, payoutSats },
    'bch',
  );

  // Notify mailbox: in private mode, ML-KEM-768 seal the claim tx to the buyer so storefront never sees it!
  if (isPrivateFunding) {
    const claimNotice = {
      version: 1 as const,
      requestId: request.requestId,
      offerId: session.offerId,
      claimTxId: bcastData.txid,
      claimTxHex: signed.rawTxHex,
    };
    const sealedClaimEnvelope = await wasmCrypto.sealEnvelope(
      request.buyerKemPubkeyHex,
      new TextEncoder().encode(JSON.stringify(claimNotice)),
    );
    const subBody = {
      version: 1 as const,
      requestId: request.requestId,
      listingId: request.listingId,
      envelopeSha256: await sha256HexBrowser(canonicalJson(sealedClaimEnvelope)),
    };
    const { signature_hex: subSig } = await wasmCrypto.sign(
      vault.identity.public_key_hex,
      vault.identity.secret_key_hex,
      canonicalMailboxClaimSubmissionBytesBrowser(subBody),
    );
    await fetch(`${INDEXER_URL}/api/requests/${request.requestId}/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        body: subBody,
        sealedClaimEnvelope,
        creatorPublicKeyHex: vault.identity.public_key_hex,
        signatureHex: subSig,
      }),
    });
  } else {
    await fetch(`${INDEXER_URL}/api/requests/${request.requestId}/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        claimTxId: bcastData.txid,
        claimTxHex: signed.rawTxHex,
      }),
    });
  }

  return { claimTxId: bcastData.txid, payoutSats };
}
