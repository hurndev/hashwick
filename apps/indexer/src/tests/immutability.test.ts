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

test('multi-artifact listings enforce immutability of masterKeyCommitment and artifacts[] across revisions', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-immutability-'));
  let indexer: Awaited<ReturnType<typeof startIndexerServer>> | null = null;
  try {
    const provider = new MockNetworkProvider();
    const creator = await pqCrypto.generateIdentity();
    const funder = generateBchKeypair('chipnet');
    indexer = await startIndexerServer({
      dbPath: join(workDir, 'indexer.sqlite'),
      blobDir: join(workDir, 'blobs'),
      network: 'chipnet',
      name: 'Immutability Test',
      policy: 'free',
      feeAddress: null,
      minFeeSats: 0,
      approvalRequired: false,
      adminToken: 'secret',
    });

    const submit = async (body: ListingBody, utxoNonce: number) => {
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
        txid: `${(0x40 + utxoNonce).toString(16)}`.repeat(32),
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

    const kMasterHex = '11'.repeat(32);
    const flacSalt = '22'.repeat(32);
    const mp3Salt = '33'.repeat(32);
    const { k_item_hex: kFlac } = await pqCrypto.deriveItemKey(kMasterHex, 'flac', flacSalt);
    const { k_item_hex: kMp3 } = await pqCrypto.deriveItemKey(kMasterHex, 'mp3', mp3Salt);
    assert.notEqual(kFlac, kMp3);

    const encFlac = await pqCrypto.encryptArchive(Buffer.from('flac audio data'), kFlac);
    const encMp3 = await pqCrypto.encryptArchive(Buffer.from('mp3 audio data'), kMp3);

    const baseBody: ListingBody = {
      version: 1,
      listingId: 'multi-format-album',
      revision: 1,
      status: 'active',
      creatorId: creator.creator_id,
      creatorName: 'Indie Band',
      verifiedDomain: null,
      title: 'Tape Loops Vol. 1',
      subtitle: 'FLAC + MP3',
      description: 'Two formats under one master key.',
      category: 'Music',
      formatSummary: 'FLAC · MP3',
      contents: ['tape-loops-flac.zip', 'tape-loops-mp3.zip'],
      priceSats: 20_000,
      fulfillment: {
        mode: 'instant',
        daemonEndpoint: null,
        typicalWaitLabel: '~2 hours',
        refundTimeoutBlocks: 144,
      },
      masterKeyCommitment: sha256Hex(Buffer.from(kMasterHex, 'hex')),
      archive: {
        sha256: encFlac.ciphertext_sha256,
        sizeBytes: encFlac.size_bytes,
        mimeType: 'application/octet-stream',
        mirrors: [`${indexer.baseUrl}/blobs/${encFlac.ciphertext_sha256}`],
      },
      artifacts: [
        {
          id: 'flac',
          label: '24-bit FLAC',
          filename: 'tape-loops-flac.zip',
          keySaltHex: flacSalt,
          plaintextSha256: sha256Hex('flac audio data'),
          plaintextSizeBytes: 15,
          source: {
            sha256: encFlac.ciphertext_sha256,
            sizeBytes: encFlac.size_bytes,
            mimeType: 'application/octet-stream',
            mirrors: [`${indexer.baseUrl}/blobs/${encFlac.ciphertext_sha256}`],
          },
        },
        {
          id: 'mp3',
          label: '320k MP3',
          filename: 'tape-loops-mp3.zip',
          keySaltHex: mp3Salt,
          plaintextSha256: sha256Hex('mp3 audio data'),
          plaintextSizeBytes: 14,
          source: {
            sha256: encMp3.ciphertext_sha256,
            sizeBytes: encMp3.size_bytes,
            mimeType: 'application/octet-stream',
            mirrors: [`${indexer.baseUrl}/blobs/${encMp3.ciphertext_sha256}`],
          },
        },
      ],
      cover: null,
      previews: [],
      publishedAt: new Date().toISOString(),
    };

    // Initial publish succeeds
    assert.equal((await submit(baseBody, 1)).status, 201);

    // Metadata-only revision succeeds
    assert.equal(
      (await submit({ ...baseBody, revision: 2, title: 'Tape Loops Vol. 1 (Deluxe)', priceSats: 25_000 }, 2)).status,
      201,
    );

    // Changing masterKeyCommitment is rejected with 409
    assert.equal(
      (await submit({ ...baseBody, revision: 3, masterKeyCommitment: 'ff'.repeat(32) }, 3)).status,
      409,
    );

    // Swapping an artifact is rejected with 409
    assert.equal(
      (
        await submit(
          {
            ...baseBody,
            revision: 3,
            artifacts: [baseBody.artifacts![0]],
          },
          4,
        )
      ).status,
      409,
    );
  } finally {
    if (indexer) await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
