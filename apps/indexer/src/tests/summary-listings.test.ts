import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SignedListing } from '@hashwick/protocol';
import { startIndexerServer } from '../index.js';

const CREATOR_ID = 'hwk1qtestcreatorid000000000000000000000000000000000000';

/** Listing with the heavy bulk a summary must drop (proofs + artifacts). */
function stubListing(listingId: string): SignedListing {
  return {
    body: {
      version: 1,
      listingId,
      revision: 2,
      status: 'active',
      creatorId: CREATOR_ID,
      creatorName: 'Summary Test Creator',
      verifiedDomain: null,
      title: `Listing ${listingId}`,
      subtitle: 'summary test',
      description: 'summary test listing',
      category: 'Software',
      formatSummary: 'ZIP',
      contents: ['file.zip'],
      priceSats: 42_000,
      fulfillment: {
        mode: 'manual',
        daemonEndpoint: null,
        typicalWaitLabel: '~1 hour',
        refundTimeoutBlocks: 144,
      },
      masterKeyCommitment: '11'.repeat(32),
      archive: {
        sha256: '22'.repeat(32),
        sizeBytes: 999,
        mimeType: 'application/octet-stream',
        mirrors: [],
      },
      artifacts: [
        {
          id: 'a1',
          label: 'file.zip',
          filename: 'file.zip',
          keySaltHex: '33'.repeat(32),
          plaintextSha256: '44'.repeat(32),
          plaintextSizeBytes: 500,
          source: {
            sha256: '55'.repeat(32),
            sizeBytes: 520,
            mimeType: 'application/octet-stream',
            mirrors: [],
          },
        },
        {
          id: 'a2',
          label: 'notes.txt',
          filename: 'notes.txt',
          keySaltHex: '66'.repeat(32),
          plaintextSha256: '77'.repeat(32),
          plaintextSizeBytes: 250,
          source: {
            sha256: '88'.repeat(32),
            sizeBytes: 260,
            mimeType: 'text/plain',
            mirrors: [],
          },
        },
      ],
      previews: [
        {
          title: 'notes.txt',
          source: {
            sha256: '99'.repeat(32),
            sizeBytes: 10,
            mimeType: 'text/plain',
            mirrors: [],
          },
        },
      ],
      provableSamples: [
        {
          artifactId: 'a1',
          title: 'file.zip',
          mimeType: 'application/octet-stream',
          tag16Hex: 'ab'.repeat(16),
          kItemHex: 'cd'.repeat(32),
          piSampleHex: 'ef'.repeat(4000),
        },
      ],
      cover: null,
      publishedAt: new Date().toISOString(),
    },
    creatorPublicKeyHex: '00',
    signatureHex: 'deadbeef',
  };
}

test('summary listings drop proofs/manifests but keep catalog fields; default stays full', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-summary-'));
  const indexer = await startIndexerServer({
    dbPath: join(workDir, 'indexer.sqlite'),
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Summary Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'admin',
  });

  try {
    indexer.store.upsertListing({
      listingId: 'lst-summary',
      creatorId: CREATOR_ID,
      revision: 2,
      status: 'active',
      approvalStatus: 'approved',
      anchorTxId: '00'.repeat(32),
      feePaidSats: 0,
      listingSha256: '33'.repeat(32),
      signedListing: stubListing('lst-summary'),
    });

    // Default response is the full row (desktop clients verify signatures over it).
    const fullRes = await fetch(`${indexer.baseUrl}/api/listings`);
    assert.equal(fullRes.status, 200);
    const full = (await fullRes.json()) as { listings: Array<Record<string, any>> };
    const fullRow = full.listings[0]!;
    assert.equal(fullRow.signedListing.body.provableSamples.length, 1);
    assert.equal(fullRow.signedListing.body.artifacts.length, 2);
    assert.equal(fullRow.signedListing.signatureHex, 'deadbeef');
    assert.equal(fullRow.summaryOnly, undefined);

    // Summary response drops the bulk but keeps what catalog rendering needs.
    const summaryRes = await fetch(`${indexer.baseUrl}/api/listings?summary=true&limit=100&offset=0`);
    assert.equal(summaryRes.status, 200);
    const summary = (await summaryRes.json()) as { listings: Array<Record<string, any>>; hasMore: boolean };
    assert.equal(summary.hasMore, false);
    const row = summary.listings[0]!;
    assert.equal(row.listingId, 'lst-summary');
    assert.equal(row.summaryOnly, true);
    assert.equal(row.artifactCount, 2);
    assert.equal(row.fileSizeBytes, 750);
    assert.equal(row.signedListing.body.title, 'Listing lst-summary');
    assert.equal(row.signedListing.body.priceSats, 42_000);
    assert.equal(row.signedListing.body.fileSizeBytes, 750);
    assert.equal(row.signedListing.body.archive.sha256, '22'.repeat(32));
    assert.equal('artifacts' in row.signedListing.body, false);
    assert.deepEqual(row.signedListing.body.previews, []);
    assert.deepEqual(row.signedListing.body.provableSamples, []);
    assert.equal(row.signedListing.signatureHex, '');
    // Summary is dramatically smaller than the full row.
    assert.ok(
      JSON.stringify(summary).length < JSON.stringify(full).length / 4,
      'summary payload should be a fraction of the full payload',
    );

    // Single-listing endpoint always returns the full signed row.
    const oneRes = await fetch(`${indexer.baseUrl}/api/listings/lst-summary`);
    assert.equal(oneRes.status, 200);
    const one = (await oneRes.json()) as { listing: Record<string, any> };
    assert.equal(one.listing.signedListing.body.provableSamples.length, 1);
    assert.equal(one.listing.signedListing.signatureHex, 'deadbeef');
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
