import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalJson,
  decodeAnchorLockingBytecode,
  encodeAnchorLockingBytecode,
} from './codec.js';

test('canonicalJson sorts object keys deterministically at every depth', () => {
  const a = canonicalJson({ b: 1, a: { d: 2, c: 3 } });
  const b = canonicalJson({ a: { c: 3, d: 2 }, b: 1 });
  assert.equal(a, b);
  assert.equal(a, '{"a":{"c":3,"d":2},"b":1}');
});

test('HWK1 OP_RETURN anchor encodes and decodes cleanly', () => {
  const input = {
    creatorIdPrefixHex: '11'.repeat(20),
    listingSha256Hex: 'ab'.repeat(32),
  };
  const script = encodeAnchorLockingBytecode(input);
  assert.equal(script.length, 60);
  assert.equal(script[0], 0x6a);

  const decoded = decodeAnchorLockingBytecode(script);
  assert.deepEqual(decoded, input);

  // Corrupt magic byte -> null
  const bad = new Uint8Array(script);
  bad[2] = 0x00;
  assert.equal(decodeAnchorLockingBytecode(bad), null);
});
