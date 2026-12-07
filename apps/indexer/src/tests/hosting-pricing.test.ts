import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockNetworkProvider } from 'cashscript';
import {
  canonicalJson,
  canonicalListingBytes,
  pqCrypto,
  sha256Hex,
  type FiatRatesSnapshot,
  type ListingBody,
  type PurchaseRequestRecord,
  type SignedListing,
} from '@hashwick/protocol';
import { buildAnchorTx, generateBchKeypair } from '@hashwick/contracts';
import { startIndexerServer } from '../server.js';

test('Phase 1.7: HTTP Range resumable blobs, $0 free releases, PWYW offerSats validation, and live fiat-pegged rates', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-phase17-'));
  let indexer: Awaited<ReturnType<typeof startIndexerServer>> | null = null;
  try {
    const provider = new MockNetworkProvider();
    const creator = await pqCrypto.generateIdentity();
    const buyerKem = await pqCrypto.generateKem();
    const funder = generateBchKeypair('chipnet');

    indexer = await startIndexerServer({
      dbPath: join(workDir, 'indexer.sqlite'),
      blobDir: join(workDir, 'blobs'),
      network: 'chipnet',
      name: 'Phase 1.7 Storefront',
      policy: 'free',
      feeAddress: null,
      minFeeSats: 0,
      approvalRequired: false,
      adminToken: 'secret',
      fiatRatesOverride: { USD: 500, EUR: 450, GBP: 400 },
    });

    // 1. Live fiat-pegged quoting endpoint (/api/rates)
    const ratesRes = await fetch(`${indexer.baseUrl}/api/rates`);
    assert.equal(ratesRes.status, 200);
    const rates = (await ratesRes.json()) as FiatRatesSnapshot;
    assert.equal(rates.bchPerCurrency.USD, 500);
    assert.equal(rates.bchPerCurrency.EUR, 450);

    // 2. Upload blob and test HTTP Range resumable downloads (HEAD, 206 first/middle/suffix, 416)
    const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', 'utf8');
    const uploadRes = await fetch(`${indexer.baseUrl}/api/blobs`, {
      method: 'POST',
      body: payload,
    });
    assert.equal(uploadRes.status, 201);
    const uploaded = (await uploadRes.json()) as { sha256: string; sizeBytes: number };
    assert.equal(uploaded.sizeBytes, payload.length);

    // Blob reads are gated to approved active listings; use the moderator token to
    // exercise Range semantics before the free listing is published below.
    const adminHeaders = { 'x-admin-token': 'secret' };
    const headRes = await fetch(`${indexer.baseUrl}/blobs/${uploaded.sha256}`, {
      method: 'HEAD',
      headers: adminHeaders,
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(Number(headRes.headers.get('content-length')), payload.length);

    const r1 = await fetch(`${indexer.baseUrl}/blobs/${uploaded.sha256}`, {
      headers: { range: 'bytes=0-9', ...adminHeaders },
    });
    assert.equal(r1.status, 206);
    assert.equal(r1.headers.get('content-range'), `bytes 0-9/${payload.length}`);
    assert.equal(await r1.text(), '0123456789');

    const r2 = await fetch(`${indexer.baseUrl}/blobs/${uploaded.sha256}`, {
      headers: { range: 'bytes=10-19', ...adminHeaders },
    });
    assert.equal(r2.status, 206);
    assert.equal(await r2.text(), 'abcdefghij');

    const rSuffix = await fetch(`${indexer.baseUrl}/blobs/${uploaded.sha256}`, {
      headers: { range: 'bytes=-6', ...adminHeaders },
    });
    assert.equal(rSuffix.status, 206);
    assert.equal(await rSuffix.text(), 'UVWXYZ');

    const rInvalid = await fetch(`${indexer.baseUrl}/blobs/${uploaded.sha256}`, {
      headers: { range: `bytes=${payload.length + 5}-`, ...adminHeaders },
    });
    assert.equal(rInvalid.status, 416);

    // Helper to sign + anchor a listing
    const publishListing = async (body: ListingBody) => {
      const { signature_hex } = await pqCrypto.sign(
        creator.public_key_hex,
        creator.secret_key_hex,
        canonicalListingBytes(body),
      );
      const signedListing: SignedListing = {
        body,
        creatorPublicKeyHex: creator.public_key_hex,
        signatureHex: signature_hex,
      };
      const listingSha256 = sha256Hex(canonicalJson(signedListing));
      provider.addUtxo(funder.p2pkhAddress, {
        txid: sha256Hex(`utxo-${body.listingId}`),
        vout: 0,
        satoshis: 100_000n,
      });
      const anchorTx = await buildAnchorTx({
        provider,
        sellerPrivateKey: funder.privateKey,
        sellerUtxos: await provider.getUtxos(funder.p2pkhAddress),
        changeAddress: funder.p2pkhAddress,
        anchor: {
          creatorIdPrefixHex: creator.creator_id_prefix_hex,
          listingSha256Hex: listingSha256,
        },
      }).send();
      return fetch(`${indexer!.baseUrl}/api/listings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ signedListing, anchorTxHex: anchorTx.hex, anchorTxId: anchorTx.txid }),
      });
    };

    // 3. $0 Free Release (unencrypted, Arweave + storefront mirrors, direct download, no escrow)
    const freeBody: ListingBody = {
      version: 1,
      listingId: 'open-source-demo-pack',
      revision: 1,
      status: 'active',
      creatorId: creator.creator_id,
      creatorName: 'Indie Studio',
      verifiedDomain: null,
      title: 'Free Demo Pack',
      subtitle: 'Unencrypted $0 release',
      description: 'Free release paired with optional tipping.',
      category: 'Music',
      formatSummary: 'TXT',
      contents: ['readme.txt'],
      priceSats: 0,
      isFreeRelease: true,
      fulfillment: {
        mode: 'manual',
        daemonEndpoint: null,
        typicalWaitLabel: 'Free download',
        refundTimeoutBlocks: 144,
      },
      masterKeyCommitment: '',
      archive: {
        sha256: uploaded.sha256,
        sizeBytes: uploaded.sizeBytes,
        mimeType: 'text/plain',
        mirrors: [
          `${indexer.baseUrl}/blobs/${uploaded.sha256}`,
          'https://arweave.net/exampleFreeReleaseTxId1234567890',
        ],
      },
      cover: null,
      previews: [],
      publishedAt: new Date().toISOString(),
    };
    const freeRes = await publishListing(freeBody);
    assert.equal(freeRes.status, 201, `Free release publish failed: ${await freeRes.clone().text()}`);

    // Free blob should serve its signed MIME type
    const freeBlobRes = await fetch(`${indexer.baseUrl}/blobs/${uploaded.sha256}`);
    assert.equal(freeBlobRes.status, 200);
    assert.equal(freeBlobRes.headers.get('content-type'), 'text/plain');

    // Escrow purchase requests must be rejected on $0 free releases
    const freeReqRes = await fetch(`${indexer.baseUrl}/api/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        listingId: freeBody.listingId,
        buyerKemPubkeyHex: buyerKem.encaps_key_hex,
      }),
    });
    assert.equal(freeReqRes.status, 400);

    // 4. PWYW + Fiat-Pegged Paid Listing ($10.00 USD at $500/BCH = 2,000,000 sats)
    const enc = await pqCrypto.encryptArchive(Buffer.from('Paid album master', 'utf8'));
    const pwywBody: ListingBody = {
      version: 1,
      listingId: 'fiat-pwyw-album',
      revision: 1,
      status: 'active',
      creatorId: creator.creator_id,
      creatorName: 'Indie Studio',
      verifiedDomain: null,
      title: 'PWYW Fiat-Pegged Album',
      subtitle: '$10 USD or more',
      description: 'Supports PWYW and live fiat quoting.',
      category: 'Music',
      formatSummary: 'FLAC',
      contents: ['album.flac'],
      priceSats: 2_000_000,
      allowPayWhatYouWant: true,
      pricing: { displayCurrency: 'USD', targetCents: 1000 },
      fulfillment: {
        mode: 'manual',
        daemonEndpoint: null,
        typicalWaitLabel: '~1 hour',
        refundTimeoutBlocks: 144,
      },
      masterKeyCommitment: enc.h_master_hex,
      archive: {
        sha256: enc.ciphertext_sha256,
        sizeBytes: enc.size_bytes,
        mimeType: 'application/octet-stream',
        mirrors: ['https://arweave.net/examplePaidAlbumTxId1234567890'],
      },
      cover: null,
      previews: [],
      publishedAt: new Date().toISOString(),
    };
    const pwywRes = await publishListing(pwywBody);
    assert.equal(pwywRes.status, 201);

    // Reject PWYW offerSats below fiat-pegged minimum (2,000,000 * 0.98 = 1,960,000)
    const underpayRes = await fetch(`${indexer.baseUrl}/api/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        listingId: pwywBody.listingId,
        buyerKemPubkeyHex: buyerKem.encaps_key_hex,
        offerSats: 1_500_000,
      }),
    });
    assert.equal(underpayRes.status, 400);

    // Accept generous PWYW offerSats above minimum
    const generousRes = await fetch(`${indexer.baseUrl}/api/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        listingId: pwywBody.listingId,
        buyerKemPubkeyHex: buyerKem.encaps_key_hex,
        offerSats: 3_500_000,
      }),
    });
    assert.equal(generousRes.status, 201);
    const { request } = (await generousRes.json()) as { request: PurchaseRequestRecord };
    assert.equal(request.offerSats, 3_500_000);
  } finally {
    if (indexer) await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
