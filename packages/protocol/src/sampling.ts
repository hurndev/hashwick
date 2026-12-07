import { createHash } from 'node:crypto';
import { sha256Hex } from './codec.js';
import type {
  ListingArtifact,
  RandomSamplingSelectionMode,
  RandomSamplingSpec,
} from './types.js';

export interface RandomSampleSliceInput {
  id: string;
  plaintextSizeBytes: number;
  /** Optional file group identifier used when `selectionMode === 'per-file'`. */
  fileGroup?: string;
}

export interface SelectedRandomSlice {
  artifactId: string;
  sliceIndex: number;
  byteOffset: number;
  plaintextSizeBytes: number;
}

/**
 * Derive deterministic file-group keys for each slice in `sliceIds`.
 * Uses signed `fileStatuses` slice counts when available, falling back to the slice ID prefix (`f0-`, `f1-`, ...).
 */
export function assignSliceFileGroups(
  sliceIds: string[],
  fileStatuses?: Array<{ sampled: boolean; sliceCount: number }>,
): string[] {
  if (fileStatuses && fileStatuses.length > 0) {
    const sampled = fileStatuses.filter((f) => f.sampled && f.sliceCount > 0);
    const totalFromStatuses = sampled.reduce((sum, f) => sum + f.sliceCount, 0);
    if (totalFromStatuses === sliceIds.length) {
      const groups: string[] = [];
      sampled.forEach((f, fileIdx) => {
        for (let i = 0; i < f.sliceCount; i += 1) {
          groups.push(`file-${fileIdx}`);
        }
      });
      return groups;
    }
  }
  return sliceIds.map((id) => {
    const match = /^([a-z0-9]+)-/i.exec(id);
    return match ? match[1].toLowerCase() : 'file-0';
  });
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
 * Deterministic slice selector driven by a confirmed BCH block hash.
 *
 * Supports two modes:
 * - `'byte-weighted'` (legacy default): cumulative byte offset across all slices.
 * - `'per-file'`: equal probability per file (picking distinct files first before repeating),
 *   with cumulative byte-weighted selection inside each file and a per-file
 *   50% reveal cap so no single file is ever completely revealed.
 */
export function selectRandomSampleSlicesWithHasher(
  params: {
    anchorBlockHash: string;
    listingId: string;
    slices: RandomSampleSliceInput[];
    sampleCount: number;
    selectionMode?: RandomSamplingSelectionMode;
  },
  hashHex: (input: string) => string,
): SelectedRandomSlice[] {
  const blockHash = params.anchorBlockHash.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(blockHash)) {
    throw new Error('anchorBlockHash must be a 64-char hex string');
  }
  if (params.slices.length === 0) return [];

  const normalized = params.slices.map((slice, index) => ({
    id: slice.id,
    sliceIndex: index,
    size: Math.max(1, Math.floor(slice.plaintextSizeBytes)),
    fileGroup: slice.fileGroup,
  }));

  if (params.selectionMode === 'per-file') {
    const fallbackGroups = assignSliceFileGroups(normalized.map((s) => s.id));
    const groupOrder: string[] = [];
    const grouped = new Map<
      string,
      Array<{ id: string; sliceIndex: number; size: number }>
    >();
    normalized.forEach((s, idx) => {
      const gid = s.fileGroup || fallbackGroups[idx];
      let list = grouped.get(gid);
      if (!list) {
        list = [];
        grouped.set(gid, list);
        groupOrder.push(gid);
      }
      list.push({ id: s.id, sliceIndex: s.sliceIndex, size: s.size });
    });

    interface EligibleSliceEntry {
      id: string;
      sliceIndex: number;
      size: number;
      startByte: number;
      endByte: number;
    }

    const filePools = groupOrder.map((groupId) => {
      const fileSlices = grouped.get(groupId)!;
      const eligible: EligibleSliceEntry[] = [];
      let cursor = 0;
      for (const s of fileSlices) {
        eligible.push({
          id: s.id,
          sliceIndex: s.sliceIndex,
          size: s.size,
          startByte: cursor,
          endByte: cursor + s.size,
        });
        cursor += s.size;
      }
      const eligibleTotalBytes = cursor;
      // Cap reveals per file to at most half its slices (min 1) so no file is ever fully revealed
      const maxPicks = Math.min(
        eligible.length,
        Math.max(1, Math.floor(fileSlices.length / 2)),
      );
      return { groupId, eligible, eligibleTotalBytes, maxPicks, pickedCount: 0 };
    });

    const totalSafeCap = filePools.reduce((sum, p) => sum + p.maxPicks, 0);
    const targetCount = Math.min(
      totalSafeCap,
      Math.max(1, Math.min(15, Math.floor(params.sampleCount))),
    );

    const pickedMap = new Map<string, SelectedRandomSlice>();
    let round = 0;
    while (pickedMap.size < targetCount) {
      const availablePools = filePools.filter(
        (pool) =>
          pool.pickedCount < pool.maxPicks &&
          pool.eligible.some((s) => !pickedMap.has(s.id)),
      );
      if (availablePools.length === 0) break;

      const rankedPools = availablePools
        .map((pool) => ({
          pool,
          rank: hashHex(
            `hashwick:sample-file:v2\n${blockHash}\n${params.listingId}\n${round}\n${pool.groupId}`,
          ),
        }))
        .sort((a, b) => a.rank.localeCompare(b.rank));

      for (const { pool } of rankedPools) {
        if (pickedMap.size >= targetCount) break;
        let chosen: SelectedRandomSlice | null = null;
        for (let attempt = 0; attempt < 64; attempt += 1) {
          const digestHex = hashHex(
            `hashwick:sample-pick:v2\n${blockHash}\n${params.listingId}\n${round}\n${pool.groupId}\n${attempt}`,
          );
          const rand64 = BigInt(`0x${digestHex.slice(0, 16)}`);
          const byteOffset = Number(rand64 % BigInt(pool.eligibleTotalBytes));
          const hit = pool.eligible.find(
            (e) => byteOffset >= e.startByte && byteOffset < e.endByte,
          );
          if (hit && !pickedMap.has(hit.id)) {
            chosen = {
              artifactId: hit.id,
              sliceIndex: hit.sliceIndex,
              byteOffset,
              plaintextSizeBytes: hit.size,
            };
            break;
          }
        }
        if (!chosen) {
          const remaining = pool.eligible
            .filter((e) => !pickedMap.has(e.id))
            .map((e) => ({
              entry: e,
              rank: hashHex(
                `hashwick:sample-fill:v2\n${blockHash}\n${params.listingId}\n${pool.groupId}\n${e.id}`,
              ),
            }))
            .sort((a, b) => a.rank.localeCompare(b.rank));
          if (remaining.length > 0) {
            const first = remaining[0].entry;
            chosen = {
              artifactId: first.id,
              sliceIndex: first.sliceIndex,
              byteOffset: first.startByte,
              plaintextSizeBytes: first.size,
            };
          }
        }
        if (chosen) {
          pickedMap.set(chosen.artifactId, chosen);
          pool.pickedCount += 1;
        }
      }
      round += 1;
    }

    return [...pickedMap.values()].sort((a, b) => a.sliceIndex - b.sliceIndex);
  }

  // Legacy v1 global byte-weighted selector
  const eligible: Array<{
    id: string;
    sliceIndex: number;
    size: number;
    startByte: number;
    endByte: number;
  }> = [];
  let cursor = 0;
  for (const s of normalized) {
    eligible.push({
      id: s.id,
      sliceIndex: s.sliceIndex,
      size: s.size,
      startByte: cursor,
      endByte: cursor + s.size,
    });
    cursor += s.size;
  }

  const eligibleTotalBytes = cursor;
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
  const fileGroups = assignSliceFileGroups(
    params.randomSampling.sliceArtifactIds,
    params.randomSampling.fileStatuses,
  );
  const slices: RandomSampleSliceInput[] = [];
  for (let i = 0; i < params.randomSampling.sliceArtifactIds.length; i += 1) {
    const id = params.randomSampling.sliceArtifactIds[i];
    const art = byId.get(id);
    if (!art) {
      throw new Error(`RandomSamplingSpec references missing artifact "${id}"`);
    }
    slices.push({
      id: art.id,
      plaintextSizeBytes: art.plaintextSizeBytes,
      fileGroup: fileGroups[i],
    });
  }
  return selectRandomSampleSlicesWithHasher(
    {
      anchorBlockHash: params.anchorBlockHash,
      listingId: params.listingId,
      slices,
      sampleCount: params.randomSampling.sampleCount,
      selectionMode: params.randomSampling.selectionMode,
    },
    sha256Hex,
  );
}
