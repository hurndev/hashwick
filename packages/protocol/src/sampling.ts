import { createHash } from 'node:crypto';
import { sha256Hex } from './codec.js';
import type { ListingArtifact, RandomSamplingSpec } from './types.js';

export interface RandomSampleSliceInput {
  id: string;
  plaintextSizeBytes: number;
}

export interface SelectedRandomSlice {
  artifactId: string;
  sliceIndex: number;
  byteOffset: number;
  plaintextSizeBytes: number;
}

/**
 * Recompute `tag16 = SHA256("hashwick:item:v1" || itemId || salt32)[0..16]` (32 hex chars).
 * Matches `crates/hashwick-crypto/src/cipher.rs::derive_item_tag` byte-for-byte.
 */
export function computeItemTag16Hex(itemId: string, saltHex: string): string {
  if (!/^[0-9a-f]{64}$/i.test(saltHex)) {
    throw new Error('Invalid artifact keySaltHex (expected 64 hex chars)');
  }
  const h = createHash('sha256');
  h.update('hashwick:item:v1', 'utf8');
  h.update(itemId, 'utf8');
  h.update(Buffer.from(saltHex, 'hex'));
  return h.digest().subarray(0, 16).toString('hex');
}

/**
 * Deterministic byte-weighted slice selector driven by a confirmed BCH block hash.
 *
 * Anti-cheat property: sampling by cumulative byte offset (instead of uniform index)
 * ensures a malicious seller cannot pack 99 tiny honest slices alongside 1 giant
 * garbage slice — the giant slice's probability equals its share of total bytes.
 */
export function selectRandomSampleSlicesWithHasher(
  params: {
    anchorBlockHash: string;
    listingId: string;
    slices: RandomSampleSliceInput[];
    sampleCount: number;
    spoilerWindowPercent: number;
  },
  hashHex: (input: string) => string,
): SelectedRandomSlice[] {
  const blockHash = params.anchorBlockHash.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(blockHash)) {
    throw new Error('anchorBlockHash must be a 64-char hex string');
  }
  if (params.slices.length === 0) return [];

  const clampedWindow = Math.max(10, Math.min(100, Math.round(params.spoilerWindowPercent)));
  const normalized = params.slices.map((slice, index) => ({
    id: slice.id,
    sliceIndex: index,
    size: Math.max(1, Math.floor(slice.plaintextSizeBytes)),
  }));
  const totalBytes = normalized.reduce((sum, s) => sum + s.size, 0);
  const windowByteLimit = Math.max(1, Math.floor((totalBytes * clampedWindow) / 100));

  const eligible: Array<{
    id: string;
    sliceIndex: number;
    size: number;
    startByte: number;
    endByte: number;
  }> = [];
  let cursor = 0;
  for (const s of normalized) {
    if (eligible.length === 0 || cursor < windowByteLimit) {
      eligible.push({
        id: s.id,
        sliceIndex: s.sliceIndex,
        size: s.size,
        startByte: cursor,
        endByte: cursor + s.size,
      });
    }
    cursor += s.size;
  }

  const eligibleTotalBytes = eligible.reduce((sum, s) => sum + s.size, 0);
  const targetCount = Math.min(
    eligible.length,
    Math.max(1, Math.min(15, Math.floor(params.sampleCount))),
  );

  const pickedMap = new Map<string, SelectedRandomSlice>();
  const maxAttempts = targetCount * 32 + 64;
  for (let attempt = 0; attempt < maxAttempts && pickedMap.size < targetCount; attempt++) {
    const digestHex = hashHex(
      `hashwick:sample-pick:v1\n${blockHash}\n${params.listingId}\n${attempt}`,
    );
    const rand64 = BigInt(`0x${digestHex.slice(0, 16)}`);
    const byteOffset = Number(rand64 % BigInt(eligibleTotalBytes));
    const hit = eligible.find((e) => byteOffset >= e.startByte && byteOffset < e.endByte);
    if (hit && !pickedMap.has(hit.id)) {
      pickedMap.set(hit.id, {
        artifactId: hit.id,
        sliceIndex: hit.sliceIndex,
        byteOffset,
        plaintextSizeBytes: hit.size,
      });
    }
  }

  // Deterministic tie-breaker fill if extreme byte skew prevented hitting targetCount unique slices
  if (pickedMap.size < targetCount) {
    const remaining = eligible
      .filter((e) => !pickedMap.has(e.id))
      .map((e) => ({
        entry: e,
        rank: hashHex(`hashwick:sample-fill:v1\n${blockHash}\n${params.listingId}\n${e.id}`),
      }))
      .sort((a, b) => a.rank.localeCompare(b.rank));
    for (const item of remaining) {
      if (pickedMap.size >= targetCount) break;
      pickedMap.set(item.entry.id, {
        artifactId: item.entry.id,
        sliceIndex: item.entry.sliceIndex,
        byteOffset: item.entry.startByte,
        plaintextSizeBytes: item.entry.size,
      });
    }
  }

  return [...pickedMap.values()].sort((a, b) => a.sliceIndex - b.sliceIndex);
}

/** Convenience wrapper using Node's `sha256Hex` over a listing's `artifacts[]` + `randomSampling` spec. */
export function selectRandomSampleArtifacts(params: {
  anchorBlockHash: string;
  listingId: string;
  artifacts: ListingArtifact[];
  randomSampling: RandomSamplingSpec;
}): SelectedRandomSlice[] {
  const byId = new Map(params.artifacts.map((a) => [a.id, a]));
  const slices: RandomSampleSliceInput[] = [];
  for (const id of params.randomSampling.sliceArtifactIds) {
    const art = byId.get(id);
    if (!art) {
      throw new Error(`RandomSamplingSpec references missing artifact "${id}"`);
    }
    slices.push({ id: art.id, plaintextSizeBytes: art.plaintextSizeBytes });
  }
  return selectRandomSampleSlicesWithHasher(
    {
      anchorBlockHash: params.anchorBlockHash,
      listingId: params.listingId,
      slices,
      sampleCount: params.randomSampling.sampleCount,
      spoilerWindowPercent: params.randomSampling.spoilerWindowPercent,
    },
    sha256Hex,
  );
}
