import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalDomainVerificationBytes,
  pqCrypto,
  type SignedDomainVerification,
  type SignedListing,
} from '@hashwick/protocol';
import { startIndexerServer, type RunningIndexer } from '../index.js';

test('public cover and preview blobs serve their signed MIME types', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-media-test-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Media Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
  });

  const coverBytes = new Uint8Array([1, 2, 3, 4]);
  const previewBytes = new Uint8Array([5, 6, 7, 8]);
  const cover = indexer.blobs.put(coverBytes);
  const preview = indexer.blobs.put(previewBytes);

  indexer.store.upsertListing({
    listingId: 'media-listing',
    creatorId: 'hwk1mediatest',
    revision: 1,
    status: 'active',
    approvalStatus: 'approved',
    anchorTxId: '00'.repeat(32),
    feePaidSats: 0,
    listingSha256: '11'.repeat(32),
    signedListing: {
      body: {
        listingId: 'media-listing',
        creatorId: 'hwk1mediatest',
        cover: {
          sha256: cover.sha256,
          sizeBytes: cover.sizeBytes,
          mimeType: 'image/webp',
          mirrors: [`${indexer.baseUrl}/blobs/${cover.sha256}`],
        },
        previews: [
          {
            title: 'Sample',
            source: {
              sha256: preview.sha256,
              sizeBytes: preview.sizeBytes,
              mimeType: 'audio/mpeg',
              mirrors: [`${indexer.baseUrl}/blobs/${preview.sha256}`],
            },
          },
        ],
      } as SignedListing['body'],
      creatorPublicKeyHex: '00',
      signatureHex: '00',
    },
  });

  try {
    const coverRes = await fetch(`${indexer.baseUrl}/blobs/${cover.sha256}`);
    assert.equal(coverRes.status, 200);
    assert.equal(coverRes.headers.get('content-type'), 'image/webp');
    assert.equal(coverRes.headers.get('content-disposition'), 'inline');

    const previewRes = await fetch(`${indexer.baseUrl}/blobs/${preview.sha256}`);
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers.get('content-type'), 'audio/mpeg');
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('creator domain verification checks live .well-known ML-DSA-65 attestation', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-domain-test-'));
  const indexer = await startIndexerServer({
    dbPath: ':memory:',
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Domain Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
    allowPrivateDomainVerification: true,
  });
  const identity = await pqCrypto.generateIdentity();
  const body = {
    version: 1 as const,
    creatorId: identity.creator_id,
    domain: 'creator.example',
  };
  const { signature_hex } = await pqCrypto.sign(
    identity.public_key_hex,
    identity.secret_key_hex,
    canonicalDomainVerificationBytes(body),
  );
  const attestation: SignedDomainVerification = {
    body,
    creatorPublicKeyHex: identity.public_key_hex,
    signatureHex: signature_hex,
  };

  indexer.store.upsertListing({
    listingId: 'domain-listing',
    creatorId: identity.creator_id,
    revision: 1,
    status: 'active',
    approvalStatus: 'approved',
    anchorTxId: '00'.repeat(32),
    feePaidSats: 0,
    listingSha256: '22'.repeat(32),
    signedListing: {
      body: {
        listingId: 'domain-listing',
        creatorId: identity.creator_id,
        verifiedDomain: 'creator.example',
      } as SignedListing['body'],
      creatorPublicKeyHex: identity.public_key_hex,
      signatureHex: '00',
    },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    assert.equal(url, 'https://creator.example/.well-known/hashwick.json');
    return new Response(JSON.stringify(attestation), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const res = await originalFetch(
      `${indexer.baseUrl}/api/creators/${encodeURIComponent(identity.creator_id)}/verify-domain`,
    );
    // The endpoint itself was requested through the real server URL, not the mock.
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      status: string;
      domain: string;
      message: string;
    };
    assert.equal(json.status, 'verified');
    assert.equal(json.domain, 'creator.example');
    assert.match(json.message, /Verified live/);
  } finally {
    globalThis.fetch = originalFetch;
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
