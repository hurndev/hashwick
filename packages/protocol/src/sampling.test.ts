import test from 'node:test';
import assert from 'node:assert/strict';
import { computeItemTag16Hex, pqCrypto, selectRandomSampleSlicesWithHasher, sha256Hex } from './index.js';

test('selectRandomSampleSlicesWithHasher is deterministic and defeats size-skew cheating', () => {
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
    },
    sha256Hex,
  );
  const pick2 = selectRandomSampleSlicesWithHasher(
    {
      anchorBlockHash: blockHashA,
      listingId: 'novel-01',
      slices: evenSlices,
      sampleCount: 5,
    },
    sha256Hex,
  );
  assert.deepEqual(pick1, pick2);
  assert.equal(pick1.length, 5);

  // Different confirmed block hash picks a different set
  const pickDifferentBlock = selectRandomSampleSlicesWithHasher(
    {
      anchorBlockHash: blockHashB,
      listingId: 'novel-01',
      slices: evenSlices,
      sampleCount: 5,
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

test('per-file selectionMode gives every file equal odds, picks distinct files first, caps reveals per file at 50%, and keeps within-file byte weighting', () => {
  // 1 huge 40 MB audio track (8 slices) + 1 small 1.5 MB image (3 slices) + 1 tiny 10 KB text (4 slices)
  const slices = [
    ...Array.from({ length: 8 }, (_, i) => ({
      id: `f0-audio-${i}`,
      plaintextSizeBytes: 5_000_000,
      fileGroup: 'file-0',
    })),
    ...Array.from({ length: 3 }, (_, i) => ({
      id: `f1-imgstrip-${i}`,
      plaintextSizeBytes: 500_000,
      fileGroup: 'file-1',
    })),
    ...Array.from({ length: 4 }, (_, i) => ({
      id: `f2-text-${i}`,
      plaintextSizeBytes: 2_500,
      fileGroup: 'file-2',
    })),
  ];

  // With 3 samples across 3 files, round 0 always selects 1 slice from EACH of the 3 distinct files
  const blockHash = '000000000000000002a9f4c8e1d7b3a560f9c2e4a7d183b5c9e0142738495a6b';
  const picked3 = selectRandomSampleSlicesWithHasher(
    {
      anchorBlockHash: blockHash,
      listingId: 'mixed-album',
      slices,
      sampleCount: 3,
      selectionMode: 'per-file',
    },
    sha256Hex,
  );
  assert.equal(picked3.length, 3);
  assert.equal(picked3.filter((s) => s.artifactId.startsWith('f0-')).length, 1);
  assert.equal(picked3.filter((s) => s.artifactId.startsWith('f1-')).length, 1);
  assert.equal(picked3.filter((s) => s.artifactId.startsWith('f2-')).length, 1);

  // Over 120 random block hashes with sampleCount=1, every file gets roughly 1/3 (never dominated by the 40 MB audio!)
  const counts = { f0: 0, f1: 0, f2: 0 };
  for (let i = 0; i < 120; i += 1) {
    const hash = sha256Hex(`block-${i}`);
    const [pick] = selectRandomSampleSlicesWithHasher(
      {
        anchorBlockHash: hash,
        listingId: 'mixed-album',
        slices,
        sampleCount: 1,
        selectionMode: 'per-file',
      },
      sha256Hex,
    );
    if (pick.artifactId.startsWith('f0-')) counts.f0 += 1;
    else if (pick.artifactId.startsWith('f1-')) counts.f1 += 1;
    else if (pick.artifactId.startsWith('f2-')) counts.f2 += 1;
  }
  assert.ok(counts.f0 >= 25 && counts.f0 <= 55, `unexpected f0 count ${counts.f0}`);
  assert.ok(counts.f1 >= 25 && counts.f1 <= 55, `unexpected f1 count ${counts.f1}`);
  assert.ok(counts.f2 >= 25 && counts.f2 <= 55, `unexpected f2 count ${counts.f2}`);

  // Even when requesting 10 samples, the 3-slice image is capped at floor(3/2)=1 slice (never 6/9 or 9/9 bands!)
  // Total safe cap = floor(8/2)=4 + floor(3/2)=1 + floor(4/2)=2 = 7
  const pickedMax = selectRandomSampleSlicesWithHasher(
    {
      anchorBlockHash: blockHash,
      listingId: 'mixed-album',
      slices,
      sampleCount: 10,
      selectionMode: 'per-file',
    },
    sha256Hex,
  );
  assert.equal(pickedMax.length, 7);
  assert.equal(pickedMax.filter((s) => s.artifactId.startsWith('f1-')).length, 1);
});
