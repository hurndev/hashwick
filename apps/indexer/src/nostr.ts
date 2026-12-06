import { createHash } from 'node:crypto';
import { schnorr } from '@noble/curves/secp256k1';
import type { NostrIdentityAttestation } from '@hashwick/protocol';

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function bech32Polymod(values: number[]): number {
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

function hrpExpand(hrp: string): number[] {
  const ret: number[] = [];
  for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) >>> 5);
  ret.push(0);
  for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) & 31);
  return ret;
}

function convertBits(data: number[], fromBits: number, toBits: number, pad: boolean): number[] | null {
  let acc = 0;
  let bits = 0;
  const ret: number[] = [];
  const maxv = (1 << toBits) - 1;
  for (const value of data) {
    if (value < 0 || value >>> fromBits !== 0) return null;
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      ret.push((acc >>> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) ret.push((acc << (toBits - bits)) & maxv);
  } else if (bits >= fromBits || ((acc << (toBits - bits)) & maxv) !== 0) {
    return null;
  }
  return ret;
}

/** Encode a 32-byte x-only Nostr public key as standard NIP-19 `npub1...` (BIP-173 bech32). */
export function encodeNpub(pubkeyBytes: Uint8Array): string {
  if (pubkeyBytes.length !== 32) throw new Error('Expected 32-byte Nostr pubkey');
  const words = convertBits(Array.from(pubkeyBytes), 8, 5, true);
  if (!words) throw new Error('Failed to convert pubkey bits');
  const polymod = bech32Polymod([...hrpExpand('npub'), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (polymod >>> (5 * (5 - i))) & 31);
  return `npub1${[...words, ...checksum].map((v) => BECH32_CHARSET[v]).join('')}`;
}

/** Decode a Nostr `npub1...` (or raw 64-char hex pubkey) to 64-char lowercase x-only pubkey hex. */
export function decodeNpubToHex(npubOrHex: string): string | null {
  const trimmed = npubOrHex.trim().toLowerCase();
  if (/^[0-9a-f]{64}$/.test(trimmed)) return trimmed;
  if (!trimmed.startsWith('npub1')) return null;
  const dataPart = trimmed.slice(5);
  if (dataPart.length < 7) return null;
  const values: number[] = [];
  for (const ch of dataPart) {
    const idx = BECH32_CHARSET.indexOf(ch);
    if (idx < 0) return null;
    values.push(idx);
  }
  if (bech32Polymod([...hrpExpand('npub'), ...values]) !== 1) return null;
  const bytes = convertBits(values.slice(0, -6), 5, 8, false);
  if (!bytes || bytes.length !== 32) return null;
  return Buffer.from(bytes).toString('hex');
}

/** Compute the canonical NIP-01 Nostr event ID (`SHA256([0, pubkey, created_at, kind, tags, content])`). */
export function computeNostrEventId(
  event: Pick<NostrIdentityAttestation, 'pubkey' | 'created_at' | 'kind' | 'tags' | 'content'>,
): string {
  const serialized = JSON.stringify([
    0,
    event.pubkey.toLowerCase(),
    event.created_at,
    event.kind,
    event.tags,
    event.content,
  ]);
  return createHash('sha256').update(serialized, 'utf8').digest('hex');
}

/**
 * Verify a mutual Nostr <-> Hashwick identity attestation:
 * 1. `nostrNpub` decodes to a valid 32-byte x-only pubkey matching `event.pubkey`.
 * 2. `event.id` matches canonical NIP-01 SHA-256 serialization.
 * 3. `event.content` or a `["hashwick", creatorId]` tag explicitly references `creatorId`.
 * 4. `event.sig` is a valid BIP-340 Schnorr signature by `event.pubkey` over `event.id`.
 */
export function verifyMutualNostrAttestation(
  creatorId: string,
  nostrNpub: string,
  event: NostrIdentityAttestation,
): { valid: boolean; reason?: string; pubkeyHex?: string } {
  const pubkeyHex = decodeNpubToHex(nostrNpub);
  if (!pubkeyHex) {
    return { valid: false, reason: 'Invalid nostrNpub format (expected npub1... or 64-char hex)' };
  }
  if (!event || typeof event.pubkey !== 'string' || event.pubkey.toLowerCase() !== pubkeyHex) {
    return { valid: false, reason: 'Nostr attestation pubkey does not match claimed nostrNpub' };
  }
  if (!/^[0-9a-f]{64}$/i.test(event.id) || !/^[0-9a-f]{128}$/i.test(event.sig)) {
    return { valid: false, reason: 'Malformed Nostr event id or BIP-340 signature hex' };
  }
  const hasTagBinding =
    Array.isArray(event.tags) &&
    event.tags.some((t) => Array.isArray(t) && t[0] === 'hashwick' && t[1] === creatorId);
  const hasContentBinding = typeof event.content === 'string' && event.content.includes(creatorId);
  if (!hasTagBinding && !hasContentBinding) {
    return {
      valid: false,
      reason: `Nostr event does not bind Hashwick creatorId ${creatorId}`,
    };
  }
  const expectedId = computeNostrEventId(event);
  if (expectedId !== event.id.toLowerCase()) {
    return { valid: false, reason: 'Nostr event id does not match NIP-01 hash' };
  }
  try {
    const ok = schnorr.verify(event.sig.toLowerCase(), expectedId, pubkeyHex);
    if (!ok) {
      return { valid: false, reason: 'Invalid BIP-340 Schnorr signature on Nostr attestation' };
    }
    return { valid: true, pubkeyHex };
  } catch (err) {
    return {
      valid: false,
      reason: `Nostr signature verification error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
