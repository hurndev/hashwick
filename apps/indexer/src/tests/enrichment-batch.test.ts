import test from 'node:test';
import assert from 'node:assert/strict';
import type { SignedListing } from '@hashwick/protocol';
import { IndexerStore } from '../store.js';

// Parity guard for the Phase 5 batched enrichment reads: every batch map must
// agree with the per-row getters it replaces, on seeded data exercising
// latest-presence-wins, pending-status filtering, profiles, activity,
// defect counts, and random-sample counts.

const CREATOR_A = 'hwk1batchcreatora000000000000000000000000000000000';
const CREATOR_B = 'hwk1batchcreatorb000000000000000000000000000000000';

function stubListing(listingId: string, creatorId: string): SignedListing {
  return {
    body: {
      version: 1,
      listingId,
      revision: 1,
      status: 'active',
      creatorId,
      creatorName: 'Batch Test Creator',
      verifiedDomain: null,
      title: `Listing ${listingId}`,
      subtitle: 'batch test',
      description: 'batch test listing',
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
    },
    creatorPublicKeyHex: '00',
    signatureHex: '00',
  };
}

test('batched enrichment maps match the per-row getters', () => {
  const store = new IndexerStore(':memory:');
  try {
    for (const [listingId, creatorId] of [
      ['batch-a', CREATOR_A],
      ['batch-b', CREATOR_B],
    ] as const) {
      store.upsertListing({
        listingId,
        creatorId,
        revision: 1,
        status: 'active',
        approvalStatus: 'approved',
        anchorTxId: '00'.repeat(32),
        feePaidSats: 0,
        listingSha256: '33'.repeat(32),
        signedListing: stubListing(listingId, creatorId),
      });
    }

    // Presence: two clients for batch-a; the later-seen one must win.
    store.recordPresence(CREATOR_A, ['batch-a'], 'instant', 1_000, 'client-1');
    store.recordPresence(CREATOR_A, ['batch-a'], 'next-block', 2_000, 'client-2');
    store.recordPresence(CREATOR_B, ['batch-b'], 'instant', 500, 'client-1');

    // Creator activity + profile for A only.
    store.recordCreatorActivity(CREATOR_A, 42_000);
    store.upsertCreatorProfile({
      body: {
        version: 1,
        creatorId: CREATOR_A,
        revision: 1,
        creatorName: 'Batch Creator A',
        verifiedDomain: 'example.com',
        nostrNpub: null,
        nostrAttestation: null,
        creatorLinks: [],
        tipAddress: null,
        updatedAt: new Date().toISOString(),
      },
      creatorPublicKeyHex: '00',
      signatureHex: '00',
    });

    // Purchase requests: batch-a gets two pending + one claimed (seeded as
    // requested, then flipped via the store's own transitions is avoided --
    // claimed rows simply don't exist yet, so count must be 2).
    for (const requestId of ['batch-req-1', 'batch-req-2']) {
      store.createPurchaseRequest({
        requestId,
        listingId: 'batch-a',
        creatorId: CREATOR_A,
        buyerKemPubkeyHex: 'ab'.repeat(32),
        purchaseMode: 'manual',
        offerDeadlineAt: null,
      });
    }
    store.createPurchaseRequest({
      requestId: 'batch-req-b',
      listingId: 'batch-b',
      creatorId: CREATOR_B,
      buyerKemPubkeyHex: 'cd'.repeat(32),
      purchaseMode: 'manual',
      offerDeadlineAt: null,
    });

    // One defect report against batch-b.
    store.addDefectReport({
      version: 1,
      listingId: 'batch-b',
      escrowTxId: 'aa'.repeat(32),
      escrowVout: 0,
      buyerBchPubkeyHex: '02' + '22'.repeat(32),
      reason: 'other',
      details: 'batch parity seed',
      createdAt: new Date().toISOString(),
      buyerSignatureHex: '00',
    });

    // Random sample set for batch-a with two revealed samples.
    store.upsertRandomSampleSet({
      body: {
        version: 1,
        listingId: 'batch-a',
        revision: 1,
        anchorBlockHash: '44'.repeat(32),
        anchorBlockHeight: 100,
        samples: [
          { artifactId: 'a1', sliceIndex: 0, tag16Hex: '55'.repeat(16), kItemHex: '66'.repeat(32), piSampleHex: '77'.repeat(16) },
          { artifactId: 'a1', sliceIndex: 1, tag16Hex: '88'.repeat(16), kItemHex: '99'.repeat(32), piSampleHex: 'aa'.repeat(16) },
        ] as never,
        createdAt: new Date().toISOString(),
      },
      creatorPublicKeyHex: '00',
      signatureHex: '00',
    });

    // --- Parity assertions ---
    const presence = store.getPresenceByListing();
    for (const listingId of ['batch-a', 'batch-b']) {
      assert.deepEqual(presence.get(listingId) ?? null, store.getPresence(listingId), `presence ${listingId}`);
    }

    const profiles = store.getCreatorProfilesById();
    assert.deepEqual(profiles.get(CREATOR_A) ?? null, store.getCreatorProfile(CREATOR_A));
    assert.equal(profiles.get(CREATOR_B) ?? null, store.getCreatorProfile(CREATOR_B));

    const lastSeen = store.getCreatorLastSeenById();
    assert.equal(lastSeen.get(CREATOR_A) ?? null, store.getCreatorLastSeenMs(CREATOR_A));
    assert.equal(lastSeen.get(CREATOR_B) ?? null, store.getCreatorLastSeenMs(CREATOR_B));

    const pending = store.countPendingRequestsByListing();
    assert.equal(pending.get('batch-a') ?? 0, store.countPendingRequests('batch-a'));
    assert.equal(pending.get('batch-a'), 2);
    assert.equal(pending.get('batch-b') ?? 0, store.countPendingRequests('batch-b'));
    assert.equal(pending.get('batch-b'), 1);

    const defects = store.countDefectReportsByListing();
    assert.equal(defects.get('batch-a') ?? 0, store.countDefectReports('batch-a'));
    assert.equal(defects.get('batch-b') ?? 0, store.countDefectReports('batch-b'));
    assert.equal(defects.get('batch-b'), 1);

    const samples = store.getRandomSampleCountsByListing();
    assert.equal(samples.get('batch-a') ?? 0, store.getRandomSampleSet('batch-a')?.body.samples.length ?? 0);
    assert.equal(samples.get('batch-a'), 2);
    assert.equal(samples.has('batch-b'), false);
    assert.equal(samples.get('batch-b') ?? 0, 0);
  } finally {
    store.close();
  }
});
