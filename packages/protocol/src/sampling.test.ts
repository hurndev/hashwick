import test from 'node:test';
import assert from 'node:assert/strict';
import { computeItemTag16Hex, pqCrypto, selectRandomSampleSlicesWithHasher, sha256Hex } from './index.js';

test('selectRandomSampleSlicesWithHasher is deterministic, respects spoiler window, and defeats size-skew cheating', () => {
  const blockHashA = '000000000000000002a9f4c8e1d7b3a560f9c2e4a7d183b5c9e0142738495a6b';
  const blockHashB = '000000000000000009f1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f607';

  const evenSlices = Array.from({ length: 40 }, (_, i) => ({
    id: `slice-${String(i + 1).padStart(3, '0')}`,
    plaintextSizeBytes: 3_000,
  }));

  const pick1 = selectRandomSampleSlicesWithHasher(
    {
      anchorBlockHash: blockHashA,
      listingId: 'novel-01',
      slices: evenSlices,
      sampleCount: 5,
      spoilerWindowPercent: 80,
    },
    sha256Hex,
  );
  const pick2 = selectRandomSampleSlicesWithHasher(
    {
      anchorBlockHash: blockHashA,
      listingId: 'novel-01',
      slices: evenSlices,
      sampleCount: 5,
      spoilerWindowPercent: 80,
    },
    sha256Hex,
  );
  assert.deepEqual(pick1, pick2);
  assert.equal(pick1.length, 5);
  // Every selected slice must be within the first 80% (indices 0..31)
  for (const s of pick1) {
    assert.ok(s.sliceIndex < 32, `sliceIndex ${s.sliceIndex} exceeded 80% spoiler window`);
  }

  // Different confirmed block hash picks a different set
  const pickDifferentBlock = selectRandomSampleSlicesWithHasher(
    {
      anchorBlockHash: blockHashB,
      listingId: 'novel-01',
      slices: evenSlices,
      sampleCount: 5,
      spoilerWindowPercent: 80,
    },
    sha256Hex,
  );
  assert.notDeepEqual(
    pick1.map((s) => s.artifactId),
    pickDifferentBlock.map((s) => s.artifactId),
  );

  // Anti-cheat byte weighting: 99 tiny 100-byte real slices + 1 huge 10 MB fake slice
  const skewedSlices = [
    ...Array.from({ length: 99 }, (_, i) => ({
      id: `tiny-${i}`,
      plaintextSizeBytes: 100,
    })),
    { id: 'giant-garbage', plaintextSizeBytes: 10_000_000 },
  ];
  const skewedPick = selectRandomSampleSlicesWithHasher(
    {
      anchorBlockHash: blockHashA,
      listingId: 'scam-attempt',
      slices: skewedSlices,
      sampleCount: 3,
      spoilerWindowPercent: 100,
    },
    sha256Hex,
  );
  assert.equal(skewedPick.length, 3);
  assert.ok(
    skewedPick.some((s) => s.artifactId === 'giant-garbage'),
    'Byte-weighted sampling must catch giant fake slice',
  );
});

test('computeItemTag16Hex matches Rust hashwick-cli deriveItemKey byte-for-byte', async () => {
  const kMasterHex = '11'.repeat(32);
  const saltHex = 'ab'.repeat(32);
  const itemId = 'slice-007';
  const rustResult = await pqCrypto.deriveItemKey(kMasterHex, itemId, saltHex);
  const tsTag16 = computeItemTag16Hex(itemId, saltHex);
  assert.equal(tsTag16, rustResult.tag16_hex);
});
