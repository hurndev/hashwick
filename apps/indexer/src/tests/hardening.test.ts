import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SignedListing } from '@hashwick/protocol';
import { startIndexerServer, type RunningIndexer } from '../index.js';

const listingId = 'hardening-listing';
const creatorId = 'hwk1hardening';

async function createRequest(indexer: RunningIndexer): Promise<Response> {
  return fetch(`${indexer.baseUrl}/api/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      listingId,
      buyerKemPubkeyHex: 'ab'.repeat(32),
      purchaseMode: 'manual',
    }),
  });
}

test('purchase requests and blob uploads are rate limited per client', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-hardening-test-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Hardening Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
    requestRatePerMinute: 2,
    blobUploadRatePerMinute: 1,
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
    assert.equal((await createRequest(indexer)).status, 201);
    assert.equal((await createRequest(indexer)).status, 201);
    assert.equal((await createRequest(indexer)).status, 429);

    const blob = new Uint8Array([1, 2, 3]);
    const firstBlob = await fetch(`${indexer.baseUrl}/api/blobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: blob,
    });
    assert.equal(firstBlob.status, 201);
    const secondBlob = await fetch(`${indexer.baseUrl}/api/blobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: blob,
    });
    assert.equal(secondBlob.status, 429);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('stale unfunded requests expire without touching funded escrows', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-expiry-test-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Expiry Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
  });

  const created = indexer.store.createPurchaseRequest({
    requestId: 'stale-request',
    listingId,
    creatorId,
    buyerKemPubkeyHex: 'ab'.repeat(32),
    purchaseMode: 'manual',
    offerDeadlineAt: null,
  });
  const expired = indexer.store.expireStaleRequests(new Date(Date.now() + 1_000).toISOString());
  assert.equal(expired, 1);
  assert.equal(indexer.store.getPurchaseRequest(created.requestId)?.status, 'cancelled');

  const funded = indexer.store.createPurchaseRequest({
    requestId: 'funded-request',
    listingId,
    creatorId,
    buyerKemPubkeyHex: 'ab'.repeat(32),
    purchaseMode: 'manual',
    offerDeadlineAt: null,
  });
  indexer.store.attachSealedOffer(funded.requestId, 'offer', {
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
    refundTimeoutBlocks: 288,
  });
  indexer.store.expireStaleRequests(new Date(Date.now() + 1_000).toISOString());
  assert.equal(indexer.store.getPurchaseRequest(funded.requestId)?.status, 'funded');

  await indexer.close();
  rmSync(workDir, { recursive: true, force: true });
});
