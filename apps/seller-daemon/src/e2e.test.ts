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
  type SealedEnvelope,
  type SignedListing,
  type SignedWrappedOffer,
  type WrappedOfferBody,
} from '@hashwick/protocol';
import {
  buildAnchorTx,
  buildClaimEscrowTx,
  buildFundEscrowTx,
  createHashLockEscrow,
  deriveEphemeralBuyerKeypair,
  extractPreimageFromClaimTx,
  generateBchKeypair,
} from '@hashwick/contracts';
import { startIndexerServer } from '@hashwick/indexer';
import { startSellerDaemon } from './server.js';

test('END-TO-END: Automated server listing -> anchor + fee -> ML-KEM + PQ ZK -> BCH escrow -> decrypt', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-e2e-'));
  const provider = new MockNetworkProvider({
    updateUtxoSet: true,
    validateTransactions: true,
  });

  const storefrontFeeWallet = generateBchKeypair('chipnet');
  const sellerHotKey = generateBchKeypair('chipnet');
  const sellerColdPayout = generateBchKeypair('chipnet');
  const buyerSeed = new Uint8Array(randomBytes(32));

  // Generate real ML-DSA-65 post-quantum creator identity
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
  });

  const daemon = await startSellerDaemon({
    dbPath: join(workDir, 'daemon.sqlite'),
    blobDir: join(workDir, 'daemon-blobs'),
    provider,
    sellerBchPrivateKeyHex: sellerHotKey.privateKeyHex,
    sellerBchPublicKeyHex: sellerHotKey.publicKeyHex,
    payoutAddress: sellerColdPayout.p2pkhAddress,
    creatorPublicKeyHex: creatorId.public_key_hex,
    creatorSecretKeyHex: creatorId.secret_key_hex,
  });

  try {
    // 1. Seller encrypts real digital good with chunked AES-256-GCM & hosts ciphertext on daemon
    const originalFile = new TextEncoder().encode(
      'HASHWICK MASTER ALBUM FLAC PAYLOAD — 100% POST-QUANTUM ATOMIC SWAP TEST!',
    );
    const enc = await pqCrypto.encryptArchive(originalFile);
    const ciphertextBytes = Buffer.from(enc.ciphertext_hex, 'hex');
    const storedBlob = daemon.blobs.put(ciphertextBytes);
    assert.equal(storedBlob.sha256, enc.ciphertext_sha256);

    const listingId = 'amber-telemetry-e2e';
    const priceSats = 22_000;
    daemon.store.upsertCatalogItem({
      listingId,
      revision: 1,
      priceSats,
      fulfillmentMode: 'instant',
      refundTimeoutBlocks: 144,
      kMasterHex: enc.k_master_hex,
      hMasterHex: enc.h_master_hex,
      ciphertextSha256: enc.ciphertext_sha256,
    });

    // 2. Seller creates & signs listing.json with ML-DSA-65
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
        daemonEndpoint: daemon.baseUrl,
        typicalWaitLabel: '~5 seconds',
        refundTimeoutBlocks: 144,
      },
      masterKeyCommitment: enc.h_master_hex,
      archive: {
        sha256: enc.ciphertext_sha256,
        sizeBytes: ciphertextBytes.length,
        mimeType: 'application/octet-stream',
        mirrors: [`${daemon.baseUrl}/blobs/${enc.ciphertext_sha256}`],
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

    // 3. Seller anchors HWK1 OP_RETURN + pays storefront listing fee on BCH VM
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

    // Submit to indexer (enters approval queue)
    const submitRes = await fetch(`${indexer.baseUrl}/api/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        signedListing,
        anchorTxHex: anchorTx.hex,
        anchorTxId: anchorTx.txid,
      }),
    });
    assert.equal(submitRes.status, 201);

    // Before approval, public catalog does not list it yet
    const beforeMod = (await (await fetch(`${indexer.baseUrl}/api/listings`)).json()) as {
      listings: unknown[];
    };
    assert.equal(beforeMod.listings.length, 0);

    // Storefront moderator approves listing
    const modRes = await fetch(`${indexer.baseUrl}/api/admin/listings/${listingId}/moderate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-token': 'secret-admin' },
      body: JSON.stringify({ approvalStatus: 'approved' }),
    });
    assert.equal(modRes.status, 200);

    // 4. Buyer discovers listing, downloads encrypted C & verifies SHA-256
    const catalog = (await (await fetch(`${indexer.baseUrl}/api/listings`)).json()) as {
      listings: Array<{ signedListing: SignedListing }>;
    };
    assert.equal(catalog.listings.length, 1);
    const discovered = catalog.listings[0].signedListing;

    const dlBytes = new Uint8Array(
      await (await fetch(discovered.body.archive.mirrors[0])).arrayBuffer(),
    );
    assert.equal(sha256Hex(dlBytes), discovered.body.archive.sha256);

    // 5. Buyer generates ephemeral ML-KEM-768 keypair & negotiates sealed wrapped offer from daemon
    const buyerKem = await pqCrypto.generateKem();
    const purchRes = (await (
      await fetch(`${discovered.body.fulfillment.daemonEndpoint}/purchase`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          listingId: discovered.body.listingId,
          buyerKemEncapsKeyHex: buyerKem.encaps_key_hex,
        }),
      })
    ).json()) as { sealed: boolean; envelope: SealedEnvelope };
    assert.equal(purchRes.sealed, true);

    const openedBytes = await pqCrypto.openEnvelope(buyerKem.decaps_key_hex, purchRes.envelope);
    const signedOffer = JSON.parse(Buffer.from(openedBytes).toString('utf8')) as SignedWrappedOffer;

    // Buyer verifies ML-DSA-65 signature AND real 128-bit PQ KKW pi_wrap proof!
    const offerSigCheck = await pqCrypto.verifySignature(
      signedOffer.creatorPublicKeyHex,
      canonicalOfferBytes(signedOffer.body),
      signedOffer.signatureHex,
    );
    assert.equal(offerSigCheck.valid, true);
    assert.equal(offerSigCheck.creator_id, discovered.body.creatorId);

    const zkValid = await pqCrypto.verifyWrap({
      hTHex: signedOffer.body.hashLockHex,
      hMasterHex: discovered.body.masterKeyCommitment,
      eHex: signedOffer.body.wrappedKeyHex,
      piWrapHex: signedOffer.body.piWrapHex,
    });
    assert.equal(zkValid, true, 'PQ KKW pi_wrap proof must verify');

    // 6. Buyer funds per-purchase HashLockEscrow on BCH VM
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

    // 7. Seller daemon claims escrow directly to seller's cold payout address
    const claimRes = (await (
      await fetch(`${discovered.body.fulfillment.daemonEndpoint}/escrow`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          offerId: signedOffer.body.offerId,
          buyerPubkeyHex: buyerEphemeral.publicKeyHex,
          escrowTxId: fundTx.txid,
        }),
      })
    ).json()) as { status: string; claimTxId: string; claimTxHex: string };
    assert.equal(claimRes.status, 'claimed');

    // Verify seller cold storage received exact payment (minus 450 sat claim fee)
    const coldUtxos = await provider.getUtxos(sellerColdPayout.p2pkhAddress);
    assert.equal(coldUtxos.length, 1);
    assert.equal(coldUtxos[0].satoshis, BigInt(priceSats) - 450n);

    // 8. Buyer extracts preimage t from claim tx, unwraps K_master, decrypts file byte-for-byte!
    const preimage = extractPreimageFromClaimTx(claimRes.claimTxHex, signedOffer.body.hashLockHex);
    assert.ok(preimage, 'must extract preimage from on-chain claim tx');

    const kMasterHex = await pqCrypto.unwrapKey(
      signedOffer.body.wrappedKeyHex,
      Buffer.from(preimage).toString('hex'),
      discovered.body.masterKeyCommitment,
    );
    const decrypted = await pqCrypto.decryptArchive(dlBytes, kMasterHex);
    assert.deepEqual(decrypted.plaintext, originalFile);
  } finally {
    await daemon.close();
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('END-TO-END: Manual (no-server) seller offer pool -> buyer funds -> seller claims manually -> decrypt', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-manual-'));
  const provider = new MockNetworkProvider({
    updateUtxoSet: true,
    validateTransactions: true,
  });

  const sellerKey = generateBchKeypair('chipnet');
  const buyerKey = generateBchKeypair('chipnet');
  const creatorId = await pqCrypto.generateIdentity();
  const manualSeedHex = randomBytes(32).toString('hex');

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

  try {
    const zineBytes = new TextEncoder().encode('%PDF-1.7 Mono Grid Issue 04 Risograph Zine');
    const enc = await pqCrypto.encryptArchive(zineBytes);
    const ctBytes = Buffer.from(enc.ciphertext_hex, 'hex');

    // Manual seller uploads ciphertext blob directly to storefront HTTP storage
    const blobRes = (await (
      await fetch(`${indexer.baseUrl}/api/blobs`, { method: 'POST', body: ctBytes })
    ).json()) as { sha256: string; sizeBytes: number };
    assert.equal(blobRes.sha256, enc.ciphertext_sha256);

    const listingId = 'mono-grid-04-manual';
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
      description: 'Manual fulfillment zine.',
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

    // Manual seller pre-generates 1 deterministic offer slot (offer_index = 0) & uploads to indexer pool
    const proven0 = await pqCrypto.proveWrap({
      kMasterHex: enc.k_master_hex,
      manualSeedHex,
      listingId,
      offerIndex: 0,
    });
    const offerBody: WrappedOfferBody = {
      version: 1,
      offerId: `${listingId}:0`,
      listingId,
      revision: 1,
      hashLockHex: proven0.h_t_hex,
      wrappedKeyHex: proven0.e_hex,
      piWrapHex: proven0.pi_wrap_hex,
      sellerBchPubkeyHex: sellerKey.publicKeyHex,
      priceSats: 15_000,
      refundTimeoutBlocks: 432,
      expiresAt: new Date(Date.now() + 30 * 86400 * 1000).toISOString(),
    };
    const { signature_hex: oSig } = await pqCrypto.sign(
      creatorId.public_key_hex,
      creatorId.secret_key_hex,
      canonicalOfferBytes(offerBody),
    );
    const uploadRes = await fetch(`${indexer.baseUrl}/api/listings/${listingId}/offers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        offers: [{ body: offerBody, creatorPublicKeyHex: creatorId.public_key_hex, signatureHex: oSig }],
      }),
    });
    assert.equal(uploadRes.status, 201);

    // Buyer reserves offer while seller is offline, funds escrow, and registers order
    const resv = (await (
      await fetch(`${indexer.baseUrl}/api/listings/${listingId}/offers/reserve`, { method: 'POST' })
    ).json()) as { offer: SignedWrappedOffer };

    const escrow = createHashLockEscrow(provider, {
      buyerPubkey: buyerKey.publicKey,
      sellerPubkey: resv.offer.body.sellerBchPubkeyHex,
      hashLock: resv.offer.body.hashLockHex,
      refundTimeoutBlocks: resv.offer.body.refundTimeoutBlocks,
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

    const orderRes = (await (
      await fetch(`${indexer.baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          listingId,
          offerId: resv.offer.body.offerId,
          escrowAddress: escrow.address,
          escrowTxId: fundTx.txid,
          escrowVout: 0,
          buyerPubkeyHex: buyerKey.publicKeyHex,
          hashLockHex: resv.offer.body.hashLockHex,
          amountSats: 15_000,
          refundTimeoutBlocks: 432,
        }),
      })
    ).json()) as { order: { orderId: string } };

    // Later, manual seller opens Hashwick, sees pending order, claims escrow using derived preimage!
    const escrowUtxos = await escrow.getUtxos();
    const claimTx = await buildClaimEscrowTx({
      provider,
      escrow,
      escrowUtxo: escrowUtxos[0],
      sellerPrivateKey: sellerKey.privateKey,
      preimage: proven0.preimage_t_hex,
      payoutAddress: sellerKey.p2pkhAddress,
    }).send();

    const markRes = await fetch(`${indexer.baseUrl}/api/orders/${orderRes.order.orderId}/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ claimTxId: claimTx.txid, claimTxHex: claimTx.hex }),
    });
    assert.equal(markRes.status, 200);

    // Buyer fetches ciphertext from storefront mirror, extracts preimage, unwraps & decrypts!
    const dl = new Uint8Array(await (await fetch(listingBody.archive.mirrors[0])).arrayBuffer());
    const extracted = extractPreimageFromClaimTx(claimTx.hex, resv.offer.body.hashLockHex);
    assert.ok(extracted);
    const kMaster = await pqCrypto.unwrapKey(
      resv.offer.body.wrappedKeyHex,
      Buffer.from(extracted).toString('hex'),
      listingBody.masterKeyCommitment,
    );
    const dec = await pqCrypto.decryptArchive(dl, kMaster);
    assert.deepEqual(dec.plaintext, zineBytes);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
