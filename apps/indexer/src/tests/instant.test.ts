import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalHeartbeatBytes,
  INSTANT_OFFER_TIMEOUT_MS,
  INSTANT_REFUND_TIMEOUT_BLOCKS,
  pqCrypto,
  type PurchaseRequestRecord,
  type SellerHeartbeatBody,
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

test('per-client presence prevents browser dashboard offline notice from clearing daemon presence', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-presence-clients-'));
  const creator = await pqCrypto.generateIdentity();
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Multi-Client Presence Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
  });

  const targetListingId = 'multi-client-listing';
  indexer.store.upsertListing({
    listingId: targetListingId,
    creatorId: creator.creator_id,
    revision: 1,
    status: 'active',
    approvalStatus: 'approved',
    anchorTxId: 'aa'.repeat(32),
    feePaidSats: 0,
    listingSha256: 'bb'.repeat(32),
    signedListing: {
      body: { listingId: targetListingId, creatorId: creator.creator_id } as SignedListing['body'],
      creatorPublicKeyHex: creator.public_key_hex,
      signatureHex: '00',
    },
  });

  const postHeartbeat = async (clientId: string, offline: boolean) => {
    const body: SellerHeartbeatBody = {
      version: 1,
      creatorId: creator.creator_id,
      listingIds: [targetListingId],
      mode: 'instant',
      ...(offline ? { offline: true } : {}),
      clientId,
      timestampMs: Date.now(),
    };
    const { signature_hex } = await pqCrypto.sign(
      creator.public_key_hex,
      creator.secret_key_hex,
      canonicalHeartbeatBytes(body),
    );
    const res = await fetch(`${indexer.baseUrl}/api/seller/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        body,
        creatorPublicKeyHex: creator.public_key_hex,
        signatureHex: signature_hex,
      }),
    });
    assert.equal(res.status, 200);
  };

  const fetchLiveMode = async () => {
    const res = await fetch(`${indexer.baseUrl}/api/listings`);
    const data = (await res.json()) as {
      listings: Array<{ listingId: string; sellerOnline: boolean; liveFulfillmentMode: string }>;
    };
    return data.listings.find((l) => l.listingId === targetListingId)!;
  };

  try {
    await postHeartbeat('daemon-1', false);
    assert.equal((await fetchLiveMode()).liveFulfillmentMode, 'instant');

    await postHeartbeat('browser-1', false);
    assert.equal((await fetchLiveMode()).liveFulfillmentMode, 'instant');

    // Browser tab navigates away and sends offline:true -> daemon-1 keeps the listing Instant!
    await postHeartbeat('browser-1', true);
    const afterBrowserLeft = await fetchLiveMode();
    assert.equal(afterBrowserLeft.sellerOnline, true);
    assert.equal(afterBrowserLeft.liveFulfillmentMode, 'instant');

    // Daemon stops and sends offline:true -> listing immediately flips to Manual.
    await postHeartbeat('daemon-1', true);
    const afterDaemonStopped = await fetchLiveMode();
    assert.equal(afterDaemonStopped.sellerOnline, false);
    assert.equal(afterDaemonStopped.liveFulfillmentMode, 'manual');
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
