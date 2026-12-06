import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockNetworkProvider } from 'cashscript';
import {
  canonicalJson,
  canonicalListingBytes,
  canonicalRandomSampleSetBytes,
  pqCrypto,
  selectRandomSampleArtifacts,
  sha256Hex,
  type ListingArtifact,
  type ListingBody,
  type RandomSampleRevealEntry,
  type RandomSampleSetBody,
  type SignedListing,
  type SignedRandomSampleSet,
} from '@hashwick/protocol';
import { buildAnchorTx, generateBchKeypair } from '@hashwick/contracts';
import { startIndexerServer } from '../server.js';

test('Phase 2.2: BCH block-hash random sampling enforces confirmation, rejects cherry-picking & forged proofs, and serves compact sidecar', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-random-sampling-'));
  let confirmedBlock: { blockHash: string; blockHeight: number; confirmations: number } | null = null;
  let indexer: Awaited<ReturnType<typeof startIndexerServer>> | null = null;

  try {
    const provider = new MockNetworkProvider();
    const creator = await pqCrypto.generateIdentity();
    const sellerKem = await pqCrypto.generateKem();
    const sellerFunder = generateBchKeypair('chipnet');

    indexer = await startIndexerServer({
      dbPath: join(workDir, 'indexer.sqlite'),
      blobDir: join(workDir, 'blobs'),
      network: 'chipnet',
      name: 'Random Sampling Storefront',
      policy: 'free',
      feeAddress: null,
      minFeeSats: 0,
      approvalRequired: false,
      adminToken: 'secret',
      anchorBlockLookup: async () => confirmedBlock,
    });
    const baseUrl = indexer.baseUrl;

    const kMasterBytes = randomBytes(32);
    const kMasterHex = kMasterBytes.toString('hex');
    const hMasterHex = createHash('sha256').update(kMasterBytes).digest('hex');

    // Create 10 uniform ~3 KB encrypted slices (e.g. sliced EPUB pages)
    const artifacts: ListingArtifact[] = [];
    const slicePlaintexts = new Map<string, Buffer>();
    for (let i = 0; i < 10; i++) {
      const id = `slice-${String(i + 1).padStart(3, '0')}`;
      const saltHex = randomBytes(32).toString('hex');
      const { k_item_hex } = await pqCrypto.deriveItemKey(kMasterHex, id, saltHex);
      const plaintext = Buffer.from(
        `<p>Page ${i + 1} of the verifiable novel. ${'Authentic prose. '.repeat(120)}</p>`,
        'utf8',
      );
      slicePlaintexts.set(id, plaintext);
      const plaintextSha256 = createHash('sha256').update(plaintext).digest('hex');
      const enc = await pqCrypto.encryptArchive(plaintext, k_item_hex);
      const blobRes = await fetch(`${baseUrl}/api/blobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: Buffer.from(enc.ciphertext_hex, 'hex'),
      });
      assert.equal(blobRes.status, 201);
      const stored = (await blobRes.json()) as { sha256: string; sizeBytes: number };
      artifacts.push({
        id,
        label: `Page ${i + 1}`,
        filename: `${id}.html`,
        keySaltHex: saltHex,
        plaintextSha256,
        plaintextSizeBytes: plaintext.length,
        source: {
          sha256: stored.sha256,
          sizeBytes: stored.sizeBytes,
          mimeType: 'application/octet-stream',
          mirrors: [`${baseUrl}/blobs/${stored.sha256}`],
        },
      });
    }

    const listingBody: ListingBody = {
      version: 1,
      listingId: 'verifiable-novel-01',
      revision: 1,
      status: 'active',
      creatorId: creator.creator_id,
      creatorName: 'Blockhash Press',
      verifiedDomain: null,
      sellerKemPubkeyHex: sellerKem.encaps_key_hex,
      title: 'The Verifiable Novel',
      subtitle: 'Opt-in BCH block-hash random sampling',
      description: 'Every page is independently encrypted under K_item derived from h_master.',
      category: 'Books & Zines',
      formatSummary: 'EPUB (10 verifiable slices)',
      contents: ['verifiable-novel.epub'],
      priceSats: 25_000,
      fulfillment: {
        mode: 'manual',
        daemonEndpoint: null,
        typicalWaitLabel: '~1 hour',
        refundTimeoutBlocks: 144,
      },
      masterKeyCommitment: hMasterHex,
      archive: artifacts[0].source,
      artifacts,
      cover: null,
      previews: [],
      randomSampling: {
        version: 1,
        containerFormat: 'bundle',
        originalFilename: 'verifiable-novel.epub',
        originalMimeType: 'application/epub+zip',
        sliceArtifactIds: artifacts.map((a) => a.id),
        sampleCount: 3,
        spoilerWindowPercent: 80,
      },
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
      txid: 'aa'.repeat(32),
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
    const pubJson = (await pubRes.json()) as { listing: { randomSamplingStatus: string } };
    assert.equal(pubJson.listing.randomSamplingStatus, 'awaiting_block');

    // 1. Before block confirmation, anchor-block reports unconfirmed and POST random-samples returns 409
    const preConfirmRes = await fetch(
      `${indexer.baseUrl}/api/listings/${listingBody.listingId}/anchor-block`,
    );
    assert.equal(preConfirmRes.status, 200);
    const preConfirm = (await preConfirmRes.json()) as {
      anchorBlock: { confirmed: boolean };
      selectedSlices: null;
    };
    assert.equal(preConfirm.anchorBlock.confirmed, false);
    assert.equal(preConfirm.selectedSlices, null);

    const earlyPostRes = await fetch(
      `${indexer.baseUrl}/api/listings/${listingBody.listingId}/random-samples`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    assert.equal(earlyPostRes.status, 409);

    // 2. Anchor tx confirms in BCH block #234567
    const blockHash = '0000000000000000018a7f5e4d3c2b1a0987654321fedcba0123456789abcdef';
    confirmedBlock = { blockHash, blockHeight: 234_567, confirmations: 1 };

    const confirmedRes = await fetch(
      `${indexer.baseUrl}/api/listings/${listingBody.listingId}/anchor-block`,
    );
    assert.equal(confirmedRes.status, 200);
    const confirmedJson = (await confirmedRes.json()) as {
      anchorBlock: { confirmed: boolean; anchorBlockHash: string; anchorBlockHeight: number };
      selectedSlices: Array<{ artifactId: string; sliceIndex: number }>;
    };
    assert.equal(confirmedJson.anchorBlock.confirmed, true);
    assert.equal(confirmedJson.anchorBlock.anchorBlockHash, blockHash);
    assert.equal(confirmedJson.anchorBlock.anchorBlockHeight, 234_567);
    assert.equal(confirmedJson.selectedSlices.length, 3);

    const expectedSelected = selectRandomSampleArtifacts({
      anchorBlockHash: blockHash,
      listingId: listingBody.listingId,
      artifacts,
      randomSampling: listingBody.randomSampling!,
    });
    assert.deepEqual(
      confirmedJson.selectedSlices.map((s) => s.artifactId),
      expectedSelected.map((s) => s.artifactId),
    );

    // Helper to build & upload genuine pi_sample proof blobs for any slice IDs
    const buildEntries = async (
      picks: Array<{ artifactId: string; sliceIndex: number }>,
      corruptFirstProof = false,
    ): Promise<RandomSampleRevealEntry[]> => {
      const entries: RandomSampleRevealEntry[] = [];
      for (let i = 0; i < picks.length; i++) {
        const pick = picks[i];
        const art = artifacts.find((a) => a.id === pick.artifactId)!;
        const proved = await pqCrypto.proveSample({
          kMasterHex,
          itemId: art.id,
          saltHex: art.keySaltHex,
        });
        const proofBuf = Buffer.from(proved.pi_sample_hex, 'hex');
        if (corruptFirstProof && i === 0) {
          proofBuf[proofBuf.length - 1] ^= 0xff;
        }
        const blobRes = await fetch(`${indexer!.baseUrl}/api/blobs`, {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: proofBuf,
        });
        assert.equal(blobRes.status, 201);
        const storedProof = (await blobRes.json()) as { sha256: string };
        entries.push({
          artifactId: art.id,
          sliceIndex: pick.sliceIndex,
          title: art.label,
          mimeType: 'text/html',
          tag16Hex: proved.tag16_hex,
          kItemHex: proved.k_item_hex,
          piSampleSha256: storedProof.sha256,
          piSampleMirrors: [`${indexer!.baseUrl}/blobs/${storedProof.sha256}`],
        });
      }
      return entries;
    };

    const signSet = async (samples: RandomSampleRevealEntry[]): Promise<SignedRandomSampleSet> => {
      const body: RandomSampleSetBody = {
        version: 1,
        listingId: listingBody.listingId,
        revision: 1,
        anchorBlockHash: blockHash,
        anchorBlockHeight: 234_567,
        samples,
        createdAt: new Date().toISOString(),
      };
      const { signature_hex } = await pqCrypto.sign(
        creator.public_key_hex,
        creator.secret_key_hex,
        canonicalRandomSampleSetBytes(body),
      );
      return {
        body,
        creatorPublicKeyHex: creator.public_key_hex,
        signatureHex: signature_hex,
      };
    };

    // 3. Cherry-picking a non-selected slice is rejected with 400
    const nonSelected = artifacts.find(
      (a) => !expectedSelected.some((s) => s.artifactId === a.id),
    )!;
    const cherryPicked = [
      { artifactId: nonSelected.id, sliceIndex: artifacts.indexOf(nonSelected) },
      ...expectedSelected.slice(1).map((s) => ({ artifactId: s.artifactId, sliceIndex: s.sliceIndex })),
    ];
    const cherryRes = await fetch(
      `${indexer.baseUrl}/api/listings/${listingBody.listingId}/random-samples`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(await signSet(await buildEntries(cherryPicked))),
      },
    );
    assert.equal(cherryRes.status, 400);
    assert.match(await cherryRes.text(), /Cherry-picking rejected/);

    // 4. Corrupted pi_sample ZK proof blob is rejected with 400
    const forgedRes = await fetch(
      `${indexer.baseUrl}/api/listings/${listingBody.listingId}/random-samples`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(await signSet(await buildEntries(expectedSelected, true))),
      },
    );
    assert.equal(forgedRes.status, 400);
    assert.match(await forgedRes.text(), /failed 2-block pi_sample ZK verification/);

    // 5. Genuine reveal set passes all 3 pi_sample proofs and publishes compact sidecar!
    const genuineEntries = await buildEntries(expectedSelected, false);
    const genuineRes = await fetch(
      `${indexer.baseUrl}/api/listings/${listingBody.listingId}/random-samples`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(await signSet(genuineEntries)),
      },
    );
    assert.equal(genuineRes.status, 201);

    // 6. Verify GET /api/listings stays compact (no inline pi_sample hex!) and marks status 'ready'
    const catalogRes = await fetch(`${indexer.baseUrl}/api/listings`);
    const catalogText = await catalogRes.text();
    assert.ok(catalogText.length < 30_000, `Catalog JSON bloated to ${catalogText.length} bytes`);
    const catalog = JSON.parse(catalogText) as {
      listings: Array<{ listingId: string; randomSamplingStatus: string; randomSampleRevealedCount: number }>;
    };
    const row = catalog.listings.find((l) => l.listingId === listingBody.listingId)!;
    assert.equal(row.randomSamplingStatus, 'ready');
    assert.equal(row.randomSampleRevealedCount, 3);

    // 7. Buyer fetches sidecar, downloads revealed ciphertext slice, and decrypts exact plaintext with kItemHex
    const sidecarRes = await fetch(
      `${indexer.baseUrl}/api/listings/${listingBody.listingId}/random-samples`,
    );
    assert.equal(sidecarRes.status, 200);
    const sidecar = (await sidecarRes.json()) as { sampleSet: SignedRandomSampleSet };
    assert.equal(sidecar.sampleSet.body.samples.length, 3);
    const firstSample = sidecar.sampleSet.body.samples[0];
    const firstArtifact = artifacts.find((a) => a.id === firstSample.artifactId)!;
    const ctRes = await fetch(firstArtifact.source.mirrors[0]);
    const ctBuf = Buffer.from(await ctRes.arrayBuffer());
    const decrypted = await pqCrypto.decryptArchive(ctBuf, firstSample.kItemHex);
    assert.deepEqual(
      Buffer.from(decrypted.plaintext),
      slicePlaintexts.get(firstSample.artifactId)!,
    );
  } finally {
    if (indexer) await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
