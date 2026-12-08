import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { MockNetworkProvider, randomUtxo } from 'cashscript';
import {
  canonicalCreatorProfileBytes,
  canonicalJson,
  canonicalListingBytes,
  canonicalOfferBytes,
  deriveListingMasterKeyHex,
  pqCrypto,
  sha256Hex,
  type CreatorProfileBody,
  type ListingBody,
  type PurchaseRequestRecord,
  type SignedListing,
  type SignedWrappedOffer,
} from '@hashwick/protocol';
import {
  buildAnchorTx,
  buildFundEscrowTx,
  createHashLockEscrow,
  deriveEphemeralBuyerKeypair,
  deriveSellerSeedMaterialFromPhrase,
  extractPreimageFromClaimTx,
  generateBchKeypair,
  keypairFromPrivateKey,
} from '@hashwick/contracts';
import { startIndexerServer } from '@hashwick/indexer';
import { DaemonStore } from './store.js';
import { OutboundSellerWorker } from './outbound-worker.js';

async function waitFor<T>(
  label: string,
  fn: () => Promise<T | null> | T | null,
  timeoutMs = 15_000,
  intervalMs = 100,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForRequestStatus(
  indexerUrl: string,
  requestId: string,
  targetStatus: PurchaseRequestRecord['status'],
  timeoutMs = 15_000,
): Promise<PurchaseRequestRecord> {
  return waitFor(`request ${requestId} -> ${targetStatus}`, async () => {
    const res = await fetch(`${indexerUrl}/api/requests/${requestId}`);
    if (!res.ok) return null;
    const json = (await res.json()) as { request: PurchaseRequestRecord };
    return json.request.status === targetStatus ? json.request : null;
  }, timeoutMs);
}

test('EXPORT-ONCE: daemon starts with an empty catalog, auto-discovers a derived-key listing, flips it to Instant, and completes an escrow key swap', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-export-once-'));
  const provider = new MockNetworkProvider({
    updateUtxoSet: true,
    validateTransactions: true,
  });

  const recoveryPhrase = 'abandon '.repeat(23) + 'art';
  const material = deriveSellerSeedMaterialFromPhrase(recoveryPhrase);
  const sellerHotKey = keypairFromPrivateKey(
    Buffer.from(material.escrowClaimPrivateKeyHex, 'hex'),
    'chipnet',
  );
  const sellerColdPayout = generateBchKeypair('chipnet');
  const buyerSeed = new Uint8Array(randomBytes(32));
  const creator = await pqCrypto.generateIdentity(material.mldsaSeedHex);
  const sellerKem = await pqCrypto.generateKem(material.mlkemSeedHex);

  const indexer = await startIndexerServer({
    dbPath: join(workDir, 'indexer.sqlite'),
    blobDir: join(workDir, 'indexer-blobs'),
    network: 'chipnet',
    name: 'Export Once Storefront',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'admin',
    presenceTtlMs: 10_000,
  });

  const sellerStore = new DaemonStore(join(workDir, 'seller-local.sqlite'));
  const worker = new OutboundSellerWorker({
    indexerUrl: indexer.baseUrl,
    store: sellerStore,
    provider,
    dsProofWaitMs: 0,
    creatorId: creator.creator_id,
    creatorPublicKeyHex: creator.public_key_hex,
    creatorSecretKeyHex: creator.secret_key_hex,
    sellerBchPrivateKeyHex: sellerHotKey.privateKeyHex,
    sellerBchPublicKeyHex: sellerHotKey.publicKeyHex,
    payoutAddress: sellerColdPayout.p2pkhAddress,
    network: 'chipnet',
    sellerKemEncapsKeyHex: sellerKem.encaps_key_hex,
    sellerKemDecapsKeyHex: sellerKem.decaps_key_hex,
    defaultMode: 'instant',
    heartbeatIntervalMs: 1_000,
    pollIntervalMs: 200,
    catalogSyncIntervalMs: 250,
  });

  const originalFile = new TextEncoder().encode(
    'EXPORT ONCE — deterministic K_master, zero manual catalog import, live auto-sync!',
  );
  const listingId = 'export-once-release-1';
  const priceSats = 30_000;

  try {
    // The daemon starts with ZERO listings in its local store (fresh install).
    assert.equal(sellerStore.listCatalogItems().length, 0);
    await worker.start();
    assert.equal(sellerStore.listCatalogItems().length, 0);

    // Creator encrypts with the deterministic per-listing key (browser WebCrypto matches this).
    const kMasterHex = deriveListingMasterKeyHex(creator.secret_key_hex, listingId);
    const enc = await pqCrypto.encryptArchive(originalFile, kMasterHex);
    assert.equal(enc.k_master_hex, kMasterHex);
    assert.equal(enc.h_master_hex, sha256Hex(Buffer.from(kMasterHex, 'hex')));

    const ciphertextBytes = Buffer.from(enc.ciphertext_hex, 'hex');
    const blobRes = (await (
      await fetch(`${indexer.baseUrl}/api/blobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: ciphertextBytes,
      })
    ).json()) as { sha256: string; sizeBytes: number };
    assert.equal(blobRes.sha256, enc.ciphertext_sha256);

    const listingBody: ListingBody = {
      version: 1,
      listingId,
      revision: 1,
      status: 'active',
      creatorId: creator.creator_id,
      creatorName: 'Export Once Studio',
      verifiedDomain: null,
      title: 'Export Once Release',
      subtitle: 'Derived key listing.',
      description: 'No manual key export required.',
      category: 'Music',
      formatSummary: 'FLAC',
      contents: ['track.flac'],
      priceSats,
      fulfillment: {
        mode: 'instant',
        daemonEndpoint: null,
        typicalWaitLabel: '~10 min',
        refundTimeoutBlocks: 144,
      },
      masterKeyCommitment: enc.h_master_hex,
      archive: {
        sha256: enc.ciphertext_sha256,
        sizeBytes: ciphertextBytes.length,
        mimeType: 'application/octet-stream',
        mirrors: [`${indexer.baseUrl}/blobs/${enc.ciphertext_sha256}`],
      },
      cover: null,
      previews: [],
      publishedAt: new Date().toISOString(),
    };

    const { signature_hex: listingSig } = await pqCrypto.sign(
      creator.public_key_hex,
      creator.secret_key_hex,
      canonicalListingBytes(listingBody),
    );
    const signedListing: SignedListing = {
      body: listingBody,
      creatorPublicKeyHex: creator.public_key_hex,
      signatureHex: listingSig,
    };

    provider.addUtxo(sellerHotKey.p2pkhAddress, randomUtxo({ satoshis: 500_000n }));
    const anchorTx = await buildAnchorTx({
      provider,
      sellerPrivateKey: sellerHotKey.privateKey,
      sellerUtxos: await provider.getUtxos(sellerHotKey.p2pkhAddress),
      changeAddress: sellerHotKey.p2pkhAddress,
      anchor: {
        creatorIdPrefixHex: creator.creator_id_prefix_hex,
        listingSha256Hex: sha256Hex(canonicalJson(signedListing)),
      },
    }).send();

    const submitRes = await fetch(`${indexer.baseUrl}/api/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ signedListing, anchorTxHex: anchorTx.hex, anchorTxId: anchorTx.txid }),
    });
    assert.equal(submitRes.status, 201);

    // 1. The running daemon auto-discovers the new listing and stores the derived K_master.
    const discovered = await waitFor('daemon catalog auto-sync', () =>
      sellerStore.getCatalogItem(listingId),
    );
    assert.equal(discovered.kMasterHex, kMasterHex);
    assert.equal(discovered.hMasterHex, enc.h_master_hex);
    assert.equal(discovered.priceSats, priceSats);
    assert.equal(discovered.ciphertextSha256, enc.ciphertext_sha256);
    // Without a global profile field the listing's own fallback is preserved.
    assert.equal(discovered.refundTimeoutBlocks, 144);

    // Publishing `manualRefundHours` on the creator profile overrides the per-listing
    // `refundTimeoutBlocks`, including for catalog entries synced before the profile.
    const profileBody: CreatorProfileBody = {
      version: 1,
      creatorId: creator.creator_id,
      revision: 1,
      creatorName: 'Export Once Studio',
      verifiedDomain: null,
      nostrNpub: null,
      nostrAttestation: null,
      creatorLinks: [],
      tipAddress: null,
      expectedReplyHours: 1,
      manualRefundHours: 2,
      updatedAt: new Date().toISOString(),
    };
    const { signature_hex: profileSig } = await pqCrypto.sign(
      creator.public_key_hex,
      creator.secret_key_hex,
      canonicalCreatorProfileBytes(profileBody),
    );
    const profileRes = await fetch(
      `${indexer.baseUrl}/api/creators/${encodeURIComponent(creator.creator_id)}/profile`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          body: profileBody,
          creatorPublicKeyHex: creator.public_key_hex,
          signatureHex: profileSig,
        }),
      },
    );
    assert.equal(profileRes.status, 200);
    await waitFor('daemon applies profile manualRefundHours', () => {
      const item = sellerStore.getCatalogItem(listingId);
      return item?.refundTimeoutBlocks === 12 ? item : null;
    });

    // 2. It immediately heartbeats the listing as Instant.
    await waitFor(
      'listing flipped to Instant after auto-sync',
      async () => {
        const catalog = (await (await fetch(`${indexer.baseUrl}/api/listings`)).json()) as {
          listings: Array<{ listingId: string; sellerOnline: boolean; liveFulfillmentMode: string }>;
        };
        const row = catalog.listings.find((l) => l.listingId === listingId);
        return row?.sellerOnline && row.liveFulfillmentMode === 'instant' ? row : null;
      },
      10_000,
    );

    // 3. Buyer posts only an ephemeral ML-KEM-768 key; the daemon seals an Instant offer.
    const buyerKem = await pqCrypto.generateKem();
    const createReqRes = (await (
      await fetch(`${indexer.baseUrl}/api/requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          listingId,
          buyerKemPubkeyHex: buyerKem.encaps_key_hex,
          purchaseMode: 'instant',
        }),
      })
    ).json()) as { request: PurchaseRequestRecord; sellerOnline: boolean };
    assert.equal(createReqRes.sellerOnline, true);

    const offeredReq = await waitForRequestStatus(
      indexer.baseUrl,
      createReqRes.request.requestId,
      'offered',
    );
    assert.ok(offeredReq.sealedOfferEnvelope);
    assert.equal(JSON.stringify(offeredReq).includes(kMasterHex), false);

    const openedBytes = await pqCrypto.openEnvelope(
      buyerKem.decaps_key_hex,
      offeredReq.sealedOfferEnvelope,
    );
    const signedOffer = JSON.parse(Buffer.from(openedBytes).toString('utf8')) as SignedWrappedOffer;
    const offerSigCheck = await pqCrypto.verifySignature(
      signedOffer.creatorPublicKeyHex,
      canonicalOfferBytes(signedOffer.body),
      signedOffer.signatureHex,
    );
    assert.equal(offerSigCheck.valid, true);
    assert.equal(offerSigCheck.creator_id, creator.creator_id);

    const zkValid = await pqCrypto.verifyWrap({
      hTHex: signedOffer.body.hashLockHex,
      hMasterHex: listingBody.masterKeyCommitment,
      eHex: signedOffer.body.wrappedKeyHex,
      piWrapHex: signedOffer.body.piWrapHex,
    });
    assert.equal(zkValid, true);

    // 4. Buyer funds the per-offer BCH hash-lock escrow.
    const buyerEphemeral = deriveEphemeralBuyerKeypair(
      buyerSeed,
      signedOffer.body.offerId,
      'chipnet',
    );
    const escrow = createHashLockEscrow(provider, {
      buyerPubkey: buyerEphemeral.publicKey,
      sellerPubkey: signedOffer.body.sellerBchPubkeyHex,
      hashLock: signedOffer.body.hashLockHex,
      refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
    });
    provider.addUtxo(buyerEphemeral.p2pkhAddress, randomUtxo({ satoshis: 60_000n }));
    const fundTx = await buildFundEscrowTx({
      provider,
      buyerPrivateKey: buyerEphemeral.privateKey,
      buyerUtxos: await provider.getUtxos(buyerEphemeral.p2pkhAddress),
      buyerChangeAddress: buyerEphemeral.p2pkhAddress,
      escrowAddress: escrow.address,
      amountSats: BigInt(signedOffer.body.priceSats),
    }).send();

    const fundRes = await fetch(
      `${indexer.baseUrl}/api/requests/${createReqRes.request.requestId}/fund`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          escrowAddress: escrow.address,
          escrowTxId: fundTx.txid,
          escrowVout: 0,
          buyerPubkeyHex: buyerEphemeral.publicKeyHex,
          hashLockHex: signedOffer.body.hashLockHex,
          amountSats: signedOffer.body.priceSats,
          refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
        }),
      },
    );
    assert.equal(fundRes.status, 200);

    // 5. The daemon claims the escrow, revealing the preimage on-chain.
    const claimedReq = await waitForRequestStatus(
      indexer.baseUrl,
      createReqRes.request.requestId,
      'claimed',
    );
    assert.ok(claimedReq.claimTxHex);
    const coldUtxos = await provider.getUtxos(sellerColdPayout.p2pkhAddress);
    assert.equal(coldUtxos.length, 1);

    // 6. Buyer extracts t, unwraps K_master, and decrypts the original bytes.
    const preimage = extractPreimageFromClaimTx(
      claimedReq.claimTxHex,
      signedOffer.body.hashLockHex,
    );
    assert.ok(preimage);
    const unwrapped = await pqCrypto.unwrapKey(
      signedOffer.body.wrappedKeyHex,
      Buffer.from(preimage).toString('hex'),
      listingBody.masterKeyCommitment,
    );
    const decrypted = await pqCrypto.decryptArchive(ciphertextBytes, unwrapped);
    assert.deepEqual(decrypted.plaintext, originalFile);
    assert.equal(unwrapped, kMasterHex);

    // 7. Delisting propagates over SSE and prunes the auto-synced catalog entry.
    const delistBody: ListingBody = {
      ...listingBody,
      revision: 2,
      status: 'delisted',
      publishedAt: new Date().toISOString(),
    };
    const { signature_hex: delistSig } = await pqCrypto.sign(
      creator.public_key_hex,
      creator.secret_key_hex,
      canonicalListingBytes(delistBody),
    );
    provider.addUtxo(sellerHotKey.p2pkhAddress, randomUtxo({ satoshis: 100_000n }));
    const delistAnchor = await buildAnchorTx({
      provider,
      sellerPrivateKey: sellerHotKey.privateKey,
      sellerUtxos: await provider.getUtxos(sellerHotKey.p2pkhAddress),
      changeAddress: sellerHotKey.p2pkhAddress,
      anchor: {
        creatorIdPrefixHex: creator.creator_id_prefix_hex,
        listingSha256Hex: sha256Hex(
          canonicalJson({ body: delistBody, creatorPublicKeyHex: creator.public_key_hex, signatureHex: delistSig }),
        ),
      },
    }).send();
    const delistRes = await fetch(`${indexer.baseUrl}/api/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        signedListing: {
          body: delistBody,
          creatorPublicKeyHex: creator.public_key_hex,
          signatureHex: delistSig,
        },
        anchorTxHex: delistAnchor.hex,
        anchorTxId: delistAnchor.txid,
      }),
    });
    assert.equal(delistRes.status, 201);

    await waitFor('delisted listing removed from local catalog', () => {
      return sellerStore.getCatalogItem(listingId) === null ? true : null;
    });
  } finally {
    await worker.stop();
    sellerStore.close();
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('RECOVERY PHRASE: two independent offline derivations reproduce identical seller keys and K_master', async () => {
  const phrase = 'abandon '.repeat(23) + 'art';
  // Independently derive twice, including normalization of uppercase + irregular whitespace.
  const materialA = deriveSellerSeedMaterialFromPhrase(phrase);
  const materialB = deriveSellerSeedMaterialFromPhrase(
    `  ${phrase.toUpperCase().replace(/ /g, '\n\t ')}  `,
  );

  const identityA = await pqCrypto.generateIdentity(materialA.mldsaSeedHex);
  const identityB = await pqCrypto.generateIdentity(materialB.mldsaSeedHex);
  const kemA = await pqCrypto.generateKem(materialA.mlkemSeedHex);
  const kemB = await pqCrypto.generateKem(materialB.mlkemSeedHex);

  assert.equal(materialA.escrowClaimPublicKeyHex, materialB.escrowClaimPublicKeyHex);
  assert.equal(identityA.creator_id, identityB.creator_id);
  assert.equal(identityA.public_key_hex, identityB.public_key_hex);
  assert.equal(kemA.encaps_key_hex, kemB.encaps_key_hex);
  assert.equal(kemA.decaps_key_hex, kemB.decaps_key_hex);

  // The phrase-derived BCH escrow claim key is exactly the key the daemon uses as its hot key.
  const claimKey = keypairFromPrivateKey(
    Buffer.from(materialA.escrowClaimPrivateKeyHex, 'hex'),
    'chipnet',
  );
  assert.equal(claimKey.publicKeyHex, materialA.escrowClaimPublicKeyHex);

  // Per-listing K_master is deterministically re-derived from the phrase-restored creator secret.
  for (const listingId of ['phrase-listing-1', 'phrase-listing-2']) {
    assert.equal(
      deriveListingMasterKeyHex(identityA.secret_key_hex, listingId),
      deriveListingMasterKeyHex(identityB.secret_key_hex, listingId),
    );
  }
});
