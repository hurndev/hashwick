import test from 'node:test';
import assert from 'node:assert/strict';
import { pqCrypto } from './pq.js';

const MLDSA_SEED_HEX = '11'.repeat(32);
const MLKEM_SEED_HEX = '22'.repeat(64);

test('pqCrypto deterministic keygen from seeds matches across calls and seals/opens envelopes', async () => {
  const identityA = await pqCrypto.generateIdentity(MLDSA_SEED_HEX);
  const identityB = await pqCrypto.generateIdentity(MLDSA_SEED_HEX);
  assert.equal(identityA.creator_id, identityB.creator_id);
  assert.equal(identityA.public_key_hex, identityB.public_key_hex);
  assert.equal(identityA.secret_key_hex, identityB.secret_key_hex);

  const otherIdentity = await pqCrypto.generateIdentity('33'.repeat(32));
  assert.notEqual(otherIdentity.creator_id, identityA.creator_id);

  const kemA = await pqCrypto.generateKem(MLKEM_SEED_HEX);
  const kemB = await pqCrypto.generateKem(MLKEM_SEED_HEX);
  assert.equal(kemA.encaps_key_hex, kemB.encaps_key_hex);
  assert.equal(kemA.decaps_key_hex, kemB.decaps_key_hex);

  const otherKem = await pqCrypto.generateKem('44'.repeat(64));
  assert.notEqual(otherKem.encaps_key_hex, kemA.encaps_key_hex);

  const plaintext = new TextEncoder().encode('deterministic seller offer payload');
  const envelope = await pqCrypto.sealEnvelope(kemA.encaps_key_hex, plaintext);
  const opened = await pqCrypto.openEnvelope(kemA.decaps_key_hex, envelope);
  assert.deepEqual(opened, plaintext);

  await assert.rejects(() => pqCrypto.openEnvelope(otherKem.decaps_key_hex, envelope));

  // Random (seedless) keygen still works and remains non-deterministic.
  const randomKemA = await pqCrypto.generateKem();
  const randomKemB = await pqCrypto.generateKem();
  assert.notEqual(randomKemA.encaps_key_hex, randomKemB.encaps_key_hex);

  // Invalid seed lengths must surface a clear error from the Rust bridge.
  await assert.rejects(() => pqCrypto.generateKem('ab'.repeat(32)), /expected 64 bytes/);
});
