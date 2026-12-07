import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockNetworkProvider } from 'cashscript';
import { binToHex } from '@bitauth/libauth';
import { schnorr } from '@noble/curves/secp256k1';
import { secp256k1 } from '@noble/curves/secp256k1';
import {
  canonicalJson,
  canonicalListingBytes,
  canonicalOfferBytes,
  canonicalReportReplyBytes,
  pqCrypto,
  sha256Hex,
  type IndexerInfo,
  type ListingBody,
  type NostrIdentityAttestation,
  type ProofOfPurchaseReport,
  type SellerReportReplyBody,
  type SignedListing,
  type SignedSellerReportReply,
  type SignedWrappedOffer,
  type WrappedOfferBody,
} from '@hashwick/protocol';
import { buildAnchorTx, generateBchKeypair } from '@hashwick/contracts';
import { computeNostrEventId, encodeNpub } from '../nostr.js';
import { startIndexerServer } from '../server.js';

test('Phase 1.6 Trust Layer: Nostr mutual verification, objective fraud proofs, signed seller replies, and opt-in moderator inspection', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-trust-'));
  let indexer: Awaited<ReturnType<typeof startIndexerServer>> | null = null;
  try {
    const provider = new MockNetworkProvider();
    const creator = await pqCrypto.generateIdentity();
    const attacker = await pqCrypto.generateIdentity();
    const funder = generateBchKeypair('chipnet');
    const buyer = generateBchKeypair('chipnet');
    const sellerBch = generateBchKeypair('chipnet');

    // Match apps/web `signProofOfPurchaseMessage`: compact low-S ECDSA over SHA-256(payload).
    const signBuyerReport = (fields: {
      listingId: string;
      escrowTxId: string;
      escrowVout: number;
      reason: ProofOfPurchaseReport['reason'];
      details: string;
      createdAt: string;
    }): string => {
      const payload = `${fields.listingId}|${fields.escrowTxId}|${fields.escrowVout}|${fields.reason}|${fields.details}|${fields.createdAt}`;
      const digest = createHash('sha256').update(payload, 'utf8').digest();
      return Buffer.from(
        secp256k1.sign(digest, buyer.privateKey, { lowS: true }).toCompactRawBytes(),
      ).toString('hex');
    };

    indexer = await startIndexerServer({
      dbPath: join(workDir, 'indexer.sqlite'),
      blobDir: join(workDir, 'blobs'),
      network: 'chipnet',
      name: 'Trust Layer Storefront',
      policy: 'free',
      feeAddress: null,
      minFeeSats: 0,
      approvalRequired: false,
      adminToken: 'mod-secret',
    });

    const info = (await (await fetch(`${indexer.baseUrl}/api/indexer-info`)).json()) as IndexerInfo;
    assert.ok(info.moderatorKemPubkeyHex, 'indexer must advertise moderatorKemPubkeyHex');

    // Build genuine Nostr npub + BIP-340 Schnorr attestation binding creator.creator_id
    const nostrPriv = schnorr.utils.randomPrivateKey();
    const nostrPubBytes = schnorr.getPublicKey(nostrPriv);
    const nostrPubHex = binToHex(nostrPubBytes);
    const nostrNpub = encodeNpub(nostrPubBytes);
    const unsignedNostr = {
      pubkey: nostrPubHex,
      created_at: Math.floor(Date.now() / 1000),
      kind: 1,
      tags: [['hashwick', creator.creator_id]],
      content: `Linking my Hashwick creator identity: ${creator.creator_id}`,
    };
    const eventId = computeNostrEventId(unsignedNostr);
    const nostrSig = binToHex(schnorr.sign(eventId, nostrPriv));
    const nostrAttestation: NostrIdentityAttestation = {
      ...unsignedNostr,
      id: eventId,
      sig: nostrSig,
    };

    const submitListing = async (body: ListingBody, nonce: number) => {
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
      provider.addUtxo(funder.p2pkhAddress, {
        txid: `${(0x70 + nonce).toString(16)}`.repeat(32),
        vout: 0,
        satoshis: 50_000n,
      });
      const anchorTx = await buildAnchorTx({
        provider,
        sellerPrivateKey: funder.privateKey,
        sellerUtxos: await provider.getUtxos(funder.p2pkhAddress),
        changeAddress: funder.p2pkhAddress,
        anchor: {
          creatorIdPrefixHex: creator.creator_id_prefix_hex,
          listingSha256Hex: sha256Hex(canonicalJson(signedListing)),
        },
      }).send();
      return fetch(`${indexer!.baseUrl}/api/listings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ signedListing, anchorTxHex: anchorTx.hex, anchorTxId: anchorTx.txid }),
      });
    };

    // Upload a ciphertext encrypted with K_master (valid) AND one corrupted (wrong key)
    const kMasterValid = '12'.repeat(32);
    const encValid = await pqCrypto.encryptArchive(Buffer.from('Honest payload'), kMasterValid);
    await fetch(`${indexer.baseUrl}/api/blobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.from(encValid.ciphertext_hex, 'hex'),
    });

    const kMasterBad = '34'.repeat(32);
    const kWrong = '56'.repeat(32);
    const encCorrupted = await pqCrypto.encryptArchive(Buffer.from('Wrong-key blob'), kWrong);
    await fetch(`${indexer.baseUrl}/api/blobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.from(encCorrupted.ciphertext_hex, 'hex'),
    });

    const makeBody = (
      listingId: string,
      hMasterHex: string,
      enc: { ciphertext_sha256: string; size_bytes: number },
      att: NostrIdentityAttestation,
    ): ListingBody => ({
      version: 1,
      listingId,
      revision: 1,
      status: 'active',
      creatorId: creator.creator_id,
      creatorName: 'Nostr Verified Creator',
      verifiedDomain: null,
      nostrNpub,
      nostrAttestation: att,
      creatorLinks: [{ label: 'Codeberg', url: 'https://codeberg.org/creator' }],
      title: `Listing ${listingId}`,
      subtitle: 'Trust layer test',
      description: 'Tests Nostr mutual verification and objective fraud proofs.',
      category: 'Software',
      formatSummary: 'ZIP',
      contents: ['release.zip'],
      priceSats: 10_000,
      fulfillment: {
        mode: 'instant',
        daemonEndpoint: null,
        typicalWaitLabel: '~10 min',
        refundTimeoutBlocks: 144,
      },
      masterKeyCommitment: hMasterHex,
      archive: {
        sha256: enc.ciphertext_sha256,
        sizeBytes: enc.size_bytes,
        mimeType: 'application/octet-stream',
        mirrors: [`${indexer!.baseUrl}/blobs/${enc.ciphertext_sha256}`],
      },
      cover: null,
      previews: [],
      publishedAt: new Date().toISOString(),
    });

    // 1. Forged Nostr signature MUST be rejected
    const badNostrRes = await submitListing(
      makeBody('forged-nostr', encValid.h_master_hex, encValid, {
        ...nostrAttestation,
        sig: '00'.repeat(64),
      }),
      1,
    );
    assert.equal(badNostrRes.status, 400);

    // Valid mutual Nostr attestation succeeds for both test listings
    assert.equal(
      (await submitListing(makeBody('honest-listing', encValid.h_master_hex, encValid, nostrAttestation), 2)).status,
      201,
    );
    assert.equal(
      (
        await submitListing(
          makeBody('corrupted-listing', sha256Hex(Buffer.from(kMasterBad, 'hex')), encCorrupted, nostrAttestation),
          3,
        )
      ).status,
      201,
    );

    const signOffer = async (listingId: string, kMasterHex: string) => {
      const wrap = await pqCrypto.proveWrap({ kMasterHex });
      const offerBody: WrappedOfferBody = {
        version: 1,
        offerId: `offer-${listingId}`,
        listingId,
        revision: 1,
        hashLockHex: wrap.h_t_hex,
        wrappedKeyHex: wrap.e_hex,
        piWrapHex: wrap.pi_wrap_hex,
        sellerBchPubkeyHex: sellerBch.publicKeyHex,
        priceSats: 10_000,
        refundTimeoutBlocks: 144,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      };
      const { signature_hex } = await pqCrypto.sign(
        creator.public_key_hex,
        creator.secret_key_hex,
        canonicalOfferBytes(offerBody),
      );
      const signedOffer: SignedWrappedOffer = {
        body: offerBody,
        creatorPublicKeyHex: creator.public_key_hex,
        signatureHex: signature_hex,
      };
      return { signedOffer, preimageTHex: wrap.preimage_t_hex };
    };

    // 2. False fraud proof on an HONEST archive MUST be rejected with 400!
    const honestOffer = await signOffer('honest-listing', kMasterValid);
    const falseFraudCreatedAt = new Date().toISOString();
    const falseFraudRes = await fetch(`${indexer.baseUrl}/api/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        listingId: 'honest-listing',
        escrowTxId: 'aa'.repeat(32),
        escrowVout: 0,
        buyerBchPubkeyHex: buyer.publicKeyHex,
        reason: 'corrupted_archive',
        details: 'False claim',
        createdAt: falseFraudCreatedAt,
        buyerSignatureHex: signBuyerReport({
          listingId: 'honest-listing',
          escrowTxId: 'aa'.repeat(32),
          escrowVout: 0,
          reason: 'corrupted_archive',
          details: 'False claim',
          createdAt: falseFraudCreatedAt,
        }),
        signedOffer: honestOffer.signedOffer,
        fraudProof: {
          preimageTHex: honestOffer.preimageTHex,
          failureKind: 'gcm_auth_failed',
        },
      } satisfies ProofOfPurchaseReport),
    });
    assert.equal(falseFraudRes.status, 400);

    // 3. Genuine objective fraud proof on corrupted archive + opt-in moderator inspection key!
    const badOffer = await signOffer('corrupted-listing', kMasterBad);
    const moderatorSealedKeyEnvelope = await pqCrypto.sealEnvelope(
      info.moderatorKemPubkeyHex,
      Buffer.from(JSON.stringify({ kMasterHex: kMasterBad, listingId: 'corrupted-listing' }), 'utf8'),
    );
    const genuineFraudCreatedAt = new Date().toISOString();
    const genuineFraudDetails = 'GCM tag authentication failed on chunk 0.';
    const genuineFraudRes = await fetch(`${indexer.baseUrl}/api/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        listingId: 'corrupted-listing',
        escrowTxId: 'bb'.repeat(32),
        escrowVout: 0,
        buyerBchPubkeyHex: buyer.publicKeyHex,
        reason: 'corrupted_archive',
        details: genuineFraudDetails,
        createdAt: genuineFraudCreatedAt,
        buyerSignatureHex: signBuyerReport({
          listingId: 'corrupted-listing',
          escrowTxId: 'bb'.repeat(32),
          escrowVout: 0,
          reason: 'corrupted_archive',
          details: genuineFraudDetails,
          createdAt: genuineFraudCreatedAt,
        }),
        signedOffer: badOffer.signedOffer,
        fraudProof: {
          preimageTHex: badOffer.preimageTHex,
          failureKind: 'gcm_auth_failed',
        },
        moderatorSealedKeyEnvelope,
      } satisfies ProofOfPurchaseReport),
    });
    assert.equal(genuineFraudRes.status, 201);
    const fraudJson = (await genuineFraudRes.json()) as { report: ProofOfPurchaseReport };
    assert.equal(fraudJson.report.fraudProofVerified, true);

    // 4. Signed seller reply on report: attacker rejected (403), creator accepted (200)
    const replyBody: SellerReportReplyBody = {
      version: 1,
      listingId: 'corrupted-listing',
      escrowTxId: 'bb'.repeat(32),
      escrowVout: 0,
      creatorId: creator.creator_id,
      replyText: 'Confirmed upload bug; delisted and issuing full refunds.',
      createdAt: new Date().toISOString(),
    };
    const { signature_hex: attackerSig } = await pqCrypto.sign(
      attacker.public_key_hex,
      attacker.secret_key_hex,
      canonicalReportReplyBytes(replyBody),
    );
    const badReplyRes = await fetch(`${indexer.baseUrl}/api/reports/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        body: replyBody,
        creatorPublicKeyHex: attacker.public_key_hex,
        signatureHex: attackerSig,
      } satisfies SignedSellerReportReply),
    });
    assert.equal(badReplyRes.status, 403);

    const { signature_hex: creatorReplySig } = await pqCrypto.sign(
      creator.public_key_hex,
      creator.secret_key_hex,
      canonicalReportReplyBytes(replyBody),
    );
    const goodReplyRes = await fetch(`${indexer.baseUrl}/api/reports/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        body: replyBody,
        creatorPublicKeyHex: creator.public_key_hex,
        signatureHex: creatorReplySig,
      } satisfies SignedSellerReportReply),
    });
    assert.equal(goodReplyRes.status, 200);

    const listedReports = (
      (await (await fetch(`${indexer.baseUrl}/api/reports?listingId=corrupted-listing`)).json()) as {
        reports: ProofOfPurchaseReport[];
      }
    ).reports;
    assert.equal(listedReports.length, 1);
    assert.equal(listedReports[0].fraudProofVerified, true);
    assert.equal(listedReports[0].sellerReply?.body.replyText, replyBody.replyText);

    // 5. Opt-in moderator inspection decryption requires admin token
    const unauthMod = await fetch(`${indexer.baseUrl}/api/admin/reports/decrypt-key`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ escrowTxId: 'bb'.repeat(32), escrowVout: 0 }),
    });
    assert.equal(unauthMod.status, 401);

    const authMod = await fetch(`${indexer.baseUrl}/api/admin/reports/decrypt-key`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-token': 'mod-secret' },
      body: JSON.stringify({ escrowTxId: 'bb'.repeat(32), escrowVout: 0 }),
    });
    assert.equal(authMod.status, 200);
    const modData = (await authMod.json()) as { inspection: { kMasterHex: string } };
    assert.equal(modData.inspection.kMasterHex, kMasterBad);
  } finally {
    if (indexer) await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
