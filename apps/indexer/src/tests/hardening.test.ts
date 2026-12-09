import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockNetworkProvider } from 'cashscript';
import { secp256k1 } from '@noble/curves/secp256k1';
import {
  canonicalJson,
  canonicalListingBytes,
  pqCrypto,
  sha256Hex,
  type ListingBody,
  type PurchaseRequestRecord,
  type SignedListing,
} from '@hashwick/protocol';
import { buildAnchorTx, generateBchKeypair } from '@hashwick/contracts';
import { startIndexerServer, type RunningIndexer } from '../index.js';

const listingId = 'hardening-listing';
const creatorId = 'hwk1hardening';

class FailingMockNetworkProvider extends MockNetworkProvider {
  override async sendRawTransaction(_txHex: string): Promise<string> {
    throw new Error('broadcast failed');
  }
}

function sha256HexUtf8(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function upsertBasicListing(
  indexer: RunningIndexer,
  id = listingId,
  creator = creatorId,
  body: Partial<SignedListing['body']> = {},
  opts: {
    approvalStatus?: 'pending' | 'approved' | 'rejected';
    status?: 'active' | 'delisted';
    revision?: number;
  } = {},
): void {
  indexer.store.upsertListing({
    listingId: id,
    creatorId: creator,
    revision: opts.revision ?? 1,
    status: opts.status ?? 'active',
    approvalStatus: opts.approvalStatus ?? 'approved',
    anchorTxId: '00'.repeat(32),
    feePaidSats: 0,
    listingSha256: '11'.repeat(32),
    signedListing: {
      body: { listingId: id, creatorId: creator, ...body } as SignedListing['body'],
      creatorPublicKeyHex: '00',
      signatureHex: '00',
    },
  });
}

async function publishSignedListing(
  indexer: RunningIndexer,
  provider: MockNetworkProvider,
  funder: ReturnType<typeof generateBchKeypair>,
  creator: Awaited<ReturnType<typeof pqCrypto.generateIdentity>>,
  body: Partial<ListingBody> & { listingId: string; revision: number },
): Promise<Response> {
  const listingBody = {
    version: 1,
    status: 'active',
    creatorId: creator.creator_id,
    creatorName: 'Hardening Creator',
    priceSats: 0,
    isFreeRelease: true,
    archive: {
      sha256: 'ee'.repeat(32),
      sizeBytes: 1,
      mimeType: 'application/octet-stream',
      mirrors: [],
    },
    cover: null,
    previews: [],
    publishedAt: new Date().toISOString(),
    ...body,
  } as ListingBody;
  const { signature_hex } = await pqCrypto.sign(
    creator.public_key_hex,
    creator.secret_key_hex,
    canonicalListingBytes(listingBody),
  );
  const signedListing: SignedListing = {
    body: listingBody,
    creatorPublicKeyHex: creator.public_key_hex,
    signatureHex: signature_hex,
  };
  provider.addUtxo(funder.p2pkhAddress, {
    txid: sha256Hex(`anchor-${body.listingId}-${body.revision}`),
    vout: 0,
    satoshis: 100_000n,
  });
  const anchorTx = await buildAnchorTx({
    provider,
    sellerPrivateKey: funder.privateKey,
    sellerUtxos: await provider.getUtxos(funder.p2pkhAddress),
    changeAddress: funder.p2pkhAddress,
    anchor: {
      creatorIdPrefixHex: creator.creator_id_prefix_hex,
      listingSha256Hex: sha256Hex(canonicalJson(signedListing)),
    },
  }).send();
  return fetch(`${indexer.baseUrl}/api/listings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      signedListing,
      anchorTxHex: anchorTx.hex,
      anchorTxId: anchorTx.txid,
    }),
  });
}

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

async function createRequestWithCancelToken(
  indexer: RunningIndexer,
  cancelToken?: string,
): Promise<PurchaseRequestRecord> {
  const res = await fetch(`${indexer.baseUrl}/api/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      listingId,
      buyerKemPubkeyHex: 'ab'.repeat(32),
      purchaseMode: 'manual',
      ...(cancelToken ? { cancelTokenHash: sha256HexUtf8(cancelToken) } : {}),
    }),
  });
  assert.equal(res.status, 201);
  return ((await res.json()) as { request: PurchaseRequestRecord }).request;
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

test('cancelled never-funded rows are purged; funded ledger rows are never deleted', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-purge-test-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Purge Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
  });

  const unfunded = indexer.store.createPurchaseRequest({
    requestId: 'purge-me',
    listingId,
    creatorId,
    buyerKemPubkeyHex: 'ab'.repeat(32),
    purchaseMode: 'manual',
    offerDeadlineAt: null,
  });
  indexer.store.expireStaleRequests(new Date(Date.now() + 1_000).toISOString());
  assert.equal(indexer.store.getPurchaseRequest(unfunded.requestId)?.status, 'cancelled');

  // Funded escrow records are the ledger: refunded/claimed rows must survive every purge.
  const refunded = indexer.store.createPurchaseRequest({
    requestId: 'funded-refunded',
    listingId,
    creatorId,
    buyerKemPubkeyHex: 'ab'.repeat(32),
    purchaseMode: 'manual',
    offerDeadlineAt: null,
  });
  indexer.store.attachSealedOffer(refunded.requestId, 'offer', {
    kem_ciphertext_hex: '00',
    nonce_hex: '00',
    ciphertext_hex: '00',
  });
  indexer.store.markRequestFunded(refunded.requestId, {
    escrowAddress: 'bchtest:qpzw72zqs7ysy23q0q6qy9prmtxhg0fg5g9ugfex0f',
    escrowTxId: '44'.repeat(32),
    escrowVout: 0,
    buyerPubkeyHex: '02' + '11'.repeat(32),
    hashLockHex: '55'.repeat(32),
    amountSats: 2_000,
    refundTimeoutBlocks: 288,
  });
  indexer.store.markRequestRefunded(refunded.requestId);
  assert.equal(indexer.store.getPurchaseRequest(refunded.requestId)?.status, 'refunded');

  const purged = indexer.store.purgeCancelledUnfundedRequests(
    new Date(Date.now() + 1_000).toISOString(),
  );
  assert.equal(purged, 1);
  assert.equal(indexer.store.getPurchaseRequest(unfunded.requestId), null);
  assert.ok(indexer.store.getPurchaseRequest(refunded.requestId), 'funded rows survive');

  // A fresh cancellation is retained until the retention window elapses.
  const fresh = indexer.store.createPurchaseRequest({
    requestId: 'fresh-cancel',
    listingId,
    creatorId,
    buyerKemPubkeyHex: 'ab'.repeat(32),
    purchaseMode: 'manual',
    offerDeadlineAt: null,
  });
  indexer.store.expireStaleRequests(new Date(Date.now() + 1_000).toISOString());
  const purgedAgain = indexer.store.purgeCancelledUnfundedRequests(
    new Date(Date.now() - 60_000).toISOString(),
  );
  assert.equal(purgedAgain, 0);
  assert.ok(indexer.store.getPurchaseRequest(fresh.requestId), 'fresh rows are retained');

  await indexer.close();
  rmSync(workDir, { recursive: true, force: true });
});

test('blob responses force scriptable MIME types to safe opaque attachments', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-blob-xss-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Blob XSS Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
  });

  const svg = indexer.blobs.put(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
  const html = indexer.blobs.put(Buffer.from('<html><script>alert(1)</script></html>'));
  const png = indexer.blobs.put(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  // Uppercase plus parameters must be normalized before the allowlist check.
  const parameterizedPng = indexer.blobs.put(Buffer.from([0x89, 0x50, 0x4e, 0x48]));

  upsertBasicListing(indexer, 'xss-listing', 'hwk1xsstest', {
    cover: {
      sha256: svg.sha256,
      sizeBytes: svg.sizeBytes,
      mimeType: 'image/svg+xml',
      mirrors: [],
    },
    previews: [
      {
        title: 'HTML preview',
        source: {
          sha256: html.sha256,
          sizeBytes: html.sizeBytes,
          mimeType: 'text/html',
          mirrors: [],
        },
      },
      {
        title: 'PNG preview',
        source: {
          sha256: png.sha256,
          sizeBytes: png.sizeBytes,
          mimeType: 'image/png',
          mirrors: [],
        },
      },
      {
        title: 'Parameterized PNG',
        source: {
          sha256: parameterizedPng.sha256,
          sizeBytes: parameterizedPng.sizeBytes,
          mimeType: 'IMAGE/PNG; charset=binary',
          mirrors: [],
        },
      },
    ],
  } as Partial<SignedListing['body']>);

  try {
    for (const blob of [svg, html]) {
      const res = await fetch(`${indexer.baseUrl}/blobs/${blob.sha256}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'application/octet-stream');
      assert.equal(res.headers.get('content-disposition'), 'attachment');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(
        res.headers.get('content-security-policy'),
        "default-src 'none'; sandbox",
      );
    }

    for (const blob of [png, parameterizedPng]) {
      const res = await fetch(`${indexer.baseUrl}/blobs/${blob.sha256}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/png');
      assert.equal(res.headers.get('content-disposition'), 'inline');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(
        res.headers.get('content-security-policy'),
        "default-src 'none'; sandbox",
      );
    }
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('blob store rejects uploads beyond the configured total disk quota', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-blob-quota-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Blob Quota Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
    maxTotalBlobBytes: 5,
    blobUploadRatePerMinute: 100,
  });

  const upload = (bytes: number[]) =>
    fetch(`${indexer.baseUrl}/api/blobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Uint8Array.from(bytes),
    });

  try {
    assert.equal((await upload([1, 2, 3])).status, 201);
    // Re-uploading the same ciphertext is deduplicated and must not consume more quota.
    assert.equal((await upload([1, 2, 3])).status, 201);
    const overQuota = await upload([4, 5, 6]);
    assert.equal(overQuota.status, 507);
    assert.match(((await overQuota.json()) as { error: string }).error, /quota/i);
    assert.equal((await upload([7, 8])).status, 201);
    assert.equal((await upload([9])).status, 507);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('/fund and /refund require the buyer cancel token when the request stores one', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-cancel-auth-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Cancel Auth Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
  });
  upsertBasicListing(indexer);

  const cancelToken = 'ab'.repeat(32);
  const wrongToken = 'cd'.repeat(32);
  const fundBody = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      escrowAddress: 'bchtest:qpzw72zqs7ysy23q0q6qy9prmtxhg0fg5g9ugfex0f',
      escrowTxId: '44'.repeat(32),
      escrowVout: 0,
      buyerPubkeyHex: '02' + '11'.repeat(32),
      hashLockHex: '55'.repeat(32),
      amountSats: 2_000,
      refundTimeoutBlocks: 144,
      ...extra,
    });
  const post = (requestId: string, action: 'fund' | 'refund', body: string) =>
    fetch(`${indexer.baseUrl}/api/requests/${requestId}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });

  try {
    const request = await createRequestWithCancelToken(indexer, cancelToken);
    indexer.store.attachSealedOffer(request.requestId, 'offer-fund', {
      kem_ciphertext_hex: '00',
      nonce_hex: '00',
      ciphertext_hex: '00',
    });
    assert.equal((await post(request.requestId, 'fund', fundBody())).status, 403);
    assert.equal(
      (await post(request.requestId, 'fund', fundBody({ cancelToken: wrongToken }))).status,
      403,
    );
    const funded = await post(request.requestId, 'fund', fundBody({ cancelToken }));
    assert.equal(funded.status, 200);
    assert.equal(
      ((await funded.json()) as { request: PurchaseRequestRecord }).request.status,
      'funded',
    );

    assert.equal((await post(request.requestId, 'refund', '{}')).status, 403);
    assert.equal(
      (await post(request.requestId, 'refund', JSON.stringify({ cancelToken: wrongToken })))
        .status,
      403,
    );
    const refunded = await post(
      request.requestId,
      'refund',
      JSON.stringify({ refundTxId: '66'.repeat(32), cancelToken }),
    );
    assert.equal(refunded.status, 200);
    assert.equal(
      ((await refunded.json()) as { request: PurchaseRequestRecord }).request.status,
      'refunded',
    );

    // Legacy/tokenless requests stay fully usable.
    const legacy = await createRequestWithCancelToken(indexer);
    indexer.store.attachSealedOffer(legacy.requestId, 'offer-legacy', {
      kem_ciphertext_hex: '00',
      nonce_hex: '00',
      ciphertext_hex: '00',
    });
    assert.equal((await post(legacy.requestId, 'fund', fundBody())).status, 200);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('/waiting-confirm requires a fresh creator ML-DSA-65 signature', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-waiting-confirm-auth-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Waiting Confirm Auth Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
  });

  const creator = await pqCrypto.generateIdentity();
  const attacker = await pqCrypto.generateIdentity();
  upsertBasicListing(indexer, 'waiting-confirm-listing', creator.creator_id);
  const request = indexer.store.createPurchaseRequest({
    requestId: 'waiting-confirm-request',
    listingId: 'waiting-confirm-listing',
    creatorId: creator.creator_id,
    buyerKemPubkeyHex: 'ab'.repeat(32),
    purchaseMode: 'manual',
    offerDeadlineAt: null,
  });
  indexer.store.attachSealedOffer(request.requestId, 'waiting-confirm-offer', {
    kem_ciphertext_hex: '00',
    nonce_hex: '00',
    ciphertext_hex: '00',
  });
  indexer.store.markRequestFunded(request.requestId, {
    escrowAddress: 'bchtest:qpzw72zqs7ysy23q0q6qy9prmtxhg0fg5g9ugfex0f',
    escrowTxId: '44'.repeat(32),
    escrowVout: 0,
    buyerPubkeyHex: '02' + '11'.repeat(32),
    hashLockHex: '55'.repeat(32),
    amountSats: 2_000,
    refundTimeoutBlocks: 144,
  });

  const note = 'Waiting for 1 BCH block confirmation.';
  const signedPayload = async (
    identity: { public_key_hex: string; secret_key_hex: string },
    timestampMs: number,
    noteText: string,
  ) => {
    const { signature_hex } = await pqCrypto.sign(
      identity.public_key_hex,
      identity.secret_key_hex,
      Buffer.from(
        `hashwick:waiting-confirm:v1:${request.requestId}:${timestampMs}:${noteText}`,
        'utf8',
      ),
    );
    return {
      statusNote: noteText,
      creatorPublicKeyHex: identity.public_key_hex,
      signatureHex: signature_hex,
      timestampMs,
    };
  };
  const post = (body: unknown) =>
    fetch(`${indexer.baseUrl}/api/requests/${request.requestId}/waiting-confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  try {
    assert.equal((await post({})).status, 403);
    assert.equal(
      (await post(await signedPayload(attacker, Date.now(), note))).status,
      403,
    );
    assert.equal(
      (await post(await signedPayload(creator, Date.now() - 200_000, note))).status,
      403,
    );
    const valid = await post(await signedPayload(creator, Date.now(), note));
    assert.equal(valid.status, 200);
    const json = (await valid.json()) as { request: PurchaseRequestRecord };
    assert.equal(json.request.status, 'waiting_confirm');
    assert.equal(json.request.statusNote, note);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('POST /api/listings rejects anchors that are neither on-chain nor broadcastable', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-anchor-verify-'));
  const creator = await pqCrypto.generateIdentity();
  const funder = generateBchKeypair('chipnet');
  const body = {
    version: 1,
    listingId: 'anchor-verify-listing',
    revision: 1,
    status: 'active',
    creatorId: creator.creator_id,
    creatorName: 'Anchor Verification',
    priceSats: 0,
  } as SignedListing['body'];
  const { signature_hex } = await pqCrypto.sign(
    creator.public_key_hex,
    creator.secret_key_hex,
    canonicalListingBytes(body),
  );
  const signedListing: SignedListing = {
    body,
    creatorPublicKeyHex: creator.public_key_hex,
    signatureHex: signature_hex,
  };

  const buildProvider = new MockNetworkProvider();
  buildProvider.addUtxo(funder.p2pkhAddress, {
    txid: 'aa'.repeat(32),
    vout: 0,
    satoshis: 100_000n,
  });
  const anchorHex = await buildAnchorTx({
    provider: buildProvider,
    sellerPrivateKey: funder.privateKey,
    sellerUtxos: await buildProvider.getUtxos(funder.p2pkhAddress),
    changeAddress: funder.p2pkhAddress,
    anchor: {
      creatorIdPrefixHex: creator.creator_id_prefix_hex,
      listingSha256Hex: sha256Hex(canonicalJson(signedListing)),
    },
  }).build();

  const failingProvider = new FailingMockNetworkProvider();
  const rejectingIndexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'reject-blobs'),
    network: 'chipnet',
    name: 'Anchor Reject Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
    provider: failingProvider,
  });
  try {
    const rejected = await fetch(`${rejectingIndexer.baseUrl}/api/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ signedListing, anchorTxHex: anchorHex }),
    });
    assert.equal(rejected.status, 400);
    assert.match(
      ((await rejected.json()) as { error: string }).error,
      /could not be verified\/broadcast on-chain/,
    );

    const malformed = await fetch(`${rejectingIndexer.baseUrl}/api/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ signedListing, anchorTxHex: 'deadbeef' }),
    });
    assert.equal(malformed.status, 400);
    assert.match(((await malformed.json()) as { error: string }).error, /Invalid anchorTxHex/);
  } finally {
    await rejectingIndexer.close();
  }

  // A provider that can still broadcast the not-yet-relayed transaction accepts the listing.
  const acceptingProvider = new MockNetworkProvider();
  acceptingProvider.addUtxo(funder.p2pkhAddress, {
    txid: 'aa'.repeat(32),
    vout: 0,
    satoshis: 100_000n,
  });
  const acceptingIndexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'accept-blobs'),
    network: 'chipnet',
    name: 'Anchor Accept Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
    provider: acceptingProvider,
  });
  try {
    const accepted = await fetch(`${acceptingIndexer.baseUrl}/api/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ signedListing, anchorTxHex: anchorHex }),
    });
    assert.equal(accepted.status, 201);
  } finally {
    await acceptingIndexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('public blob reads are gated to approved active listings; admins may inspect pending blobs', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-blob-gating-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Blob Gating Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: true,
    adminToken: 'admin-token',
  });

  try {
    const unreferenced = indexer.blobs.put(Buffer.from('unreferenced blob'));
    const pending = indexer.blobs.put(Buffer.from('pending cover'));
    const rejected = indexer.blobs.put(Buffer.from('rejected cover'));
    const approved = indexer.blobs.put(Buffer.from('approved cover'));

    const cover = (blob: { sha256: string; sizeBytes: number }) => ({
      sha256: blob.sha256,
      sizeBytes: blob.sizeBytes,
      mimeType: 'image/png',
      mirrors: [],
    });

    upsertBasicListing(
      indexer,
      'pending-blob-listing',
      'hwk1pendingblob',
      { cover: cover(pending) },
      { approvalStatus: 'pending' },
    );
    upsertBasicListing(
      indexer,
      'rejected-blob-listing',
      'hwk1rejectedblob',
      { cover: cover(rejected) },
      { approvalStatus: 'rejected' },
    );
    upsertBasicListing(
      indexer,
      'approved-blob-listing',
      'hwk1approvedblob',
      { cover: cover(approved) },
      { approvalStatus: 'approved' },
    );

    const getBlob = (sha256: string, headers?: Record<string, string>) =>
      fetch(`${indexer.baseUrl}/blobs/${sha256}`, { headers });

    assert.equal((await getBlob(unreferenced.sha256)).status, 404);
    assert.equal((await getBlob(pending.sha256)).status, 404);
    assert.equal((await getBlob(rejected.sha256)).status, 404);
    assert.equal((await getBlob(approved.sha256)).status, 200);

    const adminPending = await getBlob(pending.sha256, { 'x-admin-token': 'admin-token' });
    assert.equal(adminPending.status, 200);
    assert.equal(await adminPending.text(), 'pending cover');

    const headPending = await fetch(`${indexer.baseUrl}/blobs/${pending.sha256}`, {
      method: 'HEAD',
    });
    assert.equal(headPending.status, 404);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('rejecting a listing purges exclusive blobs, keeps shared blobs, and the reaper removes stale orphans', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-blob-purge-'));
  const blobDir = join(workDir, 'blobs');
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir,
    network: 'chipnet',
    name: 'Blob Purge Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'admin-token',
  });

  try {
    const exclusive = indexer.blobs.put(Buffer.from('exclusive blob'));
    const shared = indexer.blobs.put(Buffer.from('shared blob'));
    const cover = (blob: { sha256: string; sizeBytes: number }) => ({
      sha256: blob.sha256,
      sizeBytes: blob.sizeBytes,
      mimeType: 'image/png',
      mirrors: [],
    });

    upsertBasicListing(indexer, 'purge-listing', 'hwk1purge', {
      cover: cover(exclusive),
      previews: [{ title: 'Shared preview', source: cover(shared) }],
    });
    upsertBasicListing(indexer, 'shared-listing', 'hwk1shared', {
      cover: cover(shared),
    });

    const moderate = await fetch(
      `${indexer.baseUrl}/api/admin/listings/purge-listing/moderate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-admin-token': 'admin-token' },
        body: JSON.stringify({ approvalStatus: 'rejected' }),
      },
    );
    assert.equal(moderate.status, 200);
    const moderated = (await moderate.json()) as { purgedBlobCount: number };
    assert.equal(moderated.purgedBlobCount, 1);
    assert.equal(indexer.blobs.get(exclusive.sha256), null);
    assert.ok(indexer.blobs.get(shared.sha256), 'shared blob must survive rejection');

    // A stale, unreferenced blob is reaped; a fresh unreferenced blob is retained.
    const stale = indexer.blobs.put(Buffer.from('stale orphan'));
    const fresh = indexer.blobs.put(Buffer.from('fresh orphan'));
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(blobDir, stale.sha256), past, past);

    const removed = indexer.blobs.pruneOrphans(
      indexer.store.getAllReferencedBlobHashes(),
      10_000,
    );
    assert.equal(removed, 1);
    assert.equal(indexer.blobs.get(stale.sha256), null);
    assert.ok(indexer.blobs.get(fresh.sha256), 'fresh orphan must not be reaped yet');
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('approved revisions reset to pending when approval is required, while delisting keeps approval', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-revision-approval-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Revision Approval Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: true,
    adminToken: 'admin-token',
  });
  const anchorProvider = new MockNetworkProvider();
  const creator = await pqCrypto.generateIdentity();
  const funder = generateBchKeypair('chipnet');

  const moderate = (listingId: string, approvalStatus: string) =>
    fetch(`${indexer.baseUrl}/api/admin/listings/${listingId}/moderate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-token': 'admin-token' },
      body: JSON.stringify({ approvalStatus }),
    });

  try {
    const rev1 = await publishSignedListing(indexer, anchorProvider, funder, creator, {
      listingId: 'revision-approval-listing',
      revision: 1,
      title: 'Revision one',
    });
    assert.equal(rev1.status, 201);
    const rev1Json = (await rev1.json()) as { listing: { approvalStatus: string } };
    assert.equal(rev1Json.listing.approvalStatus, 'pending');

    assert.equal((await moderate('revision-approval-listing', 'approved')).status, 200);

    const rev2 = await publishSignedListing(indexer, anchorProvider, funder, creator, {
      listingId: 'revision-approval-listing',
      revision: 2,
      title: 'Revision two',
    });
    assert.equal(rev2.status, 201);
    const rev2Json = (await rev2.json()) as { listing: { approvalStatus: string } };
    assert.equal(rev2Json.listing.approvalStatus, 'pending');

    assert.equal((await moderate('revision-approval-listing', 'approved')).status, 200);

    const delisted = await publishSignedListing(indexer, anchorProvider, funder, creator, {
      listingId: 'revision-approval-listing',
      revision: 3,
      status: 'delisted',
      title: 'Revision three',
    });
    assert.equal(delisted.status, 201);
    const delistedJson = (await delisted.json()) as { listing: { approvalStatus: string } };
    assert.equal(delistedJson.listing.approvalStatus, 'approved');
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('purchase requests reject pending, rejected, and delisted listings', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-request-gating-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Request Gating Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'admin-token',
  });

  const request = (listingId: string) =>
    fetch(`${indexer.baseUrl}/api/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ listingId, buyerKemPubkeyHex: 'ab'.repeat(32) }),
    });

  try {
    upsertBasicListing(indexer, 'pending-request-listing', 'hwk1pendingreq', {}, {
      approvalStatus: 'pending',
    });
    upsertBasicListing(indexer, 'rejected-request-listing', 'hwk1rejectedreq', {}, {
      approvalStatus: 'rejected',
    });
    upsertBasicListing(indexer, 'delisted-request-listing', 'hwk1delistedreq', {}, {
      approvalStatus: 'approved',
      status: 'delisted',
    });
    upsertBasicListing(indexer, 'active-request-listing', 'hwk1activereq', {
      priceSats: 5_000,
    });

    for (const id of [
      'pending-request-listing',
      'rejected-request-listing',
      'delisted-request-listing',
    ]) {
      const res = await request(id);
      assert.equal(res.status, 403);
      assert.equal(
        ((await res.json()) as { error: string }).error,
        'Listing is not currently available for purchase',
      );
    }

    assert.equal((await request('active-request-listing')).status, 201);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('banning a creator rejects and purges listings, blocks publishing, and unban restores publishing', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-creator-ban-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Creator Ban Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'admin-token',
  });
  const anchorProvider = new MockNetworkProvider();
  const creator = await pqCrypto.generateIdentity();
  const funder = generateBchKeypair('chipnet');
  const creatorPath = encodeURIComponent(creator.creator_id);

  try {
    const coverBlob = indexer.blobs.put(Buffer.from('banned cover'));
    const first = await publishSignedListing(indexer, anchorProvider, funder, creator, {
      listingId: 'ban-target-listing',
      revision: 1,
      cover: {
        sha256: coverBlob.sha256,
        sizeBytes: coverBlob.sizeBytes,
        mimeType: 'image/png',
        mirrors: [],
      },
    });
    assert.equal(first.status, 201);
    assert.ok(indexer.store.getListing('ban-target-listing'));

    const banRes = await fetch(
      `${indexer.baseUrl}/api/admin/creators/${creatorPath}/ban`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-admin-token': 'admin-token' },
        body: JSON.stringify({ reason: 'Fraudulent listings' }),
      },
    );
    assert.equal(banRes.status, 200);
    const banJson = (await banRes.json()) as {
      banned: boolean;
      rejectedListings: number;
      purgedBlobCount: number;
    };
    assert.equal(banJson.banned, true);
    assert.equal(banJson.rejectedListings, 1);
    assert.equal(banJson.purgedBlobCount, 1);
    assert.equal(
      indexer.store.getListing('ban-target-listing')?.approvalStatus,
      'rejected',
    );
    assert.equal(indexer.blobs.get(coverBlob.sha256), null);

    const blocked = await publishSignedListing(indexer, anchorProvider, funder, creator, {
      listingId: 'ban-blocked-listing',
      revision: 1,
    });
    assert.equal(blocked.status, 403);
    assert.equal(
      ((await blocked.json()) as { error: string }).error,
      'Creator is banned on this storefront',
    );

    const listed = await fetch(`${indexer.baseUrl}/api/admin/banned-creators`, {
      headers: { 'x-admin-token': 'admin-token' },
    });
    assert.equal(listed.status, 200);
    const bannedCreators = ((await listed.json()) as {
      bannedCreators: Array<{ creatorId: string }>;
    }).bannedCreators;
    assert.ok(bannedCreators.some((entry) => entry.creatorId === creator.creator_id));

    const unbanRes = await fetch(
      `${indexer.baseUrl}/api/admin/creators/${creatorPath}/unban`,
      { method: 'POST', headers: { 'x-admin-token': 'admin-token' } },
    );
    assert.equal(unbanRes.status, 200);
    assert.equal(indexer.store.isCreatorBanned(creator.creator_id), false);

    const allowed = await publishSignedListing(indexer, anchorProvider, funder, creator, {
      listingId: 'ban-allowed-listing',
      revision: 1,
    });
    assert.equal(allowed.status, 201);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('SSE connections are capped per IP and slots are released on close', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-sse-cap-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'SSE Cap Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'admin-token',
    maxSsePerIp: 2,
    maxSseTotal: 10,
  });
  const url = `${indexer.baseUrl}/api/seller/events?creatorId=hwk1sse`;
  const controllers: AbortController[] = [];

  try {
    for (let i = 0; i < 2; i++) {
      const controller = new AbortController();
      controllers.push(controller);
      const res = await fetch(url, { signal: controller.signal });
      assert.equal(res.status, 200);
    }

    const overCap = await fetch(url);
    assert.equal(overCap.status, 429);

    for (const controller of controllers) controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 150));

    const reopened = new AbortController();
    controllers.push(reopened);
    const reopenedRes = await fetch(url, { signal: reopened.signal });
    assert.equal(reopenedRes.status, 200);
  } finally {
    for (const controller of controllers) controller.abort();
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('chain helpers and domain verification are rate limited, with a short-lived domain cache', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-outbound-limits-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Outbound Limits Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'admin-token',
    chainRatePerMinute: 2,
    domainVerifyRatePerMinute: 3,
    resolveDomainTxt: async () => [],
  });

  try {
    assert.equal((await fetch(`${indexer.baseUrl}/api/chain/status`)).status, 503);
    assert.equal((await fetch(`${indexer.baseUrl}/api/chain/status`)).status, 503);
    assert.equal((await fetch(`${indexer.baseUrl}/api/chain/status`)).status, 429);

    upsertBasicListing(indexer, 'domain-cache-listing', 'hwk1domaincache', {
      verifiedDomain: 'hashwick-domain-cache.invalid',
    });
    const verify = () =>
      fetch(`${indexer.baseUrl}/api/creators/hwk1domaincache/verify-domain`);

    const first = await verify();
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as { checkedAt: string };

    await new Promise((resolve) => setTimeout(resolve, 25));
    const second = await verify();
    assert.equal(second.status, 200);
    const secondBody = (await second.json()) as { checkedAt: string };
    assert.deepEqual(secondBody, firstBody, 'second check must be served from the 5-minute cache');

    assert.equal((await verify()).status, 200);
    assert.equal((await verify()).status, 429);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('defect reports reject an escrowTxId that does not exist on-chain when a provider is configured', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-report-escrow-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Report Escrow Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'admin-token',
    provider: new MockNetworkProvider(),
  });
  const buyer = generateBchKeypair('chipnet');
  const createdAt = new Date().toISOString();
  const details = 'Buyer says the archive is corrupted.';

  try {
    upsertBasicListing(indexer, 'report-escrow-listing', 'hwk1reportescrow', {
      sellerBchPubkeyHex: '02' + '11'.repeat(32),
      priceSats: 5_000,
    });

    const escrowTxId = '77'.repeat(32);
    const payload = `report-escrow-listing|${escrowTxId}|0|corrupted_archive|${details}|${createdAt}`;
    const signatureHex = Buffer.from(
      secp256k1
        .sign(
          createHash('sha256').update(payload, 'utf8').digest(),
          buyer.privateKey,
          { lowS: true },
        )
        .toCompactRawBytes(),
    ).toString('hex');

    const res = await fetch(`${indexer.baseUrl}/api/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        listingId: 'report-escrow-listing',
        escrowTxId,
        escrowVout: 0,
        buyerBchPubkeyHex: buyer.publicKeyHex,
        reason: 'corrupted_archive',
        details,
        createdAt,
        buyerSignatureHex: signatureHex,
      }),
    });
    assert.equal(res.status, 400);
    assert.match(
      ((await res.json()) as { error: string }).error,
      /escrowTxId does not exist/,
    );
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('BCH broadcast treats already-known tx as success, find-anchor locates on-chain HWK1 tx, and POST /api/listings accepts anchorTxId', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-anchor-recovery-'));
  const seller = await pqCrypto.generateIdentity();
  const sellerBch = generateBchKeypair('chipnet');
  const provider = new MockNetworkProvider();
  provider.addUtxo(sellerBch.p2pkhAddress, {
    txid: '11'.repeat(32),
    vout: 0,
    satoshis: 100_000n,
  });

  const body: ListingBody = {
    version: 1,
    listingId: 'recovered-anchor-listing',
    revision: 1,
    status: 'active',
    creatorId: seller.creator_id,
    creatorName: 'Recovered Seller',
    verifiedDomain: null,
    sellerBchPubkeyHex: sellerBch.publicKeyHex,
    payoutAddress: sellerBch.p2pkhAddress,
    title: 'Recovered Revision',
    subtitle: 'Anchor recovery test',
    description: 'Verifies already-known broadcast and on-chain anchor fallback',
    category: 'Software',
    formatSummary: 'ZIP',
    contents: ['release.zip'],
    priceSats: 2_000,
    fulfillment: {
      mode: 'instant',
      typicalWaitLabel: '~5 seconds',
      refundTimeoutBlocks: 2,
      daemonEndpoint: null,
    },
    masterKeyCommitment: 'aa'.repeat(32),
    archive: {
      sha256: 'bb'.repeat(32),
      sizeBytes: 128,
      mimeType: 'application/octet-stream',
      mirrors: [],
    },
    cover: null,
    previews: [],
    publishedAt: new Date().toISOString(),
  };
  const { signature_hex } = await pqCrypto.sign(
    seller.public_key_hex,
    seller.secret_key_hex,
    canonicalListingBytes(body),
  );
  const signedListing: SignedListing = {
    body,
    creatorPublicKeyHex: seller.public_key_hex,
    signatureHex: signature_hex,
  };
  const listingSha256 = sha256Hex(canonicalJson(signedListing));

  const anchorTx = await buildAnchorTx({
    provider,
    sellerPrivateKey: sellerBch.privateKey,
    sellerUtxos: await provider.getUtxos(sellerBch.p2pkhAddress),
    changeAddress: sellerBch.p2pkhAddress,
    anchor: {
      creatorIdPrefixHex: seller.creator_id_prefix_hex,
      listingSha256Hex: listingSha256,
    },
  }).send();
  const broadcastTxid = anchorTx.txid;

  // Wrap provider so a duplicate sendRawTransaction throws txn-already-known like Fulcrum/bitcoind
  const dupProvider = Object.assign(Object.create(Object.getPrototypeOf(provider)), provider, {
    sendRawTransaction: async (_txHex: string) => {
      throw new Error('sendrawtransaction RPC error: {"code":-27,"message":"txn-already-known"}');
    },
  }) as MockNetworkProvider;

  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Anchor Recovery Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
    provider: dupProvider,
  });

  try {
    // 1. Duplicate broadcast returns 200 with alreadyBroadcast:true instead of 500
    const dupRes = await fetch(`${indexer.baseUrl}/api/chain/broadcast`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rawTxHex: anchorTx.hex }),
    });
    assert.equal(dupRes.status, 200);
    const dupJson = (await dupRes.json()) as { txid: string; alreadyBroadcast?: boolean };
    assert.equal(dupJson.txid, broadcastTxid);
    assert.equal(dupJson.alreadyBroadcast, true);

    // 2. /api/chain/find-anchor locates the broadcast HWK1 anchor via the change UTXO
    const findRes = await fetch(`${indexer.baseUrl}/api/chain/find-anchor`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        addresses: [sellerBch.p2pkhAddress],
        listingSha256Hex: listingSha256,
        excludeTxids: ['11'.repeat(32)],
      }),
    });
    assert.equal(findRes.status, 200);
    const findJson = (await findRes.json()) as {
      found: boolean;
      txid?: string;
      rawTxHex?: string;
    };
    assert.equal(findJson.found, true);
    assert.equal(findJson.txid, broadcastTxid);
    assert.equal(findJson.rawTxHex, anchorTx.hex);

    // 3. POST /api/listings succeeds with anchorTxId alone (resolving raw tx via provider)
    const submitRes = await fetch(`${indexer.baseUrl}/api/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ signedListing, anchorTxId: broadcastTxid }),
    });
    assert.equal(submitRes.status, 201);
    const submitJson = (await submitRes.json()) as {
      listing: { listingId: string; anchorTxId: string };
    };
    assert.equal(submitJson.listing.listingId, 'recovered-anchor-listing');
    assert.equal(submitJson.listing.anchorTxId, broadcastTxid);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
