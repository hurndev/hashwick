import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  canonicalCreatorProfileBytes,
  canonicalHeartbeatBytes,
  canonicalSellerListingsRequestBytes,
  pqCrypto,
  type CreatorProfileBody,
  type ListingBody,
  type SellerHeartbeatBody,
  type SignedCreatorProfile,
  type SignedListing,
} from '@hashwick/protocol';
import { startIndexerServer, type RunningIndexer } from '../index.js';
import { IndexerStore } from '../store.js';

const HOUR_MS = 3_600_000;

interface TestContext {
  indexer: RunningIndexer;
  workDir: string;
}

async function startTestIndexer(label: string): Promise<TestContext> {
  const workDir = mkdtempSync(join(tmpdir(), `hashwick-${label}-`));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Inactivity Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'admin',
    profileRatePerMinute: 1_000,
  });
  return { indexer, workDir };
}

async function stopTestIndexer(ctx: TestContext): Promise<void> {
  await ctx.indexer.close();
  rmSync(ctx.workDir, { recursive: true, force: true });
}

function profileBody(
  creatorId: string,
  revision: number,
  overrides: Partial<CreatorProfileBody> = {},
): CreatorProfileBody {
  return {
    version: 1,
    creatorId,
    revision,
    creatorName: 'Inactivity Creator',
    verifiedDomain: null,
    nostrNpub: null,
    nostrAttestation: null,
    creatorLinks: [],
    tipAddress: null,
    updatedAt: new Date(2026, 0, revision).toISOString(),
    ...overrides,
  };
}

async function signProfile(
  identity: Awaited<ReturnType<typeof pqCrypto.generateIdentity>>,
  body: CreatorProfileBody,
): Promise<SignedCreatorProfile> {
  const { signature_hex } = await pqCrypto.sign(
    identity.public_key_hex,
    identity.secret_key_hex,
    canonicalCreatorProfileBytes(body),
  );
  return { body, creatorPublicKeyHex: identity.public_key_hex, signatureHex: signature_hex };
}

function postProfile(ctx: TestContext, creatorId: string, profile: SignedCreatorProfile) {
  return fetch(`${ctx.indexer.baseUrl}/api/creators/${encodeURIComponent(creatorId)}/profile`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(profile),
  });
}

function listingBody(
  creatorId: string,
  listingId: string,
  overrides: Partial<ListingBody> = {},
): ListingBody {
  return {
    version: 1,
    listingId,
    revision: 1,
    status: 'active',
    creatorId,
    creatorName: 'Inactivity Creator',
    verifiedDomain: null,
    title: `Listing ${listingId}`,
    subtitle: 'inactivity test',
    description: 'Inactivity test listing',
    category: 'Software',
    formatSummary: 'ZIP',
    contents: ['file.zip'],
    priceSats: 10_000,
    fulfillment: {
      mode: 'manual',
      daemonEndpoint: null,
      typicalWaitLabel: '~6 hours',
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
  };
}

function insertListing(
  indexer: RunningIndexer,
  creatorId: string,
  creatorPublicKeyHex: string,
  listingId: string,
  overrides: Partial<ListingBody> = {},
  approvalStatus: 'pending' | 'approved' | 'rejected' = 'approved',
  status: 'active' | 'delisted' = 'active',
): void {
  indexer.store.upsertListing({
    listingId,
    creatorId,
    revision: 1,
    status,
    approvalStatus,
    anchorTxId: '00'.repeat(32),
    feePaidSats: 0,
    listingSha256: '33'.repeat(32),
    signedListing: {
      body: listingBody(creatorId, listingId, { ...overrides, status }),
      creatorPublicKeyHex,
      signatureHex: '00',
    } satisfies SignedListing,
  });
}

function rawDb(indexer: RunningIndexer): DatabaseSync {
  return (indexer.store as unknown as { db: DatabaseSync }).db;
}

function backdateListing(indexer: RunningIndexer, listingId: string, updatedAtMs: number): void {
  rawDb(indexer)
    .prepare(`UPDATE listings SET updated_at = ? WHERE listing_id = ?`)
    .run(new Date(updatedAtMs).toISOString(), listingId);
}

function setCreatorActivity(
  indexer: RunningIndexer,
  creatorId: string,
  lastSeenMs: number | null,
): void {
  if (lastSeenMs === null) {
    rawDb(indexer).prepare(`DELETE FROM creator_activity WHERE creator_id = ?`).run(creatorId);
    return;
  }
  rawDb(indexer)
    .prepare(
      `INSERT INTO creator_activity (creator_id, last_seen_ms) VALUES (?, ?)
       ON CONFLICT(creator_id) DO UPDATE SET last_seen_ms = excluded.last_seen_ms`,
    )
    .run(creatorId, lastSeenMs);
}

interface HeartbeatResponse {
  ok: boolean;
  online: boolean;
  listingsUpdated: number;
  restoredFromInactivity?: { count: number; thresholdHours: number | null };
}

async function postHeartbeat(
  ctx: TestContext,
  identity: Awaited<ReturnType<typeof pqCrypto.generateIdentity>>,
  listingIds: string[],
  offline = false,
): Promise<{ res: Response; json: HeartbeatResponse }> {
  const body: SellerHeartbeatBody = {
    version: 1,
    creatorId: identity.creator_id,
    listingIds,
    mode: 'instant',
    ...(offline ? { offline: true } : {}),
    clientId: 'inactivity-test-client',
    timestampMs: Date.now(),
  };
  const { signature_hex } = await pqCrypto.sign(
    identity.public_key_hex,
    identity.secret_key_hex,
    canonicalHeartbeatBytes(body),
  );
  const res = await fetch(`${ctx.indexer.baseUrl}/api/seller/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      body,
      creatorPublicKeyHex: identity.public_key_hex,
      signatureHex: signature_hex,
    }),
  });
  return { res, json: (await res.json()) as HeartbeatResponse };
}

interface EnrichedListing {
  listingId: string;
  autoHidden: boolean;
  autoHideThresholdHours: number | null;
  lastHeartbeatAt?: string | null;
  creatorProfile: SignedCreatorProfile | null;
  sellerOnline: boolean;
}

async function getListings(
  ctx: TestContext,
  query = '',
  admin = false,
): Promise<EnrichedListing[]> {
  const res = await fetch(`${ctx.indexer.baseUrl}/api/listings${query}`, {
    headers: admin ? { 'x-admin-token': 'admin' } : {},
  });
  assert.equal(res.status, 200);
  const data = (await res.json()) as { listings: EnrichedListing[] };
  return data.listings;
}

test('creator profile accepts optional inactivity fields and rejects invalid values', async () => {
  const ctx = await startTestIndexer('profile-fields');
  const creator = await pqCrypto.generateIdentity();
  const creatorId = creator.creator_id;

  try {
    // Legacy profiles (no inactivity fields) still verify and are accepted.
    assert.equal((await postProfile(ctx, creatorId, await signProfile(creator, profileBody(creatorId, 1)))).status, 200);
    assert.ok(ctx.indexer.store.getCreatorLastSeenMs(creatorId) !== null);

    // Explicit nulls remain valid.
    const nullable = await signProfile(
      creator,
      profileBody(creatorId, 2, { expectedReplyHours: null, manualRefundHours: null }),
    );
    assert.equal((await postProfile(ctx, creatorId, nullable)).status, 200);

    // Valid values are persisted verbatim.
    const valid = await signProfile(
      creator,
      profileBody(creatorId, 3, { expectedReplyHours: 6, manualRefundHours: 24 }),
    );
    assert.equal((await postProfile(ctx, creatorId, valid)).status, 200);
    const fetched = (await (
      await fetch(`${ctx.indexer.baseUrl}/api/creators/${encodeURIComponent(creatorId)}/profile`)
    ).json()) as { profile: SignedCreatorProfile };
    assert.equal(fetched.profile.body.expectedReplyHours, 6);
    assert.equal(fetched.profile.body.manualRefundHours, 24);

    const invalidCases: Array<[Partial<CreatorProfileBody>, RegExp]> = [
      [{ expectedReplyHours: 0 }, /expectedReplyHours/],
      [{ expectedReplyHours: 721 }, /expectedReplyHours/],
      [{ expectedReplyHours: 1.5 }, /expectedReplyHours/],
      [{ expectedReplyHours: '6' as unknown as number }, /expectedReplyHours/],
      [{ manualRefundHours: 0 }, /manualRefundHours/],
      [{ manualRefundHours: 721 }, /manualRefundHours/],
      [{ manualRefundHours: 2.5 }, /manualRefundHours/],
      [{ manualRefundHours: '24' as unknown as number }, /manualRefundHours/],
      [{ expectedReplyHours: 24, manualRefundHours: 6 }, /Refund timeout/],
    ];
    let revision = 4;
    for (const [patch, expectedError] of invalidCases) {
      const res = await postProfile(ctx, creatorId, await signProfile(creator, profileBody(creatorId, revision, patch)));
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(patch)}`);
      const body = (await res.json()) as { error: string };
      assert.match(body.error, expectedError);
      revision += 1;
    }

    // Failed requests must not have advanced the stored revision.
    assert.equal(ctx.indexer.store.getCreatorProfile(creatorId)?.body.revision, 3);
  } finally {
    await stopTestIndexer(ctx);
  }
});

test('creator_activity is seeded from existing listings on migration', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-activity-migration-'));
  const dbPath = join(workDir, 'indexer.sqlite');
  const creatorId = 'hwk1legacycreator';
  const updatedAtMs = Date.now() - 400 * HOUR_MS;

  const first = new IndexerStore(dbPath);
  try {
    insertListing(
      { store: first } as unknown as RunningIndexer,
      creatorId,
      '00',
      'legacy-listing',
    );
    (first as unknown as { db: DatabaseSync }).db
      .prepare(`UPDATE listings SET updated_at = ? WHERE listing_id = ?`)
      .run(new Date(updatedAtMs).toISOString(), 'legacy-listing');
  } finally {
    first.close();
  }

  const reopened = new IndexerStore(dbPath);
  try {
    assert.equal(reopened.getCreatorLastSeenMs(creatorId), updatedAtMs);
  } finally {
    reopened.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('paid listings auto-hide after 5x expected reply time and stay reachable by direct link', async () => {
  const ctx = await startTestIndexer('auto-hide');
  const creator = await pqCrypto.generateIdentity();
  const creatorId = creator.creator_id;

  try {
    const profile = await signProfile(
      creator,
      profileBody(creatorId, 1, { expectedReplyHours: 6 }),
    );
    assert.equal((await postProfile(ctx, creatorId, profile)).status, 200);

    const now = Date.now();
    insertListing(ctx.indexer, creatorId, creator.public_key_hex, 'visible-paid');
    insertListing(ctx.indexer, creatorId, creator.public_key_hex, 'hidden-paid');
    backdateListing(ctx.indexer, 'visible-paid', now - 29 * HOUR_MS);
    backdateListing(ctx.indexer, 'hidden-paid', now - 31 * HOUR_MS);
    setCreatorActivity(ctx.indexer, creatorId, now - 100 * HOUR_MS);

    // Public catalog hides only the inactive one.
    const publicListings = await getListings(ctx);
    assert.deepEqual(
      publicListings.map((listing) => listing.listingId),
      ['visible-paid'],
    );

    // Explicit opt-in (and admin) can still see auto-hidden rows.
    for (const listings of [
      await getListings(ctx, '?includeAutoHidden=true'),
      await getListings(ctx, '', true),
    ]) {
      const visible = listings.find((listing) => listing.listingId === 'visible-paid')!;
      const hidden = listings.find((listing) => listing.listingId === 'hidden-paid')!;
      assert.equal(visible.autoHidden, false);
      assert.equal(visible.autoHideThresholdHours, 30);
      assert.equal(hidden.autoHidden, true);
      assert.equal(hidden.autoHideThresholdHours, 30);
      assert.equal(hidden.creatorProfile?.body.expectedReplyHours, 6);
    }

    // Direct deep links resolve while auto-hidden and never expose last-seen timestamps.
    const directRes = await fetch(`${ctx.indexer.baseUrl}/api/listings/hidden-paid`);
    assert.equal(directRes.status, 200);
    const direct = (await directRes.json()) as { listing: EnrichedListing };
    assert.equal(direct.listing.listingId, 'hidden-paid');
    assert.equal(direct.listing.autoHidden, true);
    assert.equal(direct.listing.autoHideThresholdHours, 30);
    assert.equal(Object.hasOwn(direct.listing, 'lastHeartbeatAt'), false);
    assert.equal(Object.hasOwn(direct.listing, 'sellerPresence'), false);

    // Auto-hidden rows still expose no exact heartbeat timestamp through listing collections.
    for (const listing of await getListings(ctx, '?includeAutoHidden=true')) {
      assert.equal(Object.hasOwn(listing, 'lastHeartbeatAt'), false);
    }

    // Sub-routes must not be swallowed by the new single-listing handler.
    const anchorRes = await fetch(`${ctx.indexer.baseUrl}/api/listings/hidden-paid/anchor-block`);
    assert.equal(anchorRes.status, 200);
    const anchor = (await anchorRes.json()) as { anchorBlock?: unknown; listing?: unknown };
    assert.ok(anchor.anchorBlock);
    assert.equal(anchor.listing, undefined);

    const samplesRes = await fetch(`${ctx.indexer.baseUrl}/api/listings/hidden-paid/random-samples`);
    assert.equal(samplesRes.status, 200);
    const samples = (await samplesRes.json()) as { listingId?: string; listing?: unknown };
    assert.equal(samples.listingId, 'hidden-paid');
    assert.equal(samples.listing, undefined);
  } finally {
    await stopTestIndexer(ctx);
  }
});

test('the auto-hide window is capped at 2160 hours (90 days)', async () => {
  const ctx = await startTestIndexer('auto-hide-cap');
  const creator = await pqCrypto.generateIdentity();
  const creatorId = creator.creator_id;

  try {
    assert.equal(
      (
        await postProfile(
          ctx,
          creatorId,
          await signProfile(creator, profileBody(creatorId, 1, { expectedReplyHours: 720 })),
        )
      ).status,
      200,
    );

    const now = Date.now();
    insertListing(ctx.indexer, creatorId, creator.public_key_hex, 'under-cap');
    insertListing(ctx.indexer, creatorId, creator.public_key_hex, 'over-cap');
    backdateListing(ctx.indexer, 'under-cap', now - (2160 - 1) * HOUR_MS);
    backdateListing(ctx.indexer, 'over-cap', now - (2160 + 1) * HOUR_MS);
    setCreatorActivity(ctx.indexer, creatorId, null);

    const listings = await getListings(ctx, '?includeAutoHidden=true');
    const under = listings.find((listing) => listing.listingId === 'under-cap')!;
    const over = listings.find((listing) => listing.listingId === 'over-cap')!;
    assert.equal(under.autoHideThresholdHours, 2160);
    assert.equal(under.autoHidden, false);
    assert.equal(over.autoHideThresholdHours, 2160);
    assert.equal(over.autoHidden, true);
  } finally {
    await stopTestIndexer(ctx);
  }
});

test('free releases are never auto-hidden', async () => {
  const ctx = await startTestIndexer('free-exemption');
  const creator = await pqCrypto.generateIdentity();
  const creatorId = creator.creator_id;

  try {
    const now = Date.now();
    insertListing(ctx.indexer, creatorId, creator.public_key_hex, 'free-flag', {
      isFreeRelease: true,
      priceSats: 0,
    });
    insertListing(ctx.indexer, creatorId, creator.public_key_hex, 'free-price', {
      priceSats: 0,
    });
    insertListing(ctx.indexer, creatorId, creator.public_key_hex, 'paid-old');
    for (const listingId of ['free-flag', 'free-price', 'paid-old']) {
      backdateListing(ctx.indexer, listingId, now - 10_000 * HOUR_MS);
    }
    setCreatorActivity(ctx.indexer, creatorId, null);

    const listings = await getListings(ctx, '?includeAutoHidden=true');
    for (const listingId of ['free-flag', 'free-price']) {
      const free = listings.find((listing) => listing.listingId === listingId)!;
      assert.equal(free.autoHidden, false);
      assert.equal(free.autoHideThresholdHours, null);
    }
    const paid = listings.find((listing) => listing.listingId === 'paid-old')!;
    assert.equal(paid.autoHidden, true);
    assert.equal(paid.autoHideThresholdHours, 30);
  } finally {
    await stopTestIndexer(ctx);
  }
});

test('direct listing lookup 404s for delisted/unapproved rows unless admin', async () => {
  const ctx = await startTestIndexer('direct-link-404');
  const creator = await pqCrypto.generateIdentity();
  const creatorId = creator.creator_id;

  try {
    insertListing(
      ctx.indexer,
      creatorId,
      creator.public_key_hex,
      'delisted-listing',
      {},
      'approved',
      'delisted',
    );
    insertListing(ctx.indexer, creatorId, creator.public_key_hex, 'pending-listing', {}, 'pending');

    for (const listingId of ['delisted-listing', 'pending-listing', 'missing-listing']) {
      const res = await fetch(`${ctx.indexer.baseUrl}/api/listings/${listingId}`);
      assert.equal(res.status, 404, `${listingId} should 404 publicly`);
    }

    for (const listingId of ['delisted-listing', 'pending-listing']) {
      const res = await fetch(`${ctx.indexer.baseUrl}/api/listings/${listingId}`, {
        headers: { 'x-admin-token': 'admin' },
      });
      assert.equal(res.status, 200, `${listingId} should be visible to admins`);
      const body = (await res.json()) as { listing: EnrichedListing };
      assert.equal(body.listing.listingId, listingId);
    }

    const missingAdminRes = await fetch(`${ctx.indexer.baseUrl}/api/listings/missing-listing`, {
      headers: { 'x-admin-token': 'admin' },
    });
    assert.equal(missingAdminRes.status, 404);
  } finally {
    await stopTestIndexer(ctx);
  }
});

test('purchase requests are rejected while auto-hidden and a heartbeat restores the listing once', async () => {
  const ctx = await startTestIndexer('heartbeat-restore');
  const creator = await pqCrypto.generateIdentity();
  const creatorId = creator.creator_id;
  const listingId = 'restorable-listing';

  try {
    assert.equal(
      (
        await postProfile(
          ctx,
          creatorId,
          await signProfile(creator, profileBody(creatorId, 1, { expectedReplyHours: 6 })),
        )
      ).status,
      200,
    );

    insertListing(ctx.indexer, creatorId, creator.public_key_hex, listingId);
    backdateListing(ctx.indexer, listingId, Date.now() - 31 * HOUR_MS);
    setCreatorActivity(ctx.indexer, creatorId, Date.now() - 100 * HOUR_MS);

    const createRequest = () =>
      fetch(`${ctx.indexer.baseUrl}/api/requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          listingId,
          buyerKemPubkeyHex: 'ab'.repeat(32),
          purchaseMode: 'manual',
        }),
      });

    const pausedRes = await createRequest();
    assert.equal(pausedRes.status, 409);
    assert.match(((await pausedRes.json()) as { error: string }).error, /temporarily paused/i);

    const firstHeartbeat = await postHeartbeat(ctx, creator, [listingId]);
    assert.equal(firstHeartbeat.res.status, 200);
    assert.equal(firstHeartbeat.json.online, true);
    assert.deepEqual(firstHeartbeat.json.restoredFromInactivity, {
      count: 1,
      thresholdHours: 30,
    });

    // Restored listings re-enter the public catalog and accept new requests again.
    assert.deepEqual(
      (await getListings(ctx)).map((listing) => listing.listingId),
      [listingId],
    );
    assert.equal((await createRequest()).status, 201);

    // The restoration notice is emitted exactly once.
    const secondHeartbeat = await postHeartbeat(ctx, creator, [listingId]);
    assert.equal(secondHeartbeat.res.status, 200);
    assert.equal(secondHeartbeat.json.restoredFromInactivity, undefined);

    // An explicit sign-off updates (never clears) the persistent activity clock.
    const beforeOffline = Date.now();
    const offline = await postHeartbeat(ctx, creator, [listingId], true);
    assert.equal(offline.res.status, 200);
    assert.equal(offline.json.online, false);

    const lastSeen = ctx.indexer.store.getCreatorLastSeenMs(creatorId);
    assert.notEqual(lastSeen, null);
    assert.ok((lastSeen ?? 0) >= beforeOffline - 1_000);
    assert.equal(ctx.indexer.store.getPresence(listingId), null);
  } finally {
    await stopTestIndexer(ctx);
  }
});

test('POST /api/seller/listings does not count as seller activity', async () => {
  const ctx = await startTestIndexer('passive-seller-listings');
  const creator = await pqCrypto.generateIdentity();
  const creatorId = creator.creator_id;
  const listingId = 'passively-listed';

  try {
    insertListing(ctx.indexer, creatorId, creator.public_key_hex, listingId);
    const activityMs = Date.now() - 100 * HOUR_MS;
    backdateListing(ctx.indexer, listingId, Date.now() - 31 * HOUR_MS);
    setCreatorActivity(ctx.indexer, creatorId, activityMs);

    const body = { creatorId, timestampMs: Date.now() };
    const { signature_hex } = await pqCrypto.sign(
      creator.public_key_hex,
      creator.secret_key_hex,
      canonicalSellerListingsRequestBytes(body),
    );
    const res = await fetch(`${ctx.indexer.baseUrl}/api/seller/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        body,
        creatorPublicKeyHex: creator.public_key_hex,
        signatureHex: signature_hex,
      }),
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as { listings: EnrichedListing[] };
    assert.equal(data.listings.length, 1);
    assert.equal(data.listings[0].autoHidden, true);
    assert.equal(data.listings[0].autoHideThresholdHours, 30);

    // The passive dashboard refresh must not rescue the inactivity clock.
    assert.equal(ctx.indexer.store.getCreatorLastSeenMs(creatorId), activityMs);
    const publicListings = await getListings(ctx);
    assert.deepEqual(publicListings, []);
    assert.equal((await getListings(ctx, '?includeAutoHidden=true')).length, 1);
  } finally {
    await stopTestIndexer(ctx);
  }
});

test('direct listing route enforces moderation/delist visibility and heartbeat restores multiple hidden listings', async () => {
  const ctx = await startTestIndexer('direct-visibility-multi');
  const creator = await pqCrypto.generateIdentity();
  const creatorId = creator.creator_id;

  try {
    assert.equal(
      (
        await postProfile(
          ctx,
          creatorId,
          await signProfile(creator, profileBody(creatorId, 1, { expectedReplyHours: 24, manualRefundHours: 48 })),
        )
      ).status,
      200,
    );

    const oldMs = Date.now() - 125 * HOUR_MS;
    insertListing(ctx.indexer, creatorId, creator.public_key_hex, 'hidden-a');
    insertListing(ctx.indexer, creatorId, creator.public_key_hex, 'hidden-b');
    insertListing(ctx.indexer, creatorId, creator.public_key_hex, 'pending-item', {}, 'pending', 'active');
    insertListing(ctx.indexer, creatorId, creator.public_key_hex, 'delisted-item', {}, 'approved', 'delisted');
    backdateListing(ctx.indexer, 'hidden-a', oldMs);
    backdateListing(ctx.indexer, 'hidden-b', oldMs);
    setCreatorActivity(ctx.indexer, creatorId, oldMs);

    // Public direct route hides pending & delisted (404), allows auto-hidden active approved (200),
    // and lets admins inspect pending/delisted directly.
    assert.equal((await fetch(`${ctx.indexer.baseUrl}/api/listings/pending-item`)).status, 404);
    assert.equal((await fetch(`${ctx.indexer.baseUrl}/api/listings/delisted-item`)).status, 404);
    assert.equal(
      (await fetch(`${ctx.indexer.baseUrl}/api/listings/pending-item`, { headers: { 'x-admin-token': 'admin' } })).status,
      200,
    );
    assert.equal((await fetch(`${ctx.indexer.baseUrl}/api/listings/hidden-a`)).status, 200);

    // Heartbeat restores both hidden active approved listings at once with the 5-day (120h) threshold.
    const hb = await postHeartbeat(ctx, creator, ['hidden-a', 'hidden-b']);
    assert.equal(hb.res.status, 200);
    assert.deepEqual(hb.json.restoredFromInactivity, { count: 2, thresholdHours: 120 });
    assert.equal((await getListings(ctx)).length, 2);
  } finally {
    await stopTestIndexer(ctx);
  }
});
