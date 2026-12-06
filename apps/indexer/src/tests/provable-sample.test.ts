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
  type ListingBody,
  type SignedListing,
} from '@hashwick/protocol';
import { buildAnchorTx, generateBchKeypair } from '@hashwick/contracts';
import { startIndexerServer } from '../server.js';

test('Phase 1.4: indexer verifies 2-block pi_sample ZK proofs and rejects forged samples', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-pisample-'));
  let indexer: Awaited<ReturnType<typeof startIndexerServer>> | null = null;
  try {
    const provider = new MockNetworkProvider();
    const creator = await pqCrypto.generateIdentity();
    const funder = generateBchKeypair('chipnet');
    indexer = await startIndexerServer({
      dbPath: join(workDir, 'indexer.sqlite'),
      blobDir: join(workDir, 'blobs'),
      network: 'chipnet',
      name: 'Provable Sample Indexer',
      policy: 'free',
      feeAddress: null,
      minFeeSats: 0,
      approvalRequired: false,
      adminToken: 'secret',
    });

    const kMasterHex = '44'.repeat(32);
    const hMasterHex = sha256Hex(Buffer.from(kMasterHex, 'hex'));
    const track1Salt = '55'.repeat(32);
    const fullSalt = '66'.repeat(32);

    const sampleProof = await pqCrypto.proveSample({
      kMasterHex,
      itemId: 'track-01',
      saltHex: track1Salt,
    });
    const { k_item_hex: kFull } = await pqCrypto.deriveItemKey(kMasterHex, 'full-album', fullSalt);

    const track1Plaintext = Buffer.from('REAL TRACK 1 AUDIO SAMPLE BYTES', 'utf8');
    const encTrack1 = await pqCrypto.encryptArchive(track1Plaintext, sampleProof.k_item_hex);
    const encFull = await pqCrypto.encryptArchive(Buffer.from('FULL PAID ALBUM'), kFull);

    // Buyer verifies sample decrypts straight from committed encrypted artifact blob
    const decTrack1 = await pqCrypto.decryptArchive(
      Buffer.from(encTrack1.ciphertext_hex, 'hex'),
      sampleProof.k_item_hex,
    );
    assert.equal(Buffer.from(decTrack1.plaintext).toString('utf8'), track1Plaintext.toString('utf8'));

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
        txid: `${(0x60 + nonce).toString(16)}`.repeat(32),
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

    const validBody: ListingBody = {
      version: 1,
      listingId: 'provable-sample-ep',
      revision: 1,
      status: 'active',
      creatorId: creator.creator_id,
      creatorName: 'Analog Artist',
      verifiedDomain: null,
      title: 'Provable Sample EP',
      subtitle: 'Track 1 cryptographically proven with pi_sample',
      description: 'Buyers verify pi_sample and decrypt Track 1 straight from the committed package.',
      category: 'Music',
      formatSummary: 'Track 1 Sample · Full Album',
      contents: ['01-opener.mp3', 'full-album-flac.zip'],
      priceSats: 15_000,
      fulfillment: {
        mode: 'instant',
        daemonEndpoint: null,
        typicalWaitLabel: '~2 hours',
        refundTimeoutBlocks: 144,
      },
      masterKeyCommitment: hMasterHex,
      archive: {
        sha256: encFull.ciphertext_sha256,
        sizeBytes: encFull.size_bytes,
        mimeType: 'application/octet-stream',
        mirrors: [`${indexer.baseUrl}/blobs/${encFull.ciphertext_sha256}`],
      },
      artifacts: [
        {
          id: 'track-01',
          label: 'Track 1 (Sample)',
          filename: '01-opener.mp3',
          keySaltHex: track1Salt,
          plaintextSha256: sha256Hex(track1Plaintext),
          plaintextSizeBytes: track1Plaintext.length,
          source: {
            sha256: encTrack1.ciphertext_sha256,
            sizeBytes: encTrack1.size_bytes,
            mimeType: 'application/octet-stream',
            mirrors: [`${indexer.baseUrl}/blobs/${encTrack1.ciphertext_sha256}`],
          },
        },
        {
          id: 'full-album',
          label: 'Full Album (FLAC)',
          filename: 'full-album-flac.zip',
          keySaltHex: fullSalt,
          plaintextSha256: sha256Hex('FULL PAID ALBUM'),
          plaintextSizeBytes: 15,
          source: {
            sha256: encFull.ciphertext_sha256,
            sizeBytes: encFull.size_bytes,
            mimeType: 'application/octet-stream',
            mirrors: [`${indexer.baseUrl}/blobs/${encFull.ciphertext_sha256}`],
          },
        },
      ],
      cover: null,
      previews: [],
      provableSamples: [
        {
          artifactId: 'track-01',
          title: 'Track 1 — Opener',
          mimeType: 'audio/mpeg',
          tag16Hex: sampleProof.tag16_hex,
          kItemHex: sampleProof.k_item_hex,
          piSampleHex: sampleProof.pi_sample_hex,
        },
      ],
      publishedAt: new Date().toISOString(),
    };

    // Forged kItemHex MUST be rejected with 400
    const forgedBody: ListingBody = {
      ...validBody,
      listingId: 'forged-sample-ep',
      provableSamples: [
        {
          ...validBody.provableSamples![0],
          kItemHex: 'ff'.repeat(32),
        },
      ],
    };
    assert.equal((await submitListing(forgedBody, 1)).status, 400);

    // Honest pi_sample listing MUST succeed with 201
    assert.equal((await submitListing(validBody, 2)).status, 201);
  } finally {
    if (indexer) await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
