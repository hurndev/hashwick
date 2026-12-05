import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { MockNetworkProvider, randomUtxo } from 'cashscript';
import {
  canonicalJson,
  canonicalListingBytes,
  canonicalOfferBytes,
  pqCrypto,
  sha256Hex,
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
  extractPreimageFromClaimTx,
  generateBchKeypair,
} from '@hashwick/contracts';
import { startIndexerServer } from '@hashwick/indexer';
import { DaemonStore } from './store.js';
import { OutboundSellerWorker } from './outbound-worker.js';

async function waitForRequestStatus(
  indexerUrl: string,
  requestId: string,
  targetStatus: PurchaseRequestRecord['status'],
  timeoutMs = 15_000,
): Promise<PurchaseRequestRecord> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fetch(`${indexerUrl}/api/requests/${requestId}`);
    if (res.ok) {
      const json = (await res.json()) as { request: PurchaseRequestRecord };
      if (json.request.status === targetStatus) return json.request;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for request ${requestId} to reach status '${targetStatus}'`);
}

test('END-TO-END: Outbound-only lightweight seller server (zero port forwarding) -> blind PQ mailbox -> Instant swap -> dynamic fallback to Manual', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-outbound-e2e-'));
  const provider = new MockNetworkProvider({
    updateUtxoSet: true,
    validateTransactions: true,
  });

  const storefrontFeeWallet = generateBchKeypair('chipnet');
  const sellerHotKey = generateBchKeypair('chipnet');
  const sellerColdPayout = generateBchKeypair('chipnet');
  const buyerSeed = new Uint8Array(randomBytes(32));
  const creatorId = await pqCrypto.generateIdentity();

  const indexer = await startIndexerServer({
    dbPath: join(workDir, 'indexer.sqlite'),
    blobDir: join(workDir, 'indexer-blobs'),
    network: 'chipnet',
    name: 'Hashwick Testnet Flagship',
    policy: 'fee',
    feeAddress: storefrontFeeWallet.p2pkhAddress,
    minFeeSats: 250_000,
    approvalRequired: true,
    adminToken: 'secret-admin',
    presenceTtlMs: 10_000,
  });

  const sellerStore = new DaemonStore(join(workDir, 'seller-local.sqlite'));
  const worker = new OutboundSellerWorker({
    indexerUrl: indexer.baseUrl,
    store: sellerStore,
    provider,
    dsProofWaitMs: 0,
    creatorId: creatorId.creator_id,
    creatorPublicKeyHex: creatorId.public_key_hex,
    creatorSecretKeyHex: creatorId.secret_key_hex,
    sellerBchPrivateKeyHex: sellerHotKey.privateKeyHex,
    sellerBchPublicKeyHex: sellerHotKey.publicKeyHex,
    payoutAddress: sellerColdPayout.p2pkhAddress,
    defaultMode: 'instant',
    heartbeatIntervalMs: 2_000,
    pollIntervalMs: 500,
  });

  try {
    // 1. Seller encrypts digital good locally, uploads ONLY opaque ciphertext C to indexer
    const originalFile = new TextEncoder().encode(
      'HASHWICK MASTER ALBUM FLAC PAYLOAD — ZERO PORT FORWARDING & BLIND INDEXER TEST!',
    );
    const enc = await pqCrypto.encryptArchive(originalFile);
    const ciphertextBytes = Buffer.from(enc.ciphertext_hex, 'hex');
    const blobRes = (await (
      await fetch(`${indexer.baseUrl}/api/blobs`, { method: 'POST', body: ciphertextBytes })
    ).json()) as { sha256: string; sizeBytes: number };
    assert.equal(blobRes.sha256, enc.ciphertext_sha256);

    const listingId = 'amber-telemetry-outbound';
    const priceSats = 22_000;
    sellerStore.upsertCatalogItem({
      listingId,
      revision: 1,
      priceSats,
      fulfillmentMode: 'instant',
      refundTimeoutBlocks: 144,
      kMasterHex: enc.k_master_hex,
      hMasterHex: enc.h_master_hex,
      ciphertextSha256: enc.ciphertext_sha256,
    });

    // 2. Seller creates & anchors listing (NO daemonEndpoint / NO open port!)
    const listingBody: ListingBody = {
      version: 1,
      listingId,
      revision: 1,
      status: 'active',
      creatorId: creatorId.creator_id,
      creatorName: 'Kestrel Tape Lab',
      verifiedDomain: 'kestrel.audio',
      sellerBchPubkeyHex: sellerHotKey.publicKeyHex,
      payoutAddress: sellerColdPayout.p2pkhAddress,
      title: 'Amber Telemetry',
      subtitle: 'Nine analog synth studies.',
      description: 'DRM-free 24-bit FLAC release.',
      category: 'Music',
      formatSummary: 'FLAC',
      contents: ['01. Cold Filament.flac'],
      priceSats,
      fulfillment: {
        mode: 'instant',
        daemonEndpoint: null,
        typicalWaitLabel: '~6 hours',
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
      creatorId.public_key_hex,
      creatorId.secret_key_hex,
      canonicalListingBytes(listingBody),
    );
    const signedListing: SignedListing = {
      body: listingBody,
      creatorPublicKeyHex: creatorId.public_key_hex,
      signatureHex: listingSig,
    };

    provider.addUtxo(sellerHotKey.p2pkhAddress, randomUtxo({ satoshis: 500_000n }));
    const sellerUtxos = await provider.getUtxos(sellerHotKey.p2pkhAddress);
    const listingSha256 = sha256Hex(canonicalJson(signedListing));

    const anchorTx = await buildAnchorTx({
      provider,
      sellerPrivateKey: sellerHotKey.privateKey,
      sellerUtxos,
      changeAddress: sellerHotKey.p2pkhAddress,
      anchor: {
        creatorIdPrefixHex: creatorId.creator_id_prefix_hex,
        listingSha256Hex: listingSha256,
      },
      storefrontFees: [{ address: storefrontFeeWallet.p2pkhAddress, amountSats: 250_000n }],
    }).send();

    const submitRes = await fetch(`${indexer.baseUrl}/api/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ signedListing, anchorTxHex: anchorTx.hex, anchorTxId: anchorTx.txid }),
    });
    assert.equal(submitRes.status, 201);

    // Moderator approves listing
    const modRes = await fetch(`${indexer.baseUrl}/api/admin/listings/${listingId}/moderate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-token': 'secret-admin' },
      body: JSON.stringify({ approvalStatus: 'approved' }),
    });
    assert.equal(modRes.status, 200);

    // Before outbound server starts -> listing automatically shows Manual (offline)!
    const catalogOffline = (await (await fetch(`${indexer.baseUrl}/api/listings`)).json()) as {
      listings: Array<{
        sellerOnline: boolean;
        liveFulfillmentMode: string;
        signedListing: SignedListing;
      }>;
    };
    assert.equal(catalogOffline.listings.length, 1);
    assert.equal(catalogOffline.listings[0].sellerOnline, false);
    assert.equal(catalogOffline.listings[0].liveFulfillmentMode, 'manual');

    // 3. Start outbound-only seller worker (NO inbound port!) -> listing flips to Instant!
    await worker.start();
    const catalogOnline = (await (await fetch(`${indexer.baseUrl}/api/listings`)).json()) as {
      listings: Array<{
        sellerOnline: boolean;
        liveFulfillmentMode: string;
        signedListing: SignedListing;
      }>;
    };
    assert.equal(catalogOnline.listings[0].sellerOnline, true);
    assert.equal(catalogOnline.listings[0].liveFulfillmentMode, 'instant');

    // 4. Buyer posts ONLY an ephemeral ML-KEM-768 public key to the blind indexer mailbox
    const buyerKem = await pqCrypto.generateKem();
    const createReqRes = (await (
      await fetch(`${indexer.baseUrl}/api/requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          listingId,
          buyerKemPubkeyHex: buyerKem.encaps_key_hex,
        }),
      })
    ).json()) as { request: PurchaseRequestRecord; sellerOnline: boolean };
    assert.equal(createReqRes.sellerOnline, true);

    // Outbound worker automatically seals (h_t, e, pi_wrap) to buyerKem within milliseconds!
    const offeredReq = await waitForRequestStatus(
      indexer.baseUrl,
      createReqRes.request.requestId,
      'offered',
    );
    assert.ok(offeredReq.sealedOfferEnvelope, 'sealed ML-KEM-768 envelope must be attached');

    // SECURITY ASSERTION: Indexer database MUST NOT contain plaintext wrapped key `e` or `k_master`!
    const rawIndexerRow = JSON.stringify(offeredReq);
    assert.equal(
      rawIndexerRow.includes(enc.k_master_hex),
      false,
      'Indexer must never see k_master',
    );

    // 5. Buyer unseals envelope locally, verifies ML-DSA-65 + 128-bit PQ KKW pi_wrap proof
    const openedBytes = await pqCrypto.openEnvelope(
      buyerKem.decaps_key_hex,
      offeredReq.sealedOfferEnvelope,
    );
    const signedOffer = JSON.parse(Buffer.from(openedBytes).toString('utf8')) as SignedWrappedOffer;

    // Verify plaintext wrappedKeyHex (`e`) was NOT visible anywhere in indexer record!
    assert.equal(
      rawIndexerRow.includes(signedOffer.body.wrappedKeyHex),
      false,
      'Indexer must NEVER see plaintext wrapped key e!',
    );

    const offerSigCheck = await pqCrypto.verifySignature(
      signedOffer.creatorPublicKeyHex,
      canonicalOfferBytes(signedOffer.body),
      signedOffer.signatureHex,
    );
    assert.equal(offerSigCheck.valid, true);
    assert.equal(offerSigCheck.creator_id, creatorId.creator_id);

    const zkValid = await pqCrypto.verifyWrap({
      hTHex: signedOffer.body.hashLockHex,
      hMasterHex: listingBody.masterKeyCommitment,
      eHex: signedOffer.body.wrappedKeyHex,
      piWrapHex: signedOffer.body.piWrapHex,
    });
    assert.equal(zkValid, true, 'PQ KKW pi_wrap proof must verify');

    // Download encrypted C from mirror and verify SHA-256 before funding
    const dlBytes = new Uint8Array(
      await (await fetch(listingBody.archive.mirrors[0])).arrayBuffer(),
    );
    assert.equal(sha256Hex(dlBytes), listingBody.archive.sha256);

    // 6. Buyer funds per-purchase HashLockEscrow on BCH VM & notifies mailbox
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
    const buyerUtxos = await provider.getUtxos(buyerEphemeral.p2pkhAddress);
    const fundTx = await buildFundEscrowTx({
      provider,
      buyerPrivateKey: buyerEphemeral.privateKey,
      buyerUtxos,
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

    // 7. Outbound seller worker auto-claims escrow directly to seller's cold payout address!
    const claimedReq = await waitForRequestStatus(
      indexer.baseUrl,
      createReqRes.request.requestId,
      'claimed',
    );
    assert.ok(claimedReq.claimTxHex);

    const coldUtxos = await provider.getUtxos(sellerColdPayout.p2pkhAddress);
    assert.equal(coldUtxos.length, 1);
    assert.equal(coldUtxos[0].satoshis, BigInt(priceSats) - 450n);

    // 8. Buyer extracts preimage t from claim tx, unwraps K_master, decrypts file byte-for-byte!
    const preimage = extractPreimageFromClaimTx(claimedReq.claimTxHex, signedOffer.body.hashLockHex);
    assert.ok(preimage, 'must extract preimage from on-chain claim tx');

    const kMasterHex = await pqCrypto.unwrapKey(
      signedOffer.body.wrappedKeyHex,
      Buffer.from(preimage).toString('hex'),
      listingBody.masterKeyCommitment,
    );
    const decrypted = await pqCrypto.decryptArchive(dlBytes, kMasterHex);
    assert.deepEqual(decrypted.plaintext, originalFile);

    // 9. Stopping the outbound worker immediately flips listing back to Manual!
    await worker.stop();
    const catalogBackToManual = (await (await fetch(`${indexer.baseUrl}/api/listings`)).json()) as {
      listings: Array<{ sellerOnline: boolean; liveFulfillmentMode: string }>;
    };
    assert.equal(catalogBackToManual.listings[0].sellerOnline, false);
    assert.equal(catalogBackToManual.listings[0].liveFulfillmentMode, 'manual');
  } finally {
    await worker.stop();
    sellerStore.close();
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('END-TO-END: Offline Manual Approval via blind PQ-sealed mailbox (zero indexer visibility)', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-manual-pq-'));
  const provider = new MockNetworkProvider({
    updateUtxoSet: true,
    validateTransactions: true,
  });

  const sellerKey = generateBchKeypair('chipnet');
  const buyerKey = generateBchKeypair('chipnet');
  const creatorId = await pqCrypto.generateIdentity();

  const indexer = await startIndexerServer({
    dbPath: join(workDir, 'indexer.sqlite'),
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Open Free Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'admin',
  });

  const sellerStore = new DaemonStore(join(workDir, 'seller-manual.sqlite'));
  // Worker is NOT started — simulates a completely offline seller using 1-click manual dashboard actions!
  const manualController = new OutboundSellerWorker({
    indexerUrl: indexer.baseUrl,
    store: sellerStore,
    provider,
    dsProofWaitMs: 0,
    creatorId: creatorId.creator_id,
    creatorPublicKeyHex: creatorId.public_key_hex,
    creatorSecretKeyHex: creatorId.secret_key_hex,
    sellerBchPrivateKeyHex: sellerKey.privateKeyHex,
    sellerBchPublicKeyHex: sellerKey.publicKeyHex,
    payoutAddress: sellerKey.p2pkhAddress,
  });

  try {
    const zineBytes = new TextEncoder().encode('%PDF-1.7 Mono Grid Issue 04 Blind PQ Zine');
    const enc = await pqCrypto.encryptArchive(zineBytes);
    const ctBytes = Buffer.from(enc.ciphertext_hex, 'hex');

    const blobRes = (await (
      await fetch(`${indexer.baseUrl}/api/blobs`, { method: 'POST', body: ctBytes })
    ).json()) as { sha256: string; sizeBytes: number };
    assert.equal(blobRes.sha256, enc.ciphertext_sha256);

    const listingId = 'mono-grid-04-manual';
    sellerStore.upsertCatalogItem({
      listingId,
      revision: 1,
      priceSats: 15_000,
      fulfillmentMode: 'instant',
      refundTimeoutBlocks: 432,
      kMasterHex: enc.k_master_hex,
      hMasterHex: enc.h_master_hex,
      ciphertextSha256: enc.ciphertext_sha256,
    });

    const listingBody: ListingBody = {
      version: 1,
      listingId,
      revision: 1,
      status: 'active',
      creatorId: creatorId.creator_id,
      creatorName: 'Presswork Collective',
      verifiedDomain: null,
      sellerBchPubkeyHex: sellerKey.publicKeyHex,
      payoutAddress: sellerKey.p2pkhAddress,
      title: 'Mono Grid: Issue 04',
      subtitle: 'Risograph zine.',
      description: 'Offline manual PQ-sealed zine.',
      category: 'Books & Zines',
      formatSummary: 'PDF',
      contents: ['issue-04.pdf'],
      priceSats: 15_000,
      fulfillment: {
        mode: 'manual',
        daemonEndpoint: null,
        typicalWaitLabel: '~6 hours',
        refundTimeoutBlocks: 432,
      },
      masterKeyCommitment: enc.h_master_hex,
      archive: {
        sha256: enc.ciphertext_sha256,
        sizeBytes: ctBytes.length,
        mimeType: 'application/octet-stream',
        mirrors: [`${indexer.baseUrl}/blobs/${enc.ciphertext_sha256}`],
      },
      cover: null,
      previews: [],
      publishedAt: new Date().toISOString(),
    };
    const { signature_hex: lSig } = await pqCrypto.sign(
      creatorId.public_key_hex,
      creatorId.secret_key_hex,
      canonicalListingBytes(listingBody),
    );
    const signedListing: SignedListing = {
      body: listingBody,
      creatorPublicKeyHex: creatorId.public_key_hex,
      signatureHex: lSig,
    };

    provider.addUtxo(sellerKey.p2pkhAddress, randomUtxo({ satoshis: 100_000n }));
    const sUtxos = await provider.getUtxos(sellerKey.p2pkhAddress);
    const anchorTx = await buildAnchorTx({
      provider,
      sellerPrivateKey: sellerKey.privateKey,
      sellerUtxos: sUtxos,
      changeAddress: sellerKey.p2pkhAddress,
      anchor: {
        creatorIdPrefixHex: creatorId.creator_id_prefix_hex,
        listingSha256Hex: sha256Hex(canonicalJson(signedListing)),
      },
    }).send();

    const sub = await fetch(`${indexer.baseUrl}/api/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ signedListing, anchorTxHex: anchorTx.hex, anchorTxId: anchorTx.txid }),
    });
    assert.equal(sub.status, 201);

    // 1. Buyer requests purchase while seller is offline (0 BCH locked, sends ML-KEM-768 pubkey)
    const buyerKem = await pqCrypto.generateKem();
    const reqCreate = (await (
      await fetch(`${indexer.baseUrl}/api/requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ listingId, buyerKemPubkeyHex: buyerKem.encaps_key_hex }),
      })
    ).json()) as { request: PurchaseRequestRecord; sellerOnline: boolean };
    assert.equal(reqCreate.sellerOnline, false);
    assert.equal(reqCreate.request.status, 'requested');

    // 2. Seller opens app -> approves & seals (h_t, e, pi_wrap) strictly to buyer's ML-KEM-768 key
    const offered = await manualController.sealOfferForRequest(reqCreate.request);
    assert.equal(offered.status, 'offered');
    assert.ok(offered.sealedOfferEnvelope);

    // 3. Buyer unseals offer, verifies pi_wrap, funds BCH escrow
    const openedBytes = await pqCrypto.openEnvelope(
      buyerKem.decaps_key_hex,
      offered.sealedOfferEnvelope,
    );
    const signedOffer = JSON.parse(Buffer.from(openedBytes).toString('utf8')) as SignedWrappedOffer;
    assert.equal(
      JSON.stringify(offered).includes(signedOffer.body.wrappedKeyHex),
      false,
      'Indexer must never see plaintext wrapped key e in manual mode either!',
    );

    const escrow = createHashLockEscrow(provider, {
      buyerPubkey: buyerKey.publicKey,
      sellerPubkey: signedOffer.body.sellerBchPubkeyHex,
      hashLock: signedOffer.body.hashLockHex,
      refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
    });

    provider.addUtxo(buyerKey.p2pkhAddress, randomUtxo({ satoshis: 50_000n }));
    const bUtxos = await provider.getUtxos(buyerKey.p2pkhAddress);
    const fundTx = await buildFundEscrowTx({
      provider,
      buyerPrivateKey: buyerKey.privateKey,
      buyerUtxos: bUtxos,
      buyerChangeAddress: buyerKey.p2pkhAddress,
      escrowAddress: escrow.address,
      amountSats: 15_000n,
    }).send();

    const fundRes = (await (
      await fetch(`${indexer.baseUrl}/api/requests/${offered.requestId}/fund`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          escrowAddress: escrow.address,
          escrowTxId: fundTx.txid,
          escrowVout: 0,
          buyerPubkeyHex: buyerKey.publicKeyHex,
          hashLockHex: signedOffer.body.hashLockHex,
          amountSats: 15_000,
          refundTimeoutBlocks: 432,
        }),
      })
    ).json()) as { request: PurchaseRequestRecord };

    // 4. Seller manually claims funded BCH escrow -> reveals preimage t on-chain
    const claimResult = await manualController.claimFundedRequest(fundRes.request, {
      manualBypassZeroConf: true,
    });
    assert.equal(claimResult.status, 'claimed');

    // 5. Buyer downloads ciphertext C, extracts t, unwraps k_master, decrypts byte-for-byte!
    const dl = new Uint8Array(await (await fetch(listingBody.archive.mirrors[0])).arrayBuffer());
    const extracted = extractPreimageFromClaimTx(claimResult.claimTxHex, signedOffer.body.hashLockHex);
    assert.ok(extracted);
    const kMaster = await pqCrypto.unwrapKey(
      signedOffer.body.wrappedKeyHex,
      Buffer.from(extracted).toString('hex'),
      listingBody.masterKeyCommitment,
    );
    const dec = await pqCrypto.decryptArchive(dl, kMaster);
    assert.deepEqual(dec.plaintext, zineBytes);
  } finally {
    sellerStore.close();
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
