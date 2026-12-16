import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KASPA_ANCHOR_PAYLOAD_LENGTH,
  canonicalJson,
  decodeAnchorLockingBytecode,
  decodeKaspaAnchorPayload,
  decodeKaspaStorefrontFeePayload,
  decodeStorefrontFeeLockingBytecode,
  encodeAnchorLockingBytecode,
  encodeKaspaAnchorPayload,
  encodeKaspaStorefrontFeePayload,
  encodeStorefrontFeeLockingBytecode,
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

test('Kaspa HWK1 payload encodes/decodes the raw transaction payload layout', () => {
  const input = {
    creatorIdPrefixHex: '11'.repeat(20),
    listingSha256Hex: 'ab'.repeat(32),
  };
  const payload = encodeKaspaAnchorPayload(input);
  assert.equal(payload.length, KASPA_ANCHOR_PAYLOAD_LENGTH);
  assert.equal(Buffer.from(payload.subarray(0, 4)).toString('ascii'), 'HWK1');
  assert.equal(payload[4], 0x11);
  assert.equal(payload[24], 0xab);

  assert.deepEqual(decodeKaspaAnchorPayload(payload), input);
  assert.deepEqual(decodeKaspaAnchorPayload(Buffer.from(payload).toString('hex')), input);
  assert.deepEqual(decodeKaspaAnchorPayload(`0x${Buffer.from(payload).toString('hex')}`), input);
});

test('Kaspa HWK1 payload decoder rejects truncation, wrong magic, and bad hex', () => {
  const payload = encodeKaspaAnchorPayload({
    creatorIdPrefixHex: '22'.repeat(20),
    listingSha256Hex: 'cd'.repeat(32),
  });

  assert.equal(decodeKaspaAnchorPayload(payload.subarray(0, payload.length - 1)), null);
  assert.equal(decodeKaspaAnchorPayload(new Uint8Array(payload.length)), null);

  const wrongMagic = new Uint8Array(payload);
  wrongMagic[0] = 0x00;
  assert.equal(decodeKaspaAnchorPayload(wrongMagic), null);

  assert.equal(decodeKaspaAnchorPayload('not-hex'), null);
  assert.equal(decodeKaspaAnchorPayload('00'.repeat(KASPA_ANCHOR_PAYLOAD_LENGTH)), null);

  assert.throws(
    () => encodeKaspaAnchorPayload({ creatorIdPrefixHex: '11'.repeat(19), listingSha256Hex: 'ab'.repeat(32) }),
    /creatorIdPrefixHex must be 20 bytes/,
  );
  assert.throws(
    () => encodeKaspaAnchorPayload({ creatorIdPrefixHex: '11'.repeat(20), listingSha256Hex: 'ab'.repeat(31) }),
    /listingSha256Hex must be 32 bytes/,
  );
});

test('HWKF storefront fee commitments round-trip on BCH and Kaspa and stay distinct from HWK1', () => {
  const input = {
    creatorIdPrefixHex: '33'.repeat(20),
    listingSha256Hex: 'ef'.repeat(32),
  };
  const bchFeeScript = encodeStorefrontFeeLockingBytecode(input);
  assert.equal(bchFeeScript.length, 60);
  assert.deepEqual(decodeStorefrontFeeLockingBytecode(bchFeeScript), input);
  // Distinct from HWK1 anchors
  assert.equal(decodeAnchorLockingBytecode(bchFeeScript), null);
  assert.equal(decodeStorefrontFeeLockingBytecode(encodeAnchorLockingBytecode(input)), null);

  const kaspaFeePayload = encodeKaspaStorefrontFeePayload(input);
  assert.equal(kaspaFeePayload.length, KASPA_ANCHOR_PAYLOAD_LENGTH);
  assert.equal(Buffer.from(kaspaFeePayload.subarray(0, 4)).toString('ascii'), 'HWKF');
  assert.deepEqual(decodeKaspaStorefrontFeePayload(kaspaFeePayload), input);
  assert.deepEqual(
    decodeKaspaStorefrontFeePayload(Buffer.from(kaspaFeePayload).toString('hex')),
    input,
  );
  assert.equal(decodeKaspaAnchorPayload(kaspaFeePayload), null);
  assert.equal(decodeKaspaStorefrontFeePayload(encodeKaspaAnchorPayload(input)), null);
});
