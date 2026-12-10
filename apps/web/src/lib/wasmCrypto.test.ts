// @vitest-environment node
import { readFile } from 'node:fs/promises';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { deriveSellerSeedMaterialFromPhrase } from '@hashwick/contracts/browser';
import { wasmCrypto } from './wasmCrypto';

/** Canonical Wave 1 cross-platform test vector. */
const TEST_PHRASE = `${'abandon '.repeat(23)}art`;

beforeAll(async () => {
  const wasmBytes = await readFile(new URL('../../src/assets/hashwick.wasm', import.meta.url));
  const arrayBuffer = wasmBytes.buffer.slice(
    wasmBytes.byteOffset,
    wasmBytes.byteOffset + wasmBytes.byteLength,
  ) as ArrayBuffer;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    if (String(input).includes('hashwick.wasm')) {
      return new Response(arrayBuffer, {
        status: 200,
        headers: { 'content-type': 'application/wasm' },
      });
    }
    return new Response('not found', { status: 404 });
  });
});

describe('WASM seller key derivation cross-check', () => {
  it('matches the canonical recovery phrase test vector', async () => {
    const material = deriveSellerSeedMaterialFromPhrase(TEST_PHRASE);

    expect(material.escrowClaimPublicKeyHex).toBe(
      '025e7650feef80d6b356a9162ad740441917f13d21537b818ad6fe9525013b1048',
    );

    const identity = await wasmCrypto.generateIdentity(material.mldsaSeedHex);
    expect(identity.creator_id).toBe(
      'hwk1kdfcn0uhud8385y0rjhkn32xeq6egj46hfmy4vwcp539dshpctsq3anc50',
    );

    const kem = await wasmCrypto.generateKem(material.mlkemSeedHex);
    expect(kem.encaps_key_hex.startsWith('1012279441caf49b112cf72dc41832dd')).toBe(true);
  });

  it('derives a valid KEM keypair when no seed is supplied', async () => {
    const kem = await wasmCrypto.generateKem();
    expect(kem.encaps_key_hex).toMatch(/^[0-9a-f]+$/);
    expect(kem.decaps_key_hex).toMatch(/^[0-9a-f]+$/);
  });
});
