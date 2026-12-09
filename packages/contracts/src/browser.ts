import {
  base58ToBin,
  binToBase58,
  binToHex,
  CashAddressNetworkPrefix,
  cashAddressToLockingBytecode,
  decodeHdPublicKey,
  decodeTransaction,
  deriveHdPublicNodeChild,
  decodeBip39Mnemonic,
  deriveSeedFromBip39Mnemonic,
  encodeBip39Mnemonic,
  encodeDataPush,
  encodeLockingBytecodeP2pkh,
  encodeLockingBytecodeP2sh32,
  encodeTransaction,
  generateSigningSerializationBch,
  hash160,
  hash256,
  hexToBin,
  lockingBytecodeToCashAddress,
  secp256k1,
  sha256,
  SigningSerializationFlag,
  type Input,
  type Output,
  type Transaction,
} from '@bitauth/libauth';

import artifactJson from './artifacts/HashLockEscrow.json' with { type: 'json' };
import {
  encodeKaspaAddress,
  kaspaKeypairFromPrivateKey,
  kaspaPrivateKeyToXOnlyPublicKey,
  normalizeKaspaPrivateKey,
  type KaspaNetwork,
} from './kaspa.js';

/** Exact CashScript source embedded in the compiled HashLockEscrow.json artifact. */
export const HASH_LOCK_ESCROW_SOURCE: string = artifactJson.source;
export const HASH_LOCK_ESCROW_CONTRACT_NAME: string = artifactJson.contractName;

// Internal backwards-compatibility fallback for legacy 4-arg escrows lacking priceSats/buyerChangePkh:
const LEGACY_4ARG_ESCROW_BODY_HEX =
  '5479009c63567a82012088a8537a88547a7bac77777767547a519d537ab275537a7cac777768';

// Compiled body of HashLockEscrow.cash (6 args: buyerPk, sellerPk, hashLock, refundTimeout,
// priceSats, buyerChangePkh — enforces 1..4 UTXO top-ups + trustless buyer surplus refund on BCH VM):
const HASH_LOCK_ESCROW_BODY_HEX =
  '5679009c63587a82012088a8537a88567a7badc0009c6300c7c37651a27854a19a6900c67852a26351c75379887651c69377687853a26352c75379887652c693776878549c6353c75379887653c6937768765679a26902260252799502fa00937857799476022202537993a063c452a2690376a91459797e0288ac7e51cd788800cc5979a16951cc707c94a26975686d6d75686d6d755167567a519d537ab275557a7cad6d6d5168';

export const MAX_ESCROW_CLAIM_INPUTS = 4;

export type BrowserBchNetwork = 'chipnet' | 'mainnet';

export interface BrowserEscrowParams {
  buyerPubkeyHex: string;
  sellerPubkeyHex: string;
  hashLockHex: string;
  refundTimeoutBlocks: number;
  /** When BOTH priceSats and buyerChangePkhHex are set, enforces on-chain priceSats, 1..4 UTXO top-ups, and surplus change. */
  priceSats?: number;
  /** 20-byte (40-char hex) P2PKH hash160 receiving any accidental overpayment surplus. */
  buyerChangePkhHex?: string;
  network?: BrowserBchNetwork;
}

export function isV2EscrowParams(params: {
  priceSats?: number;
  buyerChangePkhHex?: string;
}): params is { priceSats: number; buyerChangePkhHex: string } {
  return (
    typeof params.priceSats === 'number' &&
    Number.isInteger(params.priceSats) &&
    params.priceSats > 0 &&
    typeof params.buyerChangePkhHex === 'string' &&
    /^[0-9a-f]{40}$/i.test(params.buyerChangePkhHex)
  );
}

export interface BrowserUtxo {
  txid: string;
  vout: number;
  satoshis: number;
  /** Optional owning CashAddress (for HD wallets spending UTXOs across multiple receive/change paths). */
  address?: string;
}

export interface BrowserWcSourceOutput extends Input, Output {}

export interface BrowserWcTransactionObject {
  transaction: Transaction;
  sourceOutputs: BrowserWcSourceOutput[];
  broadcast: boolean;
  userPrompt: string;
}

function networkPrefix(network: BrowserBchNetwork): CashAddressNetworkPrefix {
  return network === 'mainnet'
    ? CashAddressNetworkPrefix.mainnet
    : CashAddressNetworkPrefix.testnet;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** Encode a signed minimal-width Bitcoin Script integer (CScriptNum) as a script push. */
function encodeScriptIntPush(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Expected non-negative integer for script number, got ${value}`);
  }
  if (value === 0) return new Uint8Array([0x00]); // OP_0
  if (value >= 1 && value <= 16) return new Uint8Array([0x50 + value]); // OP_1..OP_16

  const bytes: number[] = [];
  let v = value;
  while (v > 0) {
    bytes.push(v & 0xff);
    v = Math.floor(v / 256);
  }
  // If MSB has sign bit set, append 0x00 for positive sign
  if (bytes[bytes.length - 1] & 0x80) {
    bytes.push(0x00);
  }
  return encodeDataPush(new Uint8Array(bytes));
}

/** Decode any CashAddress (chipnet or mainnet) to its locking bytecode. */
export function addressToLockingBytecode(address: string): Uint8Array {
  const res = cashAddressToLockingBytecode(address.trim());
  if (typeof res === 'string') {
    throw new Error(`Invalid Bitcoin Cash address "${address}": ${res}`);
  }
  return res.bytecode;
}

/** Extract the 20-byte P2PKH hash160 hex from a P2PKH CashAddress, or null for P2SH/invalid addresses. */
export function addressToPkhHex(address: string): string | null {
  const res = cashAddressToLockingBytecode(address.trim());
  if (typeof res === 'string') return null;
  const b = res.bytecode;
  if (
    b.length === 25 &&
    b[0] === 0x76 &&
    b[1] === 0xa9 &&
    b[2] === 0x14 &&
    b[23] === 0x88 &&
    b[24] === 0xac
  ) {
    return binToHex(b.subarray(3, 23));
  }
  return null;
}

/** Compute the 20-byte P2PKH hash160 hex for a 33-byte compressed public key. */
export function pubkeyToPkhHex(pubkey: Uint8Array | string): string {
  const pubBytes = typeof pubkey === 'string' ? hexToBin(pubkey) : pubkey;
  if (pubBytes.length !== 33) {
    throw new Error(`Expected 33-byte compressed pubkey, got ${pubBytes.length}`);
  }
  return binToHex(hash160(pubBytes));
}

/** Encode a 20-byte P2PKH hash160 hex as a CashAddress. */
export function pkhHexToCashAddress(
  pkhHex: string,
  network: BrowserBchNetwork = 'chipnet',
): string {
  const pkh = hexToBin(pkhHex);
  if (pkh.length !== 20) throw new Error(`Expected 20-byte pkh, got ${pkh.length}`);
  const lockingBytecode = encodeLockingBytecodeP2pkh(pkh);
  const res = lockingBytecodeToCashAddress({
    bytecode: lockingBytecode,
    prefix: networkPrefix(network),
  });
  if (typeof res === 'string') throw new Error(`Failed to encode P2PKH address: ${res}`);
  return res.address;
}

/**
 * Select 1..MAX_ESCROW_CLAIM_INPUTS UTXOs from an escrow address whose sum >= `priceSats`.
 * Prefers a single sufficient UTXO (matching `preferredTxId` if given), otherwise combines
 * the largest UTXOs so buyer top-up payments complete cleanly.
 */
export function selectEscrowClaimUtxos(
  utxos: BrowserUtxo[],
  priceSats: number,
  preferredTxId?: string,
): BrowserUtxo[] | null {
  if (utxos.length === 0) return null;
  if (preferredTxId) {
    const exactSingle = utxos.find((u) => u.txid === preferredTxId && u.satoshis >= priceSats);
    if (exactSingle) return [exactSingle];
  }
  const anySingle = utxos.find((u) => u.satoshis >= priceSats);
  if (anySingle) return [anySingle];

  // Combine up to MAX_ESCROW_CLAIM_INPUTS largest UTXOs (top-up support)
  const sorted = [...utxos].sort((a, b) => b.satoshis - a.satoshis);
  const picked: BrowserUtxo[] = [];
  let sum = 0;
  for (const u of sorted) {
    if (picked.length >= MAX_ESCROW_CLAIM_INPUTS) break;
    picked.push(u);
    sum += u.satoshis;
    if (sum >= priceSats) return picked;
  }
  return null;
}

/** Derive P2PKH CashAddress from a 33-byte compressed secp256k1 public key. */
export function pubkeyToCashAddress(
  pubkey: Uint8Array | string,
  network: BrowserBchNetwork = 'chipnet',
): string {
  const pubBytes = typeof pubkey === 'string' ? hexToBin(pubkey) : pubkey;
  if (pubBytes.length !== 33) {
    throw new Error(`Expected 33-byte compressed pubkey, got ${pubBytes.length}`);
  }
  const lockingBytecode = encodeLockingBytecodeP2pkh(hash160(pubBytes));
  const addrRes = lockingBytecodeToCashAddress({
    bytecode: lockingBytecode,
    prefix: networkPrefix(network),
  });
  if (typeof addrRes === 'string') {
    throw new Error(`Failed to encode CashAddress: ${addrRes}`);
  }
  return addrRes.address;
}

/** Derive compressed 33-byte secp256k1 pubkey hex from 32-byte private key hex. */
export function derivePubkeyHex(privateKeyHex: string): string {
  const priv = hexToBin(privateKeyHex);
  const pub = secp256k1.derivePublicKeyCompressed(priv);
  if (typeof pub === 'string') {
    throw new Error(`Invalid secp256k1 private key: ${pub}`);
  }
  return binToHex(pub);
}

/** All seller key material deterministically derived from one 24-word BIP39 recovery phrase. */
export interface DerivedSellerSeedMaterial {
  normalizedPhrase: string;
  sellerMasterSeedHex: string;
  mldsaSeedHex: string;
  mlkemSeedHex: string;
  escrowClaimPrivateKeyHex: string;
  escrowClaimPublicKeyHex: string;
  /** 32-byte secp256k1 private key for the seller's Kaspa (BIP-340 Schnorr) escrow claim. */
  kaspaClaimPrivateKeyHex: string;
  /** 32-byte x-only BIP-340 Schnorr public key matching `kaspaClaimPrivateKeyHex`. */
  kaspaClaimPublicKeyHex: string;
}

const SELLER_SEED_DOMAIN = 'hashwick:seller-seed:v1\n';
const SELLER_MLDSA_DOMAIN = 'hashwick:seller-mldsa:v1\n';
const SELLER_MLKEM_D_DOMAIN = 'hashwick:seller-mlkem-d:v1\n';
const SELLER_MLKEM_Z_DOMAIN = 'hashwick:seller-mlkem-z:v1\n';
const SELLER_BCH_CLAIM_DOMAIN = 'hashwick:seller-bch-claim:v1\n';
const SELLER_KASPA_CLAIM_DOMAIN = 'hashwick:seller-kaspa-claim:v1\n';
const INVALID_RECOVERY_PHRASE =
  'Invalid recovery phrase. Check word spelling and order.';

function utf8Bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

/** Generate a fresh 24-word English BIP39 seller recovery phrase (32 bytes of entropy). */
export function generateSellerRecoveryPhrase(): string {
  const entropy = new Uint8Array(32);
  globalThis.crypto.getRandomValues(entropy);
  const encoded = encodeBip39Mnemonic(entropy);
  if (typeof encoded === 'string') {
    throw new Error(`Failed to encode BIP39 recovery phrase: ${encoded}`);
  }
  return encoded.phrase;
}

/** Canonicalize a recovery phrase to lowercase single-space-separated words. */
export function normalizeSellerRecoveryPhrase(phrase: string): string {
  return phrase.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Validate a recovery phrase (word list + checksum) and return its canonical form. */
export function validateSellerRecoveryPhrase(
  phrase: string,
): { valid: true; normalizedPhrase: string } | { valid: false; error: string } {
  const normalizedPhrase = normalizeSellerRecoveryPhrase(phrase);
  if (!normalizedPhrase) {
    return { valid: false, error: INVALID_RECOVERY_PHRASE };
  }
  const decoded = decodeBip39Mnemonic(normalizedPhrase);
  if (typeof decoded === 'string') {
    return { valid: false, error: INVALID_RECOVERY_PHRASE };
  }
  return { valid: true, normalizedPhrase };
}

/**
 * Deterministically derive every seller key (ML-DSA-65 identity, ML-KEM-768 KEM keypair, and
 * BCH escrow claim key) from one 24-word BIP39 recovery phrase.
 *
 * Domain-separated SHA-256 derivations over the BIP39 seed give independent, stable keys.
 */
export function deriveSellerSeedMaterialFromPhrase(
  phrase: string,
): DerivedSellerSeedMaterial {
  const validation = validateSellerRecoveryPhrase(phrase);
  if (!validation.valid) {
    throw new Error(validation.error);
  }
  const normalizedPhrase = validation.normalizedPhrase;
  const bip39Seed64 = deriveSeedFromBip39Mnemonic(normalizedPhrase);

  const sellerMasterSeed = sha256.hash(
    concatBytes(utf8Bytes(SELLER_SEED_DOMAIN), bip39Seed64),
  );
  const mldsaSeed = sha256.hash(
    concatBytes(utf8Bytes(SELLER_MLDSA_DOMAIN), sellerMasterSeed),
  );
  const mlkemSeedD = sha256.hash(
    concatBytes(utf8Bytes(SELLER_MLKEM_D_DOMAIN), sellerMasterSeed),
  );
  const mlkemSeedZ = sha256.hash(
    concatBytes(utf8Bytes(SELLER_MLKEM_Z_DOMAIN), sellerMasterSeed),
  );
  const escrowClaimPrivateKey = sha256.hash(
    concatBytes(utf8Bytes(SELLER_BCH_CLAIM_DOMAIN), sellerMasterSeed),
  );
  const kaspaClaimPrivateKey = normalizeKaspaPrivateKey(
    sha256.hash(concatBytes(utf8Bytes(SELLER_KASPA_CLAIM_DOMAIN), sellerMasterSeed)),
  );

  const escrowClaimPrivateKeyHex = binToHex(escrowClaimPrivateKey);
  const kaspaClaimPrivateKeyHex = binToHex(kaspaClaimPrivateKey);
  return {
    normalizedPhrase,
    sellerMasterSeedHex: binToHex(sellerMasterSeed),
    mldsaSeedHex: binToHex(mldsaSeed),
    mlkemSeedHex: binToHex(concatBytes(mlkemSeedD, mlkemSeedZ)),
    escrowClaimPrivateKeyHex,
    escrowClaimPublicKeyHex: derivePubkeyHex(escrowClaimPrivateKeyHex),
    kaspaClaimPrivateKeyHex,
    kaspaClaimPublicKeyHex: binToHex(
      kaspaPrivateKeyToXOnlyPublicKey(kaspaClaimPrivateKey),
    ),
  };
}

const SECP256K1_N =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/**
 * Deterministically derive a unique per-offer seller BCH secp256k1 keypair from the seller's
 * 0-balance root claim secret and `offerId`. Eliminates on-chain seller pubkey reuse across sales.
 */
export function derivePerOfferSellerKeypairBrowser(
  rootSecretHex: string,
  offerId: string,
  network: BrowserBchNetwork = 'chipnet',
): { privateKeyHex: string; publicKeyHex: string; p2pkhAddress: string } {
  const domain = new TextEncoder().encode('hashwick:bch:seller-offer:v1');
  const rootBytes = hexToBin(rootSecretHex);
  if (rootBytes.length !== 32) {
    throw new Error(`Expected 32-byte root secret, got ${rootBytes.length}`);
  }
  const offerBytes = new TextEncoder().encode(offerId);
  const digest = sha256.hash(concatBytes(domain, rootBytes, offerBytes));
  const scalar = (BigInt(`0x${binToHex(digest)}`) % (SECP256K1_N - 1n)) + 1n;
  const privateKeyHex = scalar.toString(16).padStart(64, '0');
  const publicKeyHex = derivePubkeyHex(privateKeyHex);
  const p2pkhAddress = pubkeyToCashAddress(publicKeyHex, network);
  return { privateKeyHex, publicKeyHex, p2pkhAddress };
}

const KASPA_KPUB_VERSION = Uint8Array.of(0x03, 0x8f, 0x33, 0x2e); // Kaspa mainnet kpub
const KASPA_KTUB_VERSION = Uint8Array.of(0x03, 0x90, 0xa2, 0x41); // Kaspa testnet ktub
const BITCOIN_XPUB_VERSION = Uint8Array.of(0x04, 0x88, 0xb2, 0x1e); // BIP32 xpub
const BITCOIN_TPUB_VERSION = Uint8Array.of(0x04, 0x35, 0x87, 0xcf); // BIP32 tpub

/**
 * Normalize Kaspa BIP32 extended public keys (`kpub...` / `ktub...`) to standard `xpub...` /
 * `tpub...` after verifying the Base58Check checksum so libauth's BIP32 decoder handles them.
 */
function normalizeExtendedPublicKey(raw: string): string {
  const trimmed = raw.trim();
  if (!/^(?:kpub|ktub)/i.test(trimmed)) return trimmed;
  const decoded = base58ToBin(trimmed);
  if (typeof decoded === 'string' || decoded.length !== 82) return trimmed;
  const payload = decoded.subarray(0, 78);
  const checksum = decoded.subarray(78, 82);
  const expected = hash256(payload).subarray(0, 4);
  for (let i = 0; i < 4; i++) {
    if (checksum[i] !== expected[i]) return trimmed;
  }
  const isKpub = KASPA_KPUB_VERSION.every((b, i) => payload[i] === b);
  const isKtub = KASPA_KTUB_VERSION.every((b, i) => payload[i] === b);
  if (!isKpub && !isKtub) return trimmed;
  const rewritten = new Uint8Array(78);
  rewritten.set(isKpub ? BITCOIN_XPUB_VERSION : BITCOIN_TPUB_VERSION, 0);
  rewritten.set(payload.subarray(4), 4);
  return binToBase58(concatBytes(rewritten, hash256(rewritten).subarray(0, 4)));
}

/** Return true if `value` is a valid BIP32 extended public key (`xpub`/`tpub`/`kpub`/`ktub`). */
export function isValidHdXpub(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const decoded = decodeHdPublicKey(normalizeExtendedPublicKey(trimmed));
  return typeof decoded !== 'string';
}

/**
 * Derive a fresh watch-only P2PKH CashAddress at receive index `index` from a seller's extended
 * public key (`xpub...` / `tpub...`).
 *
 * Account-level xpubs (BIP32 depth ≤ 3, e.g. `m/44'/145'/0'`) derive the external receive chain
 * `0` first. Chain-level xpubs (depth ≥ 4, e.g. the `receive` path shared by WizardConnect
 * wallets) already point at that chain, so an index is derived directly.
 */
export function derivePayoutAddressFromXpub(
  xpub: string,
  index: number,
  network: BrowserBchNetwork = 'chipnet',
): string {
  if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) {
    throw new Error(`Invalid non-hardened HD child index: ${index}`);
  }
  const decoded = decodeHdPublicKey(normalizeExtendedPublicKey(xpub));
  if (typeof decoded === 'string') {
    throw new Error(`Invalid BIP32 extended public key: ${decoded}`);
  }
  const externalChain =
    decoded.node.depth >= 4 ? decoded.node : deriveHdPublicNodeChild(decoded.node, 0);
  if (typeof externalChain === 'string') {
    throw new Error(`Failed to derive external receive chain (0): ${externalChain}`);
  }
  const child = deriveHdPublicNodeChild(externalChain, index);
  if (typeof child === 'string') {
    throw new Error(`Failed to derive payout child 0/${index}: ${child}`);
  }
  return pubkeyToCashAddress(child.publicKey, network);
}

/**
 * Derive a unique per-offer Kaspa BIP-340 Schnorr keypair from the seller's root Kaspa claim secret.
 */
export function derivePerOfferKaspaSellerKeypair(
  rootSecretHex: string,
  offerId: string,
  network: KaspaNetwork = 'testnet-10',
): { privateKeyHex: string; publicKeyHex: string; address: string } {
  const domain = new TextEncoder().encode('hashwick:kaspa:seller-offer:v1');
  const rootBytes = hexToBin(rootSecretHex);
  if (rootBytes.length !== 32) {
    throw new Error(`Expected 32-byte root secret, got ${rootBytes.length}`);
  }
  const offerBytes = new TextEncoder().encode(offerId);
  const digest = sha256.hash(concatBytes(domain, rootBytes, offerBytes));
  const scalar = (BigInt(`0x${binToHex(digest)}`) % (SECP256K1_N - 1n)) + 1n;
  const privateKeyHex = scalar.toString(16).padStart(64, '0');
  const kp = kaspaKeypairFromPrivateKey(privateKeyHex, network);
  return {
    privateKeyHex: kp.privateKeyHex,
    publicKeyHex: kp.publicKeyHex,
    address: kp.address,
  };
}

/**
 * Derive the deterministic Kaspa anchor keypair used to locally sign a one-hop HWK1 funding tx.
 * Domain-separated from per-offer claim keys so an anchor key can never be reused as a claim key.
 */
export function deriveKaspaAnchorKeypair(
  rootSecretHex: string,
  creatorId: string,
  listingId: string,
  network: KaspaNetwork = 'testnet-10',
): { privateKeyHex: string; publicKeyHex: string; address: string } {
  const domain = new TextEncoder().encode('hashwick:kaspa-anchor:v1');
  const rootBytes = hexToBin(rootSecretHex);
  if (rootBytes.length !== 32) {
    throw new Error(`Expected 32-byte root secret, got ${rootBytes.length}`);
  }
  if (!creatorId.trim() || !listingId.trim()) {
    throw new Error('creatorId and listingId are required to derive the Kaspa anchor key');
  }
  // Length-prefix-free but delimiter-separated so creatorId/listingId cannot collide.
  const digest = sha256.hash(
    concatBytes(
      domain,
      rootBytes,
      new TextEncoder().encode(`\n${creatorId}\n${listingId}`),
    ),
  );
  const scalar = (BigInt(`0x${binToHex(digest)}`) % (SECP256K1_N - 1n)) + 1n;
  const privateKeyHex = scalar.toString(16).padStart(64, '0');
  const kp = kaspaKeypairFromPrivateKey(privateKeyHex, network);
  return {
    privateKeyHex: kp.privateKeyHex,
    publicKeyHex: kp.publicKeyHex,
    address: kp.address,
  };
}

/**
 * Derive a fresh watch-only Kaspa P2PK (Schnorr x-only) receive address at index `index` from a
 * BIP32 extended public key (`kpub`/`ktub`/`xpub`/`tpub`).
 */
export function deriveKaspaPayoutAddressFromXpub(
  xpub: string,
  index: number,
  network: KaspaNetwork = 'testnet-10',
): string {
  if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) {
    throw new Error(`Invalid non-hardened HD child index: ${index}`);
  }
  const decoded = decodeHdPublicKey(normalizeExtendedPublicKey(xpub));
  if (typeof decoded === 'string') {
    throw new Error(`Invalid BIP32 extended public key: ${decoded}`);
  }
  const externalChain =
    decoded.node.depth >= 4 ? decoded.node : deriveHdPublicNodeChild(decoded.node, 0);
  if (typeof externalChain === 'string') {
    throw new Error(`Failed to derive external receive chain (0): ${externalChain}`);
  }
  const child = deriveHdPublicNodeChild(externalChain, index);
  if (typeof child === 'string') {
    throw new Error(`Failed to derive payout child 0/${index}: ${child}`);
  }
  // Strip 0x02/0x03 parity byte from 33-byte compressed BIP32 pubkey → 32-byte x-only Schnorr pubkey.
  const xOnlyPubkey = child.publicKey.slice(1);
  return encodeKaspaAddress(network, 0, xOnlyPubkey);
}

/** Extract all pushed data chunks from a raw Bitcoin Cash scriptSig (browser-safe). */
function extractScriptPushesBrowser(script: Uint8Array): Uint8Array[] {
  const pushes: Uint8Array[] = [];
  let i = 0;
  while (i < script.length) {
    const op = script[i++];
    if (op >= 1 && op <= 0x4b) {
      if (i + op > script.length) break;
      pushes.push(script.slice(i, i + op));
      i += op;
    } else if (op === 0x4c) {
      if (i + 1 > script.length) break;
      const len = script[i++];
      if (i + len > script.length) break;
      pushes.push(script.slice(i, i + len));
      i += len;
    } else if (op === 0x4d) {
      if (i + 2 > script.length) break;
      const len = script[i] | (script[i + 1] << 8);
      i += 2;
      if (i + len > script.length) break;
      pushes.push(script.slice(i, i + len));
      i += len;
    } else if (op === 0x4e) {
      if (i + 4 > script.length) break;
      const len =
        (script[i] | (script[i + 1] << 8) | (script[i + 2] << 16) | (script[i + 3] << 24)) >>> 0;
      i += 4;
      if (i + len > script.length) break;
      pushes.push(script.slice(i, i + len));
      i += len;
    }
  }
  return pushes;
}

/**
 * Pure browser-native preimage extraction: scans a raw BCH `claim()` transaction hex locally
 * for a 32-byte scriptSig push whose SHA-256 equals `expectedHashLockHex`.
 * Never leaks `claimTxHex` or `hashLockHex` to the storefront indexer.
 */
export function extractPreimageFromClaimTxBrowser(
  rawTxHex: string,
  expectedHashLockHex: string,
): string | null {
  const targetHex = expectedHashLockHex.trim().toLowerCase();
  const decoded = decodeTransaction(hexToBin(rawTxHex.trim()));
  if (typeof decoded === 'string') {
    throw new Error(`Failed to decode BCH transaction: ${decoded}`);
  }
  for (const input of decoded.inputs) {
    for (const push of extractScriptPushesBrowser(input.unlockingBytecode)) {
      if (push.length === 32 && binToHex(sha256.hash(push)) === targetHex) {
        return binToHex(push);
      }
    }
  }
  return null;
}

/** Build the exact CashScript 0.14 redeemScript bytecode for `HashLockEscrow`. */
export function buildHashLockEscrowRedeemScript(params: BrowserEscrowParams): Uint8Array {
  const buyerPk = hexToBin(params.buyerPubkeyHex);
  const sellerPk = hexToBin(params.sellerPubkeyHex);
  const hashLock = hexToBin(params.hashLockHex);
  if (buyerPk.length !== 33) throw new Error(`buyerPubkeyHex must be 33 bytes`);
  if (sellerPk.length !== 33) throw new Error(`sellerPubkeyHex must be 33 bytes`);
  if (hashLock.length !== 32) throw new Error(`hashLockHex must be 32 bytes`);
  if (!Number.isInteger(params.refundTimeoutBlocks) || params.refundTimeoutBlocks < 1) {
    throw new Error(`refundTimeoutBlocks must be a positive integer`);
  }

  // CashScript pushes constructor params in reverse order before the compiled contract body
  if (isV2EscrowParams(params)) {
    const buyerChangePkh = hexToBin(params.buyerChangePkhHex);
    return concatBytes(
      encodeDataPush(buyerChangePkh),
      encodeScriptIntPush(params.priceSats),
      encodeScriptIntPush(params.refundTimeoutBlocks),
      encodeDataPush(hashLock),
      encodeDataPush(sellerPk),
      encodeDataPush(buyerPk),
      hexToBin(HASH_LOCK_ESCROW_BODY_HEX),
    );
  }

  return concatBytes(
    encodeScriptIntPush(params.refundTimeoutBlocks),
    encodeDataPush(hashLock),
    encodeDataPush(sellerPk),
    encodeDataPush(buyerPk),
    hexToBin(LEGACY_4ARG_ESCROW_BODY_HEX),
  );
}

/** Deterministically derive P2SH32 locking bytecode and CashAddress for `HashLockEscrow`. */
export function deriveHashLockEscrowAddress(params: BrowserEscrowParams): {
  escrowAddress: string;
  lockingBytecode: Uint8Array;
  redeemScript: Uint8Array;
} {
  const redeemScript = buildHashLockEscrowRedeemScript(params);
  const scriptHash32 = hash256(redeemScript);
  const lockingBytecode = encodeLockingBytecodeP2sh32(scriptHash32);
  const addrRes = lockingBytecodeToCashAddress({
    bytecode: lockingBytecode,
    prefix: networkPrefix(params.network ?? 'chipnet'),
  });
  if (typeof addrRes === 'string') {
    throw new Error(`Failed to encode P2SH32 escrow address: ${addrRes}`);
  }
  return {
    escrowAddress: addrRes.address,
    lockingBytecode,
    redeemScript,
  };
}

function reverseBytes(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[i] = bytes[bytes.length - 1 - i];
  }
  return out;
}

/** Compute txid (reversed double-SHA256) from encoded raw transaction bytes. */
export function computeTxId(rawTxBytes: Uint8Array): string {
  return binToHex(reverseBytes(hash256(rawTxBytes)));
}

/** Sign one P2SH32 CashScript input using BCH Schnorr + SIGHASH_ALL | SIGHASH_FORKID. */
function signEscrowInputSchnorr(params: {
  tx: Transaction;
  inputIndex: number;
  sourceOutputs: Output[];
  redeemScript: Uint8Array;
  privateKeyHex: string;
}): Uint8Array {
  const hashType = SigningSerializationFlag.allOutputs | SigningSerializationFlag.forkId;
  const serialization = generateSigningSerializationBch(
    {
      inputIndex: params.inputIndex,
      sourceOutputs: params.sourceOutputs,
      transaction: params.tx,
    },
    {
      coveredBytecode: params.redeemScript,
      signingSerializationType: new Uint8Array([hashType]),
    },
  );
  const sighash = hash256(serialization);
  const sig = secp256k1.signMessageHashSchnorr(hexToBin(params.privateKeyHex), sighash);
  if (typeof sig === 'string') {
    throw new Error(`Schnorr signing failed: ${sig}`);
  }
  return concatBytes(sig, new Uint8Array([hashType]));
}

/**
 * Pure browser-native CashScript `HashLockEscrow.claim(sellerSig, preimage)` transaction builder.
 * Supports both legacy v1 (1 UTXO) and v2 (1..4 UTXO top-ups + VM-enforced buyer surplus refund).
 */
export function buildSignedClaimTxBrowser(params: {
  escrowParams: BrowserEscrowParams;
  escrowUtxo?: BrowserUtxo;
  escrowUtxos?: BrowserUtxo[];
  sellerPrivateKeyHex: string;
  preimageTHex: string;
  payoutAddress: string;
  feeSats?: number;
}): {
  rawTxHex: string;
  txid: string;
  payoutSats: number;
  buyerChangeSats: number;
  buyerChangeAddress?: string;
} {
  const preimage = hexToBin(params.preimageTHex);
  if (preimage.length !== 32) {
    throw new Error(`preimageTHex must be 32 bytes`);
  }
  if (binToHex(sha256.hash(preimage)) !== params.escrowParams.hashLockHex.toLowerCase()) {
    throw new Error('preimageTHex does not match hashLockHex');
  }

  const utxos =
    params.escrowUtxos && params.escrowUtxos.length > 0
      ? params.escrowUtxos
      : params.escrowUtxo
        ? [params.escrowUtxo]
        : [];
  if (utxos.length === 0) {
    throw new Error('At least one escrow UTXO is required to build a claim transaction.');
  }
  const v2 = isV2EscrowParams(params.escrowParams);
  if (v2 && utxos.length > MAX_ESCROW_CLAIM_INPUTS) {
    throw new Error(`At most ${MAX_ESCROW_CLAIM_INPUTS} escrow UTXOs can be combined in one claim.`);
  }

  const totalInSats = utxos.reduce((sum, u) => sum + u.satoshis, 0);
  if (v2 && totalInSats < params.escrowParams.priceSats!) {
    throw new Error(
      `Combined escrow inputs (${totalInSats} sats) are below agreed price (${params.escrowParams.priceSats} sats).`,
    );
  }

  const defaultFee = v2 ? 500 * utxos.length + 140 : 480 * utxos.length;
  const feeSats = params.feeSats ?? defaultFee;

  let payoutSats = totalInSats - feeSats;
  let buyerChangeSats = 0;
  let buyerChangeAddress: string | undefined;
  const outputs: Output[] = [];

  const { lockingBytecode, redeemScript } = deriveHashLockEscrowAddress(params.escrowParams);
  const payoutLockingBytecode = addressToLockingBytecode(params.payoutAddress);

  if (v2) {
    const agreedPrice = params.escrowParams.priceSats!;
    const surplus = totalInSats - agreedPrice;
    const candidatePayout = Math.min(agreedPrice, Math.max(546, agreedPrice - feeSats));
    const candidateChange = totalInSats - candidatePayout - feeSats;
    if (surplus > 0 && candidateChange >= 546) {
      payoutSats = candidatePayout;
      buyerChangeSats = candidateChange;
      const changeLock = encodeLockingBytecodeP2pkh(hexToBin(params.escrowParams.buyerChangePkhHex!));
      buyerChangeAddress = pkhHexToCashAddress(
        params.escrowParams.buyerChangePkhHex!,
        params.escrowParams.network ?? 'chipnet',
      );
      outputs.push(
        { lockingBytecode: payoutLockingBytecode, valueSatoshis: BigInt(payoutSats) },
        { lockingBytecode: changeLock, valueSatoshis: BigInt(buyerChangeSats) },
      );
    }
  }

  if (outputs.length === 0) {
    if (payoutSats < 546) {
      throw new Error(
        `Escrow UTXOs (${totalInSats} sats) are too small to cover claim fee (${feeSats} sats)`,
      );
    }
    outputs.push({
      lockingBytecode: payoutLockingBytecode,
      valueSatoshis: BigInt(payoutSats),
    });
  }

  const tx: Transaction = {
    version: 2,
    locktime: 0,
    inputs: utxos.map((u) => ({
      outpointTransactionHash: hexToBin(u.txid),
      outpointIndex: u.vout,
      sequenceNumber: 0xfffffffe,
      unlockingBytecode: new Uint8Array(),
    })),
    outputs,
  };

  const sourceOutputs: Output[] = utxos.map((u) => ({
    lockingBytecode,
    valueSatoshis: BigInt(u.satoshis),
  }));

  for (let i = 0; i < utxos.length; i++) {
    const sigWithHashType = signEscrowInputSchnorr({
      tx,
      inputIndex: i,
      sourceOutputs,
      redeemScript,
      privateKeyHex: params.sellerPrivateKeyHex,
    });
    // ABI selector 0 = claim(sellerSig, preimage): push preimage, push sig, OP_0, push redeemScript
    tx.inputs[i].unlockingBytecode = concatBytes(
      encodeDataPush(preimage),
      encodeDataPush(sigWithHashType),
      new Uint8Array([0x00]), // OP_0 -> claim branch
      encodeDataPush(redeemScript),
    );
  }

  const encoded = encodeTransaction(tx);
  return {
    rawTxHex: binToHex(encoded),
    txid: computeTxId(encoded),
    payoutSats,
    buyerChangeSats,
    ...(buyerChangeAddress ? { buyerChangeAddress } : {}),
  };
}

/**
 * Pure browser-native CashScript `HashLockEscrow.refund(buyerSig)` transaction builder.
 * Uses BIP68 relative CSV (`sequenceNumber = refundTimeoutBlocks`) for unilateral buyer refunds.
 * Supports refunding one or multiple matured UTXOs at the same escrow in a single transaction.
 */
export function buildSignedRefundTxBrowser(params: {
  escrowParams: BrowserEscrowParams;
  escrowUtxo?: BrowserUtxo;
  escrowUtxos?: BrowserUtxo[];
  buyerPrivateKeyHex: string;
  refundAddress: string;
  feeSats?: number;
}): { rawTxHex: string; txid: string; refundSats: number } {
  const utxos =
    params.escrowUtxos && params.escrowUtxos.length > 0
      ? params.escrowUtxos
      : params.escrowUtxo
        ? [params.escrowUtxo]
        : [];
  if (utxos.length === 0) {
    throw new Error('At least one escrow UTXO is required to build a refund transaction.');
  }

  const v2 = isV2EscrowParams(params.escrowParams);
  const totalInSats = utxos.reduce((sum, u) => sum + u.satoshis, 0);
  const feeSats = params.feeSats ?? (v2 ? 460 * utxos.length + 120 : 450 * utxos.length);
  const refundSats = totalInSats - feeSats;
  if (refundSats < 546) {
    throw new Error(
      `Escrow UTXO(s) (${totalInSats} sats) are too small to cover refund fee (${feeSats} sats)`,
    );
  }

  const { lockingBytecode, redeemScript } = deriveHashLockEscrowAddress(params.escrowParams);
  const refundLockingBytecode = addressToLockingBytecode(params.refundAddress);

  const tx: Transaction = {
    version: 2,
    locktime: 0,
    inputs: utxos.map((u) => ({
      outpointTransactionHash: hexToBin(u.txid),
      outpointIndex: u.vout,
      sequenceNumber: params.escrowParams.refundTimeoutBlocks,
      unlockingBytecode: new Uint8Array(),
    })),
    outputs: [
      {
        lockingBytecode: refundLockingBytecode,
        valueSatoshis: BigInt(refundSats),
      },
    ],
  };

  const sourceOutputs: Output[] = utxos.map((u) => ({
    lockingBytecode,
    valueSatoshis: BigInt(u.satoshis),
  }));

  for (let i = 0; i < utxos.length; i++) {
    const sigWithHashType = signEscrowInputSchnorr({
      tx,
      inputIndex: i,
      sourceOutputs,
      redeemScript,
      privateKeyHex: params.buyerPrivateKeyHex,
    });
    // ABI selector 1 = refund(buyerSig): push sig, OP_1, push redeemScript
    tx.inputs[i].unlockingBytecode = concatBytes(
      encodeDataPush(sigWithHashType),
      new Uint8Array([0x51]), // OP_1 -> refund branch
      encodeDataPush(redeemScript),
    );
  }

  const encoded = encodeTransaction(tx);
  return {
    rawTxHex: binToHex(encoded),
    txid: computeTxId(encoded),
    refundSats,
  };
}

/** Build an `OP_RETURN "HWK1" <creatorIdPrefix20B> <listingSha256_32B>` locking script. */
export function encodeAnchorOpReturnBrowser(
  creatorIdPrefixHex: string,
  listingSha256Hex: string,
): Uint8Array {
  const magic = new TextEncoder().encode('HWK1');
  const creatorPrefix = hexToBin(creatorIdPrefixHex);
  const listingHash = hexToBin(listingSha256Hex);
  if (creatorPrefix.length !== 20) {
    throw new Error(`creatorIdPrefixHex must be 20 bytes, got ${creatorPrefix.length}`);
  }
  if (listingHash.length !== 32) {
    throw new Error(`listingSha256Hex must be 32 bytes, got ${listingHash.length}`);
  }
  return concatBytes(
    new Uint8Array([0x6a]), // OP_RETURN
    encodeDataPush(magic),
    encodeDataPush(creatorPrefix),
    encodeDataPush(listingHash),
  );
}

/** Select enough UTXOs to cover `targetSats` + estimated tx fee (1.2 sat/byte). */
function selectUtxosForOutputs(
  utxos: BrowserUtxo[],
  outputsTotalSats: number,
  extraOutputCount: number,
  opReturnBytes = 0,
): { selected: BrowserUtxo[]; totalIn: number; feeSats: number; changeSats: number } {
  const sorted = [...utxos].sort((a, b) => b.satoshis - a.satoshis);
  const selected: BrowserUtxo[] = [];
  let totalIn = 0;

  for (const u of sorted) {
    selected.push(u);
    totalIn += u.satoshis;
    // Rough upper-bound size: 10 + 148*inputs + 34*(outputs + change) + opReturn
    const estBytes = 12 + selected.length * 148 + (extraOutputCount + 1) * 34 + opReturnBytes + 12;
    const feeSats = Math.max(300, Math.ceil(estBytes * 1.25));
    if (totalIn >= outputsTotalSats + feeSats) {
      const changeSats = totalIn - outputsTotalSats - feeSats;
      return { selected, totalIn, feeSats, changeSats };
    }
  }

  throw new Error(
    `Insufficient BCH balance in connected wallet (have ${totalIn} sats, need ~${outputsTotalSats + 600} sats including fee).`,
  );
}

/**
 * Build an unsigned WalletConnect / WizardConnect transaction object (`WcSignTransactionRequest`)
 * for funding a HashLockEscrow P2SH32 address from a connected BCH wallet.
 */
export function buildUnsignedFundWcTx(params: {
  walletAddress: string;
  walletUtxos: BrowserUtxo[];
  escrowAddress: string;
  amountSats: number;
  listingTitle: string;
}): BrowserWcTransactionObject {
  const walletLocking = addressToLockingBytecode(params.walletAddress);
  const escrowLocking = addressToLockingBytecode(params.escrowAddress);

  const { selected, changeSats } = selectUtxosForOutputs(
    params.walletUtxos,
    params.amountSats,
    1,
    0,
  );

  const inputs: Input[] = selected.map((u) => ({
    outpointTransactionHash: hexToBin(u.txid),
    outpointIndex: u.vout,
    sequenceNumber: 0xffffffff,
    unlockingBytecode: new Uint8Array(),
  }));

  const outputs: Output[] = [
    {
      lockingBytecode: escrowLocking,
      valueSatoshis: BigInt(params.amountSats),
    },
  ];
  if (changeSats >= 546) {
    outputs.push({
      lockingBytecode: walletLocking,
      valueSatoshis: BigInt(changeSats),
    });
  }

  const sourceOutputs: BrowserWcSourceOutput[] = selected.map((u, idx) => ({
    ...inputs[idx],
    lockingBytecode: u.address ? addressToLockingBytecode(u.address) : walletLocking,
    valueSatoshis: BigInt(u.satoshis),
  }));

  return {
    transaction: {
      version: 2,
      locktime: 0,
      inputs,
      outputs,
    },
    sourceOutputs,
    broadcast: true,
    userPrompt: `Fund Hashwick escrow for "${params.listingTitle}" (${(params.amountSats / 1e8).toFixed(6)} BCH)`,
  };
}

/**
 * Build an unsigned WalletConnect / WizardConnect transaction object (`WcSignTransactionRequest`)
 * for anchoring a new listing (`OP_RETURN "HWK1" ...`) + optional storefront submission fee.
 */
export function buildUnsignedAnchorWcTx(params: {
  walletAddress: string;
  walletUtxos: BrowserUtxo[];
  creatorIdPrefixHex: string;
  listingSha256Hex: string;
  listingTitle: string;
  storefrontFeeAddress?: string | null;
  storefrontFeeSats?: number;
}): BrowserWcTransactionObject {
  const walletLocking = addressToLockingBytecode(params.walletAddress);
  const opReturnLocking = encodeAnchorOpReturnBrowser(
    params.creatorIdPrefixHex,
    params.listingSha256Hex,
  );
  const feeSatsTarget =
    params.storefrontFeeAddress && (params.storefrontFeeSats ?? 0) > 0
      ? Number(params.storefrontFeeSats)
      : 0;

  const { selected, changeSats } = selectUtxosForOutputs(
    params.walletUtxos,
    feeSatsTarget,
    feeSatsTarget > 0 ? 1 : 0,
    opReturnLocking.length,
  );

  const inputs: Input[] = selected.map((u) => ({
    outpointTransactionHash: hexToBin(u.txid),
    outpointIndex: u.vout,
    sequenceNumber: 0xffffffff,
    unlockingBytecode: new Uint8Array(),
  }));

  const outputs: Output[] = [
    {
      lockingBytecode: opReturnLocking,
      valueSatoshis: 0n,
    },
  ];
  if (feeSatsTarget > 0 && params.storefrontFeeAddress) {
    outputs.push({
      lockingBytecode: addressToLockingBytecode(params.storefrontFeeAddress),
      valueSatoshis: BigInt(feeSatsTarget),
    });
  }
  if (changeSats >= 546) {
    outputs.push({
      lockingBytecode: walletLocking,
      valueSatoshis: BigInt(changeSats),
    });
  }

  const sourceOutputs: BrowserWcSourceOutput[] = selected.map((u, idx) => ({
    ...inputs[idx],
    lockingBytecode: u.address ? addressToLockingBytecode(u.address) : walletLocking,
    valueSatoshis: BigInt(u.satoshis),
  }));

  return {
    transaction: {
      version: 2,
      locktime: 0,
      inputs,
      outputs,
    },
    sourceOutputs,
    broadcast: true,
    userPrompt: `Anchor Hashwick listing "${params.listingTitle}" on Bitcoin Cash`,
  };
}

/**
 * Decode a raw `OP_RETURN` locking bytecode if it is a valid `HWK1` listing anchor:
 * `OP_RETURN <4B "HWK1"> <20B creatorIdPrefix> <32B listingSha256>`.
 */
export function decodeAnchorOpReturnBrowser(
  lockingBytecode: Uint8Array,
): { magic: string; creatorIdPrefixHex: string; listingSha256Hex: string } | null {
  if (lockingBytecode.length < 2 || lockingBytecode[0] !== 0x6a) return null;
  const pushes = extractScriptPushesBrowser(lockingBytecode.slice(1));
  if (pushes.length !== 3) return null;
  const magic = String.fromCharCode(...pushes[0]);
  if (magic !== 'HWK1' || pushes[1].length !== 20 || pushes[2].length !== 32) return null;
  return {
    magic,
    creatorIdPrefixHex: binToHex(pushes[1]),
    listingSha256Hex: binToHex(pushes[2]),
  };
}

/** Compute an immutable SHA-256 fingerprint of the exact serialized unsigned BCH transaction. */
export function hashUnsignedWcTransaction(wcTx: BrowserWcTransactionObject): string {
  const raw = encodeTransaction(wcTx.transaction);
  return binToHex(sha256.hash(raw));
}

export interface VerifiedDecodedWcTx {
  unsignedTxHash: string;
  inputs: Array<{
    txid: string;
    vout: number;
    satoshis: number;
    address: string | null;
  }>;
  outputs: Array<{
    index: number;
    satoshis: number;
    lockingBytecodeHex: string;
    address: string | null;
    opReturn: {
      rawHex: string;
      anchor: { magic: string; creatorIdPrefixHex: string; listingSha256Hex: string } | null;
    } | null;
  }>;
  totalInputSats: number;
  totalOutputSats: number;
  feeSats: number;
  verifiedContract?: {
    contractName: string;
    source: string;
    escrowAddress: string;
    scriptHashHex: string;
    outputIndex: number;
  };
}

/**
 * Decode and cryptographically verify an unsigned WalletConnect transaction object strictly from
 * its serialized BCH bytes (`encodeTransaction` -> `decodeTransaction`), ensuring a transaction
 * breakdown can never display inputs, outputs, addresses, amounts, or contract source different
 * from what will actually be signed.
 */
export function verifyAndDecodeUnsignedWcTx(
  wcTx: BrowserWcTransactionObject,
  options: {
    network?: BrowserBchNetwork;
    escrowParams?: BrowserEscrowParams;
    expectedAnchor?: { creatorIdPrefixHex: string; listingSha256Hex: string };
  } = {},
): VerifiedDecodedWcTx {
  const network = options.network ?? 'chipnet';
  const raw = encodeTransaction(wcTx.transaction);
  const unsignedTxHash = binToHex(sha256.hash(raw));
  const decoded = decodeTransaction(raw);
  if (typeof decoded === 'string') {
    throw new Error(`Invalid unsigned BCH transaction: ${decoded}`);
  }
  if (decoded.inputs.length !== wcTx.sourceOutputs.length) {
    throw new Error(
      `Unsigned transaction input count (${decoded.inputs.length}) does not match sourceOutputs (${wcTx.sourceOutputs.length}).`,
    );
  }

  const inputs = decoded.inputs.map((inp, idx) => {
    const src = wcTx.sourceOutputs[idx];
    const txid = binToHex(inp.outpointTransactionHash);
    const srcTxid = binToHex(src.outpointTransactionHash);
    if (txid !== srcTxid || inp.outpointIndex !== src.outpointIndex) {
      throw new Error(`Unsigned transaction input #${idx} does not match its sourceOutput.`);
    }
    const addrRes = lockingBytecodeToCashAddress({
      bytecode: src.lockingBytecode,
      prefix: networkPrefix(network),
    });
    return {
      txid,
      vout: inp.outpointIndex,
      satoshis: Number(src.valueSatoshis),
      address: typeof addrRes === 'string' ? null : addrRes.address,
    };
  });

  const outputs = decoded.outputs.map((out, index) => {
    const lockingBytecodeHex = binToHex(out.lockingBytecode);
    if (out.lockingBytecode.length > 0 && out.lockingBytecode[0] === 0x6a) {
      return {
        index,
        satoshis: Number(out.valueSatoshis),
        lockingBytecodeHex,
        address: null,
        opReturn: {
          rawHex: lockingBytecodeHex,
          anchor: decodeAnchorOpReturnBrowser(out.lockingBytecode),
        },
      };
    }
    const addrRes = lockingBytecodeToCashAddress({
      bytecode: out.lockingBytecode,
      prefix: networkPrefix(network),
    });
    return {
      index,
      satoshis: Number(out.valueSatoshis),
      lockingBytecodeHex,
      address: typeof addrRes === 'string' ? null : addrRes.address,
      opReturn: null,
    };
  });

  const totalInputSats = inputs.reduce((sum, i) => sum + i.satoshis, 0);
  const totalOutputSats = outputs.reduce((sum, o) => sum + o.satoshis, 0);
  const feeSats = totalInputSats - totalOutputSats;
  if (feeSats < 0) {
    throw new Error(`Unsigned transaction outputs (${totalOutputSats}) exceed inputs (${totalInputSats}).`);
  }

  let verifiedContract: VerifiedDecodedWcTx['verifiedContract'];
  if (options.escrowParams) {
    const derived = deriveHashLockEscrowAddress({ ...options.escrowParams, network });
    const expectedLockHex = binToHex(derived.lockingBytecode);
    const matchOut = outputs.find((o) => o.lockingBytecodeHex === expectedLockHex);
    if (!matchOut) {
      throw new Error(
        `Transaction output does not match compiled ${HASH_LOCK_ESCROW_CONTRACT_NAME} contract (${derived.escrowAddress}).`,
      );
    }
    const scriptHashHex = binToHex(hash256(derived.redeemScript));
    // P2SH32 locking bytecode is strictly OP_HASH256 (0xaa) PUSH32 (0x20) <32B hash256> OP_EQUAL (0x87)
    const expectedP2sh32Hex = `aa20${scriptHashHex}87`;
    if (matchOut.lockingBytecodeHex !== expectedP2sh32Hex) {
      throw new Error('Verified escrow output is not a valid P2SH32 commitment to the redeem script.');
    }
    verifiedContract = {
      contractName: HASH_LOCK_ESCROW_CONTRACT_NAME,
      source: HASH_LOCK_ESCROW_SOURCE,
      escrowAddress: derived.escrowAddress,
      scriptHashHex,
      outputIndex: matchOut.index,
    };
  }

  if (options.expectedAnchor) {
    const expectedPrefix = options.expectedAnchor.creatorIdPrefixHex.toLowerCase();
    const expectedSha = options.expectedAnchor.listingSha256Hex.toLowerCase();
    const anchorOut = outputs.find(
      (o) =>
        o.opReturn?.anchor &&
        o.opReturn.anchor.creatorIdPrefixHex === expectedPrefix &&
        o.opReturn.anchor.listingSha256Hex === expectedSha,
    );
    if (!anchorOut) {
      throw new Error('Transaction OP_RETURN anchor output does not match the signed listing hash.');
    }
  }

  return {
    unsignedTxHash,
    inputs,
    outputs,
    totalInputSats,
    totalOutputSats,
    feeSats,
    verifiedContract,
  };
}

// Re-export the browser-safe Kaspa modules from the browser entrypoint as well.
export * from './kaspa.js';
export * from './kaspaRest.js';
