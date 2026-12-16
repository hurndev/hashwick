import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockNetworkProvider } from 'cashscript';
import {
  deriveHdPrivateNodeFromSeed,
  deriveHdPublicNode,
  encodeHdPublicKey,
} from '@bitauth/libauth';
import {
  canonicalJson,
  canonicalListingBytes,
  deriveListingMasterKeyHex,
  pqCrypto,
  sha256Hex,
  type ClaimedEscrowNotice,
  type FundedEscrowNotice,
  type ListingBody,
  type PurchaseRequestRecord,
  type SignedListing,
  type SignedWrappedOffer,
} from '@hashwick/protocol';
import {
  buildAnchorTx,
  buildFundEscrowTx,
  buildStorefrontFeeTx,
  createHashLockEscrow,
  deriveEphemeralBuyerKeypair,
  derivePayoutAddressFromXpub,
  extractPreimageFromClaimTxBrowser,
  generateBchKeypair,
} from '@hashwick/contracts';
import { startIndexerServer } from '@hashwick/indexer';
import { DaemonStore } from './store.js';
import { OutboundSellerWorker, parseStorefrontUrls } from './outbound-worker.js';

test('parseStorefrontUrls parses CLI flags, comma-separated env, and legacy single URL', () => {
  assert.deepEqual(
    parseStorefrontUrls({
      argv: ['--indexer', 'https://a.example/', '--storefront=https://b.example,https://a.example'],
    }),
    ['https://a.example', 'https://b.example'],
  );
  assert.deepEqual(
    parseStorefrontUrls({
      envUrls: 'https://a.example/, https://b.example',
      envUrl: 'https://ignored.example',
    }),
    ['https://a.example', 'https://b.example'],
  );
  assert.deepEqual(
    parseStorefrontUrls({ envUrl: 'https://solo.example/' }),
    ['https://solo.example'],
  );
});

test('Multi-storefront daemon: shared DaemonStore & xpub serves mirrored listing across two storefronts with zero payout collisions', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-multi-storefront-'));
  let storefrontA: Awaited<ReturnType<typeof startIndexerServer>> | null = null;
  let storefrontB: Awaited<ReturnType<typeof startIndexerServer>> | null = null;
  let sellerStore: DaemonStore | null = null;
  let workerA: OutboundSellerWorker | null = null;
  let workerB: OutboundSellerWorker | null = null;

  try {
    const provider = new MockNetworkProvider();
    const creator = await pqCrypto.generateIdentity();
    const sellerKem = await pqCrypto.generateKem();
    const sellerRootKey = generateBchKeypair('chipnet');
    const funder = generateBchKeypair('chipnet');
    const feeKeyA = generateBchKeypair('chipnet');
    const feeKeyB = generateBchKeypair('chipnet');

    const hdPriv = deriveHdPrivateNodeFromSeed(new Uint8Array(32).fill(0x7c));
    const hdPub = deriveHdPublicNode(hdPriv);
    const xpubRes = encodeHdPublicKey({ network: 'mainnet', node: hdPub });
    assert.ok(typeof xpubRes !== 'string');
    const sellerXpub = xpubRes.hdPublicKey;

    storefrontA = await startIndexerServer({
      dbPath: join(workDir, 'a.sqlite'),
      blobDir: join(workDir, 'a-blobs'),
      network: 'chipnet',
      provider,
      name: 'Storefront A',
      policy: 'fee',
      feeAddress: feeKeyA.p2pkhAddress,
      minFeeSats: 1_500,
      approvalRequired: false,
      adminToken: 'secret-a',
    });
    storefrontB = await startIndexerServer({
      dbPath: join(workDir, 'b.sqlite'),
      blobDir: join(workDir, 'b-blobs'),
      network: 'chipnet',
      provider,
      name: 'Storefront B',
      policy: 'fee',
      feeAddress: feeKeyB.p2pkhAddress,
      minFeeSats: 2_000,
      approvalRequired: false,
      adminToken: 'secret-b',
    });

    // Encrypt a deterministic-key listing so export-once auto-sync discovers it on both storefronts!
    const listingId = 'mirrored-album-v1';
    const kMasterHex = deriveListingMasterKeyHex(creator.secret_key_hex, listingId);
    const plaintext = Buffer.from('Portable lossless album across independent storefronts!', 'utf8');
    const enc = await pqCrypto.encryptArchive(plaintext, kMasterHex);
    const ciphertextBytes = Buffer.from(enc.ciphertext_hex, 'hex');

    for (const baseUrl of [storefrontA.baseUrl, storefrontB.baseUrl]) {
      const uploadRes = await fetch(`${baseUrl}/api/blobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: ciphertextBytes,
      });
      assert.equal(uploadRes.status, 201);
    }

    const listingBody: ListingBody = {
      version: 1,
      listingId,
      revision: 1,
      status: 'active',
      creatorId: creator.creator_id,
      creatorName: 'Portable Band',
      verifiedDomain: null,
      sellerKemPubkeyHex: sellerKem.encaps_key_hex,
      title: 'Mirrored Album',
      subtitle: 'Same signed listing on two storefronts',
      description: 'Published once, mirrored with HWKF.',
      category: 'Music',
      formatSummary: 'FLAC',
      contents: ['album.zip'],
      priceSats: 20_000,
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
        mirrors: [`${storefrontA.baseUrl}/blobs/${enc.ciphertext_sha256}`],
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
    const listingSha256Hex = sha256Hex(canonicalJson(signedListing));

    // Anchor once on Storefront A, then mirror verbatim to Storefront B with HWKF fee tx.
    provider.addUtxo(funder.p2pkhAddress, {
      txid: '11'.repeat(32),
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
        listingSha256Hex,
      },
      storefrontFees: [{ address: feeKeyA.p2pkhAddress, amountSats: 1_500n }],
    }).send();
    assert.equal(
      (
        await fetch(`${storefrontA.baseUrl}/api/listings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            signedListing,
            anchorTxHex: anchorTx.hex,
            anchorTxId: anchorTx.txid,
          }),
        })
      ).status,
      201,
    );

    provider.addUtxo(funder.p2pkhAddress, {
      txid: '22'.repeat(32),
      vout: 0,
      satoshis: 100_000n,
    });
    const feeTxB = await buildStorefrontFeeTx({
      provider,
      sellerPrivateKey: funder.privateKey,
      sellerUtxos: await provider.getUtxos(funder.p2pkhAddress),
      changeAddress: funder.p2pkhAddress,
      commitment: {
        creatorIdPrefixHex: creator.creator_id_prefix_hex,
        listingSha256Hex,
      },
      storefrontFees: [{ address: feeKeyB.p2pkhAddress, amountSats: 2_000n }],
    }).send();
    assert.equal(
      (
        await fetch(`${storefrontB.baseUrl}/api/listings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            signedListing,
            anchorTxHex: anchorTx.hex,
            anchorTxId: anchorTx.txid,
            storefrontFeeTxHex: feeTxB.hex,
          }),
        })
      ).status,
      201,
    );

    // One shared DaemonStore + one payoutXpub backing both workers.
    sellerStore = new DaemonStore(join(workDir, 'shared-seller.sqlite'));
    const common = {
      store: sellerStore,
      sharedStore: true,
      provider,
      creatorId: creator.creator_id,
      creatorPublicKeyHex: creator.public_key_hex,
      creatorSecretKeyHex: creator.secret_key_hex,
      sellerBchPrivateKeyHex: sellerRootKey.privateKeyHex,
      sellerBchPublicKeyHex: sellerRootKey.publicKeyHex,
      payoutAddress: '',
      payoutXpub: sellerXpub,
      network: 'chipnet' as const,
      sellerKemEncapsKeyHex: sellerKem.encaps_key_hex,
      sellerKemDecapsKeyHex: sellerKem.decaps_key_hex,
      defaultMode: 'instant' as const,
    };
    workerA = new OutboundSellerWorker({ ...common, indexerUrl: storefrontA.baseUrl });
    workerB = new OutboundSellerWorker({ ...common, indexerUrl: storefrontB.baseUrl });

    await workerA.syncCreatorCatalog();
    await workerB.syncCreatorCatalog();

    const buyOnStorefront = async (
      baseUrl: string,
      worker: OutboundSellerWorker,
      buyerSeedByte: number,
    ) => {
      const buyerKem = await pqCrypto.generateKem();
      const buyerWallet = generateBchKeypair('chipnet');
      provider.addUtxo(buyerWallet.p2pkhAddress, {
        txid: `${buyerSeedByte.toString(16).padStart(2, '0')}`.repeat(32),
        vout: 0,
        satoshis: 100_000n,
      });

      const reqRes = await fetch(`${baseUrl}/api/requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          listingId,
          buyerKemPubkeyHex: buyerKem.encaps_key_hex,
          purchaseMode: 'manual',
        }),
      });
      assert.equal(reqRes.status, 201);
      const { request } = (await reqRes.json()) as { request: PurchaseRequestRecord };

      const offered = await worker.sealOfferForRequest(request);
      const openedOffer = await pqCrypto.openEnvelope(
        buyerKem.decaps_key_hex,
        offered.sealedOfferEnvelope!,
      );
      const signedOffer = JSON.parse(
        Buffer.from(openedOffer).toString('utf8'),
      ) as SignedWrappedOffer;

      const buyerEphemeral = deriveEphemeralBuyerKeypair(
        Buffer.alloc(32, buyerSeedByte),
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

      const fundingNotice: FundedEscrowNotice = {
        version: 1,
        requestId: request.requestId,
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
        sellerKem.encaps_key_hex,
        Buffer.from(JSON.stringify(fundingNotice), 'utf8'),
      );
      const fundRes = await fetch(`${baseUrl}/api/requests/${request.requestId}/fund`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sealedFundingEnvelope,
          refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
        }),
      });
      assert.equal(fundRes.status, 200);
      const { request: fundedReq } = (await fundRes.json()) as { request: PurchaseRequestRecord };

      const claim = await worker.claimFundedRequest(fundedReq);
      assert.equal(claim.status, 'claimed');
      if (claim.status !== 'claimed') throw new Error('expected claimed');

      const openedClaim = await pqCrypto.openEnvelope(
        buyerKem.decaps_key_hex,
        claim.request.sealedClaimEnvelope!,
      );
      const claimNotice = JSON.parse(
        Buffer.from(openedClaim).toString('utf8'),
      ) as ClaimedEscrowNotice;
      const preimageHex = extractPreimageFromClaimTxBrowser(
        claimNotice.claimTxHex,
        signedOffer.body.hashLockHex,
      );
      assert.ok(preimageHex);
      const unwrapped = await pqCrypto.unwrapKey(
        signedOffer.body.wrappedKeyHex,
        preimageHex,
        listingBody.masterKeyCommitment,
      );
      const decrypted = await pqCrypto.decryptArchive(ciphertextBytes, unwrapped);
      assert.equal(Buffer.from(decrypted.plaintext).toString('utf8'), plaintext.toString('utf8'));
      return signedOffer.body.offerId;
    };

    const offerIdA = await buyOnStorefront(storefrontA.baseUrl, workerA, 0x31);
    const offerIdB = await buyOnStorefront(storefrontB.baseUrl, workerB, 0x32);

    // Zero xpub payout collisions: Storefront A got index 0, Storefront B got index 1!
    const sessionA = sellerStore.getSession(offerIdA)!;
    const sessionB = sellerStore.getSession(offerIdB)!;
    assert.equal(sessionA.storefrontUrl, storefrontA.baseUrl);
    assert.equal(sessionB.storefrontUrl, storefrontB.baseUrl);
    assert.equal(sessionA.payoutIndex, 0);
    assert.equal(sessionB.payoutIndex, 1);
    assert.equal(sessionA.payoutAddress, derivePayoutAddressFromXpub(sellerXpub, 0, 'chipnet'));
    assert.equal(sessionB.payoutAddress, derivePayoutAddressFromXpub(sellerXpub, 1, 'chipnet'));
    assert.notEqual(sessionA.payoutAddress, sessionB.payoutAddress);

    // Claim session lookup is scoped per storefront so workers never cross-report!
    const claimsA = sellerStore.listClaimSessions(storefrontA.baseUrl);
    const claimsB = sellerStore.listClaimSessions(storefrontB.baseUrl);
    assert.deepEqual(
      claimsA.map((s) => s.offerId),
      [offerIdA],
    );
    assert.deepEqual(
      claimsB.map((s) => s.offerId),
      [offerIdB],
    );

    // Delisting on Storefront A must NOT delete the mirrored listing from the shared catalog!
    const delistBody: ListingBody = { ...listingBody, revision: 2, status: 'delisted' };
    const { signature_hex: delistSig } = await pqCrypto.sign(
      creator.public_key_hex,
      creator.secret_key_hex,
      canonicalListingBytes(delistBody),
    );
    const delistSigned: SignedListing = {
      body: delistBody,
      creatorPublicKeyHex: creator.public_key_hex,
      signatureHex: delistSig,
    };
    provider.addUtxo(funder.p2pkhAddress, {
      txid: '33'.repeat(32),
      vout: 0,
      satoshis: 50_000n,
    });
    const delistAnchor = await buildAnchorTx({
      provider,
      sellerPrivateKey: funder.privateKey,
      sellerUtxos: await provider.getUtxos(funder.p2pkhAddress),
      changeAddress: funder.p2pkhAddress,
      anchor: {
        creatorIdPrefixHex: creator.creator_id_prefix_hex,
        listingSha256Hex: sha256Hex(canonicalJson(delistSigned)),
      },
    }).send();
    assert.equal(
      (
        await fetch(`${storefrontA.baseUrl}/api/listings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            signedListing: delistSigned,
            anchorTxHex: delistAnchor.hex,
            anchorTxId: delistAnchor.txid,
          }),
        })
      ).status,
      201,
    );

    await workerA.syncCreatorCatalog();
    // Shared catalog still retains the listing so Storefront B can keep fulfilling it!
    assert.ok(sellerStore.getCatalogItem(listingId));
    const offerIdB2 = await buyOnStorefront(storefrontB.baseUrl, workerB, 0x33);
    assert.equal(sellerStore.getSession(offerIdB2)?.payoutIndex, 2);
  } finally {
    if (workerA) await workerA.stop();
    if (workerB) await workerB.stop();
    if (storefrontA) await storefrontA.close();
    if (storefrontB) await storefrontB.close();
    sellerStore?.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
