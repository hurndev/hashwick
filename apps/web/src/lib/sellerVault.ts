// Browser-native self-custodial Seller Vault (zero BCH stored in browser).
// Holds ML-DSA-65 creator identity, 0-balance BCH escrow claim keypair, per-listing K_master,
// and active swap preimages `t` — enabling manual publishing, offer sealing, and escrow claiming
// directly in the browser without any local Node.js bridge.

import {
  buildSignedClaimTxBrowser,
  derivePubkeyHex,
  type BrowserBchNetwork,
} from '@hashwick/contracts/browser';
import { bytesToHex, wasmCrypto, type WasmIdentity } from './wasmCrypto';
import {
  INDEXER_URL,
  INSTANT_REFUND_TIMEOUT_BLOCKS,
  type LivePurchaseRequest,
} from './liveApi';

const SELLER_VAULT_STORAGE_KEY = 'hashwick.seller.vault.v1';

export interface SellerCatalogEntry {
  listingId: string;
  title: string;
  revision: number;
  priceSats: number;
  refundTimeoutBlocks: number;
  kMasterHex: string;
  hMasterHex: string;
  ciphertextSha256: string;
  sizeBytes: number;
  createdAt: string;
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
  createdAt: string;
}

export interface SellerVault {
  version: 1;
  creatorName: string;
  verifiedDomain: string;
  payoutAddress: string;
  identity: WasmIdentity;
  /** 0-balance hot secp256k1 keypair used ONLY to sign HashLockEscrow.claim() straight to payoutAddress. */
  escrowClaimKey: {
    privateKeyHex: string;
    publicKeyHex: string;
  };
  catalog: Record<string, SellerCatalogEntry>;
  sessions: Record<string, SellerOfferSession>;
  createdAt: string;
  updatedAt: string;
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

export async function sha256HexBrowser(data: Uint8Array | string): Promise<string> {
  const raw = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
  return bytesToHex(digest);
}

export function canonicalListingBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:listing:v1\n${canonicalJson(body)}`);
}

export function canonicalOfferBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:offer:v1\n${canonicalJson(body)}`);
}

export function canonicalMailboxOfferSubmissionBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:mailbox-offer:v1\n${canonicalJson(body)}`);
}

export function canonicalHeartbeatBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:heartbeat:v1\n${canonicalJson(body)}`);
}

export function canonicalDomainVerificationBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:domain:v1\n${canonicalJson(body)}`);
}

/** Sign the JSON served from `https://<domain>/.well-known/hashwick.json`. */
export async function buildSignedDomainVerification(
  vault: SellerVault,
  rawDomain: string,
): Promise<{ vault: SellerVault; wellKnownJson: string }> {
  const domain = rawDomain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
  if (!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(domain)) {
    throw new Error('Enter a valid domain such as example.com (no path or port).');
  }
  const body = {
    version: 1 as const,
    creatorId: vault.identity.creator_id,
    domain,
  };
  const { signature_hex } = await wasmCrypto.sign(
    vault.identity.public_key_hex,
    vault.identity.secret_key_hex,
    canonicalDomainVerificationBytesBrowser(body),
  );
  const signed = {
    body,
    creatorPublicKeyHex: vault.identity.public_key_hex,
    signatureHex: signature_hex,
  };
  const updated = saveSellerVault({ ...vault, verifiedDomain: domain });
  return { vault: updated, wellKnownJson: JSON.stringify(signed, null, 2) };
}

/** Upload an unencrypted public media blob (cover art / free preview) to the storefront. */
export async function uploadPublicMediaBlob(
  bytes: Uint8Array,
  mimeType: string,
): Promise<BrowserContentSource> {
  const upload = new Uint8Array(bytes.byteLength);
  upload.set(bytes);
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
    mimeType,
    mirrors: [`${INDEXER_URL}/blobs/${stored.sha256}`],
  };
}

/** Advertise the same implementation-neutral automatic fulfilment presence as any seller client. */
export async function sendBrowserSellerHeartbeat(
  vault: SellerVault,
  offline = false,
): Promise<{ listingsUpdated: number; ttlMs?: number }> {
  const body = {
    version: 1 as const,
    creatorId: vault.identity.creator_id,
    listingIds: Object.keys(vault.catalog),
    mode: 'instant' as const,
    ...(offline ? { offline: true } : {}),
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
    error?: string;
  };
  if (!res.ok) throw new Error(data.error ?? `Seller presence update failed (${res.status})`);
  return { listingsUpdated: data.listingsUpdated ?? 0, ttlMs: data.ttlMs };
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
export function loadSellerVault(): SellerVault | null {
  try {
    const raw = window.localStorage.getItem(SELLER_VAULT_STORAGE_KEY);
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
      return {
        version: 1,
        creatorName: parsed.creatorName ?? 'Independent Creator',
        verifiedDomain: parsed.verifiedDomain ?? '',
        payoutAddress: parsed.payoutAddress ?? '',
        identity: parsed.identity,
        escrowClaimKey: parsed.escrowClaimKey,
        catalog: parsed.catalog ?? {},
        sessions: parsed.sessions ?? {},
        createdAt: parsed.createdAt ?? new Date().toISOString(),
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

export function saveSellerVault(vault: SellerVault): SellerVault {
  const next: SellerVault = {
    ...vault,
    updatedAt: new Date().toISOString(),
  };
  window.localStorage.setItem(SELLER_VAULT_STORAGE_KEY, JSON.stringify(next));
  return next;
}

/** Create a brand-new browser seller vault (ML-DSA-65 identity + 0-balance escrow claim key). */
export async function ensureSellerVault(defaults?: {
  creatorName?: string;
  payoutAddress?: string;
}): Promise<SellerVault> {
  const existing = loadSellerVault();
  if (existing) {
    if (defaults?.payoutAddress && !existing.payoutAddress) {
      return saveSellerVault({ ...existing, payoutAddress: defaults.payoutAddress });
    }
    return existing;
  }

  const identity = await wasmCrypto.generateIdentity();
  const privateKeyHex = generateRandomHex32();
  const publicKeyHex = derivePubkeyHex(privateKeyHex);
  const now = new Date().toISOString();

  const fresh: SellerVault = {
    version: 1,
    creatorName: defaults?.creatorName?.trim() || 'Independent Creator',
    verifiedDomain: '',
    payoutAddress: defaults?.payoutAddress?.trim() || '',
    identity,
    escrowClaimKey: { privateKeyHex, publicKeyHex },
    catalog: {},
    sessions: {},
    createdAt: now,
    updatedAt: now,
  };
  return saveSellerVault(fresh);
}

export function updateSellerVaultProfile(updates: {
  creatorName?: string;
  verifiedDomain?: string;
  payoutAddress?: string;
}): SellerVault {
  const vault = loadSellerVault();
  if (!vault) throw new Error('Seller vault is not initialized yet');
  return saveSellerVault({
    ...vault,
    ...(updates.creatorName !== undefined ? { creatorName: updates.creatorName.trim() } : {}),
    ...(updates.verifiedDomain !== undefined
      ? { verifiedDomain: updates.verifiedDomain.trim() }
      : {}),
    ...(updates.payoutAddress !== undefined ? { payoutAddress: updates.payoutAddress.trim() } : {}),
  });
}

export function exportSellerVaultJson(vault: SellerVault): string {
  return JSON.stringify(
    {
      schema: 'hashwick.seller-vault.v1',
      exportedAt: new Date().toISOString(),
      warning:
        'Keep this file private: it contains your ML-DSA-65 creator signing key, listing master keys (K_master), and active swap preimages. No BCH wallet seed is stored here.',
      vault,
    },
    null,
    2,
  );
}

/** Export a portable config bundle ready to drop into the optional lightweight outbound server. */
export function exportOutboundServerBundleJson(vault: SellerVault): string {
  return JSON.stringify(
    {
      schema: 'hashwick.outbound-server-bundle.v1',
      exportedAt: new Date().toISOString(),
      indexerUrl: INDEXER_URL,
      creatorId: vault.identity.creator_id,
      creatorPublicKeyHex: vault.identity.public_key_hex,
      creatorSecretKeyHex: vault.identity.secret_key_hex,
      sellerBchPrivateKeyHex: vault.escrowClaimKey.privateKeyHex,
      sellerBchPublicKeyHex: vault.escrowClaimKey.publicKeyHex,
      payoutAddress: vault.payoutAddress,
      catalog: Object.values(vault.catalog),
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
    throw new Error('Invalid Hashwick seller vault backup file');
  }
  const normalized: SellerVault = {
    version: 1,
    creatorName: candidate.creatorName || 'Independent Creator',
    verifiedDomain: candidate.verifiedDomain || '',
    payoutAddress: candidate.payoutAddress || '',
    identity: candidate.identity,
    escrowClaimKey: {
      privateKeyHex: candidate.escrowClaimKey.privateKeyHex,
      publicKeyHex:
        candidate.escrowClaimKey.publicKeyHex ||
        derivePubkeyHex(candidate.escrowClaimKey.privateKeyHex),
    },
    catalog: candidate.catalog ?? {},
    sessions: candidate.sessions ?? {},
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
  sellerBchPubkeyHex: string;
  payoutAddress: string;
  title: string;
  subtitle: string;
  description: string;
  category: string;
  formatSummary: string;
  contents: string[];
  priceSats: number;
  fulfillment: {
    mode: 'instant' | 'next-block' | 'manual';
    daemonEndpoint: string | null;
    typicalWaitLabel: string;
    refundTimeoutBlocks: number;
  };
  masterKeyCommitment: string;
  archive: BrowserContentSource;
  cover: BrowserContentSource | null;
  previews: BrowserFreePreview[];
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
  autoSpeed: 'instant' | 'next-block';
  typicalWaitLabel: string;
  refundTimeoutBlocks: number;
  fileName: string;
  fileSource: Blob;
  onEncryptionProgress?: (progress: {
    processedBytes: number;
    totalBytes: number;
  }) => void;
  cover?: { bytes: Uint8Array; mimeType: string } | null;
  previews?: Array<{ title: string; bytes: Uint8Array; mimeType: string }>;
  payoutAddress: string;
  creatorName: string;
}): Promise<BrowserPreparedListing> {
  if (!params.payoutAddress.trim()) {
    throw new Error('Connect a BCH wallet or enter a payout address before adding a listing.');
  }

  // 1. Stream-encrypt locally in WASM — K_master never leaves the browser and only
  //    one 1 MiB plaintext/ciphertext chunk is held at a time.
  const enc = await wasmCrypto.encryptArchiveStream(params.fileSource, (progress) =>
    params.onEncryptionProgress?.({
      processedBytes: progress.processedBytes,
      totalBytes: progress.totalBytes,
    }),
  );

  // 2. Upload the opaque encrypted archive. Passing the OPFS-backed Blob lets the
  //    browser stream it instead of buffering the whole ciphertext in JS memory.
  const blobRes = await fetch(`${INDEXER_URL}/api/blobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: enc.archive.blob,
  });
  const storedBlob = (await blobRes.json().catch(() => null)) as
    | { sha256?: string; sizeBytes?: number; error?: string }
    | null;
  await enc.archive.dispose();
  if (!blobRes.ok || !storedBlob?.sha256) {
    throw new Error(storedBlob?.error ?? `Encrypted blob upload failed (${blobRes.status})`);
  }

  const coverSource = params.cover
    ? await uploadPublicMediaBlob(params.cover.bytes, params.cover.mimeType)
    : null;
  const previewSources: BrowserFreePreview[] = [];
  for (const preview of params.previews ?? []) {
    previewSources.push({
      title: preview.title.trim() || 'Free preview',
      source: await uploadPublicMediaBlob(preview.bytes, preview.mimeType),
    });
  }

  // 3. Build & ML-DSA-65 sign ListingBody
  const slug =
    params.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 36) || 'listing';
  const listingId = `${slug}-${Date.now().toString(36).slice(-4)}`;

  const body: BrowserListingBody = {
    version: 1,
    listingId,
    revision: 1,
    status: 'active',
    creatorId: params.vault.identity.creator_id,
    creatorName: params.creatorName.trim() || params.vault.creatorName,
    verifiedDomain: params.vault.verifiedDomain || null,
    sellerBchPubkeyHex: params.vault.escrowClaimKey.publicKeyHex,
    payoutAddress: params.payoutAddress.trim(),
    title: params.title.trim(),
    subtitle: params.subtitle.trim(),
    description: params.description.trim(),
    category: params.category,
    formatSummary: params.fileName.split('.').pop()?.toUpperCase() || 'ARCHIVE',
    contents: [params.fileName],
    priceSats: params.priceSats,
    fulfillment: {
      mode: params.autoSpeed,
      daemonEndpoint: null,
      typicalWaitLabel: params.typicalWaitLabel || '~6 hours',
      refundTimeoutBlocks: params.refundTimeoutBlocks,
    },
    masterKeyCommitment: enc.h_master_hex,
    archive: {
      sha256: storedBlob.sha256,
      sizeBytes: storedBlob.sizeBytes ?? enc.archive.blob.size,
      mimeType: 'application/octet-stream',
      mirrors: [`${INDEXER_URL}/blobs/${storedBlob.sha256}`],
    },
    cover: coverSource,
    previews: previewSources,
    publishedAt: new Date().toISOString(),
  };

  const { signature_hex } = await wasmCrypto.sign(
    params.vault.identity.public_key_hex,
    params.vault.identity.secret_key_hex,
    canonicalListingBytesBrowser(body),
  );

  const signedListing = {
    body,
    creatorPublicKeyHex: params.vault.identity.public_key_hex,
    signatureHex: signature_hex,
  };
  const listingSha256 = await sha256HexBrowser(canonicalJson(signedListing));

  const catalogEntry: SellerCatalogEntry = {
    listingId,
    title: body.title,
    revision: body.revision,
    priceSats: body.priceSats,
    refundTimeoutBlocks: body.fulfillment.refundTimeoutBlocks,
    kMasterHex: enc.k_master_hex,
    hMasterHex: enc.h_master_hex,
    ciphertextSha256: storedBlob.sha256,
    sizeBytes: storedBlob.sizeBytes ?? enc.archive.blob.size,
    createdAt: body.publishedAt,
  };

  return {
    listingId,
    signedListing,
    listingSha256,
    creatorIdPrefixHex: params.vault.identity.creator_id_prefix_hex,
    catalogEntry,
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
    priceSats?: number;
    autoSpeed?: 'instant' | 'next-block';
    typicalWaitLabel?: string;
    refundTimeoutBlocks?: number;
  };
}): Promise<BrowserPreparedListing> {
  if (params.current.creatorPublicKeyHex !== params.vault.identity.public_key_hex) {
    throw new Error('This listing was signed by a different seller identity.');
  }
  const current = params.current.body;
  const nextBody: BrowserListingBody = {
    ...current,
    revision: current.revision + 1,
    status: params.status ?? current.status,
    verifiedDomain: params.vault.verifiedDomain || null,
    title: params.updates?.title?.trim() || current.title,
    subtitle: params.updates?.subtitle?.trim() ?? current.subtitle,
    description: params.updates?.description?.trim() ?? current.description,
    category: params.updates?.category ?? current.category,
    payoutAddress: params.updates?.payoutAddress?.trim() || current.payoutAddress,
    priceSats: params.updates?.priceSats ?? current.priceSats,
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
    params.vault.identity.public_key_hex,
    params.vault.identity.secret_key_hex,
    canonicalListingBytesBrowser(nextBody),
  );
  const signedListing: BrowserSignedListing = {
    body: nextBody,
    creatorPublicKeyHex: params.vault.identity.public_key_hex,
    signatureHex: signature_hex,
  };
  const listingSha256 = await sha256HexBrowser(canonicalJson(signedListing));

  const existingCatalogEntry = params.vault.catalog[nextBody.listingId];
  if (!existingCatalogEntry) {
    throw new Error(
      `Master key (K_master) for "${nextBody.listingId}" is not in this browser's Seller Vault.`,
    );
  }
  const catalogEntry: SellerCatalogEntry = {
    ...existingCatalogEntry,
    title: nextBody.title,
    revision: nextBody.revision,
    priceSats: nextBody.priceSats,
    refundTimeoutBlocks: nextBody.fulfillment.refundTimeoutBlocks,
  };

  return {
    listingId: nextBody.listingId,
    signedListing,
    listingSha256,
    creatorIdPrefixHex: params.vault.identity.creator_id_prefix_hex,
    catalogEntry,
  };
}

/**
 * Step 2 of browser-native publishing: save `K_master` into Browser Seller Vault
 * and submit the signed listing + BCH anchor tx to the storefront indexer.
 */
export async function finalizeBrowserListingSubmission(params: {
  vault: SellerVault;
  prepared: BrowserPreparedListing;
  anchorTxHex: string;
  anchorTxId?: string;
}): Promise<{ listingId: string; anchorTxId: string; approvalStatus: string }> {
  // Persist K_master locally BEFORE submitting so seller can always fulfill orders
  saveSellerVault({
    ...params.vault,
    creatorName: params.prepared.signedListing.body.creatorName,
    payoutAddress: params.prepared.signedListing.body.payoutAddress,
    catalog: {
      ...params.vault.catalog,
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
    listingId?: string;
    anchorTxId?: string;
    approvalStatus?: string;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error ?? `Storefront listing submission failed (${res.status})`);
  }
  return {
    listingId: data.listingId ?? params.prepared.listingId,
    anchorTxId: data.anchorTxId ?? params.anchorTxId ?? '',
    approvalStatus: data.approvalStatus ?? 'approved',
  };
}

/**
 * Approve & seal a buyer's purchase request entirely in the browser (zero `:4789` bridge!):
 * Generates `(t, h_t, e, pi_wrap)` in WASM, seals strictly to buyer's `ML-KEM-768` key,
 * saves `preimageTHex` in the Browser Seller Vault, and posts the opaque envelope to the mailbox.
 */
export async function approveRequestFromBrowserVault(
  vault: SellerVault,
  request: LivePurchaseRequest,
): Promise<LivePurchaseRequest> {
  const item = vault.catalog[request.listingId];
  if (!item) {
    throw new Error(
      `Master key (K_master) for "${request.listingId}" is not in this browser's Seller Vault.`,
    );
  }

  const purchaseMode = request.purchaseMode;
  const refundTimeoutBlocks =
    purchaseMode === 'instant' ? INSTANT_REFUND_TIMEOUT_BLOCKS : item.refundTimeoutBlocks;
  const proven = await wasmCrypto.proveWrap(item.kMasterHex);
  const offerId = generateUuid();
  const offerBody = {
    version: 1 as const,
    offerId,
    listingId: item.listingId,
    revision: item.revision,
    hashLockHex: proven.h_t_hex,
    wrappedKeyHex: proven.e_hex,
    piWrapHex: proven.pi_wrap_hex,
    sellerBchPubkeyHex: vault.escrowClaimKey.publicKeyHex,
    priceSats: item.priceSats,
    purchaseMode,
    refundTimeoutBlocks,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  };

  const { signature_hex: offerSig } = await wasmCrypto.sign(
    vault.identity.public_key_hex,
    vault.identity.secret_key_hex,
    canonicalOfferBytesBrowser(offerBody),
  );

  const signedOffer = {
    body: offerBody,
    creatorPublicKeyHex: vault.identity.public_key_hex,
    signatureHex: offerSig,
  };

  // Seal strictly to buyer's ML-KEM-768 encapsulation key — storefront never sees `e`
  const sealedOfferEnvelope = await wasmCrypto.sealEnvelope(
    request.buyerKemPubkeyHex,
    new TextEncoder().encode(JSON.stringify(signedOffer)),
  );

  // Persist preimage `t` locally BEFORE posting so seller can always claim!
  const session: SellerOfferSession = {
    requestId: request.requestId,
    offerId,
    listingId: item.listingId,
    buyerKemPubkeyHex: request.buyerKemPubkeyHex,
    preimageTHex: proven.preimage_t_hex,
    hashLockHex: proven.h_t_hex,
    wrappedKeyHex: proven.e_hex,
    priceSats: item.priceSats,
    refundTimeoutBlocks,
    createdAt: new Date().toISOString(),
  };
  saveSellerVault({
    ...vault,
    sessions: {
      ...vault.sessions,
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
    vault.identity.public_key_hex,
    vault.identity.secret_key_hex,
    canonicalMailboxOfferSubmissionBytesBrowser(subBody),
  );

  const res = await fetch(`${INDEXER_URL}/api/requests/${request.requestId}/offer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      body: subBody,
      sealedOfferEnvelope,
      creatorPublicKeyHex: vault.identity.public_key_hex,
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
 * Looks up `preimageTHex` in the Browser Seller Vault, signs `HashLockEscrow.claim(sellerSig, t)`
 * sweeping 100% directly to `payoutAddress`, broadcasts via `/api/chain/broadcast`, and notifies mailbox.
 */
export async function claimRequestFromBrowserVault(
  vault: SellerVault,
  request: LivePurchaseRequest,
  network: BrowserBchNetwork = 'chipnet',
): Promise<{ claimTxId: string; payoutSats: number }> {
  const session =
    vault.sessions[request.requestId] ??
    Object.values(vault.sessions).find(
      (s) => s.offerId === request.offerId || (request.hashLockHex && s.hashLockHex === request.hashLockHex),
    );
  if (!session) {
    throw new Error(
      `Preimage for request ${request.requestId.slice(0, 8)}… not found in this browser's Seller Vault.`,
    );
  }
  if (!vault.payoutAddress.trim()) {
    throw new Error('Set a BCH payout address in your Seller Vault before claiming.');
  }
  if (!request.escrowAddress || !request.buyerPubkeyHex) {
    throw new Error('Request is missing escrow address or buyer pubkey.');
  }

  // Fetch funded escrow UTXOs from stateless indexer chain helper
  const utxoRes = await fetch(
    `${INDEXER_URL}/api/chain/utxos?address=${encodeURIComponent(request.escrowAddress)}`,
  );
  if (!utxoRes.ok) {
    throw new Error(`Failed to fetch escrow UTXOs (${utxoRes.status})`);
  }
  const { utxos } = (await utxoRes.json()) as {
    utxos: Array<{ txid: string; vout: number; satoshis: number }>;
  };
  const targetUtxo =
    (request.escrowTxId ? utxos.find((u) => u.txid === request.escrowTxId) : null) ?? utxos[0];
  if (!targetUtxo) {
    throw new Error('No spendable UTXO found at escrow address (already claimed or refunded).');
  }

  // Build & Schnorr-sign CashScript claim() tx directly in the browser!
  const signed = buildSignedClaimTxBrowser({
    escrowParams: {
      buyerPubkeyHex: request.buyerPubkeyHex,
      sellerPubkeyHex: vault.escrowClaimKey.publicKeyHex,
      hashLockHex: session.hashLockHex,
      refundTimeoutBlocks: request.refundTimeoutBlocks ?? session.refundTimeoutBlocks,
      network,
    },
    escrowUtxo: targetUtxo,
    sellerPrivateKeyHex: vault.escrowClaimKey.privateKeyHex,
    preimageTHex: session.preimageTHex,
    payoutAddress: vault.payoutAddress.trim(),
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

  // Notify mailbox so waiting buyer unlocks immediately
  await fetch(`${INDEXER_URL}/api/requests/${request.requestId}/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      claimTxId: bcastData.txid,
      claimTxHex: signed.rawTxHex,
    }),
  });

  return { claimTxId: bcastData.txid, payoutSats: signed.payoutSats };
}
