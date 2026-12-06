import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startIndexerServer } from '../server.js';

test('Phase 1.5: blind encrypted buyer library sync stores opaque ciphertext and enforces authToken', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-libsync-'));
  let indexer: Awaited<ReturnType<typeof startIndexerServer>> | null = null;
  try {
    indexer = await startIndexerServer({
      dbPath: join(workDir, 'indexer.sqlite'),
      blobDir: join(workDir, 'blobs'),
      network: 'chipnet',
      name: 'Blind Sync Storefront',
      policy: 'free',
      feeAddress: null,
      minFeeSats: 0,
      approvalRequired: false,
      adminToken: 'secret',
    });

    const slotId = 'ab'.repeat(32);
    const authToken = 'cd'.repeat(32);
    const wrongAuth = 'ef'.repeat(32);

    // Missing slot returns 404
    assert.equal((await fetch(`${indexer.baseUrl}/api/library-sync/${slotId}`)).status, 404);

    // Push opaque AES-GCM backup
    const putRes = await fetch(`${indexer.baseUrl}/api/library-sync/${slotId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        authToken,
        ivHex: '11'.repeat(12),
        ciphertextHex: 'deadbeef'.repeat(16),
      }),
    });
    assert.equal(putRes.status, 200);

    // Pull returns exact opaque ciphertext
    const getRes = await fetch(`${indexer.baseUrl}/api/library-sync/${slotId}`);
    assert.equal(getRes.status, 200);
    const data = (await getRes.json()) as { ivHex: string; ciphertextHex: string };
    assert.equal(data.ivHex, '11'.repeat(12));
    assert.equal(data.ciphertextHex, 'deadbeef'.repeat(16));

    // Overwriting with a different authToken fails with 403
    const hijackRes = await fetch(`${indexer.baseUrl}/api/library-sync/${slotId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        authToken: wrongAuth,
        ivHex: '22'.repeat(12),
        ciphertextHex: '00'.repeat(32),
      }),
    });
    assert.equal(hijackRes.status, 403);
  } finally {
    if (indexer) await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
