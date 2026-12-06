import { describe, expect, it } from 'vitest';
import { computeItemTag16Hex, sha256BlobStreamHex } from './wasmCrypto';
import { encodeNpubBrowser } from './sellerVault';

describe('Phase 1 hardening helpers', () => {
  it('streams SHA-256 over multi-chunk Blobs identically to WebCrypto', async () => {
    const payload = new Uint8Array(70_000);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;
    const blob = new Blob([payload]);
    const progressMarks: number[] = [];
    const streamed = await sha256BlobStreamHex(blob, {
      chunkSizeBytes: 16_384,
      onProgress: (n) => progressMarks.push(n),
    });
    const expectedDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', payload));
    const expectedHex = Array.from(expectedDigest, (b) => b.toString(16).padStart(2, '0')).join('');
    expect(streamed).toBe(expectedHex);
    expect(progressMarks.length).toBe(5);
    expect(progressMarks[progressMarks.length - 1]).toBe(payload.length);
  });

  it('recomputes tag16Hex identically to hashwick:item:v1 SHA-256 prefix', async () => {
    const itemId = 'chapter-01';
    const saltHex = 'ab'.repeat(32);
    const computed = computeItemTag16Hex(itemId, saltHex);
    expect(computed).toMatch(/^[0-9a-f]{32}$/);

    const prefix = new TextEncoder().encode(`hashwick:item:v1${itemId}`);
    const salt = new Uint8Array(32).fill(0xab);
    const joined = new Uint8Array(prefix.length + salt.length);
    joined.set(prefix, 0);
    joined.set(salt, prefix.length);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', joined));
    const expected = Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
    expect(computed).toBe(expected);
  });

  it('encodes 32-byte Nostr hex pubkey to valid NIP-19 npub1 bech32', () => {
    // Official NIP-19 test vector: 3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d
    const npub = encodeNpubBrowser(
      '3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d',
    );
    expect(npub).toBe('npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6');
  });
});
