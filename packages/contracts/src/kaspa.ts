/**
 * Browser-safe Kaspa primitives for Hashwick's HashLockEscrow HTLC.
 *
 * This module is intentionally free of Node.js imports (`node:fs`, `node:crypto`, …) so it can be
 * bundled into the storefront and seller web apps. It implements:
 *
 * - Kaspa account-address encoding/decoding (CashAddr-style bech32 with the Kaspa polymod).
 * - BIP-340 Schnorr key helpers.
 * - The HashLockEscrow P2SH redeem script and BLAKE2b-256 P2SH address derivation.
 * - Kaspa consensus transaction signing hashes (`version = 0`) and txids, matching
 *   `kaspanet/rusty-kaspa` (`consensus/core/src/hashing/{sighash,tx}.rs`).
 * - Fund / claim / refund transaction builders and preimage extraction.
 *
 * All integers in Kaspa's signing serialization are little-endian. BLAKE2b domain separation uses
 * the ASCII strings `TransactionSigningHash` and `TransactionID` as keyed BLAKE2b-256 keys.
 */

import { schnorr } from '@noble/curves/secp256k1';
import { blake2b } from '@noble/hashes/blake2b';
import { sha256 } from '@noble/hashes/sha256';

// ---------------------------------------------------------------------------------------------
// Byte / integer helpers
// ---------------------------------------------------------------------------------------------

const SECP256K1_ORDER =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** Convert a lowercase/uppercase hex string into bytes. */
export function kaspaHexToBytes(hex: string): Uint8Array {
  const normalized = hex.trim();
  if (normalized.length % 2 !== 0) {
    throw new Error(`Invalid hex string (odd length): ${hex}`);
  }
  const out = new Uint8Array(normalized.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isFinite(byte)) throw new Error(`Invalid hex string: ${hex}`);
    out[i] = byte;
  }
  return out;
}

/** Convert bytes into a lowercase hex string. */
export function kaspaBytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

/** Decode an unsigned little-endian integer (Kaspa script-number payloads are LE). */
function bytesToBigIntLE(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]);
  return value;
}

function bigIntToBytes32(value: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let remaining = value;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  if (remaining !== 0n) throw new Error('Value does not fit in 32 bytes');
  return out;
}

function toBigInt(value: bigint | number | string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new Error(`Expected integer, got ${value}`);
    return BigInt(value);
  }
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  throw new Error(`Expected integer value, got ${String(value)}`);
}

function toU8(value: number | bigint): Uint8Array {
  const n = Number(toBigInt(value));
  if (n < 0 || n > 0xff) throw new Error(`u8 out of range: ${n}`);
  return Uint8Array.of(n);
}

function toU16LE(value: number | bigint): Uint8Array {
  const n = Number(toBigInt(value));
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error(`u16 out of range: ${n}`);
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, n, true);
  return out;
}

function toU32LE(value: number | bigint): Uint8Array {
  const n = Number(toBigInt(value));
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error(`u32 out of range: ${n}`);
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, true);
  return out;
}

function toU64LE(value: number | bigint): Uint8Array {
  const n = toBigInt(value);
  if (n < 0n || n > 0xffffffffffffffffn) throw new Error(`u64 out of range: ${n}`);
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, n, true);
  return out;
}

/** `write_var_bytes`: u64 little-endian length followed by the bytes. */
function writeVarBytes(bytes: Uint8Array): Uint8Array {
  return concatBytes(toU64LE(bytes.length), bytes);
}

function asBytes(value: string | Uint8Array): Uint8Array {
  return typeof value === 'string' ? kaspaHexToBytes(value) : value;
}

// ---------------------------------------------------------------------------------------------
// Kaspa networks & addresses
// ---------------------------------------------------------------------------------------------

export type KaspaNetwork = 'testnet-10' | 'mainnet';

export type KaspaAddressVersion = 0 | 1 | 8;

export type KaspaAddressPrefix = 'kaspa' | 'kaspatest';

const KASPA_ADDRESS_PREFIXES: Record<KaspaNetwork, KaspaAddressPrefix> = {
  'testnet-10': 'kaspatest',
  mainnet: 'kaspa',
};

const KASPA_PREFIX_NETWORKS: Record<KaspaAddressPrefix, KaspaNetwork> = {
  kaspatest: 'testnet-10',
  kaspa: 'mainnet',
};

const KASPA_ADDRESS_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

const KASPA_POLYMOD_GENERATORS = [
  0x98f2bc8e61n,
  0x79b76d99e2n,
  0xf33e5fb3c4n,
  0xae2eabe2a8n,
  0x1e4f43e470n,
];

const KASPA_VERSION_LENGTHS: Record<KaspaAddressVersion, number> = {
  0: 32, // PubKey (x-only BIP-340 Schnorr)
  1: 33, // PubKeyECDSA (compressed secp256k1)
  8: 32, // ScriptHash (BLAKE2b-256 of the redeem script)
};

function kaspaPolymod(values: Iterable<number>): bigint {
  let checksum = 1n;
  for (const value of values) {
    const top = checksum >> 35n;
    checksum = ((checksum & 0x07ffffffffn) << 5n) ^ BigInt(value);
    for (let i = 0; i < KASPA_POLYMOD_GENERATORS.length; i++) {
      if ((top >> BigInt(i)) & 1n) checksum ^= KASPA_POLYMOD_GENERATORS[i];
    }
  }
  return checksum ^ 1n;
}

/** Convert 8-bit bytes into 5-bit words, padding the final word with zero bits. */
function convert8To5(bytes: Uint8Array): number[] {
  const words: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((buffer >> bits) & 0x1f);
      buffer &= (1 << bits) - 1;
    }
  }
  if (bits > 0) words.push((buffer << (5 - bits)) & 0x1f);
  return words;
}

/** Convert 5-bit words into 8-bit bytes, discarding the final zero padding bits. */
function convert5To8(words: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(Math.floor((words.length * 5) / 8));
  let index = 0;
  let buffer = 0;
  let bits = 0;
  for (const word of words) {
    buffer = (buffer << 5) | (word & 0x1f);
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      bytes[index++] = (buffer >> bits) & 0xff;
      buffer &= (1 << bits) - 1;
    }
  }
  return bytes;
}

function prefixToFiveBit(prefix: string): number[] {
  return Array.from(new TextEncoder().encode(prefix), (byte) => byte & 0x1f);
}

/** Encode a Kaspa address (`kaspa:...` / `kaspatest:...`) for a given payload version. */
export function encodeKaspaAddress(
  network: KaspaNetwork,
  version: KaspaAddressVersion,
  payload: Uint8Array,
): string {
  const expectedLength = KASPA_VERSION_LENGTHS[version];
  if (expectedLength === undefined) {
    throw new Error(`Unsupported Kaspa address version: ${String(version)}`);
  }
  if (payload.length !== expectedLength) {
    throw new Error(
      `Kaspa address version ${version} expects a ${expectedLength}-byte payload, got ${payload.length}`,
    );
  }
  const prefix = KASPA_ADDRESS_PREFIXES[network];
  if (!prefix) throw new Error(`Unsupported Kaspa network: ${String(network)}`);

  const dataWords = convert8To5(concatBytes(Uint8Array.of(version), payload));
  const checksum = kaspaPolymod([...prefixToFiveBit(prefix), 0, ...dataWords, ...new Array(8).fill(0)]);

  const checksumBytes = new Uint8Array(8);
  new DataView(checksumBytes.buffer).setBigUint64(0, checksum, false);
  const checksumWords = convert8To5(checksumBytes.subarray(3)); // exactly 8 five-bit words

  const encoded = [...dataWords, ...checksumWords]
    .map((word) => KASPA_ADDRESS_CHARSET[word])
    .join('');
  return `${prefix}:${encoded}`;
}

export interface DecodedKaspaAddress {
  network: KaspaNetwork;
  prefix: KaspaAddressPrefix;
  version: KaspaAddressVersion;
  payload: Uint8Array;
}

/** Decode and fully validate a Kaspa address. Throws on any invalid prefix/checksum/version/length. */
export function decodeKaspaAddress(address: string): DecodedKaspaAddress {
  const trimmed = address.trim();
  const separator = trimmed.indexOf(':');
  if (separator < 0) throw new Error('Kaspa address is missing its network prefix');
  const prefix = trimmed.slice(0, separator) as KaspaAddressPrefix;
  const network = KASPA_PREFIX_NETWORKS[prefix];
  if (!network) throw new Error(`Invalid Kaspa address prefix: ${prefix}`);
  const body = trimmed.slice(separator + 1);
  if (body.length < 8) throw new Error('Kaspa address is too short');

  const words = new Uint8Array(body.length);
  for (let i = 0; i < body.length; i++) {
    const index = KASPA_ADDRESS_CHARSET.indexOf(body[i]);
    if (index < 0) throw new Error(`Invalid Kaspa address character: ${body[i]}`);
    words[i] = index;
  }

  const dataWords = words.subarray(0, words.length - 8);
  const checksumWords = words.subarray(words.length - 8);
  const expected = kaspaPolymod([...prefixToFiveBit(prefix), 0, ...dataWords, ...checksumWords]);
  if (expected !== 0n) throw new Error('Invalid Kaspa address checksum');

  const decoded = convert5To8(dataWords);
  if (decoded.length < 1) throw new Error('Kaspa address has no payload');
  const version = decoded[0] as KaspaAddressVersion;
  const expectedLength = KASPA_VERSION_LENGTHS[version];
  if (expectedLength === undefined) throw new Error(`Invalid Kaspa address version: ${version}`);
  const payload = decoded.subarray(1);
  if (payload.length !== expectedLength) {
    throw new Error(
      `Kaspa address version ${version} expects a ${expectedLength}-byte payload, got ${payload.length}`,
    );
  }
  return { network, prefix, version, payload: payload.slice() };
}

/** Return true when `address` decodes and (optionally) belongs to `expectedNetwork`. */
export function isValidKaspaAddress(address: string, expectedNetwork?: KaspaNetwork): boolean {
  try {
    const decoded = decodeKaspaAddress(address);
    return expectedNetwork === undefined || decoded.network === expectedNetwork;
  } catch {
    return false;
  }
}

export interface KaspaScriptPublicKeyResult {
  version: 0;
  script: Uint8Array;
  scriptHex: string;
}

/** Convert a Kaspa address into its script public key bytes (script version 0). */
export function kaspaAddressToScriptPublicKey(address: string): KaspaScriptPublicKeyResult {
  const decoded = decodeKaspaAddress(address);
  let script: Uint8Array;
  if (decoded.version === 0) {
    script = concatBytes(Uint8Array.of(0x20), decoded.payload, Uint8Array.of(0xac));
  } else if (decoded.version === 1) {
    script = concatBytes(Uint8Array.of(0x21), decoded.payload, Uint8Array.of(0xab));
  } else {
    script = concatBytes(Uint8Array.of(0xaa, 0x20), decoded.payload, Uint8Array.of(0x87));
  }
  return { version: 0, script, scriptHex: kaspaBytesToHex(script) };
}

/** Convert a script public key back into an address, or return null for non-standard scripts. */
export function scriptPublicKeyToKaspaAddress(
  scriptHexOrBytes: string | Uint8Array,
  network: KaspaNetwork,
): string | null {
  const script = typeof scriptHexOrBytes === 'string' ? kaspaHexToBytes(scriptHexOrBytes) : scriptHexOrBytes;
  if (script.length === 34 && script[0] === 0x20 && script[33] === 0xac) {
    return encodeKaspaAddress(network, 0, script.subarray(1, 33));
  }
  if (script.length === 35 && script[0] === 0x21 && script[34] === 0xab) {
    return encodeKaspaAddress(network, 1, script.subarray(1, 34));
  }
  if (script.length === 35 && script[0] === 0xaa && script[1] === 0x20 && script[34] === 0x87) {
    return encodeKaspaAddress(network, 8, script.subarray(2, 34));
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------------------------

/** Clamp arbitrary 32 bytes into a valid secp256k1 scalar (deterministic). */
export function normalizeKaspaPrivateKey(privateKey: Uint8Array): Uint8Array {
  if (privateKey.length !== 32) {
    throw new Error(`Expected a 32-byte private key, got ${privateKey.length}`);
  }
  const scalar = (bytesToBigInt(privateKey) % (SECP256K1_ORDER - 1n)) + 1n;
  return bigIntToBytes32(scalar);
}

/** Derive the 32-byte x-only BIP-340 Schnorr public key from a private key. */
export function kaspaPrivateKeyToXOnlyPublicKey(privateKey: Uint8Array | string): Uint8Array {
  const bytes = typeof privateKey === 'string' ? kaspaHexToBytes(privateKey) : privateKey;
  if (bytes.length !== 32) throw new Error(`Expected a 32-byte private key, got ${bytes.length}`);
  return schnorr.getPublicKey(bytes);
}

export interface KaspaKeypair {
  network: KaspaNetwork;
  privateKeyHex: string;
  publicKeyHex: string;
  address: string;
}

/** Generate a fresh Kaspa keypair (x-only Schnorr pubkey, address version 0). */
export function generateKaspaKeypair(network: KaspaNetwork = 'testnet-10'): KaspaKeypair {
  for (let attempt = 0; attempt < 16; attempt++) {
    const bytes = new Uint8Array(32);
    globalThis.crypto.getRandomValues(bytes);
    const privateKey = normalizeKaspaPrivateKey(bytes);
    const privateKeyHex = kaspaBytesToHex(privateKey);
    const publicKeyHex = kaspaBytesToHex(kaspaPrivateKeyToXOnlyPublicKey(privateKey));
    return {
      network,
      privateKeyHex,
      publicKeyHex,
      address: encodeKaspaAddress(network, 0, kaspaHexToBytes(publicKeyHex)),
    };
  }
  throw new Error('Failed to generate a valid Kaspa private key');
}

/** Derive a Kaspa keypair and address from a 32-byte private key hex string. */
export function kaspaKeypairFromPrivateKey(
  privateKeyHex: string,
  network: KaspaNetwork = 'testnet-10',
): KaspaKeypair {
  const bytes = kaspaHexToBytes(privateKeyHex);
  if (bytes.length !== 32) throw new Error(`Expected a 32-byte private key, got ${bytes.length}`);
  const value = bytesToBigInt(bytes);
  if (value === 0n || value >= SECP256K1_ORDER) {
    throw new Error('Private key is not a valid secp256k1 scalar');
  }
  const publicKeyHex = kaspaBytesToHex(kaspaPrivateKeyToXOnlyPublicKey(bytes));
  return {
    network,
    privateKeyHex: kaspaBytesToHex(bytes),
    publicKeyHex,
    address: encodeKaspaAddress(network, 0, kaspaHexToBytes(publicKeyHex)),
  };
}

// ---------------------------------------------------------------------------------------------
// Script helpers & HashLockEscrow P2SH
// ---------------------------------------------------------------------------------------------

/** Minimal data-push encoding used by Kaspa script (OP_0 / direct / PUSHDATA1 / PUSHDATA2). */
export function pushScriptData(bytes: Uint8Array): Uint8Array {
  const length = bytes.length;
  if (length === 0) return Uint8Array.of(0x00);
  if (length <= 75) return concatBytes(Uint8Array.of(length), bytes);
  if (length <= 0xff) return concatBytes(Uint8Array.of(0x4c, length), bytes);
  if (length <= 0xffff) {
    return concatBytes(Uint8Array.of(0x4d, length & 0xff, (length >> 8) & 0xff), bytes);
  }
  throw new Error(`Script push is too large: ${length} bytes`);
}

/** Minimal unsigned little-endian integer encoding (at least one byte). */
export function encodeKaspaUnsignedLE(value: number | bigint): Uint8Array {
  let remaining = toBigInt(value);
  if (remaining <= 0n) throw new Error(`Expected a positive integer, got ${remaining}`);
  const bytes: number[] = [];
  while (remaining > 0n) {
    bytes.push(Number(remaining & 0xffn));
    remaining >>= 8n;
  }
  if (bytes.length === 0) bytes.push(0);
  return Uint8Array.from(bytes);
}

export interface KaspaHashLockParams {
  /** 32-byte x-only BIP-340 Schnorr public key hex. */
  buyerPubkeyHex: string;
  /** 32-byte x-only BIP-340 Schnorr public key hex. */
  sellerPubkeyHex: string;
  /** 32-byte SHA-256(preimage) hex. */
  hashLockHex: string;
  /** Relative DAA-score sequence lock for the buyer refund branch. */
  refundTimeoutDaaScores: number;
}

/**
 * Build the exact Kaspa HashLockEscrow P2SH redeem script:
 *
 * ```
 * OP_IF
 *   OP_SIZE <32> OP_EQUALVERIFY
 *   OP_SHA256 <hashLock32> OP_EQUALVERIFY
 *   <sellerPubkey32> OP_CHECKSIG
 * OP_ELSE
 *   <refundTimeoutLE> OP_CHECKSEQUENCEVERIFY  // CSV pops its operand on Kaspa
 *   <buyerPubkey32> OP_CHECKSIG
 * OP_ENDIF
 * ```
 */
export function buildKaspaHashLockRedeemScript(params: KaspaHashLockParams): Uint8Array {
  const buyerPubkey = kaspaHexToBytes(params.buyerPubkeyHex);
  const sellerPubkey = kaspaHexToBytes(params.sellerPubkeyHex);
  const hashLock = kaspaHexToBytes(params.hashLockHex);
  if (buyerPubkey.length !== 32) throw new Error('buyerPubkeyHex must be 32 bytes');
  if (sellerPubkey.length !== 32) throw new Error('sellerPubkeyHex must be 32 bytes');
  if (hashLock.length !== 32) throw new Error('hashLockHex must be 32 bytes');
  if (
    !Number.isInteger(params.refundTimeoutDaaScores) ||
    params.refundTimeoutDaaScores < 1 ||
    params.refundTimeoutDaaScores > 0xffffffff
  ) {
    throw new Error('refundTimeoutDaaScores must be an integer between 1 and 2^32-1');
  }

  return concatBytes(
    Uint8Array.of(0x63), // OP_IF
    Uint8Array.of(0x82), // OP_SIZE
    Uint8Array.of(0x01, 0x20), // push 32
    Uint8Array.of(0x88), // OP_EQUALVERIFY
    Uint8Array.of(0xa8), // OP_SHA256
    pushScriptData(hashLock),
    Uint8Array.of(0x88), // OP_EQUALVERIFY
    pushScriptData(sellerPubkey),
    Uint8Array.of(0xac), // OP_CHECKSIG
    Uint8Array.of(0x67), // OP_ELSE
    pushScriptData(encodeKaspaUnsignedLE(params.refundTimeoutDaaScores)),
    Uint8Array.of(0xb1), // OP_CHECKSEQUENCEVERIFY (pops operand; no OP_DROP)
    pushScriptData(buyerPubkey),
    Uint8Array.of(0xac), // OP_CHECKSIG
    Uint8Array.of(0x68), // OP_ENDIF
  );
}

interface ParsedScriptPush {
  data: Uint8Array;
  next: number;
}

function readScriptPush(script: Uint8Array, offset: number): ParsedScriptPush | null {
  if (offset >= script.length) return null;
  const opcode = script[offset++];
  if (opcode === 0x00) return { data: new Uint8Array(0), next: offset };
  if (opcode >= 0x01 && opcode <= 0x4b) {
    if (offset + opcode > script.length) return null;
    return { data: script.slice(offset, offset + opcode), next: offset + opcode };
  }
  if (opcode === 0x4c) {
    if (offset + 1 > script.length) return null;
    const length = script[offset++];
    if (offset + length > script.length) return null;
    return { data: script.slice(offset, offset + length), next: offset + length };
  }
  if (opcode === 0x4d) {
    if (offset + 2 > script.length) return null;
    const length = script[offset] | (script[offset + 1] << 8);
    offset += 2;
    if (offset + length > script.length) return null;
    return { data: script.slice(offset, offset + length), next: offset + length };
  }
  if (opcode === 0x4e) {
    if (offset + 4 > script.length) return null;
    const length =
      (script[offset] |
        (script[offset + 1] << 8) |
        (script[offset + 2] << 16) |
        (script[offset + 3] << 24)) >>>
      0;
    offset += 4;
    if (offset + length > script.length) return null;
    return { data: script.slice(offset, offset + length), next: offset + length };
  }
  if (opcode >= 0x51 && opcode <= 0x60) {
    return { data: Uint8Array.of(opcode - 0x50), next: offset };
  }
  return null;
}

export interface ParsedKaspaHashLockRedeemScript {
  buyerPubkeyHex: string;
  sellerPubkeyHex: string;
  hashLockHex: string;
  refundTimeoutDaaScores: number;
}

/** Parse the canonical HashLockEscrow redeem script. Returns null when it does not match. */
export function parseKaspaHashLockRedeemScript(
  scriptHexOrBytes: string | Uint8Array,
): ParsedKaspaHashLockRedeemScript | null {
  const script =
    typeof scriptHexOrBytes === 'string' ? kaspaHexToBytes(scriptHexOrBytes) : scriptHexOrBytes;
  let offset = 0;
  const expectOpcode = (opcode: number): boolean => {
    if (offset >= script.length || script[offset] !== opcode) return false;
    offset += 1;
    return true;
  };
  const read = (): Uint8Array | null => {
    const push = readScriptPush(script, offset);
    if (!push) return null;
    offset = push.next;
    return push.data;
  };
  try {
    if (!expectOpcode(0x63)) return null; // OP_IF
    if (!expectOpcode(0x82)) return null; // OP_SIZE
    const sizePush = read();
    if (!sizePush || sizePush.length !== 1 || sizePush[0] !== 0x20) return null;
    if (!expectOpcode(0x88)) return null; // OP_EQUALVERIFY
    if (!expectOpcode(0xa8)) return null; // OP_SHA256
    const hashLock = read();
    if (!hashLock || hashLock.length !== 32) return null;
    if (!expectOpcode(0x88)) return null;
    const sellerPubkey = read();
    if (!sellerPubkey || sellerPubkey.length !== 32) return null;
    if (!expectOpcode(0xac)) return null; // OP_CHECKSIG
    if (!expectOpcode(0x67)) return null; // OP_ELSE
    const timeoutPush = read();
    if (!timeoutPush || timeoutPush.length < 1 || timeoutPush.length > 8) return null;
    const timeout = Number(bytesToBigIntLE(timeoutPush));
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 0xffffffff) return null;
    if (!expectOpcode(0xb1)) return null; // OP_CHECKSEQUENCEVERIFY
    const buyerPubkey = read();
    if (!buyerPubkey || buyerPubkey.length !== 32) return null;
    if (!expectOpcode(0xac)) return null;
    if (!expectOpcode(0x68)) return null; // OP_ENDIF
    if (offset !== script.length) return null;
    return {
      buyerPubkeyHex: kaspaBytesToHex(buyerPubkey),
      sellerPubkeyHex: kaspaBytesToHex(sellerPubkey),
      hashLockHex: kaspaBytesToHex(hashLock),
      refundTimeoutDaaScores: timeout,
    };
  } catch {
    return null;
  }
}

/** Unkeyed BLAKE2b-256 (Kaspa's P2SH script hash). */
export function kaspaBlake2b256(data: Uint8Array): Uint8Array {
  return blake2b(data, { dkLen: 32 });
}

/** `OP_BLAKE2B <32-byte hash> OP_EQUAL` script public key for a redeem script. */
export function kaspaP2shScriptPublicKey(redeemScript: Uint8Array | string): Uint8Array {
  const script = typeof redeemScript === 'string' ? kaspaHexToBytes(redeemScript) : redeemScript;
  return concatBytes(Uint8Array.of(0xaa, 0x20), kaspaBlake2b256(script), Uint8Array.of(0x87));
}

export interface DerivedKaspaEscrow {
  escrowAddress: string;
  redeemScriptHex: string;
  scriptPublicKeyHex: string;
}

/** Derive the canonical P2SH HashLockEscrow address for a Kaspa HTLC. */
export function deriveKaspaEscrowAddress(
  params: KaspaHashLockParams & { network: KaspaNetwork },
): DerivedKaspaEscrow {
  const redeemScript = buildKaspaHashLockRedeemScript(params);
  const scriptPublicKey = kaspaP2shScriptPublicKey(redeemScript);
  const scriptHash = scriptPublicKey.subarray(2, 34);
  return {
    escrowAddress: encodeKaspaAddress(params.network, 8, scriptHash),
    redeemScriptHex: kaspaBytesToHex(redeemScript),
    scriptPublicKeyHex: kaspaBytesToHex(scriptPublicKey),
  };
}

// ---------------------------------------------------------------------------------------------
// Transaction model & consensus hashing
// ---------------------------------------------------------------------------------------------

export const SUBNETWORK_ID_NATIVE: Uint8Array = new Uint8Array(20);
export const SUBNETWORK_ID_NATIVE_HEX = kaspaBytesToHex(SUBNETWORK_ID_NATIVE);

export const SIG_HASH_ALL = 0x01;
export const SIG_HASH_NONE = 0x02;
export const SIG_HASH_SINGLE = 0x04;
export const SIG_HASH_ANYONECANPAY = 0x80;

export const KASPA_DEFAULT_FEE_SOMPI = 5_000n;
export const KASPA_DUST_THRESHOLD_SOMPI = 100_000n;
/**
 * Measured compute-only mass of a single-UTXO Kaspa escrow spend (claim or refund); a live node
 * reported "compute mass 1774" for this transaction shape. Used to scale a feerate-based fee
 * when the exact tx-mass estimate is unavailable.
 */
export const KASPA_ESCROW_SPEND_COMPUTE_MASS = 2_000;
/**
 * Last-resort fee floor for Kaspa escrow spends when neither the tx-mass estimate nor the live
 * feerate is available. Clears a 100 sompi/mass network minimum (the highest observed on
 * testnet-10) for the ~1,774 compute-mass spend shape with headroom, so an estimate outage
 * degrades to a slightly higher fee rather than an on-chain rejection ("fees under the
 * required amount").
 */
export const KASPA_ESCROW_SPEND_FLOOR_FEE_SOMPI = 250_000n;
/**
 * Minimum output value that carries zero Kaspa storage mass (2 KAS). Kaspa charges storage mass
 * hyperbolically on small outputs, and near the 10M-maximum transaction mass an output below this
 * value makes wallets reject the transaction outright ("Storage mass exceeds maximum"). Verified
 * empirically against api-tn10.kaspa.org and api.kaspa.org: at exactly 200,000,000 sompi the
 * storage-mass component is 0 on both networks (compute-only mass 1,680 for a 1-input anchor).
 * A′ zero-fee anchors size their change output with this value so the anchor and the wallet's
 * funding payment both stay compute-mass-only; the change parks at the seller's own derived
 * address and remains theirs to reclaim.
 */
export const KASPA_STORAGE_MASS_FREE_SOMPI = 200_000_000n;

/** `HWK1` magic prefix used by Hashwick listing anchors. */
export const KASPA_ANCHOR_MAGIC_BYTES: Uint8Array = Uint8Array.of(0x48, 0x57, 0x4b, 0x31);
/** Raw byte length: `"HWK1" (4B) || creatorIdPrefix (20B) || listingSha256 (32B)`. */
export const KASPA_ANCHOR_PAYLOAD_LENGTH = 56;

export interface KaspaAnchorPayloadData {
  /** First 20 bytes of the creator's 32-byte ML-DSA-65 ID hash (40 hex chars). */
  creatorIdPrefixHex: string;
  /** Full 32-byte SHA-256 of the canonical SignedListing JSON (64 hex chars). */
  listingSha256Hex: string;
}

/**
 * Encode the `HWK1 || creatorIdPrefix(20B) || listingSha256(32B)` byte layout as a raw Kaspa
 * transaction-level `payload` (no BCH `OP_RETURN` wrapper). Must match
 * `@hashwick/protocol`'s `encodeKaspaAnchorPayload` byte-for-byte.
 */
export function encodeKaspaAnchorPayload(data: KaspaAnchorPayloadData): Uint8Array {
  const creatorPrefix = kaspaHexToBytes(data.creatorIdPrefixHex);
  const listingHash = kaspaHexToBytes(data.listingSha256Hex);
  if (creatorPrefix.length !== 20) {
    throw new Error(`creatorIdPrefixHex must be 20 bytes, got ${creatorPrefix.length}`);
  }
  if (listingHash.length !== 32) {
    throw new Error(`listingSha256Hex must be 32 bytes, got ${listingHash.length}`);
  }
  const out = new Uint8Array(KASPA_ANCHOR_PAYLOAD_LENGTH);
  out.set(KASPA_ANCHOR_MAGIC_BYTES, 0);
  out.set(creatorPrefix, 4);
  out.set(listingHash, 24);
  return out;
}

export interface KaspaOutpoint {
  transactionId: string;
  index: number;
}

export interface KaspaScriptPublicKey {
  version: number;
  /** Script bytes as hex (not including the version). */
  scriptPublicKey: string;
}

export interface KaspaTransactionInput {
  previousOutpoint: KaspaOutpoint;
  /** Hex-encoded signature script. */
  signatureScript: string;
  sequence: number | bigint;
  sigOpCount: number;
}

export interface KaspaTransactionOutput {
  amount: number | bigint | string;
  scriptPublicKey: KaspaScriptPublicKey;
}

export interface KaspaTransaction {
  version: number;
  inputs: KaspaTransactionInput[];
  outputs: KaspaTransactionOutput[];
  lockTime?: number | bigint;
  subnetworkId?: string;
  gas?: number | bigint;
  /** Hex-encoded payload. */
  payload?: string;
}

export interface KaspaUtxo {
  outpoint: KaspaOutpoint;
  utxoEntry: {
    amount: number | bigint | string;
    /** Accepts either the REST shape (`{ scriptPublicKey }`) or a full script public key. */
    scriptPublicKey: string | { scriptPublicKey: string; version?: number };
    blockDaaScore?: number | bigint | string;
    isCoinbase?: boolean;
  };
  address?: string;
}

/** Keyed BLAKE2b-256 (used for Kaspa's domain-separated consensus hashes). */
export function blake2bKeyed(keyStr: string, data: Uint8Array): Uint8Array {
  return blake2b(data, { dkLen: 32, key: new TextEncoder().encode(keyStr) });
}

function transactionSigningHash(data: Uint8Array): Uint8Array {
  return blake2bKeyed('TransactionSigningHash', data);
}

function transactionIdHash(data: Uint8Array): Uint8Array {
  return blake2bKeyed('TransactionID', data);
}

function utxoScriptHex(utxo: KaspaUtxo): string {
  const spk = utxo.utxoEntry.scriptPublicKey;
  return typeof spk === 'string' ? spk : spk.scriptPublicKey;
}

function utxoScriptVersion(utxo: KaspaUtxo): number {
  const spk = utxo.utxoEntry.scriptPublicKey;
  return typeof spk === 'string' ? 0 : (spk.version ?? 0);
}

function hashOutput(output: KaspaTransactionOutput): Uint8Array {
  const script = kaspaHexToBytes(output.scriptPublicKey.scriptPublicKey);
  return concatBytes(
    toU64LE(toBigInt(output.amount)),
    toU16LE(output.scriptPublicKey.version),
    writeVarBytes(script),
  );
}

function subnetworkBytes(tx: KaspaTransaction): Uint8Array {
  const hex = tx.subnetworkId ?? SUBNETWORK_ID_NATIVE_HEX;
  const bytes = kaspaHexToBytes(hex);
  if (bytes.length !== 20) throw new Error('subnetworkId must be 20 bytes');
  return bytes;
}

function payloadBytes(tx: KaspaTransaction): Uint8Array {
  return kaspaHexToBytes(tx.payload ?? '');
}

function isNativeSubnetwork(tx: KaspaTransaction): boolean {
  return subnetworkBytes(tx).every((byte) => byte === 0);
}

/**
 * Compute the Kaspa version-0 Schnorr signing hash for one input.
 *
 * Matches `calc_schnorr_signature_hash` in `rusty-kaspa` (`version = 0`).
 */
export function calcKaspaSchnorrSighash(
  tx: KaspaTransaction,
  utxos: KaspaUtxo[],
  inputIndex: number,
  sigHashType: number = SIG_HASH_ALL,
): Uint8Array {
  if (tx.version !== 0) {
    throw new Error(`Only Kaspa transaction version 0 is supported, got ${tx.version}`);
  }
  if (!Number.isInteger(inputIndex) || inputIndex < 0 || inputIndex >= tx.inputs.length) {
    throw new Error(`Invalid input index: ${inputIndex}`);
  }
  if (utxos.length !== tx.inputs.length) {
    throw new Error(
      `Sighash requires one UTXO per input (${tx.inputs.length} inputs, ${utxos.length} UTXOs)`,
    );
  }
  const baseType = sigHashType & 0x07;
  const anyoneCanPay = (sigHashType & SIG_HASH_ANYONECANPAY) !== 0;
  const zeroHash = new Uint8Array(32);

  const previousOutputsHash = anyoneCanPay
    ? zeroHash
    : transactionSigningHash(
        concatBytes(
          ...tx.inputs.map((input) =>
            concatBytes(
              kaspaHexToBytes(input.previousOutpoint.transactionId),
              toU32LE(input.previousOutpoint.index),
            ),
          ),
        ),
      );

  const sequencesHash =
    baseType === SIG_HASH_SINGLE || baseType === SIG_HASH_NONE || anyoneCanPay
      ? zeroHash
      : transactionSigningHash(concatBytes(...tx.inputs.map((input) => toU64LE(input.sequence))));

  const sigOpCountsHash = anyoneCanPay
    ? zeroHash
    : transactionSigningHash(concatBytes(...tx.inputs.map((input) => toU8(input.sigOpCount))));

  let outputsHash: Uint8Array;
  if (baseType === SIG_HASH_NONE) {
    outputsHash = zeroHash;
  } else if (baseType === SIG_HASH_SINGLE) {
    outputsHash =
      inputIndex >= tx.outputs.length
        ? zeroHash
        : transactionSigningHash(hashOutput(tx.outputs[inputIndex]));
  } else {
    outputsHash = transactionSigningHash(concatBytes(...tx.outputs.map(hashOutput)));
  }

  const payload = payloadBytes(tx);
  const payloadHash =
    isNativeSubnetwork(tx) && payload.length === 0
      ? zeroHash
      : transactionSigningHash(writeVarBytes(payload));

  const input = tx.inputs[inputIndex];
  const utxo = utxos[inputIndex];
  const utxoScript = kaspaHexToBytes(utxoScriptHex(utxo));

  const preimage = concatBytes(
    toU16LE(tx.version),
    previousOutputsHash,
    sequencesHash,
    sigOpCountsHash,
    kaspaHexToBytes(input.previousOutpoint.transactionId),
    toU32LE(input.previousOutpoint.index),
    toU16LE(utxoScriptVersion(utxo)),
    writeVarBytes(utxoScript),
    toU64LE(toBigInt(utxo.utxoEntry.amount)),
    toU64LE(input.sequence),
    toU8(input.sigOpCount),
    outputsHash,
    toU64LE(tx.lockTime ?? 0),
    subnetworkBytes(tx),
    toU64LE(tx.gas ?? 0),
    payloadHash,
    toU8(sigHashType),
  );

  return transactionSigningHash(preimage);
}

/**
 * Compute the Kaspa version-0 transaction id (`txid`) as a big-endian hex string.
 *
 * The signature script is excluded and the empty signature script is serialized as a zero-length
 * var-bytes field, matching `id_v0` in `rusty-kaspa`.
 */
export function computeKaspaTxId(tx: KaspaTransaction): string {
  if (tx.version !== 0) {
    throw new Error(`Only Kaspa transaction version 0 is supported, got ${tx.version}`);
  }
  const payload = payloadBytes(tx);
  const preimage = concatBytes(
    toU16LE(tx.version),
    toU64LE(tx.inputs.length),
    ...tx.inputs.map((input) =>
      concatBytes(
        kaspaHexToBytes(input.previousOutpoint.transactionId),
        toU32LE(input.previousOutpoint.index),
        toU64LE(0), // empty signature script
        toU64LE(input.sequence),
      ),
    ),
    toU64LE(tx.outputs.length),
    ...tx.outputs.map((output) =>
      concatBytes(
        toU64LE(toBigInt(output.amount)),
        toU16LE(output.scriptPublicKey.version),
        writeVarBytes(kaspaHexToBytes(output.scriptPublicKey.scriptPublicKey)),
      ),
    ),
    toU64LE(tx.lockTime ?? 0),
    subnetworkBytes(tx),
    toU64LE(tx.gas ?? 0),
    writeVarBytes(payload),
  );
  return kaspaBytesToHex(transactionIdHash(preimage));
}

// ---------------------------------------------------------------------------------------------
// Transaction builders
// ---------------------------------------------------------------------------------------------

export interface BuiltKaspaTx {
  transaction: KaspaTransaction;
  txid: string;
  feeSompi: bigint;
  inputSompi: bigint;
  outputSompi: bigint;
  changeSompi: bigint;
  changeOutputIndex?: number;
}

function signKaspaSchnorr(
  privateKeyHex: string,
  sighash: Uint8Array,
  sigHashType: number,
): Uint8Array {
  // Deterministic BIP-340 nonce derivation (zero auxiliary randomness) keeps signed
  // transaction bytes reproducible for cross-language golden vectors while remaining a
  // valid, non-malleable Schnorr signature. The nonce still binds the key and message.
  const signature = schnorr.sign(
    sighash,
    kaspaHexToBytes(privateKeyHex),
    new Uint8Array(32),
  );
  return concatBytes(signature, Uint8Array.of(sigHashType));
}

function isP2pkScriptForPubkey(scriptHex: string, publicKeyHex: string): boolean {
  return scriptHex.toLowerCase() === `20${publicKeyHex.toLowerCase()}ac`;
}

function outputFromAddress(address: string, amountSompi: bigint): KaspaTransactionOutput {
  const spk = kaspaAddressToScriptPublicKey(address);
  return {
    amount: amountSompi,
    scriptPublicKey: { version: spk.version, scriptPublicKey: spk.scriptHex },
  };
}

function sumUtxoAmounts(utxos: KaspaUtxo[]): bigint {
  return utxos.reduce((sum, utxo) => sum + toBigInt(utxo.utxoEntry.amount), 0n);
}

function buildTxSkeleton(params: {
  inputs: Array<{ utxo: KaspaUtxo; sequence: number | bigint; sigOpCount: number }>;
  outputs: KaspaTransactionOutput[];
}): KaspaTransaction {
  return {
    version: 0,
    inputs: params.inputs.map(({ utxo, sequence, sigOpCount }) => ({
      previousOutpoint: {
        transactionId: utxo.outpoint.transactionId,
        index: utxo.outpoint.index,
      },
      signatureScript: '',
      sequence,
      sigOpCount,
    })),
    outputs: params.outputs,
    lockTime: 0,
    subnetworkId: SUBNETWORK_ID_NATIVE_HEX,
    gas: 0,
    payload: '',
  };
}

function finalizeBuiltTx(
  tx: KaspaTransaction,
  utxos: KaspaUtxo[],
  feeSompi: bigint,
  changeSompi: bigint,
  changeOutputIndex?: number,
): BuiltKaspaTx {
  const outputSompi = tx.outputs.reduce((sum, output) => sum + toBigInt(output.amount), 0n);
  return {
    transaction: tx,
    txid: computeKaspaTxId(tx),
    feeSompi,
    inputSompi: sumUtxoAmounts(utxos),
    outputSompi,
    changeSompi,
    ...(changeOutputIndex === undefined ? {} : { changeOutputIndex }),
  };
}

export interface BuildKaspaFundTxParams {
  /** P2PK wallet UTXOs controlled by `privateKeyHex`. */
  utxos: KaspaUtxo[];
  privateKeyHex: string;
  escrowAddress: string;
  amountSompi: number | bigint | string;
  /** Defaults to the P2PK address derived from `privateKeyHex`. */
  changeAddress?: string;
  network?: KaspaNetwork;
  feeSompi?: number | bigint;
  dustThresholdSompi?: number | bigint;
}

/** Build and sign a P2PK → P2SH HTLC funding transaction. */
export function buildKaspaFundTx(params: BuildKaspaFundTxParams): BuiltKaspaTx {
  if (params.utxos.length === 0) throw new Error('At least one wallet UTXO is required');
  const publicKeyHex = kaspaBytesToHex(kaspaPrivateKeyToXOnlyPublicKey(params.privateKeyHex));
  for (const utxo of params.utxos) {
    if (!isP2pkScriptForPubkey(utxoScriptHex(utxo), publicKeyHex)) {
      throw new Error('Every funding UTXO must be a P2PK output for the signing key');
    }
  }

  const amountSompi = toBigInt(params.amountSompi);
  if (amountSompi <= 0n) throw new Error('Fund amount must be positive');
  const fee = params.feeSompi === undefined ? KASPA_DEFAULT_FEE_SOMPI : toBigInt(params.feeSompi);
  if (fee < 0n) throw new Error('Fee must not be negative');
  const dust = toBigInt(params.dustThresholdSompi ?? KASPA_DUST_THRESHOLD_SOMPI);

  const totalIn = sumUtxoAmounts(params.utxos);
  const change = totalIn - amountSompi - fee;
  if (change < 0n) {
    throw new Error(
      `Wallet UTXOs (${totalIn} sompi) cannot cover ${amountSompi} sompi + ${fee} sompi fee`,
    );
  }

  const outputs: KaspaTransactionOutput[] = [outputFromAddress(params.escrowAddress, amountSompi)];
  let changeSompi = 0n;
  let changeOutputIndex: number | undefined;
  if (change >= dust) {
    const changeAddress =
      params.changeAddress ??
      kaspaKeypairFromPrivateKey(params.privateKeyHex, params.network ?? 'testnet-10').address;
    changeOutputIndex = outputs.length;
    outputs.push(outputFromAddress(changeAddress, change));
    changeSompi = change;
  }

  const tx = buildTxSkeleton({
    inputs: params.utxos.map((utxo) => ({ utxo, sequence: 0, sigOpCount: 1 })),
    outputs,
  });

  for (let i = 0; i < tx.inputs.length; i++) {
    const sighash = calcKaspaSchnorrSighash(tx, params.utxos, i, SIG_HASH_ALL);
    const signature = signKaspaSchnorr(params.privateKeyHex, sighash, SIG_HASH_ALL);
    tx.inputs[i].signatureScript = kaspaBytesToHex(pushScriptData(signature));
  }

  // Dust change is absorbed into the effective fee.
  const effectiveFee = changeSompi === 0n ? totalIn - amountSompi : fee;
  return finalizeBuiltTx(tx, params.utxos, effectiveFee, changeSompi, changeOutputIndex);
}

export interface BuildKaspaAnchorTxParams {
  /** One or more P2PK UTXOs controlled by `privateKeyHex` (normally the one-hop funding UTXO). */
  utxos: KaspaUtxo[];
  privateKeyHex: string;
  /** Storefront address that receives the non-refundable listing fee. */
  feeAddress: string;
  /** Exact storefront listing fee output amount in sompi. */
  storefrontFeeSompi: number | bigint | string;
  /** HWK1 payload committed by the signed transaction's transaction-level `payload`. */
  anchor: KaspaAnchorPayloadData;
  /** Defaults to the P2PK address derived from `privateKeyHex`. */
  changeAddress?: string;
  network?: KaspaNetwork;
  /** Miner/relay fee in sompi (defaults to `KASPA_DEFAULT_FEE_SOMPI`). Dust change is absorbed here. */
  feeSompi?: number | bigint;
  dustThresholdSompi?: number | bigint;
}

/**
 * Build and locally sign a Kaspa listing anchor transaction: a P2PK input funds an exact storefront
 * fee output (plus optional change), and the transaction-level `payload` carries the HWK1 binding.
 * The payload is part of the Schnorr sighash, so the signature commits to the listing content.
 */
export function buildKaspaAnchorTx(params: BuildKaspaAnchorTxParams): BuiltKaspaTx {
  if (params.utxos.length === 0) throw new Error('At least one funding UTXO is required');
  const publicKeyHex = kaspaBytesToHex(kaspaPrivateKeyToXOnlyPublicKey(params.privateKeyHex));
  for (const utxo of params.utxos) {
    if (!isP2pkScriptForPubkey(utxoScriptHex(utxo), publicKeyHex)) {
      throw new Error('Every funding UTXO must be a P2PK output for the signing key');
    }
  }

  const storefrontFee = toBigInt(params.storefrontFeeSompi);
  if (storefrontFee < 0n) throw new Error('Storefront fee must not be negative');
  const fee = params.feeSompi === undefined ? KASPA_DEFAULT_FEE_SOMPI : toBigInt(params.feeSompi);
  if (fee < 0n) throw new Error('Fee must not be negative');
  const dust = toBigInt(params.dustThresholdSompi ?? KASPA_DUST_THRESHOLD_SOMPI);

  const totalIn = sumUtxoAmounts(params.utxos);
  const change = totalIn - storefrontFee - fee;
  if (change < 0n) {
    throw new Error(
      `Funding UTXOs (${totalIn} sompi) cannot cover ${storefrontFee} sompi storefront fee + ${fee} sompi relay fee`,
    );
  }

  const outputs: KaspaTransactionOutput[] = [];
  if (storefrontFee > 0n) {
    outputs.push(outputFromAddress(params.feeAddress, storefrontFee));
  }
  let changeSompi = 0n;
  let changeOutputIndex: number | undefined;
  if (change >= dust) {
    const changeAddress =
      params.changeAddress ??
      kaspaKeypairFromPrivateKey(params.privateKeyHex, params.network ?? 'testnet-10').address;
    changeOutputIndex = outputs.length;
    outputs.push(outputFromAddress(changeAddress, change));
    changeSompi = change;
  }
  if (outputs.length === 0) {
    throw new Error('Anchor transaction would have no outputs');
  }

  const tx = buildTxSkeleton({
    inputs: params.utxos.map((utxo) => ({ utxo, sequence: 0, sigOpCount: 1 })),
    outputs,
  });
  // Set the payload BEFORE signing: it is covered by the Schnorr sighash and the v0 txid.
  tx.payload = kaspaBytesToHex(encodeKaspaAnchorPayload(params.anchor));

  for (let i = 0; i < tx.inputs.length; i++) {
    const sighash = calcKaspaSchnorrSighash(tx, params.utxos, i, SIG_HASH_ALL);
    const signature = signKaspaSchnorr(params.privateKeyHex, sighash, SIG_HASH_ALL);
    tx.inputs[i].signatureScript = kaspaBytesToHex(pushScriptData(signature));
  }

  // Dust change is absorbed into the effective fee.
  const effectiveFee = changeSompi === 0n ? totalIn - storefrontFee : fee;
  return finalizeBuiltTx(tx, params.utxos, effectiveFee, changeSompi, changeOutputIndex);
}

export interface BuildKaspaClaimTxParams {
  /** One or more P2SH HashLockEscrow UTXOs sharing the same redeem script. */
  utxos: KaspaUtxo[];
  sellerPrivateKeyHex: string;
  /** 32-byte preimage hex whose SHA-256 equals the redeem script hash lock. */
  preimageHex: string;
  redeemScriptHex: string;
  /** Optional explicit hash lock; validated against both the preimage and the redeem script. */
  hashLockHex?: string;
  /** Seller payout address. */
  payoutAddress: string;
  feeSompi?: number | bigint;
  dustThresholdSompi?: number | bigint;
  sigOpCount?: number;
}

/** Build and sign the seller's `claim(preimage)` transaction. */
export function buildKaspaClaimTx(params: BuildKaspaClaimTxParams): BuiltKaspaTx {
  if (params.utxos.length === 0) throw new Error('At least one escrow UTXO is required');
  const preimage = kaspaHexToBytes(params.preimageHex);
  if (preimage.length !== 32) throw new Error('preimageHex must be 32 bytes');
  const preimageHash = kaspaBytesToHex(sha256(preimage));
  const parsed = parseKaspaHashLockRedeemScript(params.redeemScriptHex);
  if (!parsed) throw new Error('redeemScriptHex is not a canonical HashLockEscrow script');
  if (preimageHash !== parsed.hashLockHex) {
    throw new Error('preimageHex does not match the redeem script hash lock');
  }
  if (params.hashLockHex && params.hashLockHex.toLowerCase() !== parsed.hashLockHex) {
    throw new Error('hashLockHex does not match the redeem script hash lock');
  }

  const sellerPubkeyHex = kaspaBytesToHex(
    kaspaPrivateKeyToXOnlyPublicKey(params.sellerPrivateKeyHex),
  );
  if (sellerPubkeyHex !== parsed.sellerPubkeyHex) {
    throw new Error('sellerPrivateKeyHex does not match the redeem script seller pubkey');
  }

  const redeemScript = kaspaHexToBytes(params.redeemScriptHex);
  const expectedP2shHex = kaspaBytesToHex(kaspaP2shScriptPublicKey(redeemScript));
  for (const utxo of params.utxos) {
    if (utxoScriptVersion(utxo) !== 0 || utxoScriptHex(utxo).toLowerCase() !== expectedP2shHex) {
      throw new Error('Every claim UTXO must pay the P2SH hash of redeemScriptHex');
    }
  }

  const totalIn = sumUtxoAmounts(params.utxos);
  const fee = params.feeSompi === undefined ? KASPA_DEFAULT_FEE_SOMPI : toBigInt(params.feeSompi);
  if (fee < 0n) throw new Error('Fee must not be negative');
  const dust = toBigInt(params.dustThresholdSompi ?? KASPA_DUST_THRESHOLD_SOMPI);
  const payout = totalIn - fee;
  if (payout < dust) {
    throw new Error(`Escrow UTXOs (${totalIn} sompi) are too small to cover the ${fee} sompi fee`);
  }

  const outputs = [outputFromAddress(params.payoutAddress, payout)];
  const sigOpCount = params.sigOpCount ?? 1;
  const tx = buildTxSkeleton({
    inputs: params.utxos.map((utxo) => ({ utxo, sequence: 0, sigOpCount })),
    outputs,
  });

  for (let i = 0; i < tx.inputs.length; i++) {
    const sighash = calcKaspaSchnorrSighash(tx, params.utxos, i, SIG_HASH_ALL);
    const signature = signKaspaSchnorr(params.sellerPrivateKeyHex, sighash, SIG_HASH_ALL);
    tx.inputs[i].signatureScript = kaspaBytesToHex(
      concatBytes(
        pushScriptData(signature),
        pushScriptData(preimage),
        Uint8Array.of(0x51), // OP_1 -> claim branch
        pushScriptData(redeemScript),
      ),
    );
  }

  return finalizeBuiltTx(tx, params.utxos, fee, 0n);
}

export interface BuildKaspaRefundTxParams {
  /** One or more matured P2SH HashLockEscrow UTXOs sharing the same redeem script. */
  utxos: KaspaUtxo[];
  buyerPrivateKeyHex: string;
  redeemScriptHex: string;
  refundAddress: string;
  /** Must equal the redeem script's relative DAA-score timeout. */
  refundTimeoutDaaScores: number;
  feeSompi?: number | bigint;
  dustThresholdSompi?: number | bigint;
  sigOpCount?: number;
}

/** Build and sign the buyer's unilateral relative-timeout refund transaction. */
export function buildKaspaRefundTx(params: BuildKaspaRefundTxParams): BuiltKaspaTx {
  if (params.utxos.length === 0) throw new Error('At least one escrow UTXO is required');
  const parsed = parseKaspaHashLockRedeemScript(params.redeemScriptHex);
  if (!parsed) throw new Error('redeemScriptHex is not a canonical HashLockEscrow script');
  if (parsed.refundTimeoutDaaScores !== params.refundTimeoutDaaScores) {
    throw new Error('refundTimeoutDaaScores does not match the redeem script');
  }

  const buyerPubkeyHex = kaspaBytesToHex(
    kaspaPrivateKeyToXOnlyPublicKey(params.buyerPrivateKeyHex),
  );
  if (buyerPubkeyHex !== parsed.buyerPubkeyHex) {
    throw new Error('buyerPrivateKeyHex does not match the redeem script buyer pubkey');
  }

  const redeemScript = kaspaHexToBytes(params.redeemScriptHex);
  const expectedP2shHex = kaspaBytesToHex(kaspaP2shScriptPublicKey(redeemScript));
  for (const utxo of params.utxos) {
    if (utxoScriptVersion(utxo) !== 0 || utxoScriptHex(utxo).toLowerCase() !== expectedP2shHex) {
      throw new Error('Every refund UTXO must pay the P2SH hash of redeemScriptHex');
    }
  }

  const totalIn = sumUtxoAmounts(params.utxos);
  const fee = params.feeSompi === undefined ? KASPA_DEFAULT_FEE_SOMPI : toBigInt(params.feeSompi);
  if (fee < 0n) throw new Error('Fee must not be negative');
  const dust = toBigInt(params.dustThresholdSompi ?? KASPA_DUST_THRESHOLD_SOMPI);
  const payout = totalIn - fee;
  if (payout < dust) {
    throw new Error(`Escrow UTXOs (${totalIn} sompi) are too small to cover the ${fee} sompi fee`);
  }

  const outputs = [outputFromAddress(params.refundAddress, payout)];
  const sigOpCount = params.sigOpCount ?? 1;
  const tx = buildTxSkeleton({
    inputs: params.utxos.map((utxo) => ({
      utxo,
      sequence: params.refundTimeoutDaaScores,
      sigOpCount,
    })),
    outputs,
  });

  for (let i = 0; i < tx.inputs.length; i++) {
    const sighash = calcKaspaSchnorrSighash(tx, params.utxos, i, SIG_HASH_ALL);
    const signature = signKaspaSchnorr(params.buyerPrivateKeyHex, sighash, SIG_HASH_ALL);
    tx.inputs[i].signatureScript = kaspaBytesToHex(
      concatBytes(
        pushScriptData(signature),
        Uint8Array.of(0x00), // OP_0 -> refund branch
        pushScriptData(redeemScript),
      ),
    );
  }

  return finalizeBuiltTx(tx, params.utxos, fee, 0n);
}

// ---------------------------------------------------------------------------------------------
// Preimage extraction
// ---------------------------------------------------------------------------------------------

/** Extract all top-level data pushes from a Kaspa signature script (null when malformed). */
function extractSignatureScriptPushes(script: Uint8Array): Uint8Array[] | null {
  const pushes: Uint8Array[] = [];
  let offset = 0;
  while (offset < script.length) {
    const push = readScriptPush(script, offset);
    if (!push) return null;
    pushes.push(push.data);
    offset = push.next;
  }
  return pushes;
}

/**
 * Scan a Kaspa signature script for a 32-byte push whose SHA-256 equals `hashLockHex`.
 * Returns the preimage bytes, or null when none matches / the script is malformed.
 *
 * Pass `null` to return the first top-level 32-byte push without verifying it. This is used
 * only to classify an unknown spend (claim vs. refund) when the escrow hash lock is not yet
 * known; always pass the hash lock when it is available.
 */
export function extractPreimageFromKaspaSignatureScript(
  signatureScriptHex: string,
  hashLockHex: string | null | undefined,
): Uint8Array | null {
  const target = hashLockHex == null ? null : hashLockHex.trim().toLowerCase();
  if (target !== null && !/^[0-9a-f]{64}$/.test(target)) {
    throw new Error('hashLockHex must be a 32-byte hex string');
  }
  let script: Uint8Array;
  try {
    script = kaspaHexToBytes(signatureScriptHex);
  } catch {
    return null;
  }
  const pushes = extractSignatureScriptPushes(script);
  if (!pushes) return null;
  for (const push of pushes) {
    if (push.length === 32) {
      if (target === null) return push;
      if (kaspaBytesToHex(sha256(push)) === target) return push;
    }
  }
  return null;
}

/**
 * Scan every input of a Kaspa transaction (REST `signature_script` or builder
 * `signatureScript`) for the revealed hash-lock preimage.
 */
export function extractPreimageFromKaspaTx(
  tx: { inputs?: Array<{ signature_script?: string; signatureScript?: string }> },
  hashLockHex: string | null | undefined,
): Uint8Array | null {
  for (const input of tx.inputs ?? []) {
    const signatureScript = input.signature_script ?? input.signatureScript;
    if (!signatureScript) continue;
    const preimage = extractPreimageFromKaspaSignatureScript(signatureScript, hashLockHex);
    if (preimage) return preimage;
  }
  return null;
}
