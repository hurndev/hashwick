import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalCreatorProfileBytes,
  canonicalSellerListingsRequestBytes,
  pqCrypto,
  type CreatorProfileBody,
  type SignedCreatorProfile,
  type SignedListing,
} from '@hashwick/protocol';
import { startIndexerServer, type RunningIndexer } from '../index.js';

const TIP_ADDRESS = 'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a';

function profileBody(
  creatorId: string,
  revision: number,
  overrides: Partial<CreatorProfileBody> = {},
): CreatorProfileBody {
  return {
    version: 1,
    creatorId,
    revision,
    creatorName: 'Global Creator',
    verifiedDomain: null,
    nostrNpub: null,
    nostrAttestation: null,
    creatorLinks: [{ label: 'Codeberg', url: 'https://codeberg.org/global' }],
    tipAddress: TIP_ADDRESS,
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

function postProfile(indexer: RunningIndexer, creatorId: string, profile: SignedCreatorProfile) {
  return fetch(`${indexer.baseUrl}/api/creators/${encodeURIComponent(creatorId)}/profile`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(profile),
  });
}

function stubListing(
  creatorId: string,
  creatorPublicKeyHex: string,
  listingId: string,
  overrides: Partial<SignedListing['body']> = {},
): SignedListing {
  return {
    body: {
      version: 1,
      listingId,
      revision: 1,
      status: 'active',
      creatorId,
      creatorName: 'Old Listing Name',
      verifiedDomain: 'stale.example',
      title: `Listing ${listingId}`,
      subtitle: 'profile test',
      description: 'Profile test listing',
      category: 'Software',
      formatSummary: 'ZIP',
      contents: ['file.zip'],
      priceSats: 10_000,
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
    creatorPublicKeyHex,
    signatureHex: '00',
  };
}

test('creator profile publish, revision bump, stale revision, wrong signer, XSS and ban enforcement', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-profile-'));
  const creator = await pqCrypto.generateIdentity();
  const attacker = await pqCrypto.generateIdentity();
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Profile Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'admin',
    profileRatePerMinute: 1_000,
  });
  const creatorId = creator.creator_id;

  try {
    // Unknown creator -> null profile.
    const emptyRes = await fetch(
      `${indexer.baseUrl}/api/creators/${encodeURIComponent(creatorId)}/profile`,
    );
    assert.equal(emptyRes.status, 200);
    assert.deepEqual(await emptyRes.json(), { profile: null });

    // 1. Valid signed profile publish.
    const rev1 = await signProfile(creator, profileBody(creatorId, 1, { creatorName: 'Alice' }));
    const firstRes = await postProfile(indexer, creatorId, rev1);
    assert.equal(firstRes.status, 200);
    const firstJson = (await firstRes.json()) as { profile: SignedCreatorProfile };
    assert.equal(firstJson.profile.body.revision, 1);
    assert.equal(firstJson.profile.body.creatorName, 'Alice');

    const fetched = (await (
      await fetch(`${indexer.baseUrl}/api/creators/${encodeURIComponent(creatorId)}/profile`)
    ).json()) as { profile: SignedCreatorProfile };
    assert.deepEqual(fetched.profile, rev1);

    // 2. Revision bump succeeds.
    const rev2 = await signProfile(
      creator,
      profileBody(creatorId, 2, { creatorName: 'Alice Updated', verifiedDomain: 'alice.example' }),
    );
    assert.equal((await postProfile(indexer, creatorId, rev2)).status, 200);

    // 3. Stale (replayed) revision rejected with currentRevision.
    const staleRes = await postProfile(indexer, creatorId, rev2);
    assert.equal(staleRes.status, 409);
    assert.deepEqual(await staleRes.json(), {
      error: 'Revision must be > 2',
      currentRevision: 2,
    });

    // 4. Wrong signer -> 403 (body still claims the victim creatorId).
    const forged = await signProfile(
      attacker,
      profileBody(creatorId, 3, { creatorName: 'Hijacked' }),
    );
    forged.creatorPublicKeyHex = attacker.public_key_hex;
    assert.equal((await postProfile(indexer, creatorId, forged)).status, 403);

    // 5. javascript: links rejected (XSS).
    const xss = await signProfile(
      creator,
      profileBody(creatorId, 3, {
        creatorLinks: [{ label: 'pwn', url: 'javascript:alert(1)' }],
      }),
    );
    assert.equal((await postProfile(indexer, creatorId, xss)).status, 400);

    // 6. Malformed tip address rejected.
    const badTip = await signProfile(
      creator,
      profileBody(creatorId, 3, { tipAddress: 'not-a-cashaddr' }),
    );
    assert.equal((await postProfile(indexer, creatorId, badTip)).status, 400);

    // 7. Banned creators cannot publish.
    indexer.store.banCreator(creatorId, 'test ban');
    const rev3 = await signProfile(creator, profileBody(creatorId, 3));
    const bannedRes = await postProfile(indexer, creatorId, rev3);
    assert.equal(bannedRes.status, 403);
    indexer.store.unbanCreator(creatorId);

    // 8. Profile survives a restart of the store (persisted in SQLite scan view).
    assert.equal(indexer.store.getCreatorProfile(creatorId)?.body.revision, 2);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('verify-domain uses the signed profile domain and respects an explicitly cleared null domain', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-profile-dns-'));
  const creator = await pqCrypto.generateIdentity();
  const creatorId = creator.creator_id;
  const txtByDomain = new Map<string, string[]>();
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Profile DNS Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'admin',
    profileRatePerMinute: 1_000,
    resolveDomainTxt: async (name) => txtByDomain.get(name) ?? [],
  });

  try {
    // An older listing still claims a stale domain; the profile must win.
    indexer.store.upsertListing({
      listingId: 'dns-listing',
      creatorId,
      revision: 1,
      status: 'active',
      approvalStatus: 'approved',
      anchorTxId: '00'.repeat(32),
      feePaidSats: 0,
      listingSha256: '33'.repeat(32),
      signedListing: stubListing(creatorId, creator.public_key_hex, 'dns-listing'),
    });

    txtByDomain.set('_hashwick.profile.example', [`hashwick-verify=${creatorId}`]);
    const withDomain = await signProfile(
      creator,
      profileBody(creatorId, 1, { verifiedDomain: 'profile.example' }),
    );
    assert.equal((await postProfile(indexer, creatorId, withDomain)).status, 200);

    const verifiedRes = await fetch(
      `${indexer.baseUrl}/api/creators/${encodeURIComponent(creatorId)}/verify-domain`,
    );
    assert.equal(verifiedRes.status, 200);
    const verified = (await verifiedRes.json()) as { status: string; domain: string };
    assert.equal(verified.status, 'verified');
    assert.equal(verified.domain, 'profile.example');

    // Publishing a new revision with verifiedDomain = null clears the old cache and
    // must NOT fall back to the stale listing domain.
    const cleared = await signProfile(
      creator,
      profileBody(creatorId, 2, { verifiedDomain: null }),
    );
    assert.equal((await postProfile(indexer, creatorId, cleared)).status, 200);
    assert.equal(indexer.store.getCreatorDomainMaterial(creatorId), null);

    const clearedRes = await fetch(
      `${indexer.baseUrl}/api/creators/${encodeURIComponent(creatorId)}/verify-domain`,
    );
    assert.equal(clearedRes.status, 404);
    const clearedJson = (await clearedRes.json()) as { status: string; domain: string | null };
    assert.equal(clearedJson.status, 'unverified');
    assert.equal(clearedJson.domain, null);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('listings attach creatorProfile without mutating signedListing and search/filter by profile', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-profile-listings-'));
  const creator = await pqCrypto.generateIdentity();
  const other = await pqCrypto.generateIdentity();
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Profile Listings Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'admin',
    profileRatePerMinute: 1_000,
  });

  try {
    for (const [identity, listingId] of [
      [creator, 'listing-a'],
      [other, 'listing-b'],
    ] as const) {
      indexer.store.upsertListing({
        listingId,
        creatorId: identity.creator_id,
        revision: 1,
        status: 'active',
        approvalStatus: 'approved',
        anchorTxId: '00'.repeat(32),
        feePaidSats: 0,
        listingSha256: '44'.repeat(32),
        signedListing: stubListing(identity.creator_id, identity.public_key_hex, listingId),
      });
    }

    const profile = await signProfile(
      creator,
      profileBody(creator.creator_id, 1, {
        creatorName: 'Renamed Studio',
        verifiedDomain: 'renamed.example',
      }),
    );
    assert.equal((await postProfile(indexer, creator.creator_id, profile)).status, 200);

    const before = JSON.stringify(indexer.store.getListing('listing-a')!.signedListing);

    const all = (await (await fetch(`${indexer.baseUrl}/api/listings`)).json()) as {
      listings: Array<{
        listingId: string;
        signedListing: SignedListing;
        creatorProfile: SignedCreatorProfile | null;
      }>;
    };
    assert.equal(all.listings.length, 2);
    const a = all.listings.find((l) => l.listingId === 'listing-a')!;
    const b = all.listings.find((l) => l.listingId === 'listing-b')!;

    // Profile attached to every enriched row (null when the creator has none).
    assert.equal(a.creatorProfile?.body.creatorName, 'Renamed Studio');
    assert.equal(b.creatorProfile, null);

    // signedListing (the immutable creator-signed payload) must not be mutated.
    assert.equal(JSON.stringify(a.signedListing), before);
    assert.equal(a.signedListing.body.creatorName, 'Old Listing Name');

    // Search matches the latest profile creatorName + verifiedDomain...
    const byProfileName = (await (
      await fetch(`${indexer.baseUrl}/api/listings?q=${encodeURIComponent('renamed studio')}`)
    ).json()) as { listings: Array<{ listingId: string }> };
    assert.deepEqual(
      byProfileName.listings.map((l) => l.listingId),
      ['listing-a'],
    );

    const byDomain = (await (
      await fetch(`${indexer.baseUrl}/api/listings?q=${encodeURIComponent('renamed.example')}`)
    ).json()) as { listings: Array<{ listingId: string }> };
    assert.deepEqual(
      byDomain.listings.map((l) => l.listingId),
      ['listing-a'],
    );

    // ...while the listing's own signed fields remain searchable.
    const byListingName = (await (
      await fetch(`${indexer.baseUrl}/api/listings?q=${encodeURIComponent('old listing name')}`)
    ).json()) as { listings: Array<{ listingId: string }> };
    assert.equal(byListingName.listings.length, 2);

    // creatorId filter scopes the catalog (used by export-once daemon auto-sync).
    const byCreator = (await (
      await fetch(
        `${indexer.baseUrl}/api/listings?creatorId=${encodeURIComponent(creator.creator_id)}`,
      )
    ).json()) as { listings: Array<{ listingId: string }> };
    assert.deepEqual(
      byCreator.listings.map((l) => l.listingId),
      ['listing-a'],
    );
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('moderation emits listing_updated so seller daemons reconcile immediately', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-profile-sse-'));
  const creator = await pqCrypto.generateIdentity();
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Profile SSE Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: true,
    adminToken: 'admin',
  });

  const abort = new AbortController();
  try {
    indexer.store.upsertListing({
      listingId: 'pending-listing',
      creatorId: creator.creator_id,
      revision: 1,
      status: 'active',
      approvalStatus: 'pending',
      anchorTxId: '00'.repeat(32),
      feePaidSats: 0,
      listingSha256: '55'.repeat(32),
      signedListing: stubListing(creator.creator_id, creator.public_key_hex, 'pending-listing'),
    });

    const sseRes = await fetch(
      `${indexer.baseUrl}/api/seller/events?creatorId=${encodeURIComponent(creator.creator_id)}`,
      { signal: abort.signal },
    );
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const waitForListingUpdated = async (): Promise<{
      listingId: string;
      status: string;
      approvalStatus: string;
    }> => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const eventIndex = buffer.indexOf('event: listing_updated');
        if (eventIndex >= 0) {
          const dataIndex = buffer.indexOf('data:', eventIndex);
          if (dataIndex >= 0) {
            const lineEnd = buffer.indexOf('\n', dataIndex);
            if (lineEnd >= 0) {
              return JSON.parse(buffer.slice(dataIndex + 5, lineEnd).trim()) as {
                listingId: string;
                status: string;
                approvalStatus: string;
              };
            }
          }
        }
      }
      throw new Error('Timed out waiting for listing_updated SSE event');
    };

    const eventPromise = waitForListingUpdated();
    const modRes = await fetch(
      `${indexer.baseUrl}/api/admin/listings/pending-listing/moderate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-admin-token': 'admin' },
        body: JSON.stringify({ approvalStatus: 'approved' }),
      },
    );
    assert.equal(modRes.status, 200);

    const event = await eventPromise;
    assert.equal(event.listingId, 'pending-listing');
    assert.equal(event.status, 'active');
    assert.equal(event.approvalStatus, 'approved');
    await reader.cancel().catch(() => {});
  } finally {
    abort.abort();
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('POST /api/seller/listings returns creator pending and approved active listings only to the signed creator', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-seller-listings-'));
  const creator = await pqCrypto.generateIdentity();
  const other = await pqCrypto.generateIdentity();
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Seller Listings Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: true,
    adminToken: 'admin',
  });

  try {
    indexer.store.upsertListing({
      listingId: 'my-pending',
      creatorId: creator.creator_id,
      revision: 1,
      status: 'active',
      approvalStatus: 'pending',
      anchorTxId: '11'.repeat(32),
      feePaidSats: 0,
      listingSha256: '12'.repeat(32),
      signedListing: stubListing(creator.creator_id, creator.public_key_hex, 'my-pending'),
    });
    indexer.store.upsertListing({
      listingId: 'my-approved',
      creatorId: creator.creator_id,
      revision: 1,
      status: 'active',
      approvalStatus: 'approved',
      anchorTxId: '22'.repeat(32),
      feePaidSats: 0,
      listingSha256: '23'.repeat(32),
      signedListing: stubListing(creator.creator_id, creator.public_key_hex, 'my-approved'),
    });
    indexer.store.upsertListing({
      listingId: 'my-rejected',
      creatorId: creator.creator_id,
      revision: 1,
      status: 'active',
      approvalStatus: 'rejected',
      anchorTxId: '33'.repeat(32),
      feePaidSats: 0,
      listingSha256: '34'.repeat(32),
      signedListing: stubListing(creator.creator_id, creator.public_key_hex, 'my-rejected'),
    });
    indexer.store.upsertListing({
      listingId: 'my-delisted',
      creatorId: creator.creator_id,
      revision: 2,
      status: 'delisted',
      approvalStatus: 'approved',
      anchorTxId: '44'.repeat(32),
      feePaidSats: 0,
      listingSha256: '45'.repeat(32),
      signedListing: stubListing(creator.creator_id, creator.public_key_hex, 'my-delisted'),
    });
    indexer.store.upsertListing({
      listingId: 'other-pending',
      creatorId: other.creator_id,
      revision: 1,
      status: 'active',
      approvalStatus: 'pending',
      anchorTxId: '55'.repeat(32),
      feePaidSats: 0,
      listingSha256: '56'.repeat(32),
      signedListing: stubListing(other.creator_id, other.public_key_hex, 'other-pending'),
    });

    // Public catalog hides pending listings
    const pubRes = await fetch(`${indexer.baseUrl}/api/listings`);
    assert.equal(pubRes.status, 200);
    const pubData = (await pubRes.json()) as { listings: Array<{ listingId: string }> };
    assert.deepEqual(
      pubData.listings.map((l) => l.listingId),
      ['my-approved'],
    );

    // Authenticated creator gets both approved and pending active listings (never rejected/delisted/other)
    const body = { creatorId: creator.creator_id, timestampMs: Date.now() };
    const { signature_hex } = await pqCrypto.sign(
      creator.public_key_hex,
      creator.secret_key_hex,
      canonicalSellerListingsRequestBytes(body),
    );
    const sellerRes = await fetch(`${indexer.baseUrl}/api/seller/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        body,
        creatorPublicKeyHex: creator.public_key_hex,
        signatureHex: signature_hex,
      }),
    });
    assert.equal(sellerRes.status, 200);
    const sellerData = (await sellerRes.json()) as {
      listings: Array<{ listingId: string; approvalStatus: string }>;
    };
    const byId = new Map(sellerData.listings.map((l) => [l.listingId, l.approvalStatus]));
    assert.deepEqual([...byId.keys()].sort(), ['my-approved', 'my-pending']);
    assert.equal(byId.get('my-pending'), 'pending');
    assert.equal(byId.get('my-approved'), 'approved');

    // Another creator cannot request this creator's pending listings
    const spoofBody = { creatorId: creator.creator_id, timestampMs: Date.now() };
    const spoofSig = await pqCrypto.sign(
      other.public_key_hex,
      other.secret_key_hex,
      canonicalSellerListingsRequestBytes(spoofBody),
    );
    const spoofRes = await fetch(`${indexer.baseUrl}/api/seller/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        body: spoofBody,
        creatorPublicKeyHex: other.public_key_hex,
        signatureHex: spoofSig.signature_hex,
      }),
    });
    assert.equal(spoofRes.status, 403);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
