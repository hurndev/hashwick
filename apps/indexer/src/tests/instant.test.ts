import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  INSTANT_OFFER_TIMEOUT_MS,
  INSTANT_REFUND_TIMEOUT_BLOCKS,
  type PurchaseRequestRecord,
  type SignedListing,
} from '@hashwick/protocol';
import { startIndexerServer, type RunningIndexer } from '../index.js';

const listingId = 'instant-test-listing';
const creatorId = 'hwk1instanttest';

function cancelTokenHash(cancelToken: string): string {
  return createHash('sha256').update(cancelToken, 'utf8').digest('hex');
}

async function createRequest(
  indexer: RunningIndexer,
  mode: 'instant' | 'manual',
): Promise<Response> {
  return fetch(`${indexer.baseUrl}/api/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      listingId,
      buyerKemPubkeyHex: 'ab'.repeat(32),
      cancelTokenHash: cancelTokenHash('22'.repeat(32)),
      purchaseMode: mode,
    }),
  });
}

test('instant requests require live presence and enforce their short refund term', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-instant-test-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Instant Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
  });

  indexer.store.upsertListing({
    listingId,
    creatorId,
    revision: 1,
    status: 'active',
    approvalStatus: 'approved',
    anchorTxId: '00'.repeat(32),
    feePaidSats: 0,
    listingSha256: '11'.repeat(32),
    signedListing: {
      body: { listingId, creatorId } as SignedListing['body'],
      creatorPublicKeyHex: '00',
      signatureHex: '00',
    },
  });

  try {
    const offlineRes = await createRequest(indexer, 'instant');
    assert.equal(offlineRes.status, 409);
    assert.match(
      ((await offlineRes.json()) as { error: string }).error,
      /no BCH was sent/i,
    );

    indexer.store.recordPresence(creatorId, [listingId], 'instant', Date.now());
    const before = Date.now();
    const instantRes = await createRequest(indexer, 'instant');
    assert.equal(instantRes.status, 201);
    const instant = ((await instantRes.json()) as { request: PurchaseRequestRecord }).request;
    assert.equal(instant.purchaseMode, 'instant');
    assert.ok(instant.offerDeadlineAt);
    const deadlineMs = Date.parse(instant.offerDeadlineAt!);
    assert.ok(deadlineMs >= before + INSTANT_OFFER_TIMEOUT_MS - 1_000);
    assert.ok(deadlineMs <= Date.now() + INSTANT_OFFER_TIMEOUT_MS + 1_000);

    indexer.store.attachSealedOffer(instant.requestId, 'instant-offer', {
      kem_ciphertext_hex: '00',
      nonce_hex: '00',
      ciphertext_hex: '00',
    });
    const wrongTermRes = await fetch(
      `${indexer.baseUrl}/api/requests/${instant.requestId}/fund`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          escrowAddress: 'bchtest:qpzw72zqs7ysy23q0q6qy9prmtxhg0fg5g9ugfex0f',
          escrowTxId: '44'.repeat(32),
          escrowVout: 0,
          buyerPubkeyHex: '02' + '11'.repeat(32),
          hashLockHex: '55'.repeat(32),
          amountSats: 2_000,
          refundTimeoutBlocks: 144,
          cancelToken: '22'.repeat(32),
        }),
      },
    );
    assert.equal(wrongTermRes.status, 400);

    const validTermRes = await fetch(
      `${indexer.baseUrl}/api/requests/${instant.requestId}/fund`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          escrowAddress: 'bchtest:qpzw72zqs7ysy23q0q6qy9prmtxhg0fg5g9ugfex0f',
          escrowTxId: '44'.repeat(32),
          escrowVout: 0,
          buyerPubkeyHex: '02' + '11'.repeat(32),
          hashLockHex: '55'.repeat(32),
          amountSats: 2_000,
          refundTimeoutBlocks: INSTANT_REFUND_TIMEOUT_BLOCKS,
          cancelToken: '22'.repeat(32),
        }),
      },
    );
    assert.equal(validTermRes.status, 200);

    const manualRes = await createRequest(indexer, 'manual');
    assert.equal(manualRes.status, 201);
    const manual = ((await manualRes.json()) as { request: PurchaseRequestRecord }).request;
    assert.equal(manual.purchaseMode, 'manual');
    assert.equal(manual.offerDeadlineAt, null);

    // Abandoned Instant requests must expire without touching funded escrows or Manual requests.
    const abandonedRes = await createRequest(indexer, 'instant');
    assert.equal(abandonedRes.status, 201);
    const abandoned = ((await abandonedRes.json()) as { request: PurchaseRequestRecord }).request;
    const expired = indexer.store.expireExpiredInstantRequests(-60_000);
    assert.ok(expired >= 1);
    assert.equal(indexer.store.getPurchaseRequest(abandoned.requestId)?.status, 'cancelled');
    assert.equal(indexer.store.getPurchaseRequest(instant.requestId)?.status, 'funded');
    assert.equal(indexer.store.getPurchaseRequest(manual.requestId)?.status, 'requested');
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
