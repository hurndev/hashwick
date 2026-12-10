// @vitest-environment node
import { readFile } from 'node:fs/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import { canonicalOfferBytesBrowser } from './sellerVault';
import { wasmCrypto } from './wasmCrypto';

beforeAll(async () => {
  const wasmBytes = await readFile(new URL('../../src/assets/hashwick.wasm', import.meta.url));
  const arrayBuffer = wasmBytes.buffer.slice(
    wasmBytes.byteOffset,
    wasmBytes.byteOffset + wasmBytes.byteLength,
  ) as ArrayBuffer;
  const { vi } = await import('vitest');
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

/** A realistic wrapped-offer body with the exact shape sellers sign (`hashwick:offer:v1`). */
function sampleOfferBody() {
  return {
    version: 1 as const,
    offerId: 'ofr_7f3a19c2',
    listingId: 'lst_9d81e0aa',
    revision: 3,
    hashLockHex: 'aa'.repeat(32),
    wrappedKeyHex: 'bb'.repeat(32),
    piWrapHex: 'cc'.repeat(64),
    sellerBchPubkeyHex: '02'.repeat(33),
    payoutAddress: 'bchtest:qplaceholder',
    sellerKemPubkeyHex: 'dd'.repeat(1568 / 2),
    quantity: 2,
    priceSats: 41_000,
    purchaseMode: 'manual' as const,
    refundTimeoutBlocks: 144,
    expiresAt: '2026-12-10T00:00:00.000Z',
  };
}

/** The exact acceptance predicate the buyer's `unsealAndVerifyOffer` applies to a sealed offer. */
async function buyerAccepts(
  signedOffer: { body: unknown; creatorPublicKeyHex: string; signatureHex: string },
  listingCreatorId: string,
): Promise<boolean> {
  const sigCheck = await wasmCrypto.verifySignature(
    signedOffer.creatorPublicKeyHex,
    canonicalOfferBytesBrowser(signedOffer.body),
    signedOffer.signatureHex,
  );
  return sigCheck.valid && sigCheck.creator_id === listingCreatorId;
}

describe('buyer-side offer creator signature verification', () => {
  it('accepts a genuine offer after an envelope JSON round-trip', async () => {
    const creator = await wasmCrypto.generateIdentity('11'.repeat(32));
    const body = sampleOfferBody();
    const { signature_hex: signatureHex } = await wasmCrypto.sign(
      creator.public_key_hex,
      creator.secret_key_hex,
      canonicalOfferBytesBrowser(body),
    );

    // The offer reaches the buyer inside an ML-KEM envelope as JSON text; the signed bytes must
    // be stable across JSON.stringify → parse.
    const signedOffer = JSON.parse(
      JSON.stringify({ body, creatorPublicKeyHex: creator.public_key_hex, signatureHex }),
    );

    expect(await buyerAccepts(signedOffer, creator.creator_id)).toBe(true);
  });

  it('rejects an offer whose signature is not from the listing creator', async () => {
    const realCreator = await wasmCrypto.generateIdentity('11'.repeat(32));
    const impostor = await wasmCrypto.generateIdentity('33'.repeat(32));
    const body = sampleOfferBody();
    const { signature_hex: signatureHex } = await wasmCrypto.sign(
      impostor.public_key_hex,
      impostor.secret_key_hex,
      canonicalOfferBytesBrowser(body),
    );

    // Valid ML-DSA signature, but derived creator id is not the listing's creator → reject.
    expect(await buyerAccepts({ body, creatorPublicKeyHex: impostor.public_key_hex, signatureHex }, realCreator.creator_id)).toBe(false);
  });

  it('rejects a tampered offer body', async () => {
    const creator = await wasmCrypto.generateIdentity('11'.repeat(32));
    const body = sampleOfferBody();
    const { signature_hex: signatureHex } = await wasmCrypto.sign(
      creator.public_key_hex,
      creator.secret_key_hex,
      canonicalOfferBytesBrowser(body),
    );

    const tampered = { ...body, priceSats: body.priceSats + 1 };
    expect(await buyerAccepts({ body: tampered, creatorPublicKeyHex: creator.public_key_hex, signatureHex }, creator.creator_id)).toBe(false);
  });

  it('rejects a signature made over different canonical bytes', async () => {
    const creator = await wasmCrypto.generateIdentity('11'.repeat(32));
    const body = sampleOfferBody();
    const { signature_hex: signatureHex } = await wasmCrypto.sign(
      creator.public_key_hex,
      creator.secret_key_hex,
      // Signed over the mailbox-submission domain instead of the offer domain.
      new TextEncoder().encode(`hashwick:mailbox-offer:v1\n${JSON.stringify(body)}`),
    );

    expect(await buyerAccepts({ body, creatorPublicKeyHex: creator.public_key_hex, signatureHex }, creator.creator_id)).toBe(false);
  });
});
