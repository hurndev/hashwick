import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SignedListing } from '@hashwick/protocol';
import { startIndexerServer, type RunningIndexer } from '../index.js';

const CREATOR_ID = 'hwk1qtestcreatorid000000000000000000000000000000000000';

function stubListing(
  listingId: string,
  priceSats: number,
  overrides: Partial<SignedListing['body']> = {},
): SignedListing {
  return {
    body: {
      version: 1,
      listingId,
      revision: 1,
      status: 'active',
      creatorId: CREATOR_ID,
      creatorName: 'API v1 Test Creator',
      verifiedDomain: null,
      title: `Listing ${listingId}`,
      subtitle: 'api v1 test',
      description: 'API v1 test listing',
      category: 'Software',
      formatSummary: 'ZIP',
      contents: ['file.zip'],
      priceSats,
      fulfillment: {
        mode: 'manual',
        daemonEndpoint: null,
        typicalWaitLabel: '~1 hour',
        refundTimeoutBlocks: 144,
      },
      masterKeyCommitment: '11'.repeat(32),
      archive: {
        sha256: '22'.repeat(32),
        sizeBytes: 1,
        mimeType: 'application/octet-stream',
        mirrors: [],
      },
      cover: null,
      previews: [],
      publishedAt: new Date().toISOString(),
      ...overrides,
    },
    creatorPublicKeyHex: '00',
    signatureHex: '00',
  };
}

function seedListing(indexer: RunningIndexer, listingId: string, priceSats: number): void {
  indexer.store.upsertListing({
    listingId,
    creatorId: CREATOR_ID,
    revision: 1,
    status: 'active',
    approvalStatus: 'approved',
    anchorTxId: '00'.repeat(32),
    feePaidSats: 0,
    listingSha256: '33'.repeat(32),
    signedListing: stubListing(listingId, priceSats),
  });
}

function seedRequest(indexer: RunningIndexer, requestId: string): void {
  indexer.store.createPurchaseRequest({
    requestId,
    listingId: 'lst-a',
    creatorId: CREATOR_ID,
    buyerKemPubkeyHex: 'ab'.repeat(32),
    purchaseMode: 'manual',
    offerDeadlineAt: null,
  });
}

async function json(res: Response): Promise<any> {
  return res.json();
}

test('API v1 discovery, health, headers, errors and pagination', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-api-v1-'));
  const dbPath = join(workDir, 'indexer.sqlite');
  const indexer = await startIndexerServer({
    dbPath,
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'API v1 Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'admin',
    requestRatePerMinute: 1_000,
    listingSubmitRatePerMinute: 1_000,
  });

  try {
    seedListing(indexer, 'lst-a', 30_000);
    seedListing(indexer, 'lst-b', 10_000);
    seedListing(indexer, 'lst-c', 20_000);
    seedRequest(indexer, 'req-a');
    seedRequest(indexer, 'req-b');
    seedRequest(indexer, 'req-c');

    // --- Discovery -----------------------------------------------------------
    const infoRes = await fetch(`${indexer.baseUrl}/api/indexer-info`);
    assert.equal(infoRes.status, 200);
    assert.equal(infoRes.headers.get('x-hashwick-api-version'), '1');
    const info = await json(infoRes);
    assert.equal(info.apiVersion, 1);
    assert.equal(info.protocolVersion, '1.2');
    assert.deepEqual(info.capabilities, {
      chainHelper: false,
      sse: true,
      randomSampling: true,
      pagination: true,
      swapExportFormat: 'hashwick.swap.v1',
    });
    assert.deepEqual(info.chainDefaults, {
      instantRefundTimeoutUnits: 2,
      defaultManualRefundHours: 24,
      unitLabel: 'blocks',
      ticker: 'BCH',
      minorUnitName: 'satoshis',
      atomicUnitsPerCoin: 100_000_000,
    });
    // Legacy discovery fields remain intact.
    assert.equal(info.name, 'API v1 Test Indexer');
    assert.equal(info.network, 'chipnet');
    assert.equal(info.policy, 'free');

    // --- Health --------------------------------------------------------------
    const healthRes = await fetch(`${indexer.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('x-hashwick-api-version'), '1');
    const health = await json(healthRes);
    assert.equal(health.ok, true);
    assert.equal(health.chain, 'bch');
    assert.equal(health.network, 'chipnet');
    assert.equal(health.apiVersion, 1);
    assert.equal(health.chainProviderReady, false);
    assert.ok(Number.isInteger(health.uptimeSec) && health.uptimeSec >= 0);

    // --- Catalog pagination / sorting ---------------------------------------
    const allRes = await fetch(`${indexer.baseUrl}/api/listings`);
    const all = await json(allRes);
    assert.equal(all.total, 3);
    assert.equal(all.limit, 3);
    assert.equal(all.offset, 0);
    assert.equal(all.hasMore, false);
    assert.equal(all.listings.length, 3);

    const page1 = await json(await fetch(`${indexer.baseUrl}/api/listings?limit=2`));
    assert.equal(page1.total, 3);
    assert.equal(page1.limit, 2);
    assert.equal(page1.offset, 0);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.listings.length, 2);

    const page2 = await json(await fetch(`${indexer.baseUrl}/api/listings?limit=2&offset=2`));
    assert.equal(page2.total, 3);
    assert.equal(page2.limit, 2);
    assert.equal(page2.offset, 2);
    assert.equal(page2.hasMore, false);
    assert.equal(page2.listings.length, 1);

    const priceAsc = await json(
      await fetch(`${indexer.baseUrl}/api/listings?sort=price_asc&limit=200`),
    );
    assert.deepEqual(
      priceAsc.listings.map((entry: any) => entry.signedListing.body.priceSats),
      [10_000, 20_000, 30_000],
    );
    const priceDesc = await json(
      await fetch(`${indexer.baseUrl}/api/listings?sort=price_desc&limit=200`),
    );
    assert.deepEqual(
      priceDesc.listings.map((entry: any) => entry.signedListing.body.priceSats),
      [30_000, 20_000, 10_000],
    );

    for (const badQuery of ['limit=0', 'limit=999', 'limit=-1', 'offset=-1', 'sort=bogus']) {
      const res = await fetch(`${indexer.baseUrl}/api/listings?${badQuery}`);
      assert.equal(res.status, 400, badQuery);
      const body = await json(res);
      assert.equal(body.code, 'INVALID_QUERY', badQuery);
      assert.equal(typeof body.error, 'string');
    }

    // --- Request pagination --------------------------------------------------
    const reqAll = await json(await fetch(`${indexer.baseUrl}/api/requests`));
    assert.equal(reqAll.total, 3);
    assert.equal(reqAll.limit, 3);
    assert.equal(reqAll.requests.length, 3);

    const reqPage = await json(await fetch(`${indexer.baseUrl}/api/requests?limit=1&offset=1`));
    assert.equal(reqPage.total, 3);
    assert.equal(reqPage.limit, 1);
    assert.equal(reqPage.offset, 1);
    assert.equal(reqPage.hasMore, true);
    assert.equal(reqPage.requests.length, 1);

    const badReqQuery = await fetch(`${indexer.baseUrl}/api/requests?limit=0`);
    assert.equal(badReqQuery.status, 400);
    const badReqJson = await json(badReqQuery);
    assert.equal(badReqJson.code, 'INVALID_QUERY');

    // --- Request list view: offer envelopes are omitted by default -------------
    // The sealed offer envelope embeds a multi-MB PQ wrap proof; only the buyer of that
    // request ever opens it, via the per-id GET. The list must not ship it to every poller.
    const reqIds: string[] = reqAll.requests.map((r: any) => r.requestId);
    const envelope = {
      kem_ciphertext_hex: 'ab'.repeat(64),
      nonce_hex: 'cd'.repeat(24),
      ciphertext_hex: 'ef'.repeat(128),
    };
    indexer.store.attachSealedOffer(reqIds[0], 'offer-slim-check', envelope);

    const slimList = await json(await fetch(`${indexer.baseUrl}/api/requests`));
    const slimRow = slimList.requests.find((r: any) => r.requestId === reqIds[0]);
    assert.equal(slimRow.sealedOfferEnvelope, null, 'slim list omits sealedOfferEnvelope');

    const fullList = await json(await fetch(`${indexer.baseUrl}/api/requests?full=1`));
    const fullRow = fullList.requests.find((r: any) => r.requestId === reqIds[0]);
    assert.deepEqual(
      fullRow.sealedOfferEnvelope,
      envelope,
      'full=1 restores complete records',
    );

    const single = await json(
      await fetch(`${indexer.baseUrl}/api/requests/${encodeURIComponent(reqIds[0])}`),
    );
    assert.deepEqual(
      single.request.sealedOfferEnvelope,
      envelope,
      'per-id GET always includes the envelope',
    );

    // --- Structured errors ---------------------------------------------------
    const malformed = await fetch(`${indexer.baseUrl}/api/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(malformed.status, 400);
    assert.deepEqual(await json(malformed), {
      error: 'Invalid JSON request body',
      code: 'INVALID_JSON',
    });

    const unknownRoute = await fetch(`${indexer.baseUrl}/api/does-not-exist`);
    assert.equal(unknownRoute.status, 404);
    assert.deepEqual(await json(unknownRoute), { error: 'Not found', code: 'NOT_FOUND' });

    const unknownListing = await fetch(`${indexer.baseUrl}/api/listings/nope`);
    assert.equal(unknownListing.status, 404);
    assert.deepEqual(await json(unknownListing), {
      error: 'Listing not found',
      code: 'LISTING_NOT_FOUND',
    });

    const unknownRequest = await fetch(`${indexer.baseUrl}/api/requests/nope`);
    assert.equal(unknownRequest.status, 404);
    assert.deepEqual(await json(unknownRequest), {
      error: 'Purchase request not found',
      code: 'REQUEST_NOT_FOUND',
    });

    const unknownBlob = await fetch(`${indexer.baseUrl}/blobs/${'00'.repeat(32)}`);
    assert.equal(unknownBlob.status, 404);
    assert.deepEqual(await json(unknownBlob), {
      error: 'Blob not found',
      code: 'BLOB_NOT_FOUND',
    });

    // Instant request with no seller presence -> INSTANT_UNAVAILABLE.
    const instantRes = await fetch(`${indexer.baseUrl}/api/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        listingId: 'lst-a',
        buyerKemPubkeyHex: 'ab'.repeat(32),
        purchaseMode: 'instant',
      }),
    });
    assert.equal(instantRes.status, 409);
    const instantJson = await json(instantRes);
    assert.equal(instantJson.code, 'INSTANT_UNAVAILABLE');
    assert.match(instantJson.error, /Instant fulfilment is no longer available/);

    // Missing listing on POST /api/requests -> LISTING_NOT_FOUND.
    const missingListing = await fetch(`${indexer.baseUrl}/api/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        listingId: 'does-not-exist',
        buyerKemPubkeyHex: 'ab'.repeat(32),
      }),
    });
    assert.equal(missingListing.status, 404);
    assert.equal((await json(missingListing)).code, 'LISTING_NOT_FOUND');

    // Force an old updated_at so the paid listing becomes inactivity-auto-hidden.
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(`UPDATE listings SET updated_at = ? WHERE listing_id = ?`).run(
        '2020-01-01T00:00:00.000Z',
        'lst-b',
      );
    } finally {
      db.close();
    }
    const pausedRes = await fetch(`${indexer.baseUrl}/api/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ listingId: 'lst-b', buyerKemPubkeyHex: 'ab'.repeat(32) }),
    });
    assert.equal(pausedRes.status, 409);
    assert.deepEqual(await json(pausedRes), {
      error: 'This listing is temporarily paused while the seller is away.',
      code: 'LISTING_PAUSED',
    });
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('rate-limited responses include RATE_LIMITED', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-api-v1-ratelimit-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Rate Limit Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'admin',
    requestRatePerMinute: 0,
  });

  try {
    const res = await fetch(`${indexer.baseUrl}/api/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ listingId: 'x', buyerKemPubkeyHex: 'ab'.repeat(32) }),
    });
    assert.equal(res.status, 429);
    assert.equal((await json(res)).code, 'RATE_LIMITED');
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
