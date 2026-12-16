import { createHash } from 'node:crypto';
import type {
  CreatorProfileBody,
  DirectPaymentInvoiceBody,
  ListingBody,
  MailboxClaimSubmissionBody,
  MailboxOfferSubmissionBody,
  RandomSampleSetBody,
  SellerHeartbeatBody,
  SellerListingsRequestBody,
  SellerReportReplyBody,
  WrappedOfferBody,
} from './types.js';

/** Stable deterministic JSON serialization (recursively sorted object keys). */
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

export function canonicalListingBytes(body: ListingBody): Uint8Array {
  return new TextEncoder().encode(`hashwick:listing:v1\n${canonicalJson(body)}`);
}

export function canonicalOfferBytes(body: WrappedOfferBody): Uint8Array {
  return new TextEncoder().encode(`hashwick:offer:v1\n${canonicalJson(body)}`);
}

export function canonicalDirectInvoiceBytes(body: DirectPaymentInvoiceBody): Uint8Array {
  return new TextEncoder().encode(`hashwick:direct-invoice:v1\n${canonicalJson(body)}`);
}

export function canonicalHeartbeatBytes(body: SellerHeartbeatBody): Uint8Array {
  return new TextEncoder().encode(`hashwick:heartbeat:v1\n${canonicalJson(body)}`);
}

export function canonicalSellerListingsRequestBytes(body: SellerListingsRequestBody): Uint8Array {
  return new TextEncoder().encode(`hashwick:seller-listings:v1\n${canonicalJson(body)}`);
}

export function canonicalMailboxOfferSubmissionBytes(
  body: MailboxOfferSubmissionBody,
): Uint8Array {
  return new TextEncoder().encode(`hashwick:mailbox-offer:v1\n${canonicalJson(body)}`);
}

export function canonicalMailboxClaimSubmissionBytes(
  body: MailboxClaimSubmissionBody,
): Uint8Array {
  return new TextEncoder().encode(`hashwick:mailbox-claim:v1\n${canonicalJson(body)}`);
}

export function canonicalReportReplyBytes(body: SellerReportReplyBody): Uint8Array {
  return new TextEncoder().encode(`hashwick:report-reply:v1\n${canonicalJson(body)}`);
}

export function canonicalRandomSampleSetBytes(body: RandomSampleSetBody): Uint8Array {
  return new TextEncoder().encode(`hashwick:random-samples:v1\n${canonicalJson(body)}`);
}

export function canonicalCreatorProfileBytes(body: CreatorProfileBody): Uint8Array {
  return new TextEncoder().encode(`hashwick:creator-profile:v1\n${canonicalJson(body)}`);
}

/**
 * Deterministically derive the per-listing master key `K_master` from the creator's
 * ML-DSA-65 secret key and the listing ID ("export once, sell forever").
 *
 * MUST match the browser WebCrypto implementation byte-for-byte:
 *   seed   = SHA256("hashwick:listing-seed:v1\n" || creatorSecretKeyBytes)
 *   K_master = SHA256("hashwick:listing-kmaster:v1\n" || seed || "\n" || listingId)
 */
export function deriveListingMasterKeyHex(
  creatorSecretKeyHex: string,
  listingId: string,
): string {
  const cleanSecret = creatorSecretKeyHex.trim().toLowerCase();
  if (!cleanSecret || cleanSecret.length % 2 !== 0 || !/^[0-9a-f]+$/.test(cleanSecret)) {
    throw new Error('Invalid creatorSecretKeyHex');
  }
  if (!listingId.trim()) {
    throw new Error('listingId is required');
  }
  const seed = createHash('sha256')
    .update(Buffer.from('hashwick:listing-seed:v1\n', 'utf8'))
    .update(Buffer.from(cleanSecret, 'hex'))
    .digest();
  return createHash('sha256')
    .update(Buffer.from('hashwick:listing-kmaster:v1\n', 'utf8'))
    .update(seed)
    .update(Buffer.from(`\n${listingId}`, 'utf8'))
    .digest('hex');
}

export function sha256Hex(data: Uint8Array | string): string {
  const h = createHash('sha256');
  h.update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
  return h.digest('hex');
}

/** Anchor protocol magic prefix in BCH OP_RETURN (`HWK1`). */
export const ANCHOR_MAGIC = 'HWK1';
export const ANCHOR_MAGIC_BYTES = new Uint8Array([0x48, 0x57, 0x4b, 0x31]);

/**
 * Separate storefront submission fee commitment magic (`HWKF`).
 * Uses the exact same 56-byte `(magic || creatorIdPrefix || listingSha256)` layout as `HWK1`
 * so creators can mirror an already-anchored listing onto additional fee-charging storefronts
 * without re-anchoring (`HWK1`) or risking fee front-running.
 */
export const STOREFRONT_FEE_MAGIC = 'HWKF';
export const STOREFRONT_FEE_MAGIC_BYTES = new Uint8Array([0x48, 0x57, 0x4b, 0x46]);

export interface AnchorData {
  /** First 20 bytes of creator's 32-byte ML-DSA-65 ID hash (40 hex chars). */
  creatorIdPrefixHex: string;
  /** Full 32-byte SHA-256 of canonical SignedListing JSON (64 hex chars). */
  listingSha256Hex: string;
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error(`Invalid hex string: ${hex}`);
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function encodeCommitmentOpReturnChunks(magicBytes: Uint8Array, data: AnchorData): Uint8Array[] {
  const creatorPrefix = hexToBytes(data.creatorIdPrefixHex);
  const listingHash = hexToBytes(data.listingSha256Hex);
  if (creatorPrefix.length !== 20) {
    throw new Error(`creatorIdPrefixHex must be 20 bytes, got ${creatorPrefix.length}`);
  }
  if (listingHash.length !== 32) {
    throw new Error(`listingSha256Hex must be 32 bytes, got ${listingHash.length}`);
  }
  return [magicBytes, creatorPrefix, listingHash];
}

function encodeCommitmentLockingBytecode(magicBytes: Uint8Array, data: AnchorData): Uint8Array {
  const [magic, creatorPrefix, listingHash] = encodeCommitmentOpReturnChunks(magicBytes, data);
  const out = new Uint8Array(1 + 1 + 4 + 1 + 20 + 1 + 32);
  let p = 0;
  out[p++] = 0x6a; // OP_RETURN
  out[p++] = 4;
  out.set(magic, p);
  p += 4;
  out[p++] = 20;
  out.set(creatorPrefix, p);
  p += 20;
  out[p++] = 32;
  out.set(listingHash, p);
  return out;
}

function decodeCommitmentLockingBytecode(
  magicBytes: Uint8Array,
  script: Uint8Array,
): AnchorData | null {
  if (script.length !== 60) return null;
  if (script[0] !== 0x6a) return null; // OP_RETURN
  if (script[1] !== 4) return null;
  for (let i = 0; i < 4; i++) {
    if (script[2 + i] !== magicBytes[i]) return null;
  }
  if (script[6] !== 20) return null;
  if (script[27] !== 32) return null;
  return {
    creatorIdPrefixHex: bytesToHex(script.slice(7, 27)),
    listingSha256Hex: bytesToHex(script.slice(28, 60)),
  };
}

/**
 * Encode `HWK1` anchor pushes for a BCH `OP_RETURN` output:
 *   `OP_RETURN <4B "HWK1"> <20B creatorIdPrefix> <32B listingSha256>`
 * Total OP_RETURN locking script size = 60 bytes (well within BCH's 223-byte limit).
 */
export function encodeAnchorOpReturnChunks(data: AnchorData): Uint8Array[] {
  return encodeCommitmentOpReturnChunks(ANCHOR_MAGIC_BYTES, data);
}

/** Encode raw BCH OP_RETURN locking bytecode for a `HWK1` listing anchor. */
export function encodeAnchorLockingBytecode(data: AnchorData): Uint8Array {
  return encodeCommitmentLockingBytecode(ANCHOR_MAGIC_BYTES, data);
}

/** Decode a BCH OP_RETURN locking bytecode if it is a valid `HWK1` listing anchor; else `null`. */
export function decodeAnchorLockingBytecode(script: Uint8Array): AnchorData | null {
  return decodeCommitmentLockingBytecode(ANCHOR_MAGIC_BYTES, script);
}

/** Encode `HWKF` storefront submission fee pushes for a BCH `OP_RETURN` output. */
export function encodeStorefrontFeeOpReturnChunks(data: AnchorData): Uint8Array[] {
  return encodeCommitmentOpReturnChunks(STOREFRONT_FEE_MAGIC_BYTES, data);
}

/** Encode raw BCH OP_RETURN locking bytecode for a `HWKF` storefront submission fee commitment. */
export function encodeStorefrontFeeLockingBytecode(data: AnchorData): Uint8Array {
  return encodeCommitmentLockingBytecode(STOREFRONT_FEE_MAGIC_BYTES, data);
}

/** Decode a BCH OP_RETURN locking bytecode if it is a valid `HWKF` storefront fee commitment; else `null`. */
export function decodeStorefrontFeeLockingBytecode(script: Uint8Array): AnchorData | null {
  return decodeCommitmentLockingBytecode(STOREFRONT_FEE_MAGIC_BYTES, script);
}

/**
 * Raw byte length of a Kaspa `HWK1` anchor (or `HWKF` storefront fee) payload:
 *   `magic (4B) || creatorIdPrefix (20B) || listingSha256 (32B)`.
 */
export const KASPA_ANCHOR_PAYLOAD_LENGTH = 56;

function encodeKaspaCommitmentPayload(magicBytes: Uint8Array, data: AnchorData): Uint8Array {
  const creatorPrefix = hexToBytes(data.creatorIdPrefixHex);
  const listingHash = hexToBytes(data.listingSha256Hex);
  if (creatorPrefix.length !== 20) {
    throw new Error(`creatorIdPrefixHex must be 20 bytes, got ${creatorPrefix.length}`);
  }
  if (listingHash.length !== 32) {
    throw new Error(`listingSha256Hex must be 32 bytes, got ${listingHash.length}`);
  }
  const out = new Uint8Array(KASPA_ANCHOR_PAYLOAD_LENGTH);
  out.set(magicBytes, 0);
  out.set(creatorPrefix, 4);
  out.set(listingHash, 24);
  return out;
}

function decodeKaspaCommitmentPayload(
  magicBytes: Uint8Array,
  payload: Uint8Array | string,
): AnchorData | null {
  let bytes: Uint8Array;
  if (typeof payload === 'string') {
    const clean = payload.trim().replace(/^0x/i, '');
    if (clean.length !== KASPA_ANCHOR_PAYLOAD_LENGTH * 2 || !/^[0-9a-fA-F]*$/.test(clean)) {
      return null;
    }
    bytes = hexToBytes(clean);
  } else {
    bytes = payload;
  }
  if (bytes.length !== KASPA_ANCHOR_PAYLOAD_LENGTH) return null;
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== magicBytes[i]) return null;
  }
  return {
    creatorIdPrefixHex: bytesToHex(bytes.slice(4, 24)),
    listingSha256Hex: bytesToHex(bytes.slice(24, KASPA_ANCHOR_PAYLOAD_LENGTH)),
  };
}

/**
 * Encode the same `HWK1 || creatorIdPrefix(20B) || listingSha256(32B)` layout as raw bytes for a
 * Kaspa transaction-level `payload` (no BCH `OP_RETURN` wrapper). Kaspa's payload is covered by the
 * Schnorr sighash, so signing the anchor transaction commits the seller to the listing content.
 */
export function encodeKaspaAnchorPayload(data: AnchorData): Uint8Array {
  return encodeKaspaCommitmentPayload(ANCHOR_MAGIC_BYTES, data);
}

/**
 * Decode a raw Kaspa transaction `payload` (bytes or hex) if it is a valid `HWK1` listing anchor;
 * else `null`. Truncated/malformed payloads and wrong magic are rejected.
 */
export function decodeKaspaAnchorPayload(payload: Uint8Array | string): AnchorData | null {
  return decodeKaspaCommitmentPayload(ANCHOR_MAGIC_BYTES, payload);
}

/** Encode a Kaspa `HWKF` storefront submission fee transaction payload. */
export function encodeKaspaStorefrontFeePayload(data: AnchorData): Uint8Array {
  return encodeKaspaCommitmentPayload(STOREFRONT_FEE_MAGIC_BYTES, data);
}

/** Decode a raw Kaspa transaction `payload` (bytes or hex) if it is a valid `HWKF` storefront fee commitment. */
export function decodeKaspaStorefrontFeePayload(payload: Uint8Array | string): AnchorData | null {
  return decodeKaspaCommitmentPayload(STOREFRONT_FEE_MAGIC_BYTES, payload);
}
