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
  type FundedEscrowNotice,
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

test('Phase 1.7 E2E: Pay-What-You-Want buyer offerSats >= minimum settles atomically in 1 escrow', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-pwyw-'));
  let indexer: Awaited<ReturnType<typeof startIndexerServer>> | null = null;
  let sellerStore: DaemonStore | null = null;
  try {
    const provider = new MockNetworkProvider();
    const creator = await pqCrypto.generateIdentity();
    const sellerKem = await pqCrypto.generateKem();
    const sellerRoot = generateBchKeypair('chipnet');
    const sellerPayout = generateBchKeypair('chipnet');
    const sellerFunder = generateBchKeypair('chipnet');

    indexer = await startIndexerServer({
      dbPath: join(workDir, 'indexer.sqlite'),
      blobDir: join(workDir, 'blobs'),
      network: 'chipnet',
      name: 'PWYW Test Storefront',
      policy: 'free',
      feeAddress: null,
      minFeeSats: 0,
      approvalRequired: false,
      adminToken: 'secret',
    });

    sellerStore = new DaemonStore(join(workDir, 'seller.sqlite'));
    const plaintext = Buffer.from('Indie zine PDF contents — thank you for paying extra!', 'utf8');
    const enc = await pqCrypto.encryptArchive(plaintext);
    const minPriceSats = 5_000;
    const pwywOfferSats = 18_500;

    const listingBody: ListingBody = {
      version: 1,
      listingId: 'indie-zine-pwyw',
      revision: 1,
      status: 'active',
      creatorId: creator.creator_id,
      creatorName: 'Zine Press',
      verifiedDomain: null,
      sellerKemPubkeyHex: sellerKem.encaps_key_hex,
      title: 'Indie Zine #1',
      subtitle: 'Pay what you want (min 5,000 sats)',
      description: 'Tests Phase 1.7 PWYW single-escrow settlement.',
      category: 'Books & Zines',
      formatSummary: 'PDF',
      contents: ['zine-01.pdf'],
      priceSats: minPriceSats,
      allowPayWhatYouWant: true,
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
        mirrors: [`${indexer.baseUrl}/blobs/${enc.ciphertext_sha256}`],
      },
      cover: null,
      previews: [],
      publishedAt: new Date().toISOString(),
    };

    const { signature_hex: listSig } = await pqCrypto.sign(
      creator.public_key_hex,
      creator.secret_key_hex,
      canonicalListingBytes(listingBody),
    );
    const signedListing: SignedListing = {
      body: listingBody,
      creatorPublicKeyHex: creator.public_key_hex,
      signatureHex: listSig,
    };
    const listingSha256 = sha256Hex(canonicalJson(signedListing));
    provider.addUtxo(sellerFunder.p2pkhAddress, {
      txid: '11'.repeat(32),
      vout: 0,
      satoshis: 100_000n,
    });
    const anchorTx = await buildAnchorTx({
      provider,
      sellerPrivateKey: sellerFunder.privateKey,
      sellerUtxos: await provider.getUtxos(sellerFunder.p2pkhAddress),
      changeAddress: sellerFunder.p2pkhAddress,
      anchor: {
        creatorIdPrefixHex: creator.creator_id_prefix_hex,
        listingSha256Hex: listingSha256,
      },
    }).send();
    const pubRes = await fetch(`${indexer.baseUrl}/api/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ signedListing, anchorTxHex: anchorTx.hex, anchorTxId: anchorTx.txid }),
    });
    assert.equal(pubRes.status, 201);

    sellerStore.upsertCatalogItem({
      listingId: listingBody.listingId,
      revision: 1,
      priceSats: minPriceSats,
      refundTimeoutBlocks: 144,
      fulfillmentMode: 'instant',
      kMasterHex: enc.k_master_hex,
      hMasterHex: enc.h_master_hex,
      ciphertextSha256: enc.ciphertext_sha256,
    });

    const worker = new OutboundSellerWorker({
      indexerUrl: indexer.baseUrl,
      store: sellerStore,
      provider,
      network: 'chipnet',
      creatorId: creator.creator_id,
      creatorPublicKeyHex: creator.public_key_hex,
      creatorSecretKeyHex: creator.secret_key_hex,
      sellerBchPrivateKeyHex: sellerRoot.privateKeyHex,
      sellerBchPublicKeyHex: sellerRoot.publicKeyHex,
      sellerKemEncapsKeyHex: sellerKem.encaps_key_hex,
      sellerKemDecapsKeyHex: sellerKem.decaps_key_hex,
      payoutAddress: sellerPayout.p2pkhAddress,
    });

    // Buyer creates PWYW request proposing 18,500 sats (> 5,000 min)
    const buyerKem = await pqCrypto.generateKem();
    const reqRes = await fetch(`${indexer.baseUrl}/api/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        listingId: listingBody.listingId,
        buyerKemPubkeyHex: buyerKem.encaps_key_hex,
        purchaseMode: 'manual',
        offerSats: pwywOfferSats,
      }),
    });
    assert.equal(reqRes.status, 201);
    const { request: createdReq } = (await reqRes.json()) as { request: PurchaseRequestRecord };
    assert.equal(createdReq.offerSats, pwywOfferSats);

    // Seller seals single atomic WrappedOffer locked at 18,500 sats
    const offeredReq = await worker.sealOfferForRequest(createdReq);
    assert.equal(offeredReq.status, 'offered');
    const offerBytes = await pqCrypto.openEnvelope(
      buyerKem.decaps_key_hex,
      offeredReq.sealedOfferEnvelope!,
    );
    const signedOffer = JSON.parse(
      Buffer.from(offerBytes).toString('utf8'),
    ) as SignedWrappedOffer;
    assert.equal(signedOffer.body.priceSats, pwywOfferSats);

    // Buyer verifies pi_wrap and funds the single 18,500-sat escrow
    const wrapOk = await pqCrypto.verifyWrap({
      hMasterHex: enc.h_master_hex,
      hTHex: signedOffer.body.hashLockHex,
      eHex: signedOffer.body.wrappedKeyHex,
      piWrapHex: signedOffer.body.piWrapHex,
    });
    assert.equal(wrapOk, true);

    const buyerFunder = generateBchKeypair('chipnet');
    const buyerSwap = deriveEphemeralBuyerKeypair(
      Buffer.alloc(32, 9),
      signedOffer.body.offerId,
      'chipnet',
    );
    provider.addUtxo(buyerFunder.p2pkhAddress, {
      txid: '22'.repeat(32),
      vout: 0,
      satoshis: 100_000n,
    });
    const escrow = createHashLockEscrow(provider, {
      buyerPubkey: buyerSwap.publicKeyHex,
      sellerPubkey: signedOffer.body.sellerBchPubkeyHex,
      hashLock: signedOffer.body.hashLockHex,
      refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
    });
    const fundTx = await buildFundEscrowTx({
      provider,
      buyerPrivateKey: buyerFunder.privateKey,
      buyerUtxos: await provider.getUtxos(buyerFunder.p2pkhAddress),
      buyerChangeAddress: buyerFunder.p2pkhAddress,
      escrowAddress: escrow.address,
      amountSats: BigInt(pwywOfferSats),
    }).send();

    const notice: FundedEscrowNotice = {
      version: 1,
      requestId: createdReq.requestId,
      offerId: signedOffer.body.offerId,
      escrowAddress: escrow.address,
      escrowTxId: fundTx.txid,
      escrowVout: 0,
      buyerPubkeyHex: buyerSwap.publicKeyHex,
      hashLockHex: signedOffer.body.hashLockHex,
      amountSats: pwywOfferSats,
      refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
    };
    const sealedFundingEnvelope = await pqCrypto.sealEnvelope(
      sellerKem.encaps_key_hex,
      Buffer.from(JSON.stringify(notice), 'utf8'),
    );
    const fundRes = await fetch(`${indexer.baseUrl}/api/requests/${createdReq.requestId}/fund`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sealedFundingEnvelope,
        refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
      }),
    });
    assert.equal(fundRes.status, 200);
    const { request: fundedReq } = (await fundRes.json()) as { request: PurchaseRequestRecord };

    // Seller claims 18,500 sats to payout address & buyer decrypts
    const claimResult = await worker.claimFundedRequest(fundedReq);
    assert.equal(claimResult.status, 'claimed');
    const claimBytes = await pqCrypto.openEnvelope(
      buyerKem.decaps_key_hex,
      claimResult.request.sealedClaimEnvelope!,
    );
    const claimNotice = JSON.parse(Buffer.from(claimBytes).toString('utf8')) as {
      claimTxHex: string;
    };
    const preimage = extractPreimageFromClaimTx(claimNotice.claimTxHex, signedOffer.body.hashLockHex);
    assert.ok(preimage);

    const kMasterHex = await pqCrypto.unwrapKey(
      signedOffer.body.wrappedKeyHex,
      Buffer.from(preimage).toString('hex'),
      enc.h_master_hex,
    );
    const decrypted = await pqCrypto.decryptArchive(
      Buffer.from(enc.ciphertext_hex, 'hex'),
      kMasterHex,
    );
    assert.deepEqual(Buffer.from(decrypted.plaintext), plaintext);
  } finally {
    if (sellerStore) sellerStore.close();
    if (indexer) await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Fiat-pegged listing accepts downward satoshi quote when BCH appreciates', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-fiat-down-'));
  let indexer: Awaited<ReturnType<typeof startIndexerServer>> | null = null;
  let sellerStore: DaemonStore | null = null;
  try {
    const provider = new MockNetworkProvider();
    const creator = await pqCrypto.generateIdentity();
    const sellerKem = await pqCrypto.generateKem();
    const sellerRoot = generateBchKeypair('chipnet');
    const sellerPayout = generateBchKeypair('chipnet');
    const sellerFunder = generateBchKeypair('chipnet');

    // Live BCH rate rose to $500 (so $10 USD = 2,000,000 sats), while publish-time priceSats was 2,500,000 ($400/BCH)
    indexer = await startIndexerServer({
      dbPath: join(workDir, 'indexer.sqlite'),
      blobDir: join(workDir, 'blobs'),
      network: 'chipnet',
      name: 'Fiat Peg Storefront',
      policy: 'free',
      feeAddress: null,
      minFeeSats: 0,
      approvalRequired: false,
      adminToken: 'secret',
      fiatRatesOverride: { USD: 500, EUR: 460, GBP: 390 },
    });

    sellerStore = new DaemonStore(join(workDir, 'seller.sqlite'));
    const enc = await pqCrypto.encryptArchive(Buffer.from('Fiat pegged book content', 'utf8'));
    const publishPriceSats = 2_500_000;
    const liveQuotedSats = 2_000_000;
    const pricing = { displayCurrency: 'USD' as const, targetCents: 1000 };

    const listingBody: ListingBody = {
      version: 1,
      listingId: 'fiat-peg-book',
      revision: 1,
      status: 'active',
      creatorId: creator.creator_id,
      creatorName: 'Pegged Author',
      verifiedDomain: null,
      sellerKemPubkeyHex: sellerKem.encaps_key_hex,
      title: 'Ten Dollar Book',
      subtitle: 'Live USD pegged',
      description: 'Tests downward satoshi adjustment when BCH rises.',
      category: 'Books & Zines',
      formatSummary: 'EPUB',
      contents: ['book.epub'],
      priceSats: publishPriceSats,
      pricing,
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
        mirrors: [`${indexer.baseUrl}/blobs/${enc.ciphertext_sha256}`],
      },
      cover: null,
      previews: [],
      publishedAt: new Date().toISOString(),
    };

    const { signature_hex: listSig } = await pqCrypto.sign(
      creator.public_key_hex,
      creator.secret_key_hex,
      canonicalListingBytes(listingBody),
    );
    const signedListing: SignedListing = {
      body: listingBody,
      creatorPublicKeyHex: creator.public_key_hex,
      signatureHex: listSig,
    };
    const listingSha256 = sha256Hex(canonicalJson(signedListing));
    provider.addUtxo(sellerFunder.p2pkhAddress, {
      txid: '33'.repeat(32),
      vout: 0,
      satoshis: 100_000n,
    });
    const anchorTx = await buildAnchorTx({
      provider,
      sellerPrivateKey: sellerFunder.privateKey,
      sellerUtxos: await provider.getUtxos(sellerFunder.p2pkhAddress),
      changeAddress: sellerFunder.p2pkhAddress,
      anchor: {
        creatorIdPrefixHex: creator.creator_id_prefix_hex,
        listingSha256Hex: listingSha256,
      },
    }).send();
    const pubRes = await fetch(`${indexer.baseUrl}/api/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ signedListing, anchorTxHex: anchorTx.hex, anchorTxId: anchorTx.txid }),
    });
    assert.equal(pubRes.status, 201);

    sellerStore.upsertCatalogItem({
      listingId: listingBody.listingId,
      revision: 1,
      priceSats: publishPriceSats,
      pricing,
      refundTimeoutBlocks: 144,
      fulfillmentMode: 'instant',
      kMasterHex: enc.k_master_hex,
      hMasterHex: enc.h_master_hex,
      ciphertextSha256: enc.ciphertext_sha256,
    });
    assert.deepEqual(sellerStore.getCatalogItem(listingBody.listingId)?.pricing, pricing);

    const worker = new OutboundSellerWorker({
      indexerUrl: indexer.baseUrl,
      store: sellerStore,
      provider,
      network: 'chipnet',
      creatorId: creator.creator_id,
      creatorPublicKeyHex: creator.public_key_hex,
      creatorSecretKeyHex: creator.secret_key_hex,
      sellerBchPrivateKeyHex: sellerRoot.privateKeyHex,
      sellerBchPublicKeyHex: sellerRoot.publicKeyHex,
      sellerKemEncapsKeyHex: sellerKem.encaps_key_hex,
      sellerKemDecapsKeyHex: sellerKem.decaps_key_hex,
      payoutAddress: sellerPayout.p2pkhAddress,
    });

    const buyerKem = await pqCrypto.generateKem();
    const reqRes = await fetch(`${indexer.baseUrl}/api/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        listingId: listingBody.listingId,
        buyerKemPubkeyHex: buyerKem.encaps_key_hex,
        purchaseMode: 'manual',
        offerSats: liveQuotedSats,
      }),
    });
    assert.equal(reqRes.status, 201);
    const { request: createdReq } = (await reqRes.json()) as { request: PurchaseRequestRecord };

    // Outbound worker accepts liveQuotedSats (2,000,000) even though static priceSats was 2,500,000
    const offered = await worker.sealOfferForRequest(createdReq);
    assert.equal(offered.status, 'offered');
    const offerBytes = await pqCrypto.openEnvelope(
      buyerKem.decaps_key_hex,
      offered.sealedOfferEnvelope!,
    );
    const signedOffer = JSON.parse(
      Buffer.from(offerBytes).toString('utf8'),
    ) as SignedWrappedOffer;
    assert.equal(signedOffer.body.priceSats, liveQuotedSats);

    // Underpaying below 2% slippage cushion (e.g. 1,900,000 < 1,960,000) is still rejected
    await assert.rejects(
      () => worker.sealOfferForRequest({ ...createdReq, offerSats: 1_900_000 }),
      /below listing minimum/,
    );
  } finally {
    if (sellerStore) sellerStore.close();
    if (indexer) await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
