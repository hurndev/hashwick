import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import type { SignedListing } from '@hashwick/protocol';
import { startIndexerServer } from '../index.js';
import { backfillCoverThumbs } from '../thumbnails.js';

async function makeJpeg(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 90, g: 36, b: 230 } },
  })
    .jpeg({ quality: 92 })
    .toBuffer();
}

test('cover thumbnails derive at requested widths and respect blob access rules', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-thumbs-'));
  const indexer = await startIndexerServer({
    dbPath: join(workDir, 'indexer.sqlite'),
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Thumbnail Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
  });

  try {
    const coverBytes = await makeJpeg(1600, 1200);
    const cover = indexer.blobs.put(coverBytes);
    const textBlob = indexer.blobs.put(new TextEncoder().encode('not an image'));
    const privateBytes = await makeJpeg(800, 600);
    const privateCover = indexer.blobs.put(privateBytes);

    const seed = (listingId: string, coverSha: string, mimeType: string) =>
      indexer.store.upsertListing({
        listingId,
        creatorId: 'hwk1thumbtest',
        revision: 1,
        status: 'active',
        approvalStatus: 'approved',
        anchorTxId: '00'.repeat(32),
        feePaidSats: 0,
        listingSha256: '11'.repeat(32),
        signedListing: {
          body: {
            listingId,
            creatorId: 'hwk1thumbtest',
            cover: {
              sha256: coverSha,
              sizeBytes: 123,
              mimeType,
              mirrors: [`${indexer.baseUrl}/blobs/${coverSha}`],
            },
            previews: [],
          } as unknown as SignedListing['body'],
          creatorPublicKeyHex: '00',
          signatureHex: '00',
        },
      });
    seed('thumb-listing', cover.sha256, 'image/jpeg');
    seed('text-cover-listing', textBlob.sha256, 'text/plain');

    // 480w derivative: webp, exact width, much smaller than the original.
    const small = await fetch(`${indexer.baseUrl}/thumbs/${cover.sha256}?w=480`);
    assert.equal(small.status, 200);
    assert.equal(small.headers.get('content-type'), 'image/webp');
    assert.match(small.headers.get('cache-control') ?? '', /immutable/);
    const smallBytes = Buffer.from(await small.arrayBuffer());
    const smallMeta = await sharp(smallBytes).metadata();
    assert.equal(smallMeta.width, 480);
    assert.equal(smallMeta.format, 'webp');
    assert.ok(smallBytes.length < coverBytes.length / 4, 'thumbnail should be far smaller');

    // 1200w derivative and default width (800).
    const large = await fetch(`${indexer.baseUrl}/thumbs/${cover.sha256}?w=1200`);
    assert.equal(large.status, 200);
    assert.equal((await sharp(Buffer.from(await large.arrayBuffer())).metadata()).width, 1200);
    const dflt = await fetch(`${indexer.baseUrl}/thumbs/${cover.sha256}`);
    assert.equal(dflt.status, 200);
    assert.equal((await sharp(Buffer.from(await dflt.arrayBuffer())).metadata()).width, 800);

    // ETag revalidation.
    const etag = small.headers.get('etag');
    assert.ok(etag);
    const reval = await fetch(`${indexer.baseUrl}/thumbs/${cover.sha256}?w=480`, {
      headers: { 'if-none-match': etag! },
    });
    assert.equal(reval.status, 304);

    // Invalid width is rejected.
    const bad = await fetch(`${indexer.baseUrl}/thumbs/${cover.sha256}?w=999`);
    assert.equal(bad.status, 400);

    // Non-image blob referenced as a cover: no derivative, 404 not a crash.
    const textThumb = await fetch(`${indexer.baseUrl}/thumbs/${textBlob.sha256}?w=480`);
    assert.equal(textThumb.status, 404);

    // Unreferenced (non-public) blob: thumbnail endpoint hides it like /blobs does.
    const hidden = await fetch(`${indexer.baseUrl}/thumbs/${privateCover.sha256}?w=480`);
    assert.equal(hidden.status, 404);
    const hiddenAdmin = await fetch(`${indexer.baseUrl}/thumbs/${privateCover.sha256}?w=480`, {
      headers: { 'x-admin-token': 'test-admin' },
    });
    assert.equal(hiddenAdmin.status, 200);

    // Startup backfill converts existing covers and is idempotent.
    const thumbsDir = join(workDir, 'thumbs-backfill');
    const deps = {
      listCoverShas: () =>
        indexer.store
          .listListings()
          .map((r) => r.signedListing.body.cover?.sha256)
          .filter((s): s is string => Boolean(s)),
      getBlob: (sha: string) => indexer.blobs.get(sha),
      statBlob: (sha: string) => indexer.blobs.stat(sha),
      thumbsDir,
    };
    const first = await backfillCoverThumbs(deps);
    // thumb-listing cover (3 widths) + text-cover listing is skipped as non-image.
    assert.equal(first.derived, 3);
    assert.deepEqual(first.skipped, [textBlob.sha256]);
    const second = await backfillCoverThumbs(deps);
    assert.equal(second.derived, 0);
    assert.equal(second.present, 3);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
