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
  canonicalListingBytes,
  canonicalJson,
  pqCrypto,
  sha256Hex,
  type ClaimedEscrowNotice,
  type FundedEscrowNotice,
  type ListingBody,
  type ProofOfPurchaseReport,
  type PurchaseRequestRecord,
  type SignedListing,
  type SignedWrappedOffer,
} from '@hashwick/protocol';
import {
  buildAnchorTx,
  buildFundEscrowTx,
  createHashLockEscrow,
  deriveEphemeralBuyerKeypair,
  derivePayoutAddressFromXpub,
  extractPreimageFromClaimTxBrowser,
  generateBchKeypair,
} from '@hashwick/contracts';
import { startIndexerServer } from '@hashwick/indexer';
import { DaemonStore } from './store.js';
import { OutboundSellerWorker } from './outbound-worker.js';

test('Phase 1.1 Privacy E2E: per-offer derived keys, watch-only xpub payouts, blind encrypted funding/claims, and dispute-only disclosure', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-privacy-e2e-'));
  let indexer: Awaited<ReturnType<typeof startIndexerServer>> | null = null;
  let sellerStore: DaemonStore | null = null;
  try {
    const provider = new MockNetworkProvider();
    const creator = await pqCrypto.generateIdentity();
    const sellerKem = await pqCrypto.generateKem();
    const sellerRootKey = generateBchKeypair('chipnet');
    const sellerFunder = generateBchKeypair('chipnet');

    // Create a watch-only BIP32 xpub for the seller's cold wallet
    const hdPriv = deriveHdPrivateNodeFromSeed(new Uint8Array(32).fill(0x5a));
    const hdPub = deriveHdPublicNode(hdPriv);
    const xpubRes = encodeHdPublicKey({ network: 'mainnet', node: hdPub });
    assert.ok(typeof xpubRes !== 'string');
    const sellerXpub = xpubRes.hdPublicKey;

    indexer = await startIndexerServer({
      dbPath: join(workDir, 'indexer.sqlite'),
      blobDir: join(workDir, 'indexer-blobs'),
      network: 'chipnet',
      name: 'Blind Privacy Storefront',
      policy: 'free',
      feeAddress: null,
      minFeeSats: 0,
      approvalRequired: false,
      adminToken: 'secret',
    });

    sellerStore = new DaemonStore(join(workDir, 'seller.sqlite'));
    const plaintext = Buffer.from('Private digital good payload — zero on-chain linkability!', 'utf8');
    const enc = await pqCrypto.encryptArchive(plaintext);
    const ciphertextBytes = Buffer.from(enc.ciphertext_hex, 'hex');

    const uploadRes = await fetch(`${indexer.baseUrl}/api/blobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: ciphertextBytes,
    });
    assert.equal(uploadRes.status, 201);

    // Privacy-preserving ListingBody: NO sellerBchPubkeyHex and NO payoutAddress!
    const listingBody: ListingBody = {
      version: 1,
      listingId: 'private-zine-v1',
      revision: 1,
      status: 'active',
      creatorId: creator.creator_id,
      creatorName: 'Privacy Author',
      verifiedDomain: null,
      sellerKemPubkeyHex: sellerKem.encaps_key_hex,
      title: 'Zero-Linkability Zine',
      subtitle: 'Fresh keys and blind relays on every sale',
      description: 'Tests Phase 1.1 per-offer derived keys and encrypted funding/claim notices.',
      category: 'Books & Zines',
      formatSummary: 'PDF',
      contents: ['zine.pdf'],
      priceSats: 25_000,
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
      txid: '10'.repeat(32),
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

    const submitListingRes = await fetch(`${indexer.baseUrl}/api/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        signedListing,
        anchorTxHex: anchorTx.hex,
        anchorTxId: anchorTx.txid,
      }),
    });
    assert.equal(submitListingRes.status, 201);

    sellerStore.upsertCatalogItem({
      listingId: listingBody.listingId,
      revision: 1,
      priceSats: listingBody.priceSats,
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

    const baseUrl = indexer.baseUrl;
    const runPrivatePurchase = async (buyerIdx: number) => {
      const buyerKem = await pqCrypto.generateKem();
      const buyerWallet = generateBchKeypair('chipnet');
      provider.addUtxo(buyerWallet.p2pkhAddress, {
        txid: `${(0x20 + buyerIdx).toString(16)}`.repeat(32),
        vout: 0,
        satoshis: 100_000n,
      });

      // 1. Buyer creates blind request
      const reqRes = await fetch(`${baseUrl}/api/requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          listingId: listingBody.listingId,
          buyerKemPubkeyHex: buyerKem.encaps_key_hex,
          purchaseMode: 'manual',
        }),
      });
      assert.equal(reqRes.status, 201);
      const { request: createdReq } = (await reqRes.json()) as { request: PurchaseRequestRecord };

      // 2. Seller seals per-offer key + xpub payout offer
      const offeredReq = await worker.sealOfferForRequest(createdReq);
      assert.ok(offeredReq.sealedOfferEnvelope);

      const openedOfferBytes = await pqCrypto.openEnvelope(
        buyerKem.decaps_key_hex,
        offeredReq.sealedOfferEnvelope,
      );
      const signedOffer = JSON.parse(
        Buffer.from(openedOfferBytes).toString('utf8'),
      ) as SignedWrappedOffer;

      // Verify PQ pi_wrap
      const validProof = await pqCrypto.verifyWrap({
        hTHex: signedOffer.body.hashLockHex,
        hMasterHex: listingBody.masterKeyCommitment,
        eHex: signedOffer.body.wrappedKeyHex,
        piWrapHex: signedOffer.body.piWrapHex,
      });
      assert.equal(validProof, true);

      // 3. Buyer funds deterministic P2SH32 escrow using per-offer sellerBchPubkeyHex
      const buyerEphemeral = deriveEphemeralBuyerKeypair(
        Buffer.alloc(32, buyerIdx + 1),
        signedOffer.body.offerId,
        'chipnet',
      );
      const escrow = createHashLockEscrow(provider, {
        buyerPubkey: buyerEphemeral.publicKeyHex,
        sellerPubkey: signedOffer.body.sellerBchPubkeyHex,
        hashLock: signedOffer.body.hashLockHex,
        refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
      });

      const fundTx = await buildFundEscrowTx({
        provider,
        buyerPrivateKey: buyerWallet.privateKey,
        buyerUtxos: await provider.getUtxos(buyerWallet.p2pkhAddress),
        buyerChangeAddress: buyerWallet.p2pkhAddress,
        escrowAddress: escrow.address,
        amountSats: BigInt(signedOffer.body.priceSats),
      }).send();

      // 4. Buyer sends ML-KEM-768 ENCRYPTED funding notice — zero plaintext BCH fields!
      const fundingNotice: FundedEscrowNotice = {
        version: 1,
        requestId: createdReq.requestId,
        offerId: signedOffer.body.offerId,
        escrowAddress: escrow.address,
        escrowTxId: fundTx.txid,
        escrowVout: 0,
        buyerPubkeyHex: buyerEphemeral.publicKeyHex,
        hashLockHex: signedOffer.body.hashLockHex,
        amountSats: signedOffer.body.priceSats,
        refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
      };
      const sealedFundingEnvelope = await pqCrypto.sealEnvelope(
        listingBody.sellerKemPubkeyHex!,
        Buffer.from(JSON.stringify(fundingNotice), 'utf8'),
      );

      const fundRes = await fetch(
        `${baseUrl}/api/requests/${createdReq.requestId}/fund`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sealedFundingEnvelope,
            refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
          }),
        },
      );
      assert.equal(fundRes.status, 200);
      const { request: fundedReq } = (await fundRes.json()) as { request: PurchaseRequestRecord };

      // Storefront DB must have ZERO plaintext on-chain identifiers!
      assert.equal(fundedReq.escrowAddress, null);
      assert.equal(fundedReq.escrowTxId, null);
      assert.equal(fundedReq.buyerPubkeyHex, null);
      assert.equal(fundedReq.hashLockHex, null);
      assert.ok(fundedReq.sealedFundingEnvelope);

      // 5. Seller decrypts funding notice, claims to fresh xpub address, posts blind sealed claim
      const claimResult = await worker.claimFundedRequest(fundedReq);
      assert.equal(claimResult.status, 'claimed');
      if (claimResult.status !== 'claimed') throw new Error('expected claimed');

      const claimedReq = claimResult.request;
      // Storefront DB must STILL have ZERO plaintext claim txid/hex!
      assert.equal(claimedReq.claimTxId, null);
      assert.equal(claimedReq.claimTxHex, null);
      assert.ok(claimedReq.sealedClaimEnvelope);

      // 6. Buyer unseals claim envelope, extracts preimage locally, unwraps K_master, decrypts!
      const openedClaimBytes = await pqCrypto.openEnvelope(
        buyerKem.decaps_key_hex,
        claimedReq.sealedClaimEnvelope,
      );
      const claimNotice = JSON.parse(
        Buffer.from(openedClaimBytes).toString('utf8'),
      ) as ClaimedEscrowNotice;
      const preimageHex = extractPreimageFromClaimTxBrowser(
        claimNotice.claimTxHex,
        signedOffer.body.hashLockHex,
      );
      assert.ok(preimageHex);
      const recoveredKMaster = await pqCrypto.unwrapKey(
        signedOffer.body.wrappedKeyHex,
        preimageHex,
        listingBody.masterKeyCommitment,
      );
      const decrypted = await pqCrypto.decryptArchive(ciphertextBytes, recoveredKMaster);
      assert.equal(Buffer.from(decrypted.plaintext).toString('utf8'), plaintext.toString('utf8'));

      return { signedOffer, buyerEphemeral, fundTxId: fundTx.txid };
    };

    // Spam 25 unfunded offers before any real sale: xpub payout index MUST stay at 0 so
    // abandoned/spammed offers can never exhaust a standard wallet's 20-address BIP44 gap limit!
    for (let spamIdx = 0; spamIdx < 25; spamIdx++) {
      const spamKem = await pqCrypto.generateKem();
      const spamReqRes = await fetch(`${baseUrl}/api/requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          listingId: listingBody.listingId,
          buyerKemPubkeyHex: spamKem.encaps_key_hex,
          purchaseMode: 'manual',
        }),
      });
      assert.equal(spamReqRes.status, 201);
      const { request: spamReq } = (await spamReqRes.json()) as { request: PurchaseRequestRecord };
      await worker.sealOfferForRequest(spamReq);
    }
    assert.equal(sellerStore.getNextPayoutIndex(), 0);

    const sale0 = await runPrivatePurchase(0);
    const sale1 = await runPrivatePurchase(1);

    // Every sale MUST use a unique sellerBchPubkeyHex, omit xpub payoutAddress from the offer
    // (allocated only at claim time), and claim sequentially to xpub indices 0 and 1!
    assert.notEqual(
      sale0.signedOffer.body.sellerBchPubkeyHex,
      sale1.signedOffer.body.sellerBchPubkeyHex,
    );
    assert.equal(sale0.signedOffer.body.payoutAddress, undefined);
    assert.equal(sale1.signedOffer.body.payoutAddress, undefined);
    assert.equal(sellerStore.getNextPayoutIndex(), 2);

    const expectedPayout0 = derivePayoutAddressFromXpub(sellerXpub, 0, 'chipnet');
    const expectedPayout1 = derivePayoutAddressFromXpub(sellerXpub, 1, 'chipnet');
    assert.notEqual(expectedPayout0, expectedPayout1);

    const session0 = sellerStore.getSession(sale0.signedOffer.body.offerId);
    const session1 = sellerStore.getSession(sale1.signedOffer.body.offerId);
    assert.equal(session0?.payoutIndex, 0);
    assert.equal(session0?.payoutAddress, expectedPayout0);
    assert.equal(session1?.payoutIndex, 1);
    assert.equal(session1?.payoutAddress, expectedPayout1);

    // Confirm both xpub-derived cold addresses actually received the claimed BCH!
    const utxos0 = await provider.getUtxos(expectedPayout0);
    const utxos1 = await provider.getUtxos(expectedPayout1);
    assert.equal(utxos0.length, 1);
    assert.equal(utxos1.length, 1);
    assert.ok(utxos0[0].satoshis > 24_000n);
    assert.ok(utxos1[0].satoshis > 24_000n);

    // 7. Dispute-only disclosure on ProofOfPurchaseReport
    const reportCreatedAt = new Date().toISOString();
    const reportDetails = 'Dispute-only disclosure test';
    const reportPayload = `${listingBody.listingId}|${sale0.fundTxId}|0|wrong_content|${reportDetails}|${reportCreatedAt}`;
    const reportSignatureHex = Buffer.from(
      secp256k1
        .sign(
          createHash('sha256').update(reportPayload, 'utf8').digest(),
          sale0.buyerEphemeral.privateKey,
          { lowS: true },
        )
        .toCompactRawBytes(),
    ).toString('hex');
    const baseReport: ProofOfPurchaseReport = {
      version: 1,
      listingId: listingBody.listingId,
      escrowTxId: sale0.fundTxId,
      escrowVout: 0,
      buyerBchPubkeyHex: sale0.buyerEphemeral.publicKeyHex,
      reason: 'wrong_content',
      details: reportDetails,
      createdAt: reportCreatedAt,
      buyerSignatureHex: reportSignatureHex,
    };

    // Missing signedOffer -> rejected on privacy listing
    const missingOfferRes = await fetch(`${indexer.baseUrl}/api/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(baseReport),
    });
    assert.equal(missingOfferRes.status, 400);

    // Tampered signedOffer -> rejected with 403
    const tamperedOffer: SignedWrappedOffer = {
      ...sale0.signedOffer,
      body: { ...sale0.signedOffer.body, priceSats: 1 },
    };
    const tamperedRes = await fetch(`${indexer.baseUrl}/api/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...baseReport, signedOffer: tamperedOffer }),
    });
    assert.equal(tamperedRes.status, 403);

    // Genuine creator-signed offer -> accepted with 201
    const validReportRes = await fetch(`${indexer.baseUrl}/api/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...baseReport, signedOffer: sale0.signedOffer }),
    });
    assert.equal(validReportRes.status, 201);
  } finally {
    if (indexer) await indexer.close();
    sellerStore?.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
