import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockNetworkProvider } from 'cashscript';
import {
  deriveHdPrivateNodeFromSeed,
  deriveHdPublicNode,
  encodeHdPublicKey,
} from '@bitauth/libauth';
import { secp256k1 } from '@noble/curves/secp256k1';
import {
  canonicalDirectInvoiceBytes,
  canonicalJson,
  canonicalListingBytes,
  pqCrypto,
  sha256Hex,
  type FundedEscrowNotice,
  type ListingBody,
  type ProofOfPurchaseReport,
  type PurchaseRequestRecord,
  type SignedDirectPaymentInvoice,
  type SignedListing,
  type SignedWrappedOffer,
} from '@hashwick/protocol';
import {
  buildAnchorTx,
  buildFundEscrowTx,
  createHashLockEscrow,
  deriveEphemeralBuyerKeypair,
  generateBchKeypair,
} from '@hashwick/contracts';
import { startIndexerServer } from '@hashwick/indexer';
import { DaemonStore } from './store.js';
import { OutboundSellerWorker } from './outbound-worker.js';

test('Phase 1.3: upfront multi-copy escrow (3x) and existing-owner DirectPaymentInvoice (2x) + direct PoP report', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-multicopy-'));
  let indexer: Awaited<ReturnType<typeof startIndexerServer>> | null = null;
  let sellerStore: DaemonStore | null = null;
  try {
    const provider = new MockNetworkProvider();
    const creator = await pqCrypto.generateIdentity();
    const sellerKem = await pqCrypto.generateKem();
    const sellerRootKey = generateBchKeypair('chipnet');
    const sellerFunder = generateBchKeypair('chipnet');

    const hdPriv = deriveHdPrivateNodeFromSeed(new Uint8Array(32).fill(0x7c));
    const hdPub = deriveHdPublicNode(hdPriv);
    const xpubRes = encodeHdPublicKey({ network: 'mainnet', node: hdPub });
    assert.ok(typeof xpubRes !== 'string');
    const sellerXpub = xpubRes.hdPublicKey;

    indexer = await startIndexerServer({
      dbPath: join(workDir, 'indexer.sqlite'),
      blobDir: join(workDir, 'blobs'),
      network: 'chipnet',
      name: 'Multi-Copy Test Storefront',
      policy: 'free',
      feeAddress: null,
      minFeeSats: 0,
      approvalRequired: false,
      adminToken: 'secret',
    });

    sellerStore = new DaemonStore(join(workDir, 'seller.sqlite'));
    const enc = await pqCrypto.encryptArchive(Buffer.from('Team software license archive', 'utf8'));
    const unitPriceSats = 10_000;

    const listingBody: ListingBody = {
      version: 1,
      listingId: 'team-synth-plugin',
      revision: 1,
      status: 'active',
      creatorId: creator.creator_id,
      creatorName: 'DSP Lab',
      verifiedDomain: null,
      sellerKemPubkeyHex: sellerKem.encaps_key_hex,
      title: 'Team Synth Plugin',
      subtitle: 'Single or multi-seat licenses',
      description: 'Tests Phase 1.3 upfront multi-copy and direct extra-copy invoices.',
      category: 'Software',
      formatSummary: 'ZIP',
      contents: ['plugin.zip'],
      priceSats: unitPriceSats,
      fulfillment: {
        mode: 'instant',
        daemonEndpoint: null,
        typicalWaitLabel: '~10 min',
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

    provider.addUtxo(sellerFunder.p2pkhAddress, {
      txid: '15'.repeat(32),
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
        listingSha256Hex: sha256Hex(canonicalJson(signedListing)),
      },
    }).send();
    assert.equal(
      (
        await fetch(`${indexer.baseUrl}/api/listings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ signedListing, anchorTxHex: anchorTx.hex, anchorTxId: anchorTx.txid }),
        })
      ).status,
      201,
    );

    sellerStore.upsertCatalogItem({
      listingId: listingBody.listingId,
      revision: 1,
      priceSats: unitPriceSats,
      fulfillmentMode: 'instant',
      refundTimeoutBlocks: 144,
      kMasterHex: enc.k_master_hex,
      hMasterHex: enc.h_master_hex,
      ciphertextSha256: enc.ciphertext_sha256,
    });

    const worker = new OutboundSellerWorker({
      indexerUrl: indexer.baseUrl,
      store: sellerStore,
      provider,
      creatorId: creator.creator_id,
      creatorPublicKeyHex: creator.public_key_hex,
      creatorSecretKeyHex: creator.secret_key_hex,
      sellerBchPrivateKeyHex: sellerRootKey.privateKeyHex,
      sellerBchPublicKeyHex: sellerRootKey.publicKeyHex,
      payoutAddress: '',
      payoutXpub: sellerXpub,
      network: 'chipnet',
      sellerKemEncapsKeyHex: sellerKem.encaps_key_hex,
      sellerKemDecapsKeyHex: sellerKem.decaps_key_hex,
      defaultMode: 'instant',
    });

    // 1. Upfront multi-copy escrow (quantity = 3 -> 30,000 sats in 1 escrow & 1 pi_wrap)
    const buyerKem1 = await pqCrypto.generateKem();
    const req1Res = await fetch(`${indexer.baseUrl}/api/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        listingId: listingBody.listingId,
        buyerKemPubkeyHex: buyerKem1.encaps_key_hex,
        purchaseMode: 'manual',
        quantity: 3,
      }),
    });
    assert.equal(req1Res.status, 201);
    const { request: req1 } = (await req1Res.json()) as { request: PurchaseRequestRecord };
    assert.equal(req1.quantity, 3);

    const offered1 = await worker.sealOfferForRequest(req1);
    assert.ok(offered1.sealedOfferEnvelope);
    const signedOffer1 = JSON.parse(
      Buffer.from(
        await pqCrypto.openEnvelope(buyerKem1.decaps_key_hex, offered1.sealedOfferEnvelope),
      ).toString('utf8'),
    ) as SignedWrappedOffer;
    assert.equal(signedOffer1.body.quantity, 3);
    assert.equal(signedOffer1.body.priceSats, 30_000);

    const buyerWallet = generateBchKeypair('chipnet');
    provider.addUtxo(buyerWallet.p2pkhAddress, {
      txid: '31'.repeat(32),
      vout: 0,
      satoshis: 100_000n,
    });
    const buyerEph = deriveEphemeralBuyerKeypair(
      Buffer.alloc(32, 4),
      signedOffer1.body.offerId,
      'chipnet',
    );
    const escrow = createHashLockEscrow(provider, {
      buyerPubkey: buyerEph.publicKeyHex,
      sellerPubkey: signedOffer1.body.sellerBchPubkeyHex,
      hashLock: signedOffer1.body.hashLockHex,
      refundTimeoutBlocks: signedOffer1.body.refundTimeoutBlocks,
    });
    const fundTx = await buildFundEscrowTx({
      provider,
      buyerPrivateKey: buyerWallet.privateKey,
      buyerUtxos: await provider.getUtxos(buyerWallet.p2pkhAddress),
      buyerChangeAddress: buyerWallet.p2pkhAddress,
      escrowAddress: escrow.address,
      amountSats: 30_000n,
    }).send();
    const notice: FundedEscrowNotice = {
      version: 1,
      requestId: req1.requestId,
      offerId: signedOffer1.body.offerId,
      escrowAddress: escrow.address,
      escrowTxId: fundTx.txid,
      escrowVout: 0,
      buyerPubkeyHex: buyerEph.publicKeyHex,
      hashLockHex: signedOffer1.body.hashLockHex,
      amountSats: 30_000,
      refundTimeoutBlocks: signedOffer1.body.refundTimeoutBlocks,
    };
    const sealedFundingEnvelope = await pqCrypto.sealEnvelope(
      sellerKem.encaps_key_hex,
      Buffer.from(JSON.stringify(notice), 'utf8'),
    );
    const funded1 = (
      (await (
        await fetch(`${indexer.baseUrl}/api/requests/${req1.requestId}/fund`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sealedFundingEnvelope,
            refundTimeoutBlocks: signedOffer1.body.refundTimeoutBlocks,
          }),
        })
      ).json()) as { request: PurchaseRequestRecord }
    ).request;
    const claim1 = await worker.claimFundedRequest(funded1);
    assert.equal(claim1.status, 'claimed');

    // 2. Existing owner requests 2 extra copies via lightweight DirectPaymentInvoice (zero pi_wrap, zero escrow!)
    const buyerKem2 = await pqCrypto.generateKem();
    const req2Res = await fetch(`${indexer.baseUrl}/api/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        listingId: listingBody.listingId,
        buyerKemPubkeyHex: buyerKem2.encaps_key_hex,
        purchaseMode: 'manual',
        quantity: 2,
        requestKind: 'direct_invoice',
      }),
    });
    assert.equal(req2Res.status, 201);
    const { request: req2 } = (await req2Res.json()) as { request: PurchaseRequestRecord };
    assert.equal(req2.requestKind, 'direct_invoice');
    assert.equal(req2.quantity, 2);

    const offered2 = await worker.sealOfferForRequest(req2);
    assert.ok(offered2.sealedOfferEnvelope);
    const signedInvoice = JSON.parse(
      Buffer.from(
        await pqCrypto.openEnvelope(buyerKem2.decaps_key_hex, offered2.sealedOfferEnvelope),
      ).toString('utf8'),
    ) as SignedDirectPaymentInvoice;
    assert.equal(signedInvoice.body.quantity, 2);
    assert.equal(signedInvoice.body.unitPriceSats, 10_000);
    assert.equal(signedInvoice.body.amountSats, 20_000);
    assert.notEqual(signedInvoice.body.payoutAddress, signedOffer1.body.payoutAddress);

    const sigCheck = await pqCrypto.verifySignature(
      signedInvoice.creatorPublicKeyHex,
      canonicalDirectInvoiceBytes(signedInvoice.body),
      signedInvoice.signatureHex,
    );
    assert.equal(sigCheck.valid, true);
    assert.equal(sigCheck.creator_id, creator.creator_id);

    // 3. Direct extra-copy receipt can also submit a valid PoP defect report!
    const directReportCreatedAt = new Date().toISOString();
    const directReportDetails = 'Verified direct extra-copy receipt PoP report';
    const directReportEscrowTxId = '99'.repeat(32);
    const directReportPayload = `${listingBody.listingId}|${directReportEscrowTxId}|0|other|${directReportDetails}|${directReportCreatedAt}`;
    const directReportSignatureHex = Buffer.from(
      secp256k1
        .sign(
          createHash('sha256').update(directReportPayload, 'utf8').digest(),
          buyerEph.privateKey,
          { lowS: true },
        )
        .toCompactRawBytes(),
    ).toString('hex');
    const directReport: ProofOfPurchaseReport = {
      version: 1,
      listingId: listingBody.listingId,
      settlement: 'direct',
      escrowTxId: directReportEscrowTxId,
      escrowVout: 0,
      buyerBchPubkeyHex: buyerEph.publicKeyHex,
      reason: 'other',
      details: directReportDetails,
      createdAt: directReportCreatedAt,
      buyerSignatureHex: directReportSignatureHex,
      signedInvoice,
    };
    const reportRes = await fetch(`${indexer.baseUrl}/api/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(directReport),
    });
    assert.equal(reportRes.status, 201);
  } finally {
    if (indexer) await indexer.close();
    sellerStore?.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
