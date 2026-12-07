import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  pqCrypto,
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

test('creator domain verification checks the DNS TXT challenge', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-domain-test-'));
  const identity = await pqCrypto.generateIdentity();
  const creatorId = identity.creator_id;
  const txtByDomain = new Map<string, string[]>();
  const resolverCalls: string[] = [];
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
    resolveDomainTxt: async (name) => {
      resolverCalls.push(name);
      return txtByDomain.get(name) ?? [];
    },
  });

  indexer.store.upsertListing({
    listingId: 'domain-listing',
    creatorId,
    revision: 1,
    status: 'active',
    approvalStatus: 'approved',
    anchorTxId: '00'.repeat(32),
    feePaidSats: 0,
    listingSha256: '22'.repeat(32),
    signedListing: {
      body: {
        listingId: 'domain-listing',
        creatorId,
        verifiedDomain: 'creator.example',
      } as SignedListing['body'],
      creatorPublicKeyHex: identity.public_key_hex,
      signatureHex: '00',
    },
  });

  const verify = (query = '') =>
    fetch(`${indexer.baseUrl}/api/creators/${encodeURIComponent(creatorId)}/verify-domain${query}`);

  try {
    txtByDomain.set('_hashwick.creator.example', [`hashwick-verify=${creatorId}`]);
    const verifiedRes = await verify();
    assert.equal(verifiedRes.status, 200);
    const verified = (await verifiedRes.json()) as {
      status: string;
      domain: string;
      message: string;
    };
    assert.equal(verified.status, 'verified');
    assert.equal(verified.domain, 'creator.example');
    assert.match(verified.message, /DNS TXT/);
    assert.equal(resolverCalls.length, 1);

    // The 5-minute cache must not re-resolve.
    const cachedRes = await verify();
    assert.equal(cachedRes.status, 200);
    assert.deepEqual(await cachedRes.json(), verified);
    assert.equal(resolverCalls.length, 1);

    // refresh=1 bypasses the cache; a wrong token is reported as invalid.
    txtByDomain.set('_hashwick.creator.example', ['hashwick-verify=someone-else']);
    const invalidRes = await verify('?refresh=1');
    const invalid = (await invalidRes.json()) as { status: string; message: string };
    assert.equal(invalid.status, 'invalid');
    assert.match(invalid.message, /No matching TXT record/);

    // Sellers can check a domain before publishing a listing that claims it.
    txtByDomain.set('_hashwick.new.example', [`hashwick-verify=${creatorId}`]);
    const preRes = await verify('?domain=new.example&refresh=1');
    const pre = (await preRes.json()) as { status: string; domain: string };
    assert.equal(pre.status, 'verified');
    assert.equal(pre.domain, 'new.example');

    assert.equal((await verify('?domain=not_a_domain')).status, 400);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
