// Browser-native self-custodial buyer vault, secp256k1 key derivation, and swap recovery store.
// Zero external dependencies; keys stay in browser localStorage and portable JSON recovery receipts.

import {
  decodeBip39Mnemonic,
  deriveSeedFromBip39Mnemonic,
  generateBip39Mnemonic,
} from '@bitauth/libauth';
import type { LiveSignedDirectInvoice, LiveSignedWrappedOffer } from './checkoutTypes';
import {
  getActiveChain,
  getActiveNetwork,
  type HashwickChain,
  type HashwickNetwork,
} from './chainConfig';
import { INDEXER_URL } from './liveApi';

const LEGACY_VAULT_STORAGE_KEY = 'hashwick.buyer.vault.v1';

/** Chain+network-scoped localStorage key so BCH and Kaspa buyer vaults can never collide. */
export function buyerVaultStorageKey(
  chain: HashwickChain = getActiveChain(),
  network: HashwickNetwork = getActiveNetwork(),
): string {
  return `${LEGACY_VAULT_STORAGE_KEY}:${chain}:${network}`;
}

function isKaspaAddr(value: string | undefined | null): boolean {
  const trimmed = value?.trim().toLowerCase() ?? '';
  return (
    trimmed.startsWith('kaspa:') ||
    trimmed.startsWith('kaspatest:') ||
    trimmed.startsWith('kaspasim:') ||
    trimmed.startsWith('kaspadev:')
  );
}

function isBchAddr(value: string | undefined | null): boolean {
  const trimmed = value?.trim().toLowerCase() ?? '';
  return (
    trimmed.startsWith('bitcoincash:') ||
    trimmed.startsWith('bchtest:') ||
    trimmed.startsWith('bchreg:')
  );
}

function isLegacyBuyerVaultCompatibleWithChain(
  parsed: Partial<BuyerVault>,
  chain: HashwickChain,
): boolean {
  const checkIncompatible = chain === 'bch' ? isKaspaAddr : isBchAddr;
  if (checkIncompatible(parsed.defaultRefundAddress)) {
    return false;
  }
  const swaps = Array.isArray(parsed.swaps) ? parsed.swaps : [];
  if (swaps.length > 0) {
    const checkCompatible = chain === 'bch' ? isBchAddr : isKaspaAddr;
    const hasIncompatibleSwap = swaps.some((swap) => checkIncompatible(swap.escrowAddress));
    const hasCompatibleSwap = swaps.some((swap) => checkCompatible(swap.escrowAddress));
    if (hasIncompatibleSwap && !hasCompatibleSwap) {
      return false;
    }
  }
  return true;
}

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
  /** Optional 20-byte P2PKH hash160 for HashLockEscrowV2 trustless surplus refund (undefined on v1 swaps). */
  buyerChangePkhHex?: string;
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
  /** Optional 12-word BIP39 mnemonic that deterministically derives `seedHex` and blind library sync keys. */
  mnemonic?: string;
  defaultRefundAddress: string;
  swaps: StoredBuyerSwap[];
}

function generateRandomSeedHex(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export function loadBuyerVault(
  chain: HashwickChain = getActiveChain(),
  network: HashwickNetwork = getActiveNetwork(),
): BuyerVault {
  try {
    const scopedKey = buyerVaultStorageKey(chain, network);
    let raw = window.localStorage.getItem(scopedKey);
    let migratedFromLegacy = false;
    if (!raw) {
      const legacyRaw = window.localStorage.getItem(LEGACY_VAULT_STORAGE_KEY);
      if (legacyRaw) {
        const legacyParsed = JSON.parse(legacyRaw) as Partial<BuyerVault>;
        if (isLegacyBuyerVaultCompatibleWithChain(legacyParsed, chain)) {
          raw = legacyRaw;
          migratedFromLegacy = true;
        }
      }
    }
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<BuyerVault>;
      if (parsed.version === 1 && typeof parsed.seedHex === 'string' && parsed.seedHex.length === 64) {
        const normalized: BuyerVault = {
          version: 1,
          seedHex: parsed.seedHex,
          ...(typeof parsed.mnemonic === 'string' && parsed.mnemonic.trim()
            ? { mnemonic: parsed.mnemonic.trim() }
            : {}),
          defaultRefundAddress: parsed.defaultRefundAddress ?? '',
          swaps: Array.isArray(parsed.swaps) ? parsed.swaps : [],
        };
        if (migratedFromLegacy) {
          saveBuyerVault(normalized, chain, network);
        }
        return normalized;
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
  saveBuyerVault(fresh, chain, network);
  return fresh;
}

export function saveBuyerVault(
  vault: BuyerVault,
  chain: HashwickChain = getActiveChain(),
  network: HashwickNetwork = getActiveNetwork(),
): void {
  try {
    window.localStorage.setItem(buyerVaultStorageKey(chain, network), JSON.stringify(vault));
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
  /** Self-describing chain context (present on cross-client receipts). */
  chain?: HashwickChain;
  network?: HashwickNetwork;
  storefrontUrl?: string;
  kMasterHex?: string;
  hMasterHex: string;
  mirrors: string[];
  signedOffer?: LiveSignedWrappedOffer;
  signedInvoice?: LiveSignedDirectInvoice;
  createdAt: string;
  /** Canonical `hashwick.swap.v1` backup (the Rust clients' recovery payload). */
  swapV1?: PortableSwapV1;
  /** Optional embedded swap recovery details for full vault restoration. */
  swap?: StoredBuyerSwap;
}

/**
 * Canonical `hashwick.swap.v1` backup, the recovery payload the desktop/CLI clients
 * persist and embed in receipts. Field names match the Rust protocol type exactly.
 */
export interface PortableSwapV1 {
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
  signedOffer?: LiveSignedWrappedOffer | null;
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

/** Build the canonical `hashwick.swap.v1` recovery payload from a web swap record. */
function buildSwapV1(swap: StoredBuyerSwap): PortableSwapV1 {
  return {
    schema: 'hashwick.swap.v1',
    storefrontUrl: INDEXER_URL,
    chain: getActiveChain(),
    network: getActiveNetwork(),
    requestId: swap.requestId ?? swap.id,
    listingId: swap.listingId,
    creatorId: swap.creatorId ?? '',
    listingTitle: swap.listingTitle,
    masterKeyCommitment: swap.hMasterHex,
    buyerKemPubkeyHex: swap.buyerKemEncapsKeyHex ?? '',
    buyerKemSecretKeyHex: swap.buyerKemDecapsKeyHex ?? '',
    buyerEscrowPrivateKeyHex: swap.buyerPrivKeyHex,
    buyerEscrowPubkeyHex: swap.buyerPubKeyHex,
    cancelTokenHex: swap.cancelTokenHex ?? null,
    signedOffer: swap.signedOffer ?? null,
    escrowAddress: swap.escrowAddress || null,
    escrowTxId: swap.fundTxId ?? null,
    escrowVout: swap.fundVout ?? null,
    amountSats: swap.priceSats,
    refundTimeoutBlocks: swap.refundTimeoutBlocks,
    buyerChangePkhHex: swap.buyerChangePkhHex ?? null,
    claimTxId: swap.claimTxId ?? null,
    preimageTHex: swap.preimageTHex ?? null,
    kMasterHex: swap.kMasterHex ?? null,
    createdAt: swap.createdAt,
    updatedAt: swap.updatedAt,
  };
}

/** Export a unified `.hashwick-receipt` JSON covering both escrow and direct extra-copy purchases. */
export function exportHashwickReceiptJson(swap: StoredBuyerSwap): string {
  const quantity = Math.max(1, swap.quantity ?? 1);
  const settlement = swap.settlement ?? (swap.signedInvoice ? 'direct' : 'escrow');
  const swapV1 = settlement === 'escrow' ? buildSwapV1(swap) : undefined;
  const receipt: PortableHashwickReceipt = {
    schema: 'hashwick.receipt.v1',
    settlement,
    listingId: swap.listingId,
    listingTitle: swap.listingTitle,
    creatorId: swap.creatorId ?? '',
    creatorName: swap.creatorName,
    quantity,
    unitPriceSats: Math.round(swap.priceSats / quantity),
    amountSats: swap.priceSats,
    txid: swap.fundTxId ?? swap.claimTxId ?? '',
    vout: swap.fundVout ?? 0,
    chain: getActiveChain(),
    network: getActiveNetwork(),
    storefrontUrl: INDEXER_URL,
    ...(swap.kMasterHex ? { kMasterHex: swap.kMasterHex } : {}),
    hMasterHex: swap.hMasterHex,
    mirrors: swap.ciphertextUrl ? [swap.ciphertextUrl] : [],
    ...(swap.signedOffer ? { signedOffer: swap.signedOffer } : {}),
    ...(swap.signedInvoice ? { signedInvoice: swap.signedInvoice } : {}),
    createdAt: swap.createdAt,
    ...(swapV1 ? { swapV1 } : {}),
    swap,
  };
  return JSON.stringify(receipt, null, 2);
}

export function exportRecoveryReceiptJson(swap: StoredBuyerSwap): string {
  return exportHashwickReceiptJson(swap);
}

function chainContextLabel(chain: HashwickChain, network?: HashwickNetwork): string {
  const chainLabel = chain === 'kaspa' ? 'Kaspa (KAS)' : 'Bitcoin Cash (BCH)';
  return network ? `${chainLabel} · ${network}` : chainLabel;
}

/**
 * Reject receipts minted for a different blockchain/network than this
 * storefront's: buyer vaults are chain-scoped, so importing another chain's
 * receipt would strand the swap where no chain helper can service it.
 * Receipts predating chain context (no header fields and no swapV1) carry
 * nothing to check against and keep the legacy import path.
 */
function assertReceiptChainMatches(parsed: {
  chain?: HashwickChain;
  network?: HashwickNetwork;
  swapV1?: PortableSwapV1;
}): void {
  const expectedChain = getActiveChain();
  const expectedNetwork = getActiveNetwork();
  const header = parsed.chain
    ? { chain: parsed.chain, network: parsed.network }
    : null;
  const embedded = parsed.swapV1
    ? { chain: parsed.swapV1.chain, network: parsed.swapV1.network }
    : null;
  if (
    header &&
    embedded &&
    (header.chain !== embedded.chain ||
      (header.network && embedded.network && header.network !== embedded.network))
  ) {
    throw new Error('Invalid Hashwick receipt: header and embedded swap disagree on chain.');
  }
  for (const candidate of [embedded, header]) {
    if (!candidate) continue;
    if (
      candidate.chain !== expectedChain ||
      (candidate.network && candidate.network !== expectedNetwork)
    ) {
      throw new Error(
        `This receipt is for ${chainContextLabel(candidate.chain, candidate.network)}, but this storefront is ${chainContextLabel(expectedChain, expectedNetwork)}. Open the matching storefront to import it.`,
      );
    }
  }
}

export function importRecoveryReceiptJson(rawText: string): StoredBuyerSwap {
  const parsed = JSON.parse(rawText) as {
    schema?: string;
    swap?: StoredBuyerSwap;
    swapV1?: PortableSwapV1;
  } & Partial<PortableHashwickReceipt>;
  assertReceiptChainMatches(parsed);
  const swap = parsed.swap ?? (parsed as unknown as StoredBuyerSwap);
  if (parsed.schema === 'hashwick.receipt.v1' && !parsed.swap && parsed.swapV1 && parsed.listingId) {
    // The branch guards above prove the receipt shape; assert it for the mapper.
    const imported = storedBuyerSwapFromSwapV1(parsed as PortableHashwickReceipt);
    upsertBuyerSwap(imported);
    return imported;
  }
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

/** Restore a full swap record from a desktop/CLI receipt's canonical `swapV1` payload. */
function storedBuyerSwapFromSwapV1(receipt: PortableHashwickReceipt): StoredBuyerSwap {
  const v1 = receipt.swapV1 as PortableSwapV1;
  const offer = v1.signedOffer ?? undefined;
  const kMasterHex = v1.kMasterHex ?? receipt.kMasterHex;
  const amountSats = receipt.amountSats ?? v1.amountSats ?? 0;
  const imported: StoredBuyerSwap = {
    id: v1.requestId || receipt.txid || `${receipt.listingId}-${Date.now()}`,
    listingId: receipt.listingId,
    listingTitle: receipt.listingTitle || v1.listingTitle,
    creatorName: receipt.creatorName || 'Creator',
    creatorId: receipt.creatorId || v1.creatorId,
    category: 'Other',
    quantity: receipt.quantity ?? 1,
    settlement: 'escrow',
    priceSats: amountSats,
    priceBch: Number((amountSats / 1e8).toFixed(8)),
    fulfillmentKind: offer?.body.purchaseMode === 'instant' ? 'instant' : 'manual',
    requestId: v1.requestId,
    buyerKemEncapsKeyHex: v1.buyerKemPubkeyHex || undefined,
    buyerKemDecapsKeyHex: v1.buyerKemSecretKeyHex || undefined,
    cancelTokenHex: v1.cancelTokenHex ?? undefined,
    offerId: offer?.body.offerId ?? '',
    signedOffer: offer,
    kMasterHex,
    daemonEndpoint: null,
    escrowAddress: v1.escrowAddress ?? '',
    buyerPrivKeyHex: v1.buyerEscrowPrivateKeyHex,
    buyerPubKeyHex: v1.buyerEscrowPubkeyHex,
    buyerChangePkhHex: v1.buyerChangePkhHex ?? undefined,
    sellerPubKeyHex: offer?.body.sellerBchPubkeyHex ?? '',
    hashLockHex: offer?.body.hashLockHex ?? '',
    wrappedKeyHex: offer?.body.wrappedKeyHex ?? '',
    hMasterHex: v1.masterKeyCommitment ?? receipt.hMasterHex ?? '',
    refundTimeoutBlocks: v1.refundTimeoutBlocks ?? 0,
    ciphertextUrl: receipt.mirrors?.[0] ?? '',
    ciphertextSha256: '',
    fileSize: '',
    formatSummary: '',
    fundTxId: v1.escrowTxId ?? receipt.txid,
    fundVout: v1.escrowVout ?? receipt.vout ?? 0,
    claimTxId: v1.claimTxId ?? undefined,
    preimageTHex: v1.preimageTHex ?? undefined,
    status: kMasterHex ? 'unlocked' : 'settling',
    createdAt: receipt.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  return imported;
}

const RECEIPT_PBKDF2_ITERATIONS = 250_000;

async function derivePassphraseAesKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  const saltCopy = new Uint8Array(salt.byteLength);
  saltCopy.set(salt);
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltCopy,
      iterations: RECEIPT_PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Export a `.hashwick-receipt` JSON file, optionally encrypted with a user passphrase
 * using PBKDF2-SHA256 (250k iterations) + AES-256-GCM.
 */
export async function exportHashwickReceiptAsync(
  swap: StoredBuyerSwap,
  passphrase?: string,
): Promise<string> {
  const plainJson = exportHashwickReceiptJson(swap);
  if (!passphrase?.trim()) return plainJson;

  const salt = new Uint8Array(16);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(salt);
  crypto.getRandomValues(iv);
  const key = await derivePassphraseAesKey(passphrase, salt);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      new TextEncoder().encode(plainJson),
    ),
  );
  return JSON.stringify(
    {
      schema: 'hashwick.receipt.encrypted.v1',
      kdf: 'PBKDF2-SHA256',
      iterations: RECEIPT_PBKDF2_ITERATIONS,
      saltHex: bytesToHex(salt),
      ivHex: bytesToHex(iv),
      ciphertextHex: bytesToHex(ct),
    },
    null,
    2,
  );
}

/**
 * Import a plain OR passphrase-encrypted `.hashwick-receipt` file.
 * Throws `Error('PASSPHRASE_REQUIRED')` if encrypted and no passphrase was provided.
 */
export async function importHashwickReceiptAsync(
  rawText: string,
  passphrase?: string,
): Promise<StoredBuyerSwap> {
  const parsed = JSON.parse(rawText) as {
    schema?: string;
    saltHex?: string;
    ivHex?: string;
    ciphertextHex?: string;
  };
  if (parsed.schema === 'hashwick.receipt.encrypted.v1') {
    if (!passphrase?.trim()) {
      throw new Error('PASSPHRASE_REQUIRED');
    }
    if (!parsed.saltHex || !parsed.ivHex || !parsed.ciphertextHex) {
      throw new Error('Encrypted receipt is malformed.');
    }
    const salt = hexToBytes(parsed.saltHex);
    const iv = hexToBytes(parsed.ivHex);
    const ivCopy = new Uint8Array(iv.byteLength);
    ivCopy.set(iv);
    const ct = hexToBytes(parsed.ciphertextHex);
    const ctCopy = new Uint8Array(ct.byteLength);
    ctCopy.set(ct);
    const key = await derivePassphraseAesKey(passphrase, salt);
    try {
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ivCopy }, key, ctCopy);
      return importRecoveryReceiptJson(new TextDecoder().decode(pt));
    } catch {
      throw new Error('Incorrect passphrase or corrupted encrypted receipt.');
    }
  }
  return importRecoveryReceiptJson(rawText);
}

const BUYER_BACKUP_SCHEMA = 'hashwick.buyer-backup.v1';
const ENCRYPTED_BUYER_BACKUP_SCHEMA = 'hashwick.buyer-backup.encrypted.v1';

/** Export the complete purchase vault as one password-encrypted downloadable file. */
export async function exportBuyerVaultBackupAsync(
  passphrase: string,
): Promise<{ payload: string; swapCount: number }> {
  if (!passphrase.trim()) throw new Error('Choose a password for the backup.');
  const vault = loadBuyerVault();
  const plaintext = new TextEncoder().encode(
    JSON.stringify({ schema: BUYER_BACKUP_SCHEMA, vault }),
  );
  const salt = new Uint8Array(16);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(salt);
  crypto.getRandomValues(iv);
  const key = await derivePassphraseAesKey(passphrase, salt);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext),
  );
  return {
    payload: JSON.stringify(
      {
        schema: ENCRYPTED_BUYER_BACKUP_SCHEMA,
        kdf: 'PBKDF2-SHA256',
        iterations: RECEIPT_PBKDF2_ITERATIONS,
        saltHex: bytesToHex(salt),
        ivHex: bytesToHex(iv),
        ciphertextHex: bytesToHex(ciphertext),
      },
      null,
      2,
    ),
    swapCount: vault.swaps.length,
  };
}

/** Decrypt and merge a whole-vault backup without deleting purchases already on this device. */
export async function importBuyerVaultBackupAsync(
  rawText: string,
  passphrase: string,
): Promise<{ vault: BuyerVault; importedCount: number }> {
  if (!passphrase.trim()) throw new Error('Enter the password used for this backup.');
  let envelope: {
    schema?: string;
    saltHex?: string;
    ivHex?: string;
    ciphertextHex?: string;
  };
  try {
    envelope = JSON.parse(rawText) as typeof envelope;
  } catch {
    throw new Error('This is not a valid Hashwick purchase backup.');
  }
  if (
    envelope.schema !== ENCRYPTED_BUYER_BACKUP_SCHEMA ||
    !envelope.saltHex ||
    !envelope.ivHex ||
    !envelope.ciphertextHex
  ) {
    throw new Error('This is not a valid encrypted Hashwick purchase backup.');
  }

  let backup: { schema?: string; vault?: BuyerVault };
  try {
    const key = await derivePassphraseAesKey(passphrase, hexToBytes(envelope.saltHex));
    const iv = hexToBytes(envelope.ivHex);
    const ciphertext = hexToBytes(envelope.ciphertextHex);
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(iv) },
      key,
      new Uint8Array(ciphertext),
    );
    backup = JSON.parse(new TextDecoder().decode(plaintext)) as typeof backup;
  } catch {
    throw new Error('Incorrect password or corrupted purchase backup.');
  }

  const restored = backup.vault;
  if (
    backup.schema !== BUYER_BACKUP_SCHEMA ||
    restored?.version !== 1 ||
    !/^[0-9a-f]{64}$/i.test(restored.seedHex) ||
    !Array.isArray(restored.swaps) ||
    restored.swaps.some(
      (swap) =>
        !swap ||
        typeof swap.id !== 'string' ||
        typeof swap.listingId !== 'string' ||
        typeof swap.status !== 'string',
    )
  ) {
    throw new Error('The purchase backup is malformed.');
  }

  const current = loadBuyerVault();
  const currentIds = new Set(current.swaps.map((swap) => swap.id));
  const byId = new Map<string, StoredBuyerSwap>();
  for (const swap of [...restored.swaps, ...current.swaps]) {
    const previous = byId.get(swap.id);
    if (!previous || Date.parse(swap.updatedAt) > Date.parse(previous.updatedAt)) {
      byId.set(swap.id, swap);
    }
  }
  const merged: BuyerVault = {
    version: 1,
    seedHex: restored.seedHex,
    ...(restored.mnemonic ? { mnemonic: restored.mnemonic } : {}),
    defaultRefundAddress: current.defaultRefundAddress || restored.defaultRefundAddress || '',
    swaps: [...byId.values()]
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, 50),
  };
  saveBuyerVault(merged);
  return {
    vault: merged,
    importedCount: restored.swaps.filter((swap) => !currentIds.has(swap.id)).length,
  };
}

async function sha256Bytes(parts: Uint8Array[]): Promise<Uint8Array> {
  let total = 0;
  for (const p of parts) total += p.length;
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    buf.set(p, offset);
    offset += p.length;
  }
  return new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
}

async function deriveSeedHexFromMnemonic(mnemonic: string): Promise<string> {
  const normalized = mnemonic.trim().toLowerCase().replace(/\s+/g, ' ');
  const decoded = decodeBip39Mnemonic(normalized);
  if (typeof decoded === 'string') {
    throw new Error('Invalid 12-word BIP39 recovery phrase. Check spelling and word order.');
  }
  const bip39Seed = deriveSeedFromBip39Mnemonic(normalized);
  const hash = await sha256Bytes([
    new TextEncoder().encode('hashwick:buyer-seed:v1'),
    bip39Seed,
  ]);
  return bytesToHex(hash);
}

/** Generate and persist a standard 12-word BIP39 recovery seed for the buyer vault. */
export async function generateBuyerRecoveryMnemonic(): Promise<BuyerVault> {
  const vault = loadBuyerVault();
  const mnemonic = generateBip39Mnemonic();
  const seedHex = await deriveSeedHexFromMnemonic(mnemonic);
  const next: BuyerVault = {
    ...vault,
    mnemonic,
    seedHex,
  };
  saveBuyerVault(next);
  return next;
}

/** Restore deterministic buyer vault seed from an existing 12-word BIP39 recovery phrase. */
export async function restoreBuyerVaultFromMnemonic(mnemonic: string): Promise<BuyerVault> {
  const normalized = mnemonic.trim().toLowerCase().replace(/\s+/g, ' ');
  const seedHex = await deriveSeedHexFromMnemonic(normalized);
  const vault = loadBuyerVault();
  const next: BuyerVault = {
    ...vault,
    mnemonic: normalized,
    seedHex,
  };
  saveBuyerVault(next);
  return next;
}

/**
 * Derive blind library sync credentials strictly from the buyer vault seed:
 *   - `slotId = SHA256("hashwick:library-slot:v1" || seed)` (opaque server lookup key)
 *   - `authToken = SHA256("hashwick:library-auth:v1" || seed)` (write authorization token)
 *   - `encKeyBytes = SHA256("hashwick:library-key:v1" || seed)` (local-only AES-256-GCM key)
 */
export async function deriveBuyerLibrarySyncCredentials(seedHex: string): Promise<{
  slotId: string;
  authToken: string;
  encKey: CryptoKey;
}> {
  const seedBytes = hexToBytes(seedHex);
  const [slotBytes, authBytes, keyBytes] = await Promise.all([
    sha256Bytes([new TextEncoder().encode('hashwick:library-slot:v1'), seedBytes]),
    sha256Bytes([new TextEncoder().encode('hashwick:library-auth:v1'), seedBytes]),
    sha256Bytes([new TextEncoder().encode('hashwick:library-key:v1'), seedBytes]),
  ]);
  const keyCopy = new Uint8Array(keyBytes.byteLength);
  keyCopy.set(keyBytes);
  const encKey = await crypto.subtle.importKey('raw', keyCopy, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
  return {
    slotId: bytesToHex(slotBytes),
    authToken: bytesToHex(authBytes),
    encKey,
  };
}

/** Encrypt and upload the buyer's purchase library to a blind storefront sync slot. */
export async function pushEncryptedBuyerLibrary(
  indexerUrl: string,
): Promise<{ slotId: string; updatedAt: string; swapCount: number }> {
  const vault = loadBuyerVault();
  const { slotId, authToken, encKey } = await deriveBuyerLibrarySyncCredentials(vault.seedHex);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const plaintext = new TextEncoder().encode(
    JSON.stringify({
      version: 1,
      defaultRefundAddress: vault.defaultRefundAddress,
      swaps: vault.swaps,
    }),
  );
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, encKey, plaintext));
  const res = await fetch(`${indexerUrl}/api/library-sync/${slotId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      authToken,
      ivHex: bytesToHex(iv),
      ciphertextHex: bytesToHex(ct),
    }),
  });
  const json = (await res.json()) as { updatedAt?: string; error?: string };
  if (!res.ok) {
    throw new Error(json.error ?? `Library sync upload failed (${res.status})`);
  }
  return { slotId, updatedAt: json.updatedAt ?? new Date().toISOString(), swapCount: vault.swaps.length };
}

/** Fetch, decrypt, and merge the buyer's encrypted library backup from a blind sync slot. */
export async function pullEncryptedBuyerLibrary(
  indexerUrl: string,
): Promise<{ importedCount: number; updatedAt: string }> {
  const vault = loadBuyerVault();
  const { slotId, encKey } = await deriveBuyerLibrarySyncCredentials(vault.seedHex);
  const res = await fetch(`${indexerUrl}/api/library-sync/${slotId}`);
  const json = (await res.json()) as {
    ivHex?: string;
    ciphertextHex?: string;
    updatedAt?: string;
    error?: string;
  };
  if (!res.ok || !json.ivHex || !json.ciphertextHex) {
    throw new Error(json.error ?? `No synced backup found (${res.status})`);
  }
  const iv = hexToBytes(json.ivHex);
  const ivCopy = new Uint8Array(iv.byteLength);
  ivCopy.set(iv);
  const ct = hexToBytes(json.ciphertextHex);
  const ctCopy = new Uint8Array(ct.byteLength);
  ctCopy.set(ct);
  let decrypted: ArrayBuffer;
  try {
    decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ivCopy }, encKey, ctCopy);
  } catch {
    throw new Error('Could not decrypt synced library with this recovery seed.');
  }
  const parsed = JSON.parse(new TextDecoder().decode(decrypted)) as {
    defaultRefundAddress?: string;
    swaps?: StoredBuyerSwap[];
  };
  const existingById = new Map(vault.swaps.map((s) => [s.id, s]));
  let importedCount = 0;
  for (const incoming of parsed.swaps ?? []) {
    if (!existingById.has(incoming.id)) {
      importedCount++;
    }
    existingById.set(incoming.id, incoming);
  }
  const merged: BuyerVault = {
    ...vault,
    defaultRefundAddress: vault.defaultRefundAddress || parsed.defaultRefundAddress || '',
    swaps: Array.from(existingById.values())
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, 50),
  };
  saveBuyerVault(merged);
  return { importedCount, updatedAt: json.updatedAt ?? new Date().toISOString() };
}
