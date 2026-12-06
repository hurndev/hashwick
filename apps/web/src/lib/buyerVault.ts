// Browser-native self-custodial buyer vault, secp256k1 key derivation, and swap recovery store.
// Zero external dependencies; keys stay in browser localStorage and portable JSON recovery receipts.

import type { LiveSignedDirectInvoice, LiveSignedWrappedOffer } from './checkoutTypes';

const VAULT_STORAGE_KEY = 'hashwick.buyer.vault.v1';

// secp256k1 domain parameters
const SECP_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP_GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const SECP_GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

interface Point {
  x: bigint;
  y: bigint;
}

function mod(a: bigint, m: bigint): bigint {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modInv(a: bigint, m: bigint): bigint {
  let lm = 1n;
  let hm = 0n;
  let low = mod(a, m);
  let high = m;
  while (low > 1n) {
    const r = high / low;
    const nm = hm - lm * r;
    const nw = high - low * r;
    hm = lm;
    high = low;
    lm = nm;
    low = nw;
  }
  return mod(lm, m);
}

function pointAdd(p1: Point | null, p2: Point | null): Point | null {
  if (!p1) return p2;
  if (!p2) return p1;
  if (p1.x === p2.x) {
    if (p1.y !== p2.y) return null;
    const s = mod(3n * p1.x * p1.x * modInv(2n * p1.y, SECP_P), SECP_P);
    const x3 = mod(s * s - 2n * p1.x, SECP_P);
    const y3 = mod(s * (p1.x - x3) - p1.y, SECP_P);
    return { x: x3, y: y3 };
  }
  const s = mod((p2.y - p1.y) * modInv(p2.x - p1.x, SECP_P), SECP_P);
  const x3 = mod(s * s - p1.x - p2.x, SECP_P);
  const y3 = mod(s * (p1.x - x3) - p1.y, SECP_P);
  return { x: x3, y: y3 };
}

function pointMul(k: bigint, pt: Point = { x: SECP_GX, y: SECP_GY }): Point {
  let scalar = mod(k, SECP_N);
  if (scalar === 0n) throw new Error('Invalid zero secp256k1 scalar');
  let result: Point | null = null;
  let addend: Point | null = pt;
  while (scalar > 0n) {
    if ((scalar & 1n) === 1n) {
      result = pointAdd(result, addend);
    }
    addend = pointAdd(addend, addend);
    scalar >>= 1n;
  }
  if (!result) throw new Error('Point at infinity');
  return result;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bigIntToHex32(v: bigint): string {
  return mod(v, SECP_P).toString(16).padStart(64, '0');
}

/** Derive 33-byte compressed secp256k1 public key hex from 32-byte private key hex. */
export function deriveCompressedPubkeyHex(privateKeyHex: string): string {
  const d = BigInt(`0x${privateKeyHex}`);
  const pt = pointMul(d);
  const prefix = (pt.y & 1n) === 0n ? '02' : '03';
  return prefix + bigIntToHex32(pt.x);
}

/** Sign a UTF-8 payload with the buyer's ephemeral secp256k1 key (deterministic ECDSA compact 64-byte hex). */
export async function signProofOfPurchaseMessage(
  privateKeyHex: string,
  message: string,
): Promise<string> {
  const msgBytes = new TextEncoder().encode(message);
  const msgDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', msgBytes));
  const z = BigInt(`0x${bytesToHex(msgDigest)}`);
  const d = BigInt(`0x${privateKeyHex}`);

  // Deterministic nonce k = SHA256(priv || msgDigest) mod N
  const privBytes = hexToBytes(privateKeyHex);
  const nonceInput = new Uint8Array(privBytes.length + msgDigest.length);
  nonceInput.set(privBytes, 0);
  nonceInput.set(msgDigest, privBytes.length);
  const kDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', nonceInput));
  const k = mod(BigInt(`0x${bytesToHex(kDigest)}`), SECP_N - 1n) + 1n;

  const R = pointMul(k);
  const r = mod(R.x, SECP_N);
  let s = mod(modInv(k, SECP_N) * (z + r * d), SECP_N);
  // Enforce low-S canonical form (BCH standard)
  if (s > SECP_N / 2n) {
    s = SECP_N - s;
  }
  return r.toString(16).padStart(64, '0') + s.toString(16).padStart(64, '0');
}

/** Deterministically derive an ephemeral per-swap buyer keypair from the browser vault seed. */
export async function deriveBuyerSwapKeypair(
  seedHex: string,
  offerId: string,
): Promise<{ privateKeyHex: string; publicKeyHex: string }> {
  const domain = new TextEncoder().encode('hashwick:bch:buyer-ephemeral:v1');
  const seedBytes = hexToBytes(seedHex);
  const offerBytes = new TextEncoder().encode(offerId);
  const combined = new Uint8Array(domain.length + seedBytes.length + offerBytes.length);
  combined.set(domain, 0);
  combined.set(seedBytes, domain.length);
  combined.set(offerBytes, domain.length + seedBytes.length);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', combined));
  // Ensure scalar is in [1, SECP_N - 1]
  const scalar = mod(BigInt(`0x${bytesToHex(digest)}`), SECP_N - 1n) + 1n;
  const privateKeyHex = scalar.toString(16).padStart(64, '0');
  const publicKeyHex = deriveCompressedPubkeyHex(privateKeyHex);
  return { privateKeyHex, publicKeyHex };
}

export type BuyerSwapStatus =
  | 'requested'
  | 'funding'
  | 'waiting_confirm'
  | 'settling'
  | 'unlocked'
  | 'refunded';

export interface StoredBuyerSwap {
  id: string;
  listingId: string;
  listingTitle: string;
  creatorName: string;
  creatorId?: string;
  category: string;
  /** Number of copies/licenses purchased (default 1). */
  quantity?: number;
  /** Settlement path: atomic escrow (default) or direct extra-copy invoice. */
  settlement?: 'escrow' | 'direct';
  priceSats: number;
  priceBch: number;
  fulfillmentKind: 'instant' | 'next-block' | 'manual';
  requestId?: string;
  buyerKemEncapsKeyHex?: string;
  buyerKemDecapsKeyHex?: string;
  sellerKemPubkeyHex?: string;
  cancelTokenHex?: string;
  offerId: string;
  /** Creator-signed wrapped offer kept locally for dispute-only PoP disclosure. */
  signedOffer?: LiveSignedWrappedOffer;
  /** Creator-signed direct invoice for extra-copy purchases. */
  signedInvoice?: LiveSignedDirectInvoice;
  /** Unwrapped K_master saved locally once unlocked so `.hashwick-receipt` is self-contained. */
  kMasterHex?: string;
  orderId?: string;
  daemonEndpoint: string | null;
  escrowAddress: string;
  buyerPrivKeyHex: string;
  buyerPubKeyHex: string;
  sellerPubKeyHex: string;
  hashLockHex: string;
  wrappedKeyHex: string;
  hMasterHex: string;
  refundTimeoutBlocks: number;
  ciphertextUrl: string;
  ciphertextSha256: string;
  fileSize: string;
  formatSummary: string;
  fundTxId?: string;
  fundVout?: number;
  claimTxId?: string;
  preimageTHex?: string;
  refundTxId?: string;
  status: BuyerSwapStatus;
  lastNote?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BuyerVault {
  version: 1;
  seedHex: string;
  defaultRefundAddress: string;
  swaps: StoredBuyerSwap[];
}

function generateRandomSeedHex(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export function loadBuyerVault(): BuyerVault {
  try {
    const raw = window.localStorage.getItem(VAULT_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<BuyerVault>;
      if (parsed.version === 1 && typeof parsed.seedHex === 'string' && parsed.seedHex.length === 64) {
        return {
          version: 1,
          seedHex: parsed.seedHex,
          defaultRefundAddress: parsed.defaultRefundAddress ?? '',
          swaps: Array.isArray(parsed.swaps) ? parsed.swaps : [],
        };
      }
    }
  } catch {
    // ignore storage errors
  }
  const fresh: BuyerVault = {
    version: 1,
    seedHex: generateRandomSeedHex(),
    defaultRefundAddress: '',
    swaps: [],
  };
  saveBuyerVault(fresh);
  return fresh;
}

export function saveBuyerVault(vault: BuyerVault): void {
  try {
    window.localStorage.setItem(VAULT_STORAGE_KEY, JSON.stringify(vault));
  } catch {
    // ignore quota errors
  }
}

export function setDefaultRefundAddress(address: string): BuyerVault {
  const vault = loadBuyerVault();
  vault.defaultRefundAddress = address.trim();
  saveBuyerVault(vault);
  return vault;
}

export function upsertBuyerSwap(swap: StoredBuyerSwap): BuyerVault {
  const vault = loadBuyerVault();
  const idx = vault.swaps.findIndex((s) => s.id === swap.id);
  const next: StoredBuyerSwap = {
    ...swap,
    updatedAt: new Date().toISOString(),
  };
  if (idx >= 0) {
    vault.swaps[idx] = next;
  } else {
    vault.swaps.unshift(next);
  }
  // Keep newest 50 swaps
  vault.swaps = vault.swaps.slice(0, 50);
  saveBuyerVault(vault);
  return vault;
}

export function removeBuyerSwap(id: string): BuyerVault {
  const vault = loadBuyerVault();
  vault.swaps = vault.swaps.filter((s) => s.id !== id);
  saveBuyerVault(vault);
  return vault;
}

export interface PortableHashwickReceipt {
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
  signedOffer?: LiveSignedWrappedOffer;
  signedInvoice?: LiveSignedDirectInvoice;
  createdAt: string;
  /** Optional embedded swap recovery details for full vault restoration. */
  swap?: StoredBuyerSwap;
}

/** Export a unified `.hashwick-receipt` JSON covering both escrow and direct extra-copy purchases. */
export function exportHashwickReceiptJson(swap: StoredBuyerSwap): string {
  const quantity = Math.max(1, swap.quantity ?? 1);
  const receipt: PortableHashwickReceipt = {
    schema: 'hashwick.receipt.v1',
    settlement: swap.settlement ?? (swap.signedInvoice ? 'direct' : 'escrow'),
    listingId: swap.listingId,
    listingTitle: swap.listingTitle,
    creatorId: swap.creatorId ?? '',
    creatorName: swap.creatorName,
    quantity,
    unitPriceSats: Math.round(swap.priceSats / quantity),
    amountSats: swap.priceSats,
    txid: swap.fundTxId ?? swap.claimTxId ?? '',
    vout: swap.fundVout ?? 0,
    ...(swap.kMasterHex ? { kMasterHex: swap.kMasterHex } : {}),
    hMasterHex: swap.hMasterHex,
    mirrors: swap.ciphertextUrl ? [swap.ciphertextUrl] : [],
    ...(swap.signedOffer ? { signedOffer: swap.signedOffer } : {}),
    ...(swap.signedInvoice ? { signedInvoice: swap.signedInvoice } : {}),
    createdAt: swap.createdAt,
    swap,
  };
  return JSON.stringify(receipt, null, 2);
}

export function exportRecoveryReceiptJson(swap: StoredBuyerSwap): string {
  return exportHashwickReceiptJson(swap);
}

export function importRecoveryReceiptJson(rawText: string): StoredBuyerSwap {
  const parsed = JSON.parse(rawText) as {
    schema?: string;
    swap?: StoredBuyerSwap;
  } & Partial<PortableHashwickReceipt>;
  const swap = parsed.swap ?? (parsed as unknown as StoredBuyerSwap);
  if (parsed.schema === 'hashwick.receipt.v1' && !parsed.swap && parsed.listingId) {
    const imported: StoredBuyerSwap = {
      id: parsed.txid || `${parsed.listingId}-${Date.now()}`,
      listingId: parsed.listingId,
      listingTitle: parsed.listingTitle || parsed.listingId,
      creatorId: parsed.creatorId,
      creatorName: parsed.creatorName || 'Creator',
      category: 'Other',
      quantity: parsed.quantity ?? 1,
      settlement: parsed.settlement ?? 'escrow',
      priceSats: parsed.amountSats ?? 0,
      priceBch: Number(((parsed.amountSats ?? 0) / 1e8).toFixed(8)),
      fulfillmentKind: 'manual',
      offerId: parsed.signedOffer?.body.offerId ?? parsed.signedInvoice?.body.invoiceId ?? '',
      signedOffer: parsed.signedOffer,
      signedInvoice: parsed.signedInvoice,
      kMasterHex: parsed.kMasterHex,
      daemonEndpoint: null,
      escrowAddress: '',
      buyerPrivKeyHex: '',
      buyerPubKeyHex: '',
      sellerPubKeyHex: parsed.signedOffer?.body.sellerBchPubkeyHex ?? '',
      hashLockHex: parsed.signedOffer?.body.hashLockHex ?? '',
      wrappedKeyHex: parsed.signedOffer?.body.wrappedKeyHex ?? '',
      hMasterHex: parsed.hMasterHex ?? '',
      refundTimeoutBlocks: parsed.signedOffer?.body.refundTimeoutBlocks ?? 0,
      ciphertextUrl: parsed.mirrors?.[0] ?? '',
      ciphertextSha256: '',
      fileSize: '',
      formatSummary: '',
      fundTxId: parsed.txid,
      fundVout: parsed.vout ?? 0,
      status: parsed.kMasterHex || parsed.settlement === 'direct' ? 'unlocked' : 'settling',
      createdAt: parsed.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    upsertBuyerSwap(imported);
    return imported;
  }
  if (
    !swap?.listingId ||
    (swap.settlement !== 'direct' &&
      (!swap?.escrowAddress || !swap?.hashLockHex || !swap?.buyerPrivKeyHex || !swap?.sellerPubKeyHex))
  ) {
    throw new Error('Invalid Hashwick receipt or recovery file');
  }
  const normalized: StoredBuyerSwap = {
    ...swap,
    id: swap.id || swap.offerId || `${swap.listingId}-${Date.now()}`,
    updatedAt: new Date().toISOString(),
  };
  upsertBuyerSwap(normalized);
  return normalized;
}
