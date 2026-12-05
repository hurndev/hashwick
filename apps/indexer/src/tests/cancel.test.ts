import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PurchaseRequestRecord, SignedListing } from '@hashwick/protocol';
import { startIndexerServer, type RunningIndexer } from '../index.js';

const listingId = 'cancel-test-listing';
const creatorId = 'hwk1canceltest';

function cancelTokenHash(cancelToken: string): string {
  return createHash('sha256').update(cancelToken, 'utf8').digest('hex');
}

async function createRequest(
  indexer: RunningIndexer,
  cancelToken?: string,
): Promise<PurchaseRequestRecord> {
  const res = await fetch(`${indexer.baseUrl}/api/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      listingId,
      buyerKemPubkeyHex: 'ab'.repeat(32),
      ...(cancelToken ? { cancelTokenHash: cancelTokenHash(cancelToken) } : {}),
    }),
  });
  assert.equal(res.status, 201);
  const json = (await res.json()) as { request: PurchaseRequestRecord };
  return json.request;
}

async function cancelRequest(indexer: RunningIndexer, requestId: string, cancelToken: string) {
  return fetch(`${indexer.baseUrl}/api/requests/${requestId}/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cancelToken }),
  });
}

test('buyer cancellation requires its token and only works before funding', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-cancel-test-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Cancellation Test Indexer',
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
    const cancelToken = '22'.repeat(32);
    const request = await createRequest(indexer, cancelToken);

    const wrongTokenRes = await cancelRequest(indexer, request.requestId, '33'.repeat(32));
    assert.equal(wrongTokenRes.status, 403);
    assert.equal(indexer.store.getPurchaseRequest(request.requestId)?.status, 'requested');

    const cancelledRes = await cancelRequest(indexer, request.requestId, cancelToken);
    assert.equal(cancelledRes.status, 200);
    const cancelledJson = (await cancelledRes.json()) as { request: PurchaseRequestRecord };
    assert.equal(cancelledJson.request.status, 'cancelled');
    assert.equal(indexer.store.countPendingRequests(listingId), 0);

    const repeatRes = await cancelRequest(indexer, request.requestId, cancelToken);
    assert.equal(repeatRes.status, 409);

    const offered = await createRequest(indexer, cancelToken);
    indexer.store.attachSealedOffer(offered.requestId, 'offer-1', {
      kem_ciphertext_hex: '00',
      nonce_hex: '00',
      ciphertext_hex: '00',
    });
    assert.equal(indexer.store.getPurchaseRequest(offered.requestId)?.status, 'offered');
    const cancelOfferedRes = await cancelRequest(indexer, offered.requestId, cancelToken);
    assert.equal(cancelOfferedRes.status, 200);

    const funded = await createRequest(indexer, cancelToken);
    indexer.store.attachSealedOffer(funded.requestId, 'offer-2', {
      kem_ciphertext_hex: '00',
      nonce_hex: '00',
      ciphertext_hex: '00',
    });
    indexer.store.markRequestFunded(funded.requestId, {
      escrowAddress: 'bchtest:qpzw72zqs7ysy23q0q6qy9prmtxhg0fg5g9ugfex0f',
      escrowTxId: '44'.repeat(32),
      escrowVout: 0,
      buyerPubkeyHex: '02' + '11'.repeat(32),
      hashLockHex: '55'.repeat(32),
      amountSats: 2_000,
      refundTimeoutBlocks: 144,
    });
    const cancelFundedRes = await cancelRequest(indexer, funded.requestId, cancelToken);
    assert.equal(cancelFundedRes.status, 409);
    assert.equal(indexer.store.getPurchaseRequest(funded.requestId)?.status, 'funded');

    const legacyRequest = await createRequest(indexer);
    const legacyCancelRes = await cancelRequest(indexer, legacyRequest.requestId, cancelToken);
    assert.equal(legacyCancelRes.status, 403);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
